import type { Database } from "bun:sqlite";

// The task-bound ledger has a non-null task foreign key. Independent runs
// retain their own history even when a linked task is later archived.
export function installFactory(db: Database) {
  db.exec(`
 CREATE TABLE IF NOT EXISTS flow_usage (
 run_id TEXT PRIMARY KEY REFERENCES flow_runs(id) ON DELETE CASCADE,
 tokens INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS factory_flows (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL, definition TEXT NOT NULL, name TEXT NOT NULL, updated_at INTEGER NOT NULL,
 UNIQUE(project_id,name));
 CREATE TABLE IF NOT EXISTS factory_drafts (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 flow_id TEXT NOT NULL, revision INTEGER NOT NULL, definition TEXT NOT NULL,
 changes TEXT NOT NULL, saved INTEGER, created_at INTEGER NOT NULL, fingerprint TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS factory_runs (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 flow_id TEXT NOT NULL REFERENCES factory_flows(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
 definition TEXT NOT NULL, frozen TEXT NOT NULL, state TEXT NOT NULL, status TEXT NOT NULL,
 reason TEXT, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
 root_id TEXT NOT NULL, parent_id TEXT REFERENCES factory_runs(id) ON DELETE CASCADE,
 origin TEXT NOT NULL, correlation TEXT NOT NULL, cwd TEXT NOT NULL, host TEXT,
 started_at INTEGER NOT NULL, paused_at INTEGER, ended_at INTEGER, tokens INTEGER NOT NULL DEFAULT 0,
 UNIQUE(flow_id,origin));
 CREATE INDEX IF NOT EXISTS factory_active ON factory_runs(status,started_at);
 CREATE INDEX IF NOT EXISTS factory_family ON factory_runs(root_id,status);
 CREATE INDEX IF NOT EXISTS factory_correlation ON factory_runs(flow_id,correlation,status);
 CREATE TABLE IF NOT EXISTS factory_steps (
 id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES factory_runs(id) ON DELETE CASCADE,
 task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
 node_id TEXT NOT NULL, kind TEXT NOT NULL, attempt INTEGER NOT NULL, status TEXT NOT NULL,
 reason TEXT, session_id TEXT, outcome TEXT, summary TEXT, evidence TEXT NOT NULL DEFAULT '[]',
 tokens INTEGER NOT NULL DEFAULT 0, started_at INTEGER, ended_at INTEGER,
 due INTEGER, owner INTEGER, lease TEXT, child_id TEXT, receipt TEXT,
 UNIQUE(run_id,node_id,attempt));
 CREATE INDEX IF NOT EXISTS factory_queue ON factory_steps(status,due);
 CREATE TABLE IF NOT EXISTS factory_agent_turns (
 session_id TEXT PRIMARY KEY REFERENCES gateway_sessions(id) ON DELETE CASCADE,
 step_id TEXT NOT NULL REFERENCES factory_steps(id) ON DELETE CASCADE,
 phase TEXT NOT NULL, assistant INTEGER NOT NULL, activity_at INTEGER NOT NULL,
 report TEXT, diagnostic TEXT);
 CREATE TABLE IF NOT EXISTS factory_usage (
 session_id TEXT PRIMARY KEY REFERENCES factory_agent_turns(session_id) ON DELETE CASCADE,
 tokens INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS factory_agent_visits ON factory_agent_turns(step_id);
 CREATE UNIQUE INDEX IF NOT EXISTS factory_agent_verdict ON factory_agent_turns(step_id) WHERE report IS NOT NULL;
 CREATE TABLE IF NOT EXISTS factory_links (
 run_id TEXT NOT NULL REFERENCES factory_runs(id) ON DELETE CASCADE,
 task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 PRIMARY KEY(run_id,task_id));
 CREATE INDEX IF NOT EXISTS factory_task ON factory_links(task_id,run_id);
 CREATE TABLE IF NOT EXISTS factory_events (
 id TEXT PRIMARY KEY, flow_id TEXT NOT NULL REFERENCES factory_flows(id) ON DELETE CASCADE,
 event TEXT NOT NULL, correlation TEXT NOT NULL, delivery TEXT NOT NULL, payload TEXT NOT NULL,
 received INTEGER NOT NULL, run_id TEXT REFERENCES factory_runs(id), consumed TEXT, UNIQUE(flow_id,delivery));
 CREATE INDEX IF NOT EXISTS factory_incoming ON factory_events(flow_id,event,correlation,received) WHERE consumed IS NULL;
 `);
}
