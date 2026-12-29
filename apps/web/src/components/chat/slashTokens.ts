export interface ActiveSlashToken {
  /** Index of the `/` character inside `text`. */
  start: number;
  /** Exclusive end index (matches caret position). */
  end: number;
  /** Lowercased search query after `/`. */
  query: string;
}

const SLASH_TOKEN_BEFORE_CARET_RE = /(?:^|\s)(\/([^\s/]*))$/;

/**
 * Find an active `/query` token immediately before `caret` when `/` is at the
 * start of input or preceded by whitespace. Tokens glued to prior text
 * (`你好啊/compact`) or containing multiple slashes (`https://a/b`, `/workspaces/foo`)
 * intentionally return `null`.
 */
export function findActiveSlashToken(
  text: string,
  caret: number = text.length,
): ActiveSlashToken | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const match = SLASH_TOKEN_BEFORE_CARET_RE.exec(before);
  if (!match) return null;
  const fullToken = match[1]!;
  const query = match[2] ?? "";
  return {
    start: safeCaret - fullToken.length,
    end: safeCaret,
    query: query.toLowerCase(),
  };
}

/**
 * Remove `[token.start, token.end)` from `text`, collapsing a duplicate space
 * left behind around the removed token, and return the next text + caret.
 */
export function removeSlashToken(
  text: string,
  token: ActiveSlashToken,
): { text: string; caret: number } {
  const left = text.slice(0, token.start);
  const right = text.slice(token.end);
  if (left.endsWith(" ") && right.startsWith(" ")) {
    const nextLeft = left.slice(0, -1);
    return { text: `${nextLeft}${right}`, caret: nextLeft.length };
  }
  if (left.length === 0 && right.startsWith(" ")) {
    return { text: right.slice(1), caret: 0 };
  }
  return { text: `${left}${right}`, caret: left.length };
}

/**
 * Unpack a chip back into editable text (minus its trailing character so
 * Backspace feels like breaking the chip open: `/compact` -> `/compac`).
 */
export function unpackChipToText(
  command: string,
  existingText: string,
): { text: string; caret: number } {
  const broken = command.length > 1 ? command.slice(0, -1) : command;
  const sep = existingText && !/^\s/.test(existingText) ? " " : "";
  return {
    text: `${broken}${sep}${existingText}`,
    caret: broken.length,
  };
}

/** Combine attached skill chips + free text into the message sent to the model. */
export function composeMessageWithSkills(
  skillCommands: readonly string[],
  text: string,
): string {
  const trimmed = text.trim();
  const prefix = skillCommands.join(" ").trim();
  if (!prefix) return trimmed;
  if (!trimmed) return prefix;
  return `${prefix} ${trimmed}`;
}
