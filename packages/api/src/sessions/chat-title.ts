import { oneLine, promptText } from "./common.js";

export function initialChatTitle(prompt: string): string {
  const text = promptText(prompt.slice(0, 2048));
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim().replace(/^(?:#{1,6}|[-*]|\d+[.)])\s+/, ""))
    .find(
      (part) =>
        part && !/^(?:hi|hello|hey|please)[,!. ]*$/i.test(part) && !/^(?:`{3}|~{3})/.test(part),
    );
  const topic = oneLine(line ?? text, 2048)
    .replace(/^(?:(?:hey|hello|hi)[!,]\s*|(?:can|could|would) you\s+|please\s+|help me\s+)+/i, "")
    .split(/[.?!](?:\s|$)/, 1)[0]
    ?.trim();
  if (!topic) return "New session";
  const label = topic.replace(/^[a-z]/, (letter) => letter.toUpperCase());
  const characters = Array.from(label);
  if (characters.length <= 56) return label;
  const short = characters.slice(0, 55).join("");
  const end = short.lastIndexOf(" ");
  return `${end >= 28 ? short.slice(0, end) : short}…`;
}
