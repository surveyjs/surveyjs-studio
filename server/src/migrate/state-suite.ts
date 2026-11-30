import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type SqlDatabase, type SqlDialectName } from "../sql/database.js";
import { migrate } from "../sql/migrator.js";
import { scratchDatabase, type ScratchDatabase } from "../sql/scratch-databases.js";
import { acquireLock, LOCK, LOCK_STALE_MS, type LockHandle, type RunLock } from "./lock.js";
import {
  createMigrationState,
  hasMigrationState,
  Refused,
  requireSameSource,
  type MigrationState,
} from "./state.js";

/** The migration tool's state store on one dialect. */
export function describeMigrationStateSuite(dialect: SqlDialectName): void {
  describe(`migration state: ${dialect}`, () => {
    let scratch: ScratchDatabase;
    let database: SqlDatabase;
    let state: MigrationState;
    beforeAll(async () => {
      scratch = await scratchDatabase(dialect);
      database = openDatabase(scratch.target);
      await migrate(database);
      state = createMigrationState(database.db, dialect);
    });
    afterAll(async () => {
      await database.close();
      await scratch.drop();
    });
    beforeEach(async () => {
      await state.clear();
    });

    it("gives null for a key that was never set", async () => {
      expect(await state.get("run")).toBeNull();
    });

    it("round-trips nested JSON", async () => {
      const value = {
        id: "r1",
        sample: { share: 0.25, include: ["a", "b"] },
        none: null,
        text: "caf\u00e9 \u{1F600}",
      };
      await state.set("run", value, "2026-11-25T10:00:00.000Z");
      expect(await state.get("run")).toEqual(value);
    });

    it("replaces the value of a second set", async () => {
      await state.set("marks", { a: 1, b: 2 }, "2026-11-25T10:00:00.000Z");
      await state.set("marks", { c: 3 }, "2026-11-25T11:00:00.000Z");
      expect(await state.get("marks")).toEqual({ c: 3 });
      expect(await state.keys("")).toEqual(["marks"]);
    });

    it("lists only the keys with the prefix, sorted", async () => {
      const at = "2026-11-25T10:00:00.000Z";
      await state.set("survey:b", { copiedAt: at }, at);
      await state.set("survey:a", { copiedAt: at }, at);
      await state.set("run", {}, at);
      await state.set("surveys", {}, at);
      expect(await state.keys("survey:")).toEqual(["survey:a", "survey:b"]);
    });

    it("treats LIKE wildcards in the prefix as text", async () => {
      const at = "2026-11-25T10:00:00.000Z";
      await state.set("a_b", {}, at);
      await state.set("axb", {}, at);
      await state.set("a%", {}, at);
      expect(await state.keys("a_")).toEqual(["a_b"]);
      expect(await state.keys("a%")).toEqual(["a%"]);
    });

    it("deletes one key, and nothing for a key that is not there", async () => {
      const at = "2026-11-25T10:00:00.000Z";
      await state.set("survey:a", { copiedAt: at }, at);
      await state.set("survey:b", { copiedAt: at }, at);
      await state.delete("survey:a");
      await state.delete("survey:none");
      expect(await state.keys("survey:")).toEqual(["survey:b"]);
      expect(await state.get("survey:a")).toBeNull();
    });

    it("records the source when the target has none, keeps it, and refuses another", async () => {
      const at = "2026-11-26T10:00:00.000Z";
      const one = {
        sqlServer: "db.example.net",
        sqlDatabase: "legacy",
        surveysAccount: "surveys1",
        resultsAccount: "results1",
      };
      expect(await requireSameSource(state, one, at)).toBe("recorded");
      expect(await state.get("source")).toEqual(one);
      expect(await requireSameSource(state, { ...one }, at)).toBe("same");
      await expect(
        requireSameSource(state, { ...one, resultsAccount: "results2" }, at),
      ).rejects.toThrow(Refused);
      expect(await state.get("source")).toEqual(one);
    });

    it("writes and deletes only on the stored time given", async () => {
      const t1 = "2026-11-27T10:00:00.000Z";
      const t2 = "2026-11-27T10:00:30.000Z";
      expect(await state.setIf("k", { n: 1 }, t1, null)).toBe(true);
      expect(await state.setIf("k", { n: 2 }, t2, null)).toBe(false);
      expect(await state.setIf("k", { n: 2 }, t2, t2)).toBe(false);
      expect(await state.get("k")).toEqual({ n: 1 });
      expect(await state.setIf("k", { n: 2 }, t2, t1)).toBe(true);
      expect(await state.get("k")).toEqual({ n: 2 });
      // Never creates a key that is not there.
      expect(await state.setIf("none", { n: 3 }, t2, t1)).toBe(false);
      expect(await state.get("none")).toBeNull();
      expect(await state.deleteIf("k", t1)).toBe(false);
      expect(await state.deleteIf("k", t2)).toBe(true);
      expect(await state.get("k")).toBeNull();
    });

    it("the lock's atomic acquire: of racing acquirers exactly one wins", async () => {
      const t0 = new Date("2026-11-27T10:00:00.000Z");
      // A free lock, and a stale one.
      for (const stale of [false, true]) {
        await state.clear();
        if (stale) await acquireLock(state, "copy", { now: () => t0, host: "old", pid: 1 });
        const now = () => new Date(t0.getTime() + (stale ? LOCK_STALE_MS : 0));
        const results = await Promise.allSettled(
          [1, 2, 3, 4].map((pid) => acquireLock(state, "delta", { now, host: "racer", pid })),
        );
        const won = results.filter(
          (r): r is PromiseFulfilledResult<LockHandle> => r.status === "fulfilled",
        );
        expect(won, `stale: ${stale}`).toHaveLength(1);
        for (const r of results) {
          if (r.status === "rejected") expect(r.reason).toBeInstanceOf(Refused);
        }
        const winner = (await state.get<RunLock>(LOCK))!;
        expect(winner.pid).toBe(results.indexOf(won[0]!) + 1);
        await won[0]!.value.release();
        expect(await state.get(LOCK)).toBeNull();
      }
    });

    it("tells a migration target from a database without the state table", async () => {
      expect(await hasMigrationState(database.db, dialect)).toBe(true);
      const bare = await scratchDatabase(dialect);
      const other = openDatabase(bare.target);
      try {
        expect(await hasMigrationState(other.db, dialect)).toBe(false);
      } finally {
        await other.close();
        await bare.drop();
      }
    });

    it("clears everything", async () => {
      const at = "2026-11-25T10:00:00.000Z";
      await state.set("run", {}, at);
      await state.set("survey:a", {}, at);
      await state.clear();
      expect(await state.keys("")).toEqual([]);
      expect(await state.get("run")).toBeNull();
    });
  });
}
