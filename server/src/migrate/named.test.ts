import { describe, expect, it } from "vitest";
import type { HistoryEntryRecord } from "../domain/types.js";
import { createReport } from "./map/report.js";
import { collectNamed } from "./named.js";
import type { LegacySource } from "./source/index.js";

const RUN_START = "2026-12-01T00:00:00.000Z";
const AT = new Date("2026-11-01T00:00:00.000Z");

/** A GUID whose last digits are `n`: survey ids and user ids alike. */
const guid = (prefix: string, n: number) =>
  `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function* each<T>(rows: T[]): AsyncIterable<T> {
  for (const row of rows) yield row;
}

/**
 * A source of `count` surveys, each with one history entry by its own author. Every history
 * listing waits a tick before it answers, so listings that overlap show in `maxInFlight`.
 */
function sourceWithHistories(count: number, failOn?: string) {
  const surveyIds = Array.from({ length: count }, (_, i) => guid("a", i));
  const authorOf = (surveyId: string) => guid("b", surveyIds.indexOf(surveyId));
  let inFlight = 0;
  let maxInFlight = 0;
  const listed: string[] = [];
  const source = {
    users: () =>
      each(
        surveyIds.map((surveyId) => ({
          id: authorOf(surveyId),
          email: `${authorOf(surveyId)}@example.com`,
          displayname: null,
          blocked: null,
          accesskey: null,
          timestamp: AT,
        })),
      ),
    organizationUsers: () => each([]),
    organizations: () => each([]),
    surveys: () =>
      each(
        surveyIds.map((id) => ({
          id,
          userid: null,
          creatorid: null,
          publishid: null,
          timestamp: AT,
        })),
      ),
    views: () => each([]),
    async historyEntries(surveyId: string): Promise<HistoryEntryRecord[]> {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (surveyId === failOn) throw new Error("Legacy store history list failed");
        listed.push(surveyId);
        return [{ id: guid("c", listed.length), at: AT.toISOString(), userId: authorOf(surveyId) }];
      } finally {
        inFlight -= 1;
      }
    },
  } as unknown as LegacySource;
  return { source, surveyIds, authorOf, listed, maxInFlight: () => maxInFlight };
}

describe("collectNamed", () => {
  it("lists the surveys' histories several at a time, at most `concurrency`, and names every author", async () => {
    const { source, surveyIds, authorOf, maxInFlight } = sourceWithHistories(40);

    const named = await collectNamed(source, {
      report: createReport(),
      runStart: RUN_START,
      readsHistory: () => true,
      concurrency: 8,
    });

    expect(maxInFlight()).toBe(8);
    expect([...named.named].sort()).toEqual(surveyIds.map(authorOf).sort());
    expect(named.people.map((person) => person.id).sort()).toEqual(surveyIds.map(authorOf).sort());
  });

  it("lists one at a time with a concurrency of 1", async () => {
    const { source, maxInFlight } = sourceWithHistories(5);

    await collectNamed(source, {
      report: createReport(),
      runStart: RUN_START,
      readsHistory: () => true,
      concurrency: 1,
    });

    expect(maxInFlight()).toBe(1);
  });

  it("fails with the listing's error when one history listing fails", async () => {
    const { source } = sourceWithHistories(20, guid("a", 7));

    await expect(
      collectNamed(source, {
        report: createReport(),
        runStart: RUN_START,
        readsHistory: () => true,
        concurrency: 4,
      }),
    ).rejects.toThrow("Legacy store history list failed");
  });
});
