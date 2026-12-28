import type { Database } from "bun:sqlite";

export function installFactoryEffects(db: Database): void {
  // A step owns one attempt at an external effect. Keep its outcome independently
  // of job history and channel receipt retention.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS factory_task_trigger ON jobs(project_id) WHERE trigger_type='task';
    CREATE TABLE IF NOT EXISTS factory_pickup_settings (
      job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      managed TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS factory_effects (
    step_id TEXT PRIMARY KEY REFERENCES factory_steps(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    job_run_id TEXT UNIQUE,
    connection TEXT,
    target TEXT,
    result TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  )`);
}
