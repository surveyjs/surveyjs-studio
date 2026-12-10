// `--only`: replays only the requests a partial copy can answer (a test migration's sample). The list
// is the target's own: its ids (surveys, their post and result ids, people, projects) and the hashes
// of the access keys it holds, one per line, made on the target server (docs/operations/
// legacy-api-takeover.md). A request is in the sample when one of the ids it carries is in the list
// (or it carries none) and every access key it carries hashes to one of the list; anything else
// would only show that the target lacks what the sample left out. Errors name a line, never its content.
import { hashCredential } from "../../server/src/credentials/format.js";
import type { SampleRow } from "./sample.js";
import { isKeyName, keysOf } from "./run.js";

export interface OnlyList {
  /** Lower-case GUIDs with dashes. */
  ids: ReadonlySet<string>;
  /** Lower-case SHA-256 hex of each lower-cased access key (`legacy_access_keys.key_hash`). */
  keyHashes: ReadonlySet<string>;
}

/** A list the command cannot read: a usage error. */
export class OnlyListError extends Error {}

const HEX = "[0-9a-f]";
const GUID = `(${HEX}{8})-?(${HEX}{4})-?(${HEX}{4})-?(${HEX}{4})-?(${HEX}{12})`;
/** A whole line: a GUID with or without dashes and braces. */
const GUID_LINE = new RegExp(`^\\{?${GUID}\\}?$`, "i");
/** Every GUID in a text that is not part of a longer run of hex digits. */
const GUIDS = new RegExp(`(?<!${HEX})${GUID}(?!${HEX})`, "gi");
const KEY_HASH_LINE = /^[0-9a-f]{64}$/i;

const dashed = (match: RegExpMatchArray) => match.slice(1, 6).join("-").toLowerCase();

export function readOnlyList(text: string): OnlyList {
  const ids = new Set<string>();
  const keyHashes = new Set<string>();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const guid = GUID_LINE.exec(line);
    if (guid !== null) ids.add(dashed(guid));
    else if (KEY_HASH_LINE.test(line)) keyHashes.add(line.toLowerCase());
    else {
      throw new OnlyListError(
        `--only: line ${index + 1} is neither an id (GUID) nor a key hash (64 hex digits)`,
      );
    }
  });
  if (ids.size === 0) throw new OnlyListError("--only: the list holds no ids");
  return { ids, keyHashes };
}

/** The decoded values of a query's parameters, its access keys left out. */
function valuesOf(query: string): string[] {
  if (query === "") return [];
  return query.split("&").flatMap((parameter) => {
    const [[name, value] = []] = new URLSearchParams(parameter);
    return isKeyName(name) || value === undefined ? [] : [value];
  });
}

/**
 * Whether the target can answer the request: it holds one of its ids (the others may be a
 * respondent's client id, a history entry's or a file's), or the request has none; and it holds
 * every access key of the request.
 */
export function inSample(row: Pick<SampleRow, "path" | "query">, list: OnlyList): boolean {
  const ids = [row.path, ...valuesOf(row.query)].flatMap((text) =>
    [...text.matchAll(GUIDS)].map(dashed),
  );
  if (ids.length > 0 && !ids.some((id) => list.ids.has(id))) return false;
  return keysOf(row.query).every(
    ({ key }) => key === "" || list.keyHashes.has(hashCredential(key, "legacy-key")),
  );
}
