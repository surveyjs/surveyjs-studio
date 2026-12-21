import { isGuid } from "../../providers/azure-legacy/mapping.js";
import type { LayoutKind } from "../../domain/types.js";
import type { LayoutRec, ViewRec } from "../records.js";
import type { Report } from "./report.js";
import { viewStateOf } from "../../domain/view-state.js";
import { textWithoutNul, withoutBom, withoutNul } from "./text.js";

/**
 * A survey's shared results layout: the text as given (the app reads it as it was stored), a
 * U+0000 in it replaced by U+FFFD, as everywhere else the copy writes text.
 */
export function mapLayout(
  surveyId: string,
  kind: LayoutKind,
  text: string,
  report: Report,
): LayoutRec {
  const id = surveyId.toLowerCase();
  return { surveyId: id, kind, text: textWithoutNul(text, { surveyId: id, kind }, report) };
}

/**
 * A user's saved results layout from its blob `{surveyId}/{userId}/{view}`. A zero-byte blob is a
 * reset marker (no state); text that is not a JSON object is kept as no state and reported, as the
 * app's reader answers "no layout" for it too.
 */
export function mapView(
  blobName: string,
  text: string,
  lastModified: Date,
  report: Report,
): ViewRec | null {
  const [surveyId, userId, view, ...rest] = blobName.split("/");
  if (
    !surveyId ||
    !userId ||
    rest.length > 0 ||
    (view !== "summary" && view !== "table") ||
    !isGuid(surveyId) ||
    !isGuid(userId)
  ) {
    report.skip("view", { blob: blobName.toLowerCase() }, "the blob name is not survey/user/view");
    return null;
  }
  const ids = { surveyId: surveyId.toLowerCase(), userId: userId.toLowerCase() };
  let state: unknown = null;
  if (text !== "") {
    const object = viewStateOf(withoutBom(text));
    if (object === null) report.note("view_unreadable", ids);
    else state = withoutNul(object, ids, report);
  }
  return { ...ids, view, state, updatedAt: lastModified.toISOString() };
}
