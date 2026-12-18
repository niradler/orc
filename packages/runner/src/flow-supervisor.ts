import type { ChannelService } from "@orcai/channels";
import { changes } from "@orcai/core/changes";
import { createLogger } from "@orcai/core/logger";
import { getSqlite } from "@orcai/db/client";
import { executeJob } from "./executor.js";
import { abortFactoryWorkers, drainFactory } from "./factory-dispatch.js";
import { triggerTaskCheck } from "./flow-pickup.js";
import {
  cleanupStaleFlowSessions,
  drainPendingNodes,
  recoverOrphanedFlowSessions,
  recoverOrphanedTaskStatuses,
  sweepFlowTimeouts,
} from "./flow-runner.js";

import { reconcileLessonReviews } from "./learning.js";

const logger = createLogger("runner:flows");

// The API runtime owns dispatch, including manual runs and durable waits, even
// when the daemon's automatic task pickup Job has been disabled.
export function startFlowSupervisor(channel?: ChannelService) {
  // Completion versions survive downtime. An unconsumed completion wakes its cron Job
  // without claiming or transitioning the task as pickup would.
  let scanCompletions = true;
  const unsubscribe = changes.subscribe(({ resources }) => {
    if (resources.includes("tasks")) scanCompletions = true;
  });
  function wakeCompletions() {
    if (!scanCompletions) return;
    scanCompletions = false;
    const jobs = getSqlite()
      .query<{ id: string; action: string }, []>(`
      SELECT j.id,j.action FROM jobs j WHERE j.enabled=1 AND j.trigger_type='cron'
      AND json_extract(j.action,'$.learning.on_completion')=1
      AND EXISTS(SELECT 1 FROM learning_reviews a JOIN tasks t ON t.id=a.task_id
        WHERE t.project_id=j.project_id AND t.status='done' AND a.completed_at IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM learning_inputs i WHERE i.project_id=j.project_id AND i.flow_id=json_extract(j.action,'$.flow_id') AND i.version=a.review_id))
      LIMIT 10`)
      .all();
    for (const job of jobs)
      void executeJob({
        jobId: job.id,
        triggerBy: "completion",
        validateJob(current) {
          if (
            !current.enabled ||
            current.action?.type !== "flow" ||
            JSON.stringify(current.action) !== job.action
          )
            throw new Error("Completion job changed");
        },
      }).catch((error) => logger.error("Completion dispatch failed", error));
  }
  let running = false;
  let stopped = false;
  let maintenance = false;
  let recovered = false;
  let checkAfter = 0;
  async function maintainTaskRuns() {
    if (maintenance || stopped || Date.now() < checkAfter) return;
    maintenance = true;
    checkAfter = Date.now() + 5000;
    try {
      reconcileLessonReviews();
      if (!recovered) {
        const count = await recoverOrphanedFlowSessions();
        if (count) logger.info(`Recovered ${count} orphaned flow sessions`);
        recovered = true;
      }
      if (stopped) return;
      await cleanupStaleFlowSessions();
      if (stopped) return;
      const released = recoverOrphanedTaskStatuses();
      if (released) {
        logger.info(`Returned ${released} stale task(s) to todo`);
        triggerTaskCheck();
      }
      await sweepFlowTimeouts();
      if (stopped) return;
      // Legacy command calls wait for the subprocess. Let subsequent sweeps
      // enforce timeouts and service unrelated queued nodes in the meantime.
      void drainPendingNodes().catch((error) =>
        logger.error("Pending task dispatch failed", error),
      );
    } catch (error) {
      logger.error("Task flow maintenance failed", error);
    } finally {
      maintenance = false;
    }
  }
  async function sweep() {
    if (stopped) return;
    void maintainTaskRuns();
    if (running) return;
    running = true;
    try {
      await drainFactory({ channel });
      wakeCompletions();
    } catch (error) {
      logger.error("Flow dispatch failed", error);
    } finally {
      running = false;
    }
  }
  const timer = setInterval(sweep, 500);
  timer.unref();
  void sweep();
  return () => {
    unsubscribe();
    stopped = true;
    clearInterval(timer);
    abortFactoryWorkers();
  };
}
