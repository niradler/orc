import { randomUUID } from "node:crypto";
import {
  NotificationFilterSchema,
  notificationMatches,
  notificationSummary,
} from "@orcai/core/notifications";
import {
  NotificationDeliveryStore,
  notificationDestination,
} from "@orcai/db/notification-deliveries";
import { notificationProjectLabel } from "@orcai/db/notification-producers";
import { hasHumanRequestSnooze } from "@orcai/db/notifications";
import { providerFailureMessage } from "./providers/base.js";
import type { ChannelService } from "./service.js";

const active = new WeakSet<ChannelService>();

export async function forwardChannelNotifications(
  service: ChannelService,
  store = new NotificationDeliveryStore(service.store.db),
  stopping: () => boolean = () => false,
): Promise<void> {
  if (active.has(service)) return;
  active.add(service);
  try {
    store.enqueue(service.connections());
    if (!store.policy().enabled) return;
    const owner = randomUUID();
    for (let count = 0; count < 20; count++) {
      if (stopping()) break;
      const claim = store.claim(owner);
      if (!claim) break;
      const event = store.event(claim.notification_id);
      const policy = store.policy();
      const connection = service.connections().find((value) => value.id === claim.connection_id);
      const target = connection?.targets.find((value) => value.id === claim.target_id);
      if (
        !event ||
        !policy.enabled ||
        !connection?.enabled ||
        !target?.outbound ||
        !notificationMatches(
          event,
          target.notifications ?? NotificationFilterSchema.parse({}),
          target.project_ids,
        ) ||
        claim.destination !== notificationDestination(connection, target) ||
        event.created_at < store.startsAt(connection.id, target.id)
      ) {
        store.finish(claim, "skipped", "Expired, paused, filtered or destination changed");
        continue;
      }
      // Producers retain their explicit provider selection; delivery grants no response authority.
      if (event.type === "human.request") {
        const snoozeAware = hasHumanRequestSnooze(service.store.db);
        const request = service.store.db
          .query<{ payload: string; status?: string; snooze_until?: number | null }, [string]>(
            snoozeAware
              ? "SELECT payload,status,snooze_until FROM human_requests WHERE id=?"
              : "SELECT payload FROM human_requests WHERE id=?",
          )
          .get(event.source_id);
        if (
          snoozeAware &&
          request?.status === "pending" &&
          request.snooze_until !== null &&
          request.snooze_until !== undefined &&
          request.snooze_until > store.now()
        ) {
          store.finish(claim, "skipped", "Request is snoozed");
          continue;
        }
        const payload = request ? JSON.parse(request.payload) : {};
        if (!Array.isArray(payload.notify) || !payload.notify.includes(connection.provider)) {
          store.finish(claim, "skipped", "Producer did not select this provider");
          continue;
        }
        const source = payload.origin?.channel;
        if (
          target.attention &&
          source?.connection === connection.id &&
          source.target === target.id &&
          source.chat_id === target.chat_id &&
          target.user_ids.includes(source.sender_id) &&
          (!target.thread_id || target.thread_id === source.thread_id)
        ) {
          store.finish(claim, "skipped", "Posted in the originating conversation");
          continue;
        }
      }
      const path =
        event.type === "human.request"
          ? `/activity?notifications=open&request=${encodeURIComponent(event.source_id)}`
          : event.type.startsWith("job.") ||
              event.type.startsWith("agent.") ||
              event.type.startsWith("monitor.")
            ? event.path
            : "/activity?notifications=open";
      const link = new URL(path, policy.base_url);
      if (link.origin !== new URL(policy.base_url).origin) {
        store.finish(claim, "failed", "Unsafe source link");
        continue;
      }
      try {
        const receipt = await service.send({
          connection: connection.id,
          target: target.id,
          project_id: event.project_id,
          idempotency_key: claim.idempotency_key,
          message: {
            text: notificationSummary(
              event,
              notificationProjectLabel(service.store.db, event.project_id),
            ),
            format: "plain",
            links: [{ label: "Open in ORC", url: link.href }],
          },
        });
        if (receipt.status === "accepted") store.finish(claim, "delivered", null, receipt.id);
        else if (
          receipt.status === "failed" &&
          receipt.error === providerFailureMessage(connection.provider, "rate_limited") &&
          claim.attempts < 4
        )
          store.finish(claim, "pending", "Rate limited; retry scheduled", receipt.id);
        else
          store.finish(
            claim,
            receipt.status === "failed" ? "failed" : "unknown",
            receipt.status === "failed"
              ? "Provider rejected delivery"
              : "Delivery uncertain; inspect provider before retrying",
            receipt.id,
          );
      } catch {
        store.finish(claim, "failed", "Destination unavailable; check channel settings");
      }
    }
  } finally {
    active.delete(service);
  }
}
