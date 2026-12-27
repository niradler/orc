import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatActivityList } from "../../src/components/ChatActivityList";

test("an empty failed turn does not render an empty activity fold", () => {
  const html = renderToStaticMarkup(
    <ChatActivityList
      value={undefined}
      turn={{ startedAt: 0, finishedAt: 5000, outcome: "failed", error: "Quota exhausted" }}
    />,
  );
  expect(html).toBe("");
});
