import type { Database } from "bun:sqlite";
import { NotFoundError, TooManyRequestsError } from "@orcai/core/errors";
import { ulid } from "@orcai/core/ids";
import { isCheckWait, type Monitor, MonitorSchema, monitorDefaults } from "@orcai/core/monitors";

import { AuditLog } from "./audit.js";
import { NotificationStore, tableExists } from "./notifications.js";
import { SessionMessageStore } from "./session-messages.js";

export function installMonitors(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS monitors (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project_id TEXT, source_id TEXT NOT NULL,
      source TEXT NOT NULL, delivery TEXT NOT NULL, interval_secs INTEGER NOT NULL,
      ttl_secs INTEGER NOT NULL, max_checks INTEGER NOT NULL, state TEXT NOT NULL,
      checks INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
      last_error TEXT, last_event TEXT, last_check_at INTEGER, next_check_at INTEGER,
      expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
      baseline TEXT, lease TEXT, lease_until INTEGER, label TEXT, check_evidence TEXT
    );
    CREATE INDEX IF NOT EXISTS monitors_due ON monitors(state,next_check_at);
    CREATE INDEX IF NOT EXISTS monitors_session ON monitors(session_id,created_at);
    CREATE INDEX IF NOT EXISTS monitors_project ON monitors(project_id,state);

    CREATE TABLE IF NOT EXISTS monitor_events (
      id TEXT PRIMARY KEY, monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
      summary TEXT NOT NULL, attention INTEGER NOT NULL, wake INTEGER NOT NULL,
      created_at INTEGER NOT NULL, receipt TEXT, handed_off_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
      wake_failed INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS monitor_events_by_monitor ON monitor_events(monitor_id,created_at);
    CREATE INDEX IF NOT EXISTS monitor_events_pending ON monitor_events(created_at)
      WHERE receipt IS NULL;
    CREATE INDEX IF NOT EXISTS monitor_events_receipts ON monitor_events(receipt)
      WHERE receipt GLOB 'session:*';
  `);

  if (!db.query("SELECT 1 FROM pragma_table_info('monitors') WHERE name='label'").get())
    db.exec("ALTER TABLE monitors ADD COLUMN label TEXT");
  if (!db.query("SELECT 1 FROM pragma_table_info('monitors') WHERE name='check_evidence'").get())
    db.exec("ALTER TABLE monitors ADD COLUMN check_evidence TEXT");
  if (!db.query("SELECT 1 FROM pragma_table_info('monitors') WHERE name='cleanup_attempt'").get())
    db.exec("ALTER TABLE monitors ADD COLUMN cleanup_attempt INTEGER NOT NULL DEFAULT 0");
  db.exec(
    "CREATE INDEX IF NOT EXISTS monitors_cleanup ON monitors(cleanup_attempt, coalesce(last_check_at,created_at)) WHERE state IN ('stopped','expired','fired','failed','interrupted')",
  );
  db.exec("UPDATE monitors SET delivery='queue' WHERE delivery='wake'");
  db.exec(`UPDATE monitors SET state='interrupted',next_check_at=NULL WHERE state='paused';
    UPDATE monitors SET state='interrupted',next_check_at=NULL,source=json_set(source,'$.kind','command'),
    last_error='Legacy detached job. Check its status separately.' WHERE json_extract(source,'$.kind')='background_job'`);
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(monitor_events)").all();
  for (const name of ["attempts", "retry_at", "wake_failed"]) {
    if (!columns.some((column) => column.name === name))
      db.exec(`ALTER TABLE monitor_events ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
  }
}

type Row = Omit<Monitor, "source"> & {
  cleanup_attempt: number;
  ttl_secs: number;
  max_checks: number;
  source: string;
  source_id: string;
  failures: number;
  baseline: string | null;
  check_evidence: string | null;
  lease: string | null;
  lease_until: number | null;
};

function view(row: Row): Monitor {
  const {
    cleanup_attempt,
    ttl_secs,
    max_checks,
    source_id,
    failures,
    baseline,
    check_evidence,
    lease,
    lease_until,
    ...rest
  } = row;
  return MonitorSchema.parse({ ...rest, timeout_secs: ttl_secs, source: JSON.parse(row.source) });
}

