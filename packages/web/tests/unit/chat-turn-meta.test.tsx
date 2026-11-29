import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatTurnMeta } from "../../src/components/ChatTurnMeta";

const quota =
  "API Error: Request rejected (429) · Your token-plan 1-month quota has been exhausted. The quota will reset at 12-10 16:00:00 UTC.";

test("should show the saved reason beside a failed turn", () => {
  const html = renderToStaticMarkup(
    <ChatTurnMeta turn={{ startedAt: 0, finishedAt: 5000, outcome: "failed", error: quota }} />,
  );
  expect(html).toContain('data-testid="chat-turn-stop"');
  expect(html).toContain(">Failed<");
  expect(html).toContain('data-testid="chat-turn-error"');
  expect(html).toContain("quota has been exhausted");
});

test("should show no reason for a stopped turn or a failed turn without one", () => {
  for (const turn of [
    { startedAt: 0, finishedAt: 5000, outcome: "stopped", error: quota },
    { startedAt: 0, finishedAt: 5000, outcome: "failed" },
  ])
    expect(renderToStaticMarkup(<ChatTurnMeta turn={turn} />)).not.toContain("chat-turn-error");
});
