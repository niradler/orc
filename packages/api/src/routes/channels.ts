import { createRoute, z } from "@hono/zod-openapi";
import { type ChannelService, getChannelService } from "@orcai/channels";
import { channelProvider, channelProviderInfo } from "@orcai/channels/providers";
import { localSlackSession } from "@orcai/channels/providers/slack-user";
import { routeMessage } from "@orcai/channels/routing";
import {
  ChannelHistorySchema,
  ChannelReadingInfoSchema,
  ChannelReadSchema,
  ChannelReceiptSchema,
  ChannelRetryViewSchema,
  ChannelSaveSchema,
  ChannelSendSchema,
  ChannelUpdateSchema,
  ChannelViewSchema,
  targetAccepts,
} from "@orcai/core/channels";
import { ValidationError } from "@orcai/core/errors";
import {
  NotificationDeliverySchema,
  NotificationFilterSchema,
  NotificationForwardingPolicySchema,
  NotificationTypeSchema,
  notificationMatches,
  notificationSummary,
} from "@orcai/core/notifications";
import { NotificationDeliveryStore } from "@orcai/db/notification-deliveries";
import { notificationProjectLabel } from "@orcai/db/notification-producers";
import { bodyLimit } from "hono/body-limit";
import { createRouter } from "../lib/router.js";

