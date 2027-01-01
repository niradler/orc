type Node = Record<string, unknown>;

const nodes = (value: unknown): Node[] =>
  (Array.isArray(value) ? value : []).filter((node) => node && typeof node === "object");
const str = (value: unknown) => (typeof value === "string" ? value : "");
const link = (url: string, label: string) => (url ? `<${url}${label ? `|${label}` : ""}>` : label);

function inlineText(node: Node): string {
  if (node.type === "link") return link(str(node.url), str(node.text));
  if (node.type === "user") return `<@${str(node.user_id)}>`;
  if (node.type === "usergroup") return `<!subteam^${str(node.usergroup_id)}>`;
  if (node.type === "channel") return `<#${str(node.channel_id)}>`;
  if (node.type === "broadcast") return `<!${str(node.range)}>`;
  if (node.type === "emoji") return `:${str(node.name)}:`;
  return str(node.text) || str(node.fallback);
}

function blockText(node: Node): string[] {
  if (node.type === "actions" || node.type === "button") return [];
  if (["rich_text_section", "rich_text_quote", "rich_text_preformatted"].includes(str(node.type)))
    return [nodes(node.elements).map(inlineText).join("")];
  if (node.type === "rich_text_list") {
    const first = Number(node.offset ?? 0) + 1;
    return nodes(node.elements).map((item, index) => {
      const text = blockText(item).join("\n");
      return node.style === "ordered" ? `${first + index}. ${text}` : text;
    });
  }
  const own = [node.title, node.text, node.description, node.alt_text].flatMap((value) =>
    value && typeof value === "object" ? blockText(value as Node) : str(value),
  );
  const rows = (Array.isArray(node.rows) ? node.rows : []).map((row) =>
    nodes(row)
      .map((cell) => blockText(cell).join(" "))
      .join(" | "),
  );
  return [...own, ...[...nodes(node.fields), ...nodes(node.elements)].flatMap(blockText), ...rows];
}

function attachmentText(attachment: Node): string[] {
  const title = str(attachment.title);
  const parts = [
    str(attachment.pretext),
    str(attachment.author_name),
    title && link(str(attachment.title_link), title),
    str(attachment.text),
    ...nodes(attachment.fields).map((field) =>
      [str(field.title), str(field.value)].filter(Boolean).join(": "),
    ),
    ...nodes(attachment.blocks).flatMap(blockText),
  ].filter((part) => part.trim());
  return parts.length ? parts : [str(attachment.fallback)];
}

/** Slack repeats text as markup in one place and as rich text in another, so lines match by words. */
const words = (line: string) =>
  line
    .replace(/<[^<>|]*\|([^<>]*)>/g, "$1")
    .replace(/&(?:lt|gt|amp);/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "") || line.trim();

export function slackMessageText(message: {
  text?: unknown;
  blocks?: unknown;
  attachments?: unknown;
}): string {
  const text = str(message.text);
  const seen = new Set(text.split("\n").map(words));
  const added = [
    ...nodes(message.blocks).flatMap(blockText),
    ...nodes(message.attachments).flatMap(attachmentText),
  ]
    .flatMap((part) => part.split("\n"))
    .filter((line) => {
      const key = words(line);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return [text, ...added].filter(Boolean).join("\n");
}
