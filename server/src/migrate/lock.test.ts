import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type SqlDatabase } from "../sql/database.js";
import { migrate } from "../sql/migrator.js";
import {
  acquireLock,
  LOCK,
  LOCK_RENEW_MS,
  LOCK_STALE_MS,
  readMigrateStatus,
  type RunLock,
} from "./lock.js";
import { createMigrationState, Refused, type MigrationState } from "./state.js";

const T0 = new Date("2026-11-27T10:00:00.000Z");
const later = (ms: number) => new Date(T0.getTime() + ms);

describe("the migrate-hosted run lock", () => {
  let database: SqlDatabase;
  let state: MigrationState;
  beforeAll(async () => {
    database = openDatabase({ dialect: "sqlite", path: ":memory:" });
    await migrate(database);
    state = createMigrationState(database.db, "sqlite");
  });
  afterAll(async () => {
    await database.close();
  });
  beforeEach(async () => {
    await state.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a second acquire refuses while the lease is live", async () => {
    const held = await acquireLock(state, "delta", { now: () => T0, host: "one", pid: 11 });
    try {
      const second = acquireLock(state, "verify", {
        now: () => later(LOCK_STALE_MS - 1),
        host: "two",
        pid: 22,
      });
      await expect(second).rejects.toThrow(Refused);
      await expect(second).rejects.toThrow(/delta.*one.*pid 11/);
      expect(await state.get<RunLock>(LOCK)).toEqual({
        command: "delta",
        host: "one",
        pid: 11,
        startedAt: T0.toISOString(),
        renewedAt: T0.toISOString(),
      });
    } finally {
      await held.release();
    }
  });

  it("a stale lease is taken over", async () => {
    await acquireLock(state, "delta", { now: () => T0, host: "one", pid: 11 });
    // Never released: the process died. Five minutes later the lease is stale.
    const warnings: string[] = [];
    const taken = await acquireLock(state, "verify", {
      now: () => later(LOCK_STALE_MS),
      host: "two",
      pid: 22,
      warn: (line) => warnings.push(line),
    });
    try {
      expect(await state.get<RunLock>(LOCK)).toMatchObject({
        command: "verify",
        host: "two",
        pid: 22,
        startedAt: later(LOCK_STALE_MS).toISOString(),
      });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/took over.*delta.*one.*pid 11/);
    } finally {
      await taken.release();
    }
  });

  it("two concurrent acquires: exactly one wins", async () => {
    // On a free lock, and on a stale one.
    for (const stale of [false, true]) {
      await state.clear();
      if (stale) await acquireLock(state, "copy", { now: () => T0, host: "old", pid: 1 });
      const now = () => later(stale ? LOCK_STALE_MS : 0);
      const results = await Promise.allSettled([
        acquireLock(state, "delta", { now, host: "one", pid: 11 }),
        acquireLock(state, "delta", { now, host: "two", pid: 22 }),
      ]);
      const won = results.filter((r) => r.status === "fulfilled");
      const lost = results.filter((r) => r.status === "rejected");
      expect(won, `stale: ${stale}`).toHaveLength(1);
      expect(lost, `stale: ${stale}`).toHaveLength(1);
      expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(Refused);
      const winner = (await state.get<RunLock>(LOCK))!;
      expect(winner.host).toBe(results[0]!.status === "fulfilled" ? "one" : "two");
      await (won[0] as PromiseFulfilledResult<{ release(): Promise<void> }>).value.release();
    }
  });

  it("release removes the lock", async () => {
    const held = await acquireLock(state, "reconcile", { now: () => T0, host: "one", pid: 11 });
    await held.release();
    expect(await state.get(LOCK)).toBeNull();
    // A second release does nothing; a new acquire takes the free lock.
    await held.release();
    const next = await acquireLock(state, "verify", { now: () => T0, host: "one", pid: 12 });
    await next.release();
    expect(await state.get(LOCK)).toBeNull();
  });

  it("release leaves a lock another run took over", async () => {
    const first = await acquireLock(state, "delta", { now: () => T0, host: "one", pid: 11 });
    const second = await acquireLock(state, "delta", {
      now: () => later(LOCK_STALE_MS),
      host: "two",
      pid: 22,
    });
    await first.release();
    expect(await state.get<RunLock>(LOCK)).toMatchObject({ host: "two", pid: 22 });
    await second.release();
  });

  it("the lease is renewed while held", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let clock = T0;
    const held = await acquireLock(state, "copy", { now: () => clock, host: "one", pid: 11 });
    try {
      clock = later(LOCK_RENEW_MS);
      await vi.advanceTimersByTimeAsync(LOCK_RENEW_MS);
      await vi.waitUntil(
        async () => (await state.get<RunLock>(LOCK))?.renewedAt === clock.toISOString(),
      );
      clock = later(2 * LOCK_RENEW_MS);
      await vi.advanceTimersByTimeAsync(LOCK_RENEW_MS);
      await vi.waitUntil(
        async () => (await state.get<RunLock>(LOCK))?.renewedAt === clock.toISOString(),
      );
      expect(await state.get<RunLock>(LOCK)).toEqual({
        command: "copy",
        host: "one",
        pid: 11,
        startedAt: T0.toISOString(),
        renewedAt: later(2 * LOCK_RENEW_MS).toISOString(),
      });
      // Renewed, the lease stays live past the first five minutes.
      await expect(
        acquireLock(state, "delta", { now: () => later(LOCK_STALE_MS + LOCK_RENEW_MS) }),
      ).rejects.toThrow(Refused);
    } finally {
      await held.release();
    }
    // Released, the timer stops: nothing writes the lock back.
    clock = later(3 * LOCK_RENEW_MS);
    await vi.advanceTimersByTimeAsync(3 * LOCK_RENEW_MS);
    expect(await state.get(LOCK)).toBeNull();
  });

  it("status reads copy, marks, full verify, the running command and the last runs", async () => {
    expect(await readMigrateStatus(state, T0)).toEqual({
      copyComplete: null,
      marks: null,
      fullVerify: null,
      running: null,
      stale: false,
      last: {},
    });
    const at = T0.toISOString();
    await state.set("copy:complete", { at }, at);
    await state.set(
      "marks",
      { takenAt: at, sql: {}, tables: "2026-11-27T09:55:00.000Z", blobs: "2026-11-27T09:55:01Z" },
      at,
    );
    await state.set("verify:full", { at, marks: {}, sample: false }, at);
    const lastDelta = { startedAt: at, endedAt: at, exitCode: 0, options: ["--target", "t.env"] };
    await state.set("last:delta", lastDelta, at);
    const held = await acquireLock(state, "verify", { now: () => T0, host: "one", pid: 11 });
    try {
      expect(await readMigrateStatus(state, later(LOCK_STALE_MS))).toEqual({
        copyComplete: { at },
        marks: { tables: "2026-11-27T09:55:00.000Z", blobs: "2026-11-27T09:55:01Z", takenAt: at },
        fullVerify: { at },
        running: { command: "verify", host: "one", pid: 11, startedAt: at, renewedAt: at },
        stale: true,
        last: { delta: lastDelta },
      });
    } finally {
      await held.release();
    }
  });
});