export function createChannelsRouter(service: () => ChannelService = getChannelService) {
  const app = createRouter();
  const id = z.object({ id: z.string().min(1).max(100) });
  const project = z.object({ project_id: z.string().min(1).max(100).optional() });
  const json = <T extends z.ZodType>(schema: T, description = "Channel result") => ({
    description,
    content: { "application/json": { schema } },
  });
  const pairing = z.object({
    id: z.string(),
    connection: z.string(),
    expires_at: z.number(),
    candidate: z.object({ chat_id: z.string(), user_id: z.string(), name: z.string() }).nullable(),
    confirmed: z.boolean(),
  });

  const forwarding = () => new NotificationDeliveryStore(service().store.db);
  app.use("/channels/notification-policy", bodyLimit({ maxSize: 4096 }));
  app.use("/channels/notification-preview", bodyLimit({ maxSize: 16384 }));
  app.openapi(
    createRoute({
      method: "get",
      path: "/channels/notification-policy",
      tags: ["Channels"],
      summary: "Read automatic notification forwarding policy",
      responses: { 200: json(NotificationForwardingPolicySchema) },
    }),
    (c) => c.json(forwarding().policy(), 200),
  );
  app.openapi(
    createRoute({
      method: "put",
      path: "/channels/notification-policy",
      tags: ["Channels"],
      summary: "Enable or pause notification forwarding without disconnecting channels",
      request: {
        body: { content: { "application/json": { schema: NotificationForwardingPolicySchema } } },
      },
      responses: { 200: json(NotificationForwardingPolicySchema) },
    }),
    (c) => {
      const store = forwarding();
      store.syncDestinations(service().connections());
      return c.json(store.savePolicy(c.req.valid("json")), 200);
    },
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/channels/notification-deliveries",
      tags: ["Channels"],
      summary: "Inspect recent forwarding status and safe delivery errors",
      request: { query: z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) }) },
      responses: { 200: json(z.array(NotificationDeliverySchema)) },
    }),
    (c) => c.json(forwarding().list(c.req.valid("query").limit), 200),
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/channels/notification-preview",
      tags: ["Channels"],
      summary: "Preview draft notification filters without sending a message",
      request: {
        body: {
          content: {
            "application/json": {
              schema: z
                .object({
                  filter: NotificationFilterSchema,
                  project_ids: z.array(z.string().min(1).max(100)).max(100).default([]),
                  event: z
                    .object({
                      type: NotificationTypeSchema,
                      level: z.enum(["needs-you", "done"]),
                      project_id: z.string().min(1).max(100).nullable().default(null),
                    })
                    .strict(),
                })
                .strict(),
            },
          },
        },
      },
      responses: { 200: json(z.object({ matches: z.boolean(), summary: z.string() })) },
    }),
    (c) => {
      const input = c.req.valid("json");
      return c.json(
        {
          matches: notificationMatches(input.event, input.filter, input.project_ids),
          summary: notificationSummary(
            input.event,
            notificationProjectLabel(forwarding().db, input.event.project_id),
          ),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/channels/providers",
      tags: ["Channels"],
      responses: {
        200: json(
          z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              credentials: z.array(
                z.object({
                  key: z.string(),
                  label: z.string(),
                  env: z.string(),
                  env_set: z.boolean(),
                }),
              ),
              documentation: z.string(),
              capabilities: z.record(z.string(), z.boolean()),
              reading: ChannelReadingInfoSchema,
              setup: z.array(z.string()),
            }),
          ),
        ),
      },
    }),
    (c) =>
      c.json(
        channelProviderInfo.map((provider) => ({
          ...provider,
          credentials: provider.credentials.map((field) => ({
            ...field,
            env_set: !!process.env[field.env],
          })),
        })),
      ),
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/channels/slack-manifest",
      tags: ["Channels"],
      responses: { 200: json(z.record(z.string(), z.unknown())) },
    }),
    (c) => c.json(channelProvider("slack").manifest ?? {}),
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/channels/slack-user/session",
      tags: ["Channels"],
      summary:
        "Read the Slack user session from the local desktop app (macOS/Windows) to fill credentials",
      responses: { 200: json(z.object({ token: z.string(), cookie: z.string() })) },
    }),
    (c) => c.json(localSlackSession()),
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/channels",
      tags: ["Channels"],
      request: { query: project },
      responses: { 200: json(z.array(ChannelViewSchema)) },
    }),
    (c) => c.json(service().list(c.req.valid("query").project_id)),
  );
  app.openapi(
    createRoute({
      method: "put",
      path: "/channels/{id}",
      tags: ["Channels"],
      request: {
        params: id,
        body: { content: { "application/json": { schema: ChannelSaveSchema } } },
      },
      responses: { 200: json(ChannelViewSchema) },
    }),
    async (c) => {
      const input = c.req.valid("json");
      if (input.id !== c.req.valid("param").id)
        throw new ValidationError("Connection ID must match the URL");
      return c.json(await service().save(input));
    },
  );
  app.openapi(
    createRoute({
      method: "delete",
      path: "/channels/{id}",
      tags: ["Channels"],
      summary: "Remove a channel connection, its routes and stored credentials",
      request: { params: id },
      responses: { 204: { description: "Connection removed" } },
    }),
    async (c) => {
      await service().remove(c.req.valid("param").id);
      return c.body(null, 204);
    },
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/channels/{id}/targets",
      tags: ["Channels"],
      request: { params: id, query: project },
      responses: { 200: json(z.array(ChannelViewSchema.shape.targets.element)) },
    }),
    (c) => {
      service().connection(c.req.valid("param").id);
      return c.json(
        getChannelService()
          .list(c.req.valid("query").project_id)
          .find((v) => v.id === c.req.valid("param").id)?.targets ?? [],
      );
    },
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/channels/{id}/read",
      tags: ["Channels"],
      summary: "Read or search messages in the conversations this connection lets agents read",
      request: {
        params: id,
        body: { content: { "application/json": { schema: ChannelReadSchema } } },
      },
      responses: { 200: json(ChannelHistorySchema) },
    }),
    async (c) => c.json(await service().read(c.req.valid("param").id, c.req.valid("json"))),
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/channels/{id}/verify",
      tags: ["Channels"],
      request: { params: id },
      responses: { 200: json(z.object({ id: z.string(), name: z.string() })) },
    }),
    async (c) => c.json(await service().verify(c.req.valid("param").id)),
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/channels/{id}/pairings",
      tags: ["Channels"],
      request: { params: id },
      responses: {
        200: json(
          z.object({
            id: z.string(),
            url: z.string(),
            message: z.string(),
            expires_at: z.number(),
          }),
        ),
      },
    }),
    async (c) => c.json(await service().beginPairing(c.req.valid("param").id)),
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/channels/pairings/{id}",
      tags: ["Channels"],
      request: { params: id },
      responses: { 200: json(pairing) },
    }),
    (c) => c.json(service().store.pairing(c.req.valid("param").id)),
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/channels/pairings/{id}/confirm",
      tags: ["Channels"],
      request: { params: id },
      responses: { 200: json(ChannelViewSchema.shape.targets.element) },
    }),
    async (c) => c.json(await service().confirmPairing(c.req.valid("param").id)),
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/channels/messages",
      tags: ["Channels"],
      request: { body: { content: { "application/json": { schema: ChannelSendSchema } } } },
      responses: { 200: json(ChannelReceiptSchema.extend({ warnings: z.array(z.string()) })) },
    }),
    async (c) => c.json(await service().send(c.req.valid("json"))),
  );
  app.openapi(
    createRoute({
      method: "get",
      path: "/channels/messages/{id}",
      tags: ["Channels"],
      request: { params: id, query: project },
      responses: { 200: json(ChannelReceiptSchema) },
    }),
    (c) => c.json(service().get(c.req.valid("param").id, c.req.valid("query").project_id)),
  );
  app.openapi(
    createRoute({
      method: "patch",
      path: "/channels/messages/{id}",
      tags: ["Channels"],
      request: {
        params: id,
        body: { content: { "application/json": { schema: ChannelUpdateSchema } } },
      },
      responses: { 200: json(ChannelReceiptSchema) },
    }),
    async (c) => c.json(await service().edit(c.req.valid("param").id, c.req.valid("json"))),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/channels/{id}/retries",
      tags: ["Channels"],
      summary: "List GitHub comments whose agent failed to start",
      request: { params: id },
      responses: { 200: json(z.array(ChannelRetryViewSchema)) },
    }),
    (c) => c.json(service().githubRetries(c.req.valid("param").id), 200),
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/channels/{id}/retries/{retryId}",
      tags: ["Channels"],
      summary: "Queue a new attempt for an authorised GitHub comment",
      request: { params: id.extend({ retryId: z.string().min(1).max(100) }) },
      responses: { 202: json(z.object({ queued: z.literal(true) })) },
    }),
    (c) => {
      const { id, retryId } = c.req.valid("param");
      service().retryGitHubComment(id, retryId);
      return c.json({ queued: true as const }, 202);
    },
  );

  const probe = z
    .object({
      sender: z.string().max(100),
      chat: z.string().max(200),
      thread: z.string().max(200).optional(),
      text: z.string().max(100000),
      is_direct: z.boolean(),
      is_mention: z.boolean(),
      is_followup: z.boolean().default(false),
      kind: z.enum(["message", "action"]).default("message"),
    })
    .strict();
  app.openapi(
    createRoute({
      method: "post",
      path: "/channels/{id}/route-test",
      tags: ["Channels"],
      summary: "Preview first matching rule without invoking an agent",
      request: { params: id, body: { content: { "application/json": { schema: probe } } } },
      responses: {
        200: json(
          z.object({
            authorized: z.boolean(),
            route_id: z.string().nullable(),
            action: z.unknown().nullable(),
            blocked_by: z.enum(["destination", "sender", "project"]).nullable(),
          }),
        ),
      },
    }),
    (c) => {
      const connection = service().connection(c.req.valid("param").id);
      const input = c.req.valid("json");
      const destinations = connection.targets.filter(
        (target) =>
          target.inbound &&
          (target.chat_id === "*" || target.chat_id === input.chat) &&
          (!target.thread_id || target.thread_id === input.thread),
      );
      const target = destinations.find((t) =>
        targetAccepts(t, input.chat, input.thread, input.sender),
      );
      const route = target
        ? routeMessage(connection.routes, {
            ...input,
            connection: connection.id,
            message_id: "preview",
          })
        : undefined;
      const projectId = route && service().routeProject(route);
      const allowed =
        !projectId || !target?.project_ids.length || target.project_ids.includes(projectId);
      const blockedBy: "destination" | "sender" | "project" | null = !destinations.length
        ? "destination"
        : !target
          ? "sender"
          : !allowed
            ? "project"
            : null;
      return c.json({
        authorized: !!target,
        route_id: allowed ? (route?.id ?? null) : null,
        action: allowed ? (route?.action ?? null) : null,
        blocked_by: blockedBy,
      });
    },
  );

  return app;
}
export const channelsRouter = createChannelsRouter();
