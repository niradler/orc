import type { ChannelService } from "@orc/channels";
import { createLogger } from "@orc/core/logger";
import { abortFactoryWorkers, drainFactory } from "./factory-dispatch.js";
import {
  cleanupStaleFlowSessions,
  drainPendingNodes,
  recoverOrphanedFlowSessions,
  sweepFlowTimeouts,
} from "./flow-runner.js";

const logger = createLogger("runner:flows");

// The API runtime owns dispatch, including manual runs and durable waits, even
// when the daemon's automatic task pickup Job has been disabled.
export function startFlowSupervisor(channel?: ChannelService) {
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
      if (!recovered) {
        const count = await recoverOrphanedFlowSessions();
        if (count) logger.info(`Recovered ${count} orphaned flow sessions`);
        recovered = true;
      }
      if (stopped) return;
      await cleanupStaleFlowSessions();
      if (stopped) return;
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
    stopped = true;
    clearInterval(timer);
    abortFactoryWorkers();
  };
}
