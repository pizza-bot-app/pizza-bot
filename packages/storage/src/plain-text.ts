/**
 * Markdown to one line of plain text, for previews. Covers the syntax replies
 * commonly use, not all of CommonMark. Work stays near-linear in message length.
 */

interface Delimiter {
  /** Index of the run in the output pieces. */
  readonly piece: number;
  readonly length: number;
  readonly canClose: boolean;
}

const THEMATIC_BREAK = /^([-*_])(?: ?\1){2,}$/;
const QUOTE_MARKERS = /^(?:> ?)+/;
const LIST_MARKERS = /^(?:(?:[-+*]|\d{1,9}[.)]|>) (?=\S))+/;
const HEADING = /^#{1,6} (?=\S)/;
const FENCE = /^(`{3,}(?=[^`]*$)|~{3,})/;
const LINK_TARGET = /^ ?(?:<[^<>]*>|[^\s<]\S*)?(?: (?:"[^"]*"|'[^']*'|\([^()]*\)))? ?$/;

export function markdownToPlainText(markdown: string): string {
  return splitBlocks(markdown).join(" ").replace(/\s+/g, " ").trim();
}

/** Strips block markers and returns the plain text of each block. */
function splitBlocks(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/).map((line) => line.replace(/\s+/g, " ").trim());
  const blocks: string[] = [];
  let paragraph: string[] = [];
  let fence: { marker: string; quoted: boolean } | undefined;
  let inTable = false;

  // Emphasis and links may span the lines of a paragraph, but not two blocks.
  const endParagraph = () => {
    if (paragraph.length > 0) blocks.push(stripInline(paragraph.join(" ")));
    paragraph = [];
  };

  lines.forEach((line, i) => {
    const unquoted = line.replace(QUOTE_MARKERS, "");
    if (fence) {
      const code = fence.quoted ? unquoted : line;
      if (closesFence(code, fence.marker)) fence = undefined;
      else blocks.push(code);
      return;
    }

    const isBreak = THEMATIC_BREAK.test(unquoted);
    const content = isBreak ? "" : unquoted.replace(LIST_MARKERS, "");
    const marker = FENCE.exec(content)?.[0];
    const isHeading = HEADING.test(content);
    if (!content || marker || isHeading || content !== unquoted) endParagraph();

    if (marker) {
      fence = { marker, quoted: unquoted !== line };
      inTable = false;
      return;
    }

    const startsTable = content.includes("|") && isTableSeparator(lines[i + 1] ?? "");
    inTable = startsTable || (inTable && content.includes("|"));
    if (inTable) {
      endParagraph();
      if (!isTableSeparator(content)) blocks.push(tableCells(content).map(stripInline).join(" "));
    } else if (isHeading) {
      blocks.push(stripInline(content.replace(HEADING, "").replace(/ #+$/, "")));
    } else if (content) {
      paragraph.push(content);
    }
  });
  endParagraph();
  return blocks;
}

function closesFence(line: string, marker: string): boolean {
  return line.length >= marker.length && line === marker[0]!.repeat(line.length);
}

function tableCells(row: string): string[] {
  return row.split(/(?<!\\)\|/).map((cell) => cell.trim()).filter(Boolean);
}

function isTableSeparator(line: string): boolean {
  const row = line.replace(QUOTE_MARKERS, "");
  if (!row.includes("|")) return false;
  const cells = tableCells(row);
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

function stripInline(text: string): string {
  // Bare URLs are tokens so that underscores in them are not read as emphasis.
  const token = /\\[*_`[\]#|>]|https?:\/\/[^\s<>`*[\]\\]*[^\s<>`*[\]\\_]|`+|\*+|_+|!?\[|\]/g;
  const closingParens = matchParens(text);
  const pieces: string[] = [];
  const brackets: number[] = [];
  const openers: Record<string, Delimiter[]> = { "*": [], _: [] };
  const unclosedCode = new Set<number>();
  let end = 0;

  for (let match = token.exec(text); match; match = token.exec(text)) {
    const value = match[0];
    pieces.push(text.slice(end, match.index));
    end = token.lastIndex;

    if (value.startsWith("\\")) {
      pieces.push(value.slice(1));
    } else if (value.startsWith("`")) {
      const isUnclosed = unclosedCode.has(value.length);
      const close = isUnclosed ? -1 : findBacktickRun(text, end, value.length);
      if (close < 0) unclosedCode.add(value.length);
      pieces.push(close < 0 ? value : unpadCode(text.slice(end, close)));
      if (close >= 0) end = close + value.length;
    } else if (value.endsWith("[")) {
      brackets.push(pieces.push(value) - 1);
    } else if (value === "]") {
      const opener = brackets.pop();
      const close = closingParens.get(end);
      const isLink =
        opener !== undefined && close !== undefined && LINK_TARGET.test(text.slice(end + 1, close));
      if (isLink) {
        pieces[opener] = "";
        end = close + 1;
      } else {
        pieces.push(value);
      }
    } else if (value.startsWith("*") || value.startsWith("_")) {
      pieces.push(value);
      pairEmphasis(pieces, openers[value[0]!]!, text[match.index - 1], text[end]);
    } else {
      pieces.push(value);
    }
    token.lastIndex = end;
  }
  pieces.push(text.slice(end));
  return pieces.join("");
}

/** Pairs the delimiter run in the last piece with earlier openers, removing both. */
function pairEmphasis(
  pieces: string[],
  openers: Delimiter[],
  before: string | undefined,
  after: string | undefined,
): void {
  const piece = pieces.length - 1;
  const run = pieces[piece]!;
  const { canOpen, canClose } = flanking(run[0]!, before, after);
  let left = run.length;

  while (canClose && left > 0 && openers.length > 0) {
    const opener = openers.at(-1)!;
    // CommonMark's "multiple of 3" rule, which keeps globs such as **/*.ts intact.
    const isAmbiguous = (canOpen || opener.canClose) && (opener.length + run.length) % 3 === 0;
    if (isAmbiguous && run.length % 3 !== 0) break;
    const used = Math.min(left, pieces[opener.piece]!.length);
    left -= used;
    pieces[opener.piece] = pieces[opener.piece]!.slice(used);
    if (!pieces[opener.piece]) openers.pop();
  }
  pieces[piece] = run.slice(0, left);
  if (canOpen && left > 0) openers.push({ piece, length: run.length, canClose });
}

/** Whether a delimiter run may open or close emphasis, given its neighbors. */
function flanking(
  marker: string,
  before = " ",
  after = " ",
): { canOpen: boolean; canClose: boolean } {
  const isSpace = (char: string) => /\s/.test(char);
  const isPunctuation = (char: string) => /[\p{P}\p{S}]/u.test(char);
  const isWord = (char: string) => /[A-Za-z0-9]/.test(char);
  const left =
    !isSpace(after) && (!isPunctuation(after) || isSpace(before) || isPunctuation(before));
  const right =
    !isSpace(before) && (!isPunctuation(before) || isSpace(after) || isPunctuation(after));
  if (marker === "_") {
    return {
      canOpen: left && (!right || isPunctuation(before)),
      canClose: right && (!left || isPunctuation(after)),
    };
  }
  // Stricter than CommonMark, so that arithmetic such as 2*3*4 keeps its operators.
  return { canOpen: left && !(isWord(before) && isWord(after)), canClose: right };
}

function findBacktickRun(text: string, from: number, length: number): number {
  const runs = /`+/g;
  runs.lastIndex = from;
  for (let match = runs.exec(text); match; match = runs.exec(text)) {
    if (match[0].length === length) return match.index;
  }
  return -1;
}

/** A code span may be padded by one space so that it can start or end with a backtick. */
function unpadCode(code: string): string {
  const isPadded = code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "";
  return isPadded ? code.slice(1, -1) : code;
}

/** Maps each "(" to its ")" up front, so that nested openers cost no rescans. */
function matchParens(text: string): Map<number, number> {
  const pairs = new Map<number, number>();
  const open: number[] = [];
  for (const match of text.matchAll(/\\.|[()]/g)) {
    if (match[0] === "(") open.push(match.index);
    else if (match[0] === ")") {
      const start = open.pop();
      if (start !== undefined) pairs.set(start, match.index);
    }
  }
  return pairs;
}
