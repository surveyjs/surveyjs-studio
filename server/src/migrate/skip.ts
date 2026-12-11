/**
 * `--skip-responses <file>`: surveys whose responses the migration leaves behind (ADR 0044,
 * "Changed 2026-12-11"). The survey itself, its history, layouts, views, files, events and the
 * access keys still move; its responses, completion markers and deletion copies are never read
 * nor written, and `verify` expects the target to hold none of them. `copy` records the list;
 * `delta`, `reconcile` and `verify` refuse another one, as they refuse another sample.
 */
import type { Report } from "./map/report.js";
import { Refused, type MigrationState } from "./state.js";

/** State key `skip-responses`: the copy's list (sorted ids); absent: none (an older copy). */
export const SKIP_RESPONSES = "skip-responses";

/**
 * The file's survey ids: one per line, lower-cased, each once, sorted. Blank lines and `#`
 * comments (a whole line, or the rest of one) are skipped. A line that is no GUID is kept: no
 * survey has it, and the commands note it so (`skip_responses_unknown`).
 */
export function parseSkipList(text: string): string[] {
  const ids = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const id = line.split("#", 1)[0]!.trim().toLowerCase();
    if (id !== "") ids.add(id);
  }
  return [...ids].sort();
}

const surveys = (n: number) => `${n} ${n === 1 ? "survey" : "surveys"}`;

/**
 * Why a command's list does not fit the one the copy recorded (null: none, or a copy from
 * before the option, which took every survey's responses); null when it does. Another list
 * would compare, copy or delete the responses of surveys the copy treated otherwise.
 */
export function skipMismatch(
  stored: readonly string[] | null,
  skip: ReadonlySet<string> | undefined,
): string | null {
  const given = [...(skip ?? [])].sort();
  const held = [...(stored ?? [])].sort();
  if (given.join(",") === held.join(",")) return null;
  if (held.length === 0) {
    return "the target's copy took every survey's responses: run without --skip-responses";
  }
  return (
    `the target's copy left the responses of ${surveys(held.length)} behind: ` +
    "pass the copy's --skip-responses"
  );
}

/** Refuses a command whose `--skip-responses` list differs from the copy's. */
export async function requireSameSkip(
  state: MigrationState,
  skip: ReadonlySet<string> | undefined,
): Promise<void> {
  const why = skipMismatch(await state.get<string[]>(SKIP_RESPONSES), skip);
  if (why !== null) throw new Refused(why);
}

/** Notes each listed id that is no survey of the source (`seen`: the listed ids it holds). */
export function noteUnknownSkips(
  report: Report,
  skip: ReadonlySet<string> | undefined,
  seen: ReadonlySet<string>,
): void {
  for (const surveyId of [...(skip ?? [])].sort()) {
    if (!seen.has(surveyId)) report.note("skip_responses_unknown", { surveyId });
  }
}
