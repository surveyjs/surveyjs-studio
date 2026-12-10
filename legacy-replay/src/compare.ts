// The replay's comparison rules (ADR 0041 point 3): the old service's answer is the expected one,
// the bridge's the actual one. Compared: the status, the headers callers read (ADR 0039 point 1),
// and the body: JSON as parsed (property names and values exact, their order not, as the
// compatibility rule says; arrays in order but for `UNORDERED`; JSON in a string by its value; the
// old body read as the old service's reader read it), anything else byte for byte. Every other
// header is ignored: trace ids, `Date`, `Server`, platform headers and cookies, chunking and
// `Content-Length` (equal bodies have equal lengths; unequal ones are reported by the body).
import { parseStoredJson } from "@surveyjs-studio/legacy-json";

/** An answer as read: status, headers (lower-case names) and the body's bytes. */
export interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
}

/** One place where the answers differ: a path such as `body.json.data[0].name`. */
export interface Difference {
  readonly at: string;
  readonly expected: unknown;
  readonly actual: unknown;
}

/** The headers callers read: compared by value, a missing one as `null`. */
const COMPARED_HEADERS = [
  "content-type",
  "content-disposition",
  "location",
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-expose-headers",
  "cache-control",
  "etag",
] as const;

/**
 * By action, the JSON arrays the old service orders by nothing, compared as multisets. A path is
 * written as a difference's, with `[]` for any index (`body.json.groups[].ids`). Each entry says
 * why; add one only with evidence from a replay.
 */
export const UNORDERED: Readonly<Record<string, readonly string[]>> = {};

/** How much of a text or byte body a difference shows: before and after its first difference. */
const BEFORE = 40;
const AFTER = 160;

function isJson(contentType: string | undefined): boolean {
  const media = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  return media === "application/json" || media.endsWith("+json");
}

/** A body read as text: no content type, or a textual one. */
function isText(contentType: string | undefined): boolean {
  if (contentType === undefined) return true;
  const media = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    media.startsWith("text/") ||
    /[/+](json|xml|javascript|x-www-form-urlencoded)$/.test(media) ||
    /;\s*charset=/i.test(contentType)
  );
}

function parseStrict(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
}

/** Text that may hold a JSON object or array (an export's file, a definition in a string). */
const OBJECT_OR_ARRAY = /^\s*[[{]/;

const HTML_QUOTE = /&(quot|#34|#x22);/i;
const ENTITIES: Readonly<Record<string, string>> = {
  quot: '"',
  amp: "&",
  lt: "<",
  gt: ">",
  apos: "'",
};

/** HTML entities decoded: the named ones above and numeric ones. */
function decodeHtml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (name.startsWith("#")) {
      const code =
        name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : entity;
    }
    return ENTITIES[name.toLowerCase()] ?? entity;
  });
}

/**
 * An answer's body as JSON: any value when the old answer's type is JSON, else an object or array
 * only. The old service's body is read as its own reader read stored text (strict, else its
 * lenient syntax: definitions it stored that way it sent back as stored); the bridge's strictly.
 */
function bodyJson(
  body: Buffer,
  side: "old" | "bridge",
  anyValue: boolean,
): { value: unknown } | undefined {
  let text = body.toString("utf8");
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  if (!anyValue && !OBJECT_OR_ARRAY.test(text)) return undefined;
  return side === "old" ? parseStoredJson(text) : parseStrict(text);
}

/** The part of `whole` around `offset`, with `…` where it was cut. */
function window<T extends { length: number; slice(start: number, end: number): T }>(
  whole: T,
  offset: number,
): { part: T; before: boolean; after: boolean } {
  const start = Math.max(0, offset - BEFORE);
  const end = Math.min(whole.length, offset + AFTER);
  return { part: whole.slice(start, end), before: start > 0, after: end < whole.length };
}

function firstDifference(a: ArrayLike<unknown>, b: ArrayLike<unknown>): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) if (a[i] !== b[i]) return i;
  return length;
}

function compareText(expected: string, actual: string, out: Difference[]): void {
  const offset = firstDifference(expected, actual);
  const shown = (text: string) => {
    const { part, before, after } = window(text, offset);
    return `${before ? "…" : ""}${part}${after ? "…" : ""}`;
  };
  out.push({ at: `body.text[${offset}]`, expected: shown(expected), actual: shown(actual) });
}

function compareBytes(expected: Buffer, actual: Buffer, out: Difference[]): void {
  const offset = firstDifference(expected, actual);
  const shown = (bytes: Buffer) => window(bytes, offset).part.toString("base64");
  out.push({ at: `body.bytes[${offset}]`, expected: shown(expected), actual: shown(actual) });
}

const kindOf = (value: unknown) =>
  Array.isArray(value) ? "array" : value === null ? "null" : typeof value;

/** The canonical text of a JSON value, for comparing an unordered array's items. */
const canonical = (value: unknown) => JSON.stringify(value);

