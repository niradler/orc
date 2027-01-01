import { getSqlite } from "@orcai/db/client";

/** Ends each running delivery whose jobs have finished their last attempt, including after a restart. */
export function settleWebhookDeliveries(): void {
  const sqlite = getSqlite();
  const deliveries = sqlite
    .query<{ id: string }, []>("SELECT id FROM webhook_deliveries WHERE status='running'")
    .all();
  for (const { id } of deliveries) {
    const runs = sqlite
      .query<{ status: string; error_msg: string | null }, [string]>(
        `SELECT r.status,r.error_msg FROM webhook_delivery_runs d JOIN jobs j ON j.id=d.job_id
         JOIN job_runs r ON r.id=(SELECT id FROM job_runs WHERE id=d.job_run_id OR retry_of=d.job_run_id
           ORDER BY retry_num DESC LIMIT 1)
         WHERE d.delivery_id=? AND coalesce(json_extract(j.action,'$.type'),'')<>'flow'`,
      )
      .all(id);
    if (runs.some((run) => run.status === "pending" || run.status === "running")) continue;
    const succeeded = runs.length > 0 && runs.every((run) => run.status === "success");
    const error = runs
      .map((run) => run.error_msg)
      .filter(Boolean)
      .join("; ")
      .slice(0, 2000);
    sqlite
      .query(
        "UPDATE webhook_deliveries SET status=?,error=?,updated_at=unixepoch() WHERE id=? AND status='running'",
      )
      .run(
        succeeded ? "success" : "failed",
        succeeded ? null : error || "One or more jobs failed",
        id,
      );
  }
}
