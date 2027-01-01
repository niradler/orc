import type { ChannelProviderId } from "@orcai/core/channels";
import { type ChannelProvider, readingInfo, type TransportFactory } from "./base.js";
import { github } from "./github.js";
import { slack } from "./slack.js";
import { slackUser } from "./slack-user.js";
import { telegram } from "./telegram.js";

const providers: Record<ChannelProviderId, ChannelProvider> = {
  telegram,
  github,
  slack,
  "slack-user": slackUser,
};

export const channelProviderInfo = Object.values(providers).map((p) => ({
  ...p.info,
  reading: readingInfo(p.reading),
}));

export function channelProvider(id: ChannelProviderId): ChannelProvider {
  return providers[id];
}

export const createChannelTransport: TransportFactory = (connection, credentials, state) =>
  providers[connection.provider].transport(connection, credentials, state);
