// The differences the replay sets aside, each one documented in docs/api/legacy-compat.md and named
// in the report as explained: getSurveyInfo's `IsPublished` that the old API left `null`, its empty
// `400` where the old one answered an empty `500`, and the JSON export's rows (in storage order in
// the old API, oldest first in the bridge; times to the millisecond; `IPAddress` and `ClientId` kept). Responses the old
// service holds and the copy does not have yet (a test migration's copy lags it) are explained too,
// when they are all the bridge lacks. Everything else is compared as `compareAnswers` does.
import { compareAnswers, type Answer, type Difference } from "./compare.js";

export interface Explanation {
  /** What still differs once the documented differences are set aside. */
  differences: Difference[];
  /** The documented differences set aside, as printed. */
  explained: string[];
}

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function recordOf(answer: Answer): JsonRecord | undefined {
  let text = answer.body.toString("utf8");
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  try {
    const value = JSON.parse(text) as unknown;
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const withJson = (answer: Answer, value: unknown): Answer => ({
  ...answer,
  body: Buffer.from(JSON.stringify(value), "utf8"),
});

/** A value's text with every object's keys sorted: equal for rows that differ in key order only. */
function sortedText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedText).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${sortedText(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** An ISO 8601 UTC time, its fraction of a second as long as the writer kept it. */
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.(\d+))?Z$/;

const KEPT_IN_EXPORT = ["IPAddress", "ClientId"] as const;

/**
 * A row with every time written alike, to the millisecond: both services drop a fraction's trailing
 * zeros (`.12Z` is 120 ms). `finer` is called when the time had more digits than Studio keeps.
 */
function timesAlike(row: unknown, finer: () => void): unknown {
  if (!isRecord(row)) return row;
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => {
      const time = typeof value === "string" ? UTC_TIME.exec(value) : null;
      if (time === null) return [key, value];
      if ((time[1]?.length ?? 0) > 3) finer();
      return [key, new Date(value as string).toISOString()];
    }),
  );
}

/** The export's `Data`: documented differences set aside on copies of both answers' JSON. */
function explainExport(old: JsonRecord, bridge: JsonRecord, explained: string[]): void {
  if (!Array.isArray(old.Data) || !Array.isArray(bridge.Data)) return;
  // Studio keeps times to the millisecond (docs/architecture/data-model.md); the old service kept
  // ticks: an old time with more digits is read as the millisecond it falls in.
  let finer = false;
  const oldRows = old.Data.map((row) => timesAlike(row, () => (finer = true)));
  let bridgeRows = bridge.Data.map((row) => timesAlike(row, () => undefined));
  old.Data = oldRows;
  bridge.Data = bridgeRows;
  if (finer) explained.push("times to the millisecond");
  const has = (rows: unknown[], key: string) =>
    rows.some((row) => isRecord(row) && Object.hasOwn(row, key));
  const kept = KEPT_IN_EXPORT.filter((key) => !has(oldRows, key) && has(bridgeRows, key));
  if (kept.length > 0) {
    bridgeRows = bridgeRows.map((row) =>
      isRecord(row)
        ? Object.fromEntries(Object.entries(row).filter(([key]) => !kept.includes(key as never)))
        : row,
    );
    explained.push(`${kept.join(", ")} kept in the export`);
  }
  // The bridge's rows must all be among the old ones; what the old service has besides them is
  // newer than the copy.
  const left = new Map<string, number>();
  for (const text of oldRows.map(sortedText)) left.set(text, (left.get(text) ?? 0) + 1);
  const bridgeTexts = bridgeRows.map(sortedText);
  for (const text of bridgeTexts) {
    const count = left.get(text) ?? 0;
    if (count === 0) {
      bridge.Data = bridgeRows;
      return;
    }
    left.set(text, count - 1);
  }
  const newer = oldRows.length - bridgeRows.length;
  // The old rows in their order, the newer ones left out.
  const matched = oldRows.map(sortedText).filter((text) => {
    const extra = left.get(text) ?? 0;
    if (extra === 0) return true;
    left.set(text, extra - 1);
    return false;
  });
  if (matched.join("\n") !== bridgeTexts.join("\n")) explained.push("Data compared without order");
  if (newer > 0) {
    explained.push(`${newer} response${newer === 1 ? "" : "s"} newer than the copy`);
    if (typeof old.ResultCount === "number" && old.ResultCount - newer === bridge.ResultCount) {
      old.ResultCount = bridge.ResultCount;
    }
  }
  const sorted = [...bridgeRows].sort((a, b) => (sortedText(a) < sortedText(b) ? -1 : 1));
  old.Data = sorted;
  bridge.Data = sorted;
}

export function explainAnswers(
  action: string,
  oldAnswer: Answer,
  bridgeAnswer: Answer,
): Explanation {
  const differences = compareAnswers(oldAnswer, bridgeAnswer, action);
  if (differences.length === 0) return { differences, explained: [] };
  if (
    action === "getSurveyInfo" &&
    oldAnswer.status === 500 &&
    bridgeAnswer.status === 400 &&
    oldAnswer.body.length === 0 &&
    bridgeAnswer.body.length === 0
  ) {
    return { differences: [], explained: ["a survey the caller may not read: 400, not 500"] };
  }
  const old = recordOf(oldAnswer);
  const bridge = recordOf(bridgeAnswer);
  if (old === undefined || bridge === undefined) return { differences, explained: [] };
  const explained: string[] = [];
  if (
    action === "getSurveyInfo" &&
    isRecord(old.Info) &&
    isRecord(bridge.Info) &&
    old.Info.IsPublished === null &&
    typeof bridge.Info.IsPublished === "boolean"
  ) {
    bridge.Info = { ...bridge.Info, IsPublished: null };
    explained.push("IsPublished null→boolean");
  }
  if (action === "exportSurveyResults") explainExport(old, bridge, explained);
  if (explained.length === 0) return { differences, explained };
  return {
    differences: compareAnswers(withJson(oldAnswer, old), withJson(bridgeAnswer, bridge), action),
    explained,
  };
}
