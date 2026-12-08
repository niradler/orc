import { expect, test } from "bun:test";
import { PortProxySettingsSchema } from "../port-proxy.js";

test("should retain the exact hostname placeholder through canonical settings round trips", () => {
  for (const [input, expected] of [
    ["https://orcmarker-preview-{id}.example", "https://orcmarker-preview-{id}.example"],
    ["https://test-{id}.orcmarker.example", "https://test-{id}.orcmarker.example"],
    ["HTTPS://P-{id}.EXAMPLE:443/", "https://p-{id}.example"],
    ["http://p-{id}.localhost:7701/", "http://p-{id}.localhost:7701"],
  ]) {
    const saved = PortProxySettingsSchema.parse({ hostname_template: input });
    expect(saved.hostname_template).toBe(expected);
    expect(PortProxySettingsSchema.parse(saved)).toEqual(saved);
  }
});

test("should reject placeholders outside the hostname and malformed DNS names", () => {
  for (const hostname_template of [
    "https://test.example/{id}/..",
    "https://test.example/?value={id}",
    "https://test.example/#{id}",
    "https://{id}@test.example",
    "https://test.example:{id}",
    "https://p-{id}.{id}.example",
    "https://test.example",
    "https://p-{id}..example",
    "https://-p-{id}.example",
    "http://p-{id}.example",
  ])
    expect(PortProxySettingsSchema.safeParse({ hostname_template }).success).toBe(false);
});