export type Observation = {
  observedChecks?: number;
  greenEvidence?: string;
  superseded?: boolean;
  baseline: string;
  terminal: boolean;
  clearAttention?: boolean;
  initialStatus?: string | undefined;
  event?: { summary: string; attention: boolean } | undefined;
};

export type MonitorEvent = {
  id: string;
  monitor_id: string;
  summary: string;
  attention: number;
  wake: number;
  wake_failed: number;
  attempts: number;
};

export class MonitorStore {
  constructor(
    private db: Database,
    private now: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  private find(id: string) {
    return this.db.query<Row, [string]>("SELECT * FROM monitors WHERE id=?").get(id);
  }

  private row(id: string): Row {
    const row = this.find(id);
    if (!row) throw new NotFoundError("Monitor", id);
    return row;
  }

  get(id: string) {
    return view(this.row(id));
  }

  list(session: string, liveId: string | null = null) {
    return this.db
      .query<Row, [string, string | null]>(
        "SELECT * FROM monitors WHERE session_id IN (?,?) ORDER BY state IN ('active','stop_failed') DESC, created_at DESC, rowid DESC LIMIT 100",
      )
      .all(session, liveId)
      .map(view);
  }

  create(
    input: Pick<Monitor, "source" | "session_id" | "delivery" | "interval_secs" | "timeout_secs">,
    project: string | null,
    actor: string,
    liveId: string | null = null,
    label: string | null = null,
  ) {
    return this.db
      .transaction(() => {
        const key = input.source.kind;
        const counts = this.db
          .query<{ session: number; project: number }, [string, string | null, string | null]>(
            "SELECT count(*) FILTER (WHERE session_id IN (?,?)) AS session,count(*) FILTER (WHERE project_id IS ?) AS project FROM monitors WHERE state IN ('active','stop_failed')",
          )
          .get(input.session_id, liveId, project);
        if (counts && counts.session >= 10)
          throw new TooManyRequestsError("Maximum 10 monitors per session");
        if (project !== null && counts && counts.project >= 50)
          throw new TooManyRequestsError("Maximum 50 monitors per project");
        const id = ulid(),
          now = this.now();
        this.db
          .query(`INSERT INTO monitors(id,session_id,project_id,source_id,source,delivery,interval_secs,ttl_secs,max_checks,state,next_check_at,expires_at,created_at,label)
        VALUES (?,?,?,?,?,?,?,?,?,'active',?,?,?,?)`)
          .run(
            id,
            input.session_id,
            project,
            `${key}:${id}`,
            JSON.stringify(input.source),
            input.delivery,
            input.interval_secs,
            input.timeout_secs,
            isCheckWait(input.source) ? 32 : 0,
            now,
            now + input.timeout_secs,
            now,
            label?.slice(0, 200) ?? null,
          );
        new AuditLog(this.db).record({
          actor,
          action: "monitor.created",
          project_id: project,
          session_id: input.session_id,
          subject_ids: [id],
          note: input.source.kind,
        });
        return this.get(id);
      })
      .immediate();
  }

  private trimEvents(id: string, limit: number) {
    this.db
      .query(`DELETE FROM monitor_events WHERE rowid IN (
       SELECT rowid FROM monitor_events WHERE monitor_id=? AND receipt IS NOT NULL AND receipt NOT GLOB 'session:*'
       ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET ?
    )`)
      .run(id, limit);
  }

  prune(
    retire: (jobId: string) => boolean,
    days: number = monitorDefaults.monitor_retention_days,
    eventLimit: number = monitorDefaults.monitor_event_limit,
  ) {
    const now = this.now();
    const cutoff = now - days * 86400;
    let removed = 0,
      deferred = 0;
    // Rotate failures behind untried rows. Work per sweep stays bounded even
    // when none of the command files can be retired.
    const candidates = this.db
      .query<Row, [number, number]>(`
      SELECT * FROM monitors WHERE state IN ('stopped','expired','fired','failed','interrupted')
       AND cleanup_attempt<? AND coalesce(last_check_at,created_at)<?
       AND NOT EXISTS(SELECT 1 FROM monitor_events WHERE monitor_id=monitors.id AND (receipt IS NULL OR receipt GLOB 'session:*'))
       ORDER BY cleanup_attempt,coalesce(last_check_at,created_at),rowid LIMIT 1000`)
      .all(now, cutoff);
    for (const row of candidates) {
      try {
        const source = view(row).source;
        if (source.kind !== "command" || retire(source.job_id)) {
          this.db.query("DELETE FROM monitors WHERE id=?").run(row.id);
          removed++;
          continue;
        }
      } catch {
        // Keep the record and retry it on a later sweep.
      }
      deferred++;
      this.db.query("UPDATE monitors SET cleanup_attempt=? WHERE id=?").run(now, row.id);
    }
    // Also apply lower settings to monitors that have stopped receiving events.
    const over = this.db
      .query<{ monitor_id: string }, [number]>(`
      SELECT monitor_id FROM monitor_events WHERE receipt IS NOT NULL AND receipt NOT GLOB 'session:*'
      GROUP BY monitor_id HAVING count(*)>? LIMIT 1000`)
      .all(eventLimit);
    for (const { monitor_id } of over) this.trimEvents(monitor_id, eventLimit);
    return { removed, deferred };
  }

  active() {
    return this.db
      .query<Row, []>("SELECT * FROM monitors WHERE state IN ('active','stop_failed')")
      .all()
      .map(view);
  }

  completeCommand(id: string, observation: Observation) {
    return this.db
      .transaction(() => {
        const row = this.row(id);
        if (row.state !== "active" || view(row).source.kind !== "command" || !observation.terminal)
          return view(row);
        this.db
          .query(
            "UPDATE monitors SET state='fired',checks=checks+1,last_check_at=?,next_check_at=NULL,lease=NULL,lease_until=NULL,last_event=? WHERE id=?",
          )
          .run(this.now(), observation.event?.summary ?? null, id);
        if (observation.event)
          this.emit(row, observation.event.summary, observation.event.attention, true);
        return this.get(id);
      })
      .immediate();
  }

  stop(
    id: string,
    actor: string,
    state: "stopped" | "interrupted" | "stop_failed" | "expired" | "failed" = "stopped",
    error: string | null = null,
  ) {
    return this.db
      .transaction(() => {
        const row = this.row(id);
        const source = view(row).source;
        const wait = isCheckWait(source);
        if (row.state !== "active" && row.state !== "stop_failed") {
          if (
            !wait ||
            state !== "stopped" ||
            !this.db
              .query(`
            SELECT 1 FROM monitor_events e LEFT JOIN session_messages m ON e.receipt='session:' || m.id
            WHERE e.monitor_id=? AND (e.receipt IS NULL OR m.state='queued')`)
              .get(id)
          )
            return view(row);
        }
        this.db
          .query(
            "UPDATE monitors SET state=?,last_error=?,last_check_at=?,next_check_at=NULL,lease=NULL,lease_until=NULL WHERE id=?",
          )
          .run(
            state,
            wait && state === "expired" ? "PR checks wait expired" : error,
            this.now(),
            id,
          );
        this.db
          .query(
            "UPDATE monitor_events SET receipt='cancelled' WHERE monitor_id=? AND receipt IS NULL",
          )
          .run(id);
        const messages = new SessionMessageStore(this.db);
        const queued = this.db
          .query<{ id: string }, [string]>(
            "SELECT m.id FROM monitor_events e JOIN session_messages m ON e.receipt='session:' || m.id WHERE e.monitor_id=? AND m.state='queued'",
          )
          .all(id);
        for (const message of queued) messages.cancel(message.id);
        new AuditLog(this.db).record({
          actor,
          action: `monitor.${state}`,
          project_id: row.project_id,
          session_id: row.session_id,
          subject_ids: [id],
        });
        const prefix =
          wait && source.kind === "github_pr"
            ? `${source.url}${row.baseline ? ` @ ${row.baseline}` : ""} — `
            : "";
        if (
          !wait &&
          state === "expired" &&
          (source.kind !== "command" || !source.events || source.events.includes("timeout"))
        )
          this.emit(row, "Monitor expired", true, source.kind === "command");
        if (wait && error && (state === "failed" || state === "interrupted"))
          this.emit(row, prefix + error, true, false);
        if (state === "stop_failed")
          this.emit(row, "Could not confirm command termination", true, false);
        return this.get(id);
      })
      .immediate();
  }

  private emit(row: Row, summary: string, attention: boolean, wake: boolean) {
    // A repeated request may see the same terminal result before the owner consumes it.
    if (
      wake &&
      row.delivery === "queue" &&
      isCheckWait(view(row).source) &&
      this.db
        .query(`SELECT 1 FROM monitors m JOIN monitor_events e ON e.monitor_id=m.id
          LEFT JOIN session_messages s ON s.id=substr(e.receipt,9)
          WHERE m.session_id=? AND m.project_id IS ? AND m.state='fired' AND e.wake=1 AND e.summary=?
          AND (e.receipt IS NULL OR (e.receipt GLOB 'session:*' AND s.state IN ('queued','delivering')))
          LIMIT 1`)
        .get(row.session_id, row.project_id, summary)
    )
      return;
    this.db
      .query(
        "INSERT INTO monitor_events(id,monitor_id,summary,attention,wake,created_at) VALUES (?,?,?,?,?,?)",
      )
      .run(
        ulid(),
        row.id,
        summary,
        Number(attention),
        Number(wake && row.delivery === "queue"),
        this.now(),
      );
  }

  hintChecks(project: string, repo: string, head: string | null, numbers: number[]) {
    const now = this.now();
    // Distinct deliveries for many checks on one push share the same early read.
    this.db
      .query(`UPDATE monitors SET check_evidence=json_patch(coalesce(check_evidence,'{}'),?),
        next_check_at=min(coalesce(next_check_at,expires_at),max(?,coalesce(last_check_at,created_at)+15))
      WHERE project_id=? AND state='active' AND expires_at>?
        AND json_extract(source,'$.wait_for')='checks'
        AND (? IS NULL OR baseline=? OR (baseline IS NULL AND lease IS NOT NULL))
        AND json_extract(source,'$.url') GLOB ?
        AND (? IS NULL OR json_extract(source,'$.url') IN
          (SELECT ? || value FROM json_each(?)))`)
      .run(
        JSON.stringify({ green: null, revisionHint: head === null ? true : undefined }),
        now,
        project,
        now,
        head,
        head,
        `https://github.com/${repo}/pull/*`,
        numbers.length ? 1 : null,
        `https://github.com/${repo}/pull/`,
        JSON.stringify(numbers),
      );
  }

  recoverCheckWait(id: string) {
    this.db
      .transaction(() => {
        const row = this.row(id);
        if (row.state !== "active") return;
        if (row.expires_at <= this.now()) this.stop(id, "timeout", "expired");
        else if (!row.baseline || !/^[a-f0-9]{40}$/i.test(row.baseline) || !row.max_checks)
          this.stop(
            id,
            "daemon",
            "interrupted",
            "PR checks wait interrupted before revision was pinned",
          );
        else
          this.db
            .query(
              "UPDATE monitors SET lease=NULL,lease_until=NULL,next_check_at=coalesce(next_check_at,?) WHERE id=?",
            )
            .run(this.now(), id);
      })
      .immediate();
  }

  claim(limit: number, only: string | null = null) {
    const now = this.now();
    return this.db
      .transaction(() => {
        for (const row of this.db
          .query<Row, [number, number]>(
            "SELECT * FROM monitors WHERE state='active' AND expires_at<=? AND source_id NOT LIKE 'command:%' LIMIT ?",
          )
          .all(now, limit)) {
          this.stop(row.id, "timeout", "expired");
        }
        const due = this.db
          .query<
            Row,
            [number, number, string | null, number, string | null, string | null, number]
          >(
            `SELECT * FROM monitors WHERE state='active' AND expires_at>? AND (coalesce(next_check_at,lease_until)<=? OR id=?) AND (lease_until IS NULL OR lease_until<=?) AND (? IS NULL OR id=?) ORDER BY next_check_at, rowid LIMIT ?`,
          )
          .all(now, now, only, now, only, only, limit);
        return due.flatMap((row) => {
          const monitor = view(row);
          const wait = isCheckWait(monitor.source);
          if (wait && row.checks >= row.max_checks) {
            this.stop(row.id, "budget", "failed", "PR checks request budget exhausted");
            return [];
          }
          const lease = ulid();
          // Charge before I/O. During a wait lease only a newer webhook can schedule another read.
          this.db
            .query(
              "UPDATE monitors SET lease=?,lease_until=?,checks=checks+?,next_check_at=?,check_evidence=json_remove(check_evidence,'$.revisionHint') WHERE id=?",
            )
            .run(lease, now + 90, Number(wait), wait ? null : row.next_check_at, row.id);
          return {
            monitor,
            baseline: row.baseline,
            lease,
            remainingMs: (row.expires_at - now) * 1000,
          };
        });
      })
      .immediate();
  }

  settle(id: string, lease: string, result: Observation | { error: string; accessLost?: boolean }) {
    return this.db
      .transaction(() => {
        const now = this.now(),
          row = this.find(id);
        // A stop, expiry, or newer check invalidates any response in flight.
        if (row?.state !== "active" || row.lease !== lease) return;
        const wait = isCheckWait(view(row).source);
        if (row.expires_at <= now) {
          if (wait) this.stop(id, "timeout", "expired");
          return;
        }
        let observation: Observation | null = "error" in result ? null : result;
        const previous: { green?: string; count?: number; revisionHint?: boolean } = JSON.parse(
          row.check_evidence ?? "{}",
        );
        const count = Math.max(previous.count ?? 0, observation?.observedChecks ?? 0);
        // A check update cannot erase an observed blocker. A PR change can invalidate the revision.
        const refresh =
          wait &&
          row.next_check_at !== null &&
          (previous.revisionHint || !observation?.event?.attention);
        const missing = observation?.greenEvidence && observation.observedChecks !== count;
        const green = refresh || missing ? null : (observation?.greenEvidence ?? null);
        const confirming =
          green && (green !== previous.green || now < (row.last_check_at ?? now) + 15);
        if (observation && (refresh || confirming || missing)) {
          observation = {
            baseline: observation.baseline,
            terminal: false,
            initialStatus: `${missing ? "Waiting for missing checks" : refresh ? "Rechecking PR" : "Confirming successful checks"} @ ${observation.baseline}`,
          };
        }
        const failures = observation ? 0 : row.failures + 1;
        const event = observation?.event;
        if (wait && "error" in result && (!row.baseline || failures >= 3 || result.accessLost)) {
          this.stop(id, "source", "failed", result.error);
          return;
        }
        if (wait && !observation?.terminal && row.checks >= row.max_checks) {
          this.stop(id, "budget", "failed", "PR checks request budget exhausted");
          return;
        }
        const state = observation?.terminal ? "fired" : failures >= 3 ? "failed" : "active";
        const delay = wait
          ? Math.min(Math.max(300, row.interval_secs), row.interval_secs * 2 ** (row.checks - 1))
          : Math.min(86400, row.interval_secs * 2 ** failures);
        const next = state === "active" ? now + (refresh || confirming ? 15 : delay) : null;
        this.db
          .query(`UPDATE monitors SET checks=checks+?,failures=?,state=?,last_check_at=?,next_check_at=?,last_error=?,
        last_event=coalesce(?,last_event),baseline=coalesce(?,baseline),check_evidence=?,lease=NULL,lease_until=NULL WHERE id=?`)
          .run(
            Number(!wait),
            failures,
            state,
            now,
            next,
            "error" in result ? result.error : null,
            event?.summary ?? observation?.initialStatus ?? null,
            observation?.baseline ?? null,
            wait ? JSON.stringify({ count, green }) : null,
            id,
          );
        if (
          row.delivery === "notify" &&
          observation?.clearAttention &&
          tableExists(this.db, "notifications")
        )
          new NotificationStore(this.db).resolveSource("monitor.failed", id);
        if (event) this.emit(row, event.summary, event.attention, true);
        else if (state === "failed")
          this.emit(row, "Monitor stopped after three errors. Check the source.", true, false);
        return observation?.superseded;
      })
      .immediate();
  }

  // Both destinations are SQLite-backed. The queue write and its receipt commit
  // together, so no process can see an enqueued message without the receipt.
  dispatch(
    send: (monitor: Monitor, event: MonitorEvent) => string,
    limit: number,
    eventLimit: number = monitorDefaults.monitor_event_limit,
  ) {
    const touched = new Set<string>();
    // Delivery can fail after the queue accepts a wake (e.g. a backend
    // cannot resume the session). Never retry an uncertain agent turn.
    const receipts = this.db
      .query<{ id: string; monitor_id: string; receipt: string; state: string | null }, [number]>(`
      SELECT e.id,e.monitor_id,e.receipt,m.state FROM monitor_events e
      LEFT JOIN session_messages m ON m.id=substr(e.receipt,9)
      WHERE e.receipt GLOB 'session:*' AND (m.state IS NULL OR m.state NOT IN ('queued','delivering'))
      LIMIT ?`)
      .all(limit);
    for (const { id, monitor_id, receipt, state } of receipts) {
      touched.add(monitor_id);
      if (state === "delivered" || state === "cancelled") {
        this.db
          .query("UPDATE monitor_events SET receipt=? WHERE id=? AND receipt=?")
          .run(`${state}:${receipt.slice(8)}`, id, receipt);
      } else {
        this.db
          .query(
            "UPDATE monitor_events SET receipt=NULL,wake=0,wake_failed=1,attention=1,attempts=0,retry_at=0,summary='Could not confirm session delivery. '||summary WHERE id=? AND receipt=?",
          )
          .run(id, receipt);
      }
    }
    const pending = this.db
      .query<MonitorEvent, [number, number]>(
        "SELECT * FROM monitor_events WHERE receipt IS NULL AND retry_at<=? ORDER BY created_at,rowid LIMIT ?",
      )
      .all(this.now(), limit);
    let sent = 0;
    for (const event of pending) {
      touched.add(event.monitor_id);
      try {
        const handed = this.db
          .transaction(() => {
            const now = this.now();
            const current = this.db
              .query<MonitorEvent, [string, number]>(
                "SELECT * FROM monitor_events WHERE id=? AND receipt IS NULL AND retry_at<=?",
              )
              .get(event.id, now);
            if (!current) return false;
            const monitor = this.get(current.monitor_id);
            // A check can commit just before shutdown. The queue handoff must
            // independently honor the deadline, even before the next expiry sweep.
            const expired =
              current.wake &&
              ((monitor.expires_at <= now &&
                monitor.state !== "expired" &&
                monitor.state !== "fired") ||
                monitor.state === "failed");
            const receipt = expired ? "expired" : send(monitor, current);
            this.db
              .query("UPDATE monitor_events SET receipt=?,handed_off_at=? WHERE id=?")
              .run(receipt, expired ? null : now, current.id);
            return !expired;
          })
          .immediate();
        if (handed) sent++;
      } catch {
        this.retryDelivery(event);
      }
    }
    for (const id of touched) this.trimEvents(id, eventLimit);
    return sent;
  }

  private retryDelivery(event: MonitorEvent) {
    // The failed transaction rolled back both destination and receipt. Retry
    // up to three attempts per destination, falling back to the inbox.
    this.db
      .transaction(() => {
        const attempts = event.attempts + 1;
        const fallback = !!event.wake && attempts === 3;
        const failed = !event.wake && attempts >= 3;
        const retryAt = this.now() + 5 * 2 ** event.attempts;
        const result = this.db
          .query(`UPDATE monitor_events SET attempts=?, retry_at=?,
        wake=CASE WHEN ? THEN 0 ELSE wake END,
        wake_failed=CASE WHEN ? THEN 1 ELSE wake_failed END,
        receipt=?
        WHERE id=? AND receipt IS NULL AND attempts=? AND wake=?`)
          .run(
            fallback ? 0 : attempts,
            retryAt,
            Number(fallback),
            Number(fallback),
            failed ? "failed" : null,
            event.id,
            event.attempts,
            event.wake,
          );
        if (result.changes && failed) {
          this.db
            .query(
              `UPDATE monitors SET last_error='Monitor delivery failed after retries',
                state=CASE WHEN state='active' AND source_id NOT LIKE 'command:%' THEN 'failed' ELSE state END,next_check_at=CASE WHEN source_id LIKE 'command:%' THEN next_check_at ELSE NULL END WHERE id=?`,
            )
            .run(event.monitor_id);
        }
      })
      .immediate();
  }
}
