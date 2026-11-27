/**
 * What the migration tool remembers between runs, in the `migration_state` table: one JSON value
 * per key (the current run, the high-water marks, the surveys already copied).
 */
import { sql, type Kysely } from "kysely";
import type { SqlDialectName } from "../sql/database.js";
import type { DatabaseSchema } from "../sql/schema.js";
import { jsonOf, jsonText } from "../sql/values.js";
import { sampleMismatch, type SampleSet, type StoredSample } from "./sample.js";
import { describeSource, sameSource, type SourceFingerprint } from "./source/fingerprint.js";

export interface MigrationState {
  get<T>(key: string): Promise<T | null>;
  /** Writes the value of the key, replacing an earlier one. */
  set(key: string, value: unknown, at: string): Promise<void>;
  /** The keys that start with the prefix, in order. */
  keys(prefix: string): Promise<string[]>;
  /**
   * Writes the value only when the key's stored time (the `at` it was written with) is `ifAt`;
   * `ifAt` null: only when the key is absent. One statement, so of two writers that read the same
   * row one wins. True when written. With `ifAt` given it only updates: a gone key stays gone.
   */
  setIf(key: string, value: unknown, at: string, ifAt: string | null): Promise<boolean>;
  /** Removes the key only when its stored time is `ifAt`. True when removed. */
  deleteIf(key: string, ifAt: string): Promise<boolean>;
  /** Removes the key; nothing when it is not there. */
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

export function createMigrationState(
  db: Kysely<DatabaseSchema>,
  dialect: SqlDialectName,
): MigrationState {
  return {
    async get<T>(key: string): Promise<T | null> {
      const row = await db
        .selectFrom("migration_state")
        .select("value")
        .where("key", "=", key)
        .executeTakeFirst();
      return row ? jsonOf<T>(row.value) : null;
    },
    async set(key, value, at) {
      const text = jsonText(dialect, value);
      await db
        .insertInto("migration_state")
        .values({ key, value: text, updated_at: at })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value: text, updated_at: at }))
        .execute();
    },
    async setIf(key, value, at, ifAt) {
      const text = jsonText(dialect, value);
      if (ifAt === null) {
        const inserted = await db
          .insertInto("migration_state")
          .values({ key, value: text, updated_at: at })
          .onConflict((oc) => oc.column("key").doNothing())
          .executeTakeFirst();
        return (inserted.numInsertedOrUpdatedRows ?? 0n) > 0n;
      }
      const updated = await db
        .updateTable("migration_state")
        .set({ value: text, updated_at: at })
        .where("key", "=", key)
        .where("updated_at", "=", ifAt)
        .executeTakeFirst();
      return updated.numUpdatedRows > 0n;
    },
    async deleteIf(key, ifAt) {
      const deleted = await db
        .deleteFrom("migration_state")
        .where("key", "=", key)
        .where("updated_at", "=", ifAt)
        .executeTakeFirst();
      return deleted.numDeletedRows > 0n;
    },
    async keys(prefix) {
      // starts-with by range-free comparison: substr is exact where LIKE would read % and _
      const rows = await db
        .selectFrom("migration_state")
        .select("key")
        .where(sql<boolean>`substr(key, 1, ${prefix.length}) = ${prefix}`)
        .orderBy("key")
        .execute();
      return rows.map((row) => row.key);
    },
    async delete(key) {
      await db.deleteFrom("migration_state").where("key", "=", key).execute();
    },
    async clear() {
      await db.deleteFrom("migration_state").execute();
    },
  };
}

/** The database has the `migration_state` table (a migration target; `migrate` creates it). */
export async function hasMigrationState(
  db: Kysely<DatabaseSchema>,
  dialect: SqlDialectName,
): Promise<boolean> {
  const { rows } =
    dialect === "sqlite"
      ? await sql<{ name: string }>`select name from sqlite_master
          where type = 'table' and name = 'migration_state'`.execute(db)
      : await sql<{ name: string }>`select table_name as name from information_schema.tables
          where table_schema = current_schema() and table_name = 'migration_state'`.execute(db);
  return rows.length > 0;
}

/** A command refused before it changed anything (exit 2): the target does not fit it. */
export class Refused extends Error {
  override name = "Refused";
}

/** State key `sample`: the copy's sample (`StoredSample`), or null for a full copy. */
export const SAMPLE = "sample";
/** State key `copy:complete`: a copy finished a whole pass (`{ at }`). */
export const COPY_COMPLETE = "copy:complete";

/** Refuses a command whose `--sample`/`--include` differ from the copy's. */
export async function requireSameSample(
  state: MigrationState,
  sample: SampleSet | undefined,
): Promise<void> {
  const why = sampleMismatch(await state.get<StoredSample>(SAMPLE), sample);
  if (why !== null) throw new Refused(why);
}

/**
 * Refuses `delta` and `reconcile` until a copy has finished a whole pass: what a stopped copy
 * never reached (events, views, Studio's own files from before the marks) no delta reads.
 */
export async function requireCompleteCopy(state: MigrationState): Promise<void> {
  if ((await state.get(COPY_COMPLETE)) === null) {
    throw new Refused(
      "no copy has finished in this target: run copy (again) until it ends with copy: done",
    );
  }
}

/** State key `source`: the source the copy read (`SourceFingerprint`, names only). */
export const SOURCE = "source";

/**
 * Refuses a run on a source other than the one the target's copy read (a `reconcile` against
 * another source would remove everything that source lacks). A target with no recorded source
 * takes this one: "recorded" (a target copied before sources were recorded, or a new copy).
 */
export async function requireSameSource(
  state: MigrationState,
  source: SourceFingerprint,
  at: string,
): Promise<"recorded" | "same"> {
  const stored = await state.get<SourceFingerprint>(SOURCE);
  if (stored === null) {
    await state.set(SOURCE, source, at);
    return "recorded";
  }
  if (!sameSource(stored, source)) {
    throw new Refused(
      `the target holds a copy of another source (${describeSource(stored)}); ` +
        `this run opened ${describeSource(source)}`,
    );
  }
  return "same";
}

/** The note for a target that had no recorded source and now holds this one. */
export const SOURCE_RECORDED_NOTE =
  "Note: the target had no recorded source (it was copied before sources were recorded); " +
  "the source of this run is recorded now, and later runs must use the same one.";

/**
 * `requireSameSource` for a command given the source it opened (the command line always gives
 * it; undefined: not checked). `note` gets `SOURCE_RECORDED_NOTE` when the source was recorded.
 */
export async function guardSource(
  state: MigrationState,
  source: SourceFingerprint | undefined,
  at: string,
  note?: (line: string) => void,
): Promise<void> {
  if (source === undefined) return;
  if ((await requireSameSource(state, source, at)) === "recorded") note?.(SOURCE_RECORDED_NOTE);
}
