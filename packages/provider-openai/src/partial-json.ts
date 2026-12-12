/**
 * Parses JSON that is still being written: `{"items":[{"id":"pay` reads as
 * `{ items: [{ id: "pay" }] }`. The page draws from this while a call streams, and decides by
 * itself when an id is whole (a later key or item exists), so a half-written string is fine here.
 *
 * Only ever for drawing. A call runs from its complete arguments, parsed strictly: running a
 * repaired prefix could commit half a change.
 */
export const parsePartialJson = (text: string): unknown => {
  const s = text.trim();
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    // still being written: close it, backing off to earlier safe points until it parses
  }
  for (const cut of cutPoints(s)) {
    const prefix = s.slice(0, cut).replace(/[\s,:]+$/, "");
    const closed = close(prefix);
    if (closed === undefined) continue;
    try {
      return JSON.parse(closed);
    } catch {
      // a dangling key, a half literal: back off further
    }
  }
  throw new SyntaxError("not parseable yet");
};

/** Where the text may be cut: its end, then before each comma and after each opening bracket, latest first, outside strings. */
const cutPoints = (s: string): number[] => {
  const points: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === ",") points.push(i);
    else if (c === "{" || c === "[") points.push(i + 1);
  }
  points.push(s.length);
  return points.reverse().slice(0, 12);
};

/** The prefix with its open string and containers closed, or undefined when it cannot be. */
const close = (prefix: string): string | undefined => {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const c of prefix) {
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") stack.push("}");
    else if (c === "[") stack.push("]");
    else if (c === "}" || c === "]") {
      if (stack.pop() !== c) return undefined;
    }
  }
  let out = prefix;
  if (inString) {
    // a half escape cannot be closed: drop it
    if (escaped) out = out.slice(0, -1);
    out = out.replace(/\\u[0-9a-fA-F]{0,3}$/, "") + '"';
  }
  return out + stack.reverse().join("");
};
