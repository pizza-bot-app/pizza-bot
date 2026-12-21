import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

/**
 * Markdown to one line of plain text, for previews. Parses with CommonMark and
 * GFM, the rules the chat view renders with, so a preview shows the words a
 * reader sees.
 */

/** A preview shows ~140 characters, so only the start of a reply is parsed. */
const PARSE_LIMIT = 4_096;

type MdNode = ReturnType<typeof fromMarkdown>["children"][number];

/** Inline nodes flow into the text around them; every other node is a block. */
const INLINE = new Set([
  "text",
  "emphasis",
  "strong",
  "delete",
  "link",
  "linkReference",
  "image",
  "imageReference",
  "inlineCode",
  "footnoteReference",
]);

export function markdownToPlainText(markdown: string): string {
  const tree = fromMarkdown(clip(markdown), {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  const pieces: string[] = [];
  for (const node of tree.children) collect(node, pieces);
  return pieces.join("").replace(/\s+/g, " ").trim();
}

/** Cuts at the limit without leaving half of a surrogate pair. */
function clip(markdown: string): string {
  if (markdown.length <= PARSE_LIMIT) return markdown;
  const end = /[\uD800-\uDBFF]/.test(markdown[PARSE_LIMIT - 1]!) ? PARSE_LIMIT - 1 : PARSE_LIMIT;
  return markdown.slice(0, end);
}

/** Appends the visible text of a node, setting blocks and line breaks apart by a space. */
function collect(node: MdNode, pieces: string[]): void {
  switch (node.type) {
    case "html":
    case "footnoteReference":
      return;
    case "text":
    case "inlineCode":
      pieces.push(node.value);
      return;
    case "image":
    case "imageReference":
      pieces.push(node.alt ?? "");
      return;
    case "break":
      pieces.push(" ");
      return;
  }
  const isBlock = !INLINE.has(node.type);
  if (isBlock) pieces.push(" ");
  if ("value" in node) pieces.push(node.value);
  if ("children" in node) for (const child of node.children) collect(child, pieces);
  if (isBlock) pieces.push(" ");
}