function compareJson(
  expected: unknown,
  actual: unknown,
  at: string,
  pattern: string,
  unordered: readonly string[],
  out: Difference[],
): void {
  if (kindOf(expected) !== kindOf(actual)) {
    out.push({ at, expected, actual });
    return;
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (unordered.includes(pattern)) {
      const sorted = (items: unknown[]) => items.map(canonical).sort();
      if (canonical(sorted(expected)) !== canonical(sorted(actual))) {
        out.push({ at, expected, actual });
      }
      return;
    }
    if (expected.length !== actual.length) {
      out.push({ at: `${at}.length`, expected: expected.length, actual: actual.length });
    }
    const length = Math.min(expected.length, actual.length);
    for (let i = 0; i < length; i++) {
      compareJson(expected[i], actual[i], `${at}[${i}]`, `${pattern}[]`, unordered, out);
    }
    return;
  }
  if (expected !== null && typeof expected === "object") {
    const want = expected as Record<string, unknown>;
    const got = actual as Record<string, unknown>;
    const wantKeys = Object.keys(want);
    // The order of properties is not compared: the bridge does not reproduce it (legacy-compat.md,
    // "the key order and whitespace of JSON"); Studio's JSON columns keep their own order.
    const sortedWant = [...wantKeys].sort();
    const sortedGot = Object.keys(got).sort();
    if (canonical(sortedWant) !== canonical(sortedGot)) {
      out.push({ at, expected: sortedWant, actual: sortedGot });
    }
    for (const key of wantKeys) {
      // A ProblemDetails `traceId` differs on every call (ADR 0039 point 1): its presence is
      // compared above, its value is not.
      if (pattern === "body.json" && key === "traceId") continue;
      if (Object.hasOwn(got, key)) {
        compareJson(want[key], got[key], `${at}.${key}`, `${pattern}.${key}`, unordered, out);
      }
    }
    return;
  }
  if (typeof expected === "string" && typeof actual === "string" && expected !== actual) {
    // JSON held in a string (getSurveyInfo's `Json`, a `Theme`) is written again by Studio: compared
    // by its value, read on each side as its body is.
    let oldValue = OBJECT_OR_ARRAY.test(expected) ? parseStoredJson(expected) : undefined;
    let bridgeValue = OBJECT_OR_ARRAY.test(actual) ? parseStrict(actual) : undefined;
    // The old getSurveyInfo sent `Json` HTML-encoded, and the bridge does too: read both decoded.
    if (
      (oldValue === undefined || bridgeValue === undefined) &&
      HTML_QUOTE.test(expected + actual)
    ) {
      const [oldText, bridgeText] = [decodeHtml(expected), decodeHtml(actual)];
      if (OBJECT_OR_ARRAY.test(oldText) && OBJECT_OR_ARRAY.test(bridgeText)) {
        oldValue = parseStoredJson(oldText);
        bridgeValue = parseStrict(bridgeText);
      }
    }
    if (oldValue !== undefined && bridgeValue !== undefined) {
      compareJson(
        oldValue.value,
        bridgeValue.value,
        `${at}(json)`,
        `${pattern}(json)`,
        unordered,
        out,
      );
      return;
    }
  }
  if (!Object.is(expected, actual)) out.push({ at, expected, actual });
}

/**
 * Every difference between the old service's answer and the bridge's for `action`; empty when
 * they match. `unordered` replaces `UNORDERED` (for tests).
 */
export function compareAnswers(
  oldAnswer: Answer,
  bridgeAnswer: Answer,
  action: string,
  unordered: Readonly<Record<string, readonly string[]>> = UNORDERED,
): Difference[] {
  const out: Difference[] = [];
  if (oldAnswer.status !== bridgeAnswer.status) {
    out.push({ at: "status", expected: oldAnswer.status, actual: bridgeAnswer.status });
  }
  for (const name of COMPARED_HEADERS) {
    const expected = oldAnswer.headers[name] ?? null;
    const actual = bridgeAnswer.headers[name] ?? null;
    if (expected !== actual) out.push({ at: `headers.${name}`, expected, actual });
  }
  if (oldAnswer.body.equals(bridgeAnswer.body)) return out;
  const contentType = oldAnswer.headers["content-type"];
  const anyValue = isJson(contentType);
  const oldJson = bodyJson(oldAnswer.body, "old", anyValue);
  if (oldJson !== undefined) {
    const bridgeJson = bodyJson(bridgeAnswer.body, "bridge", anyValue);
    if (bridgeJson === undefined && !anyValue) {
      // An object or array in a file the bridge answers otherwise: compared as the file it is.
      if (isText(contentType)) {
        compareText(oldAnswer.body.toString("utf8"), bridgeAnswer.body.toString("utf8"), out);
      } else {
        compareBytes(oldAnswer.body, bridgeAnswer.body, out);
      }
    } else if (bridgeJson === undefined) {
      out.push({
        at: "body.json",
        expected: oldJson.value,
        actual: bridgeAnswer.body.toString("utf8"),
      });
    } else {
      const paths = unordered[action] ?? [];
      compareJson(oldJson.value, bridgeJson.value, "body.json", "body.json", paths, out);
    }
  } else if (isText(contentType)) {
    compareText(oldAnswer.body.toString("utf8"), bridgeAnswer.body.toString("utf8"), out);
  } else {
    compareBytes(oldAnswer.body, bridgeAnswer.body, out);
  }
  return out;
}
