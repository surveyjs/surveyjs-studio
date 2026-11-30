import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql, type Kysely } from "kysely";
import type { SqlDatabase, SqlDialectName } from "./database.js";
import type { DatabaseSchema } from "./schema.js";
import { isoOf } from "./values.js";

/**
 * Whether older versions still run on the database after a migration (ADR 0024, changed
 * 2026-11-27): `run` for an additive one (new tables, new nullable or defaulted columns, new
 * indexes), `refuse` for anything an older version would misread. No mark (null) counts as
 * `refuse`: 0001–0012, and rows written before `schema_migrations` had the column.
 */
export type OlderVersions = "run" | "refuse";

/** One plain-SQL migration file, `NNNN-name.sql` (ADR 0024). */
export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  /** The file's `-- older-versions:` header line. */
  readonly olderVersions: OlderVersions | null;
}

export interface AppliedMigration {
  readonly version: number;
  readonly name: string;
  /** ISO 8601 UTC. */
  readonly appliedAt: string;
  /** As recorded when it was applied. */
  readonly olderVersions: OlderVersions | null;
}

export interface MigrationStatus {
  /** Every migration `schema_migrations` records, the unknown ones included. */
  readonly applied: readonly AppliedMigration[];
  /** Known to this version, not applied yet: the next start (or `db:migrate`) applies them. */
  readonly pending: readonly Migration[];
  /** Applied, but unknown to this version: a newer version migrated the database. */
  readonly unknown: readonly AppliedMigration[];
  /** This version starts on the database: nothing is unknown, or every unknown one is `run`. */
  readonly canStart: boolean;
}

export interface MigrationRun {
  readonly applied: readonly Migration[];
}

/** The database was migrated by a newer version of the app (S6). */
export class DatabaseTooNewError extends Error {
  constructor(migration: AppliedMigration) {
    super(
      `The database has migration ${label(migration)}, which this version of SurveyJS Studio does not know: a newer version migrated it. Run that version or a newer one.`,
    );
    this.name = "DatabaseTooNewError";
  }
}

/** A recorded migration and this version's file of that number have different names. */
export class MigrationMismatchError extends Error {
  constructor(recorded: AppliedMigration, known: Migration) {
    super(
      `Migration ${pad(known.version)} is recorded as ${label(recorded)}, but this version calls it ${label(known)}.`,
    );
    this.name = "MigrationMismatchError";
  }
}

const pad = (version: number): string => String(version).padStart(4, "0");
const label = (m: { version: number; name: string }): string => `${pad(m.version)}-${m.name}`;

/** The unknown migrations that keep this version from starting: every one not marked `run`. */
export const refusingMigrations = (status: MigrationStatus): AppliedMigration[] =>
  status.unknown.filter((m) => m.olderVersions !== "run");

/** What a start logs on a database whose unknown migrations are all marked `run`. */
export function unknownMigrationsWarning(unknown: readonly AppliedMigration[]): string {
  const one = unknown.length === 1;
  return `The database has migration${one ? "" : "s"} ${unknown.map(label).join(", ")}, which this version of SurveyJS Studio does not know: a newer version applied ${one ? "it" : "them"}. ${one ? "It is" : "They are"} marked older-versions: run, so this version starts on ${one ? "it" : "them"}.`;
}

const MARK = /^\s*--\s*older-versions:\s*(run|refuse)\s*$/;

/**
 * The mark of a migration file: a `-- older-versions: run` or `-- older-versions: refuse` line
 * anywhere in the comment block before the first statement. Null without one.
 */
export function olderVersionsOf(text: string): OlderVersions | null {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    if (!/^\s*--/.test(line)) return null;
    const match = MARK.exec(line);
    if (match) return match[1] as OlderVersions;
  }
  return null;
}

/** The last migration written before the mark existed: 0001–0012 stay unmarked (count as `refuse`). */
export const LAST_UNMARKED_MIGRATION = 12;

/**
 * What breaks the declaration rule in the two dialects' migrations after 0012: a file without a
 * mark, different marks for one version, or a version only one dialect has. Empty when it holds.
 */
export function undeclaredOlderVersions(
  sqlite: readonly Migration[],
  postgres: readonly Migration[],
): string[] {
  const later = (migrations: readonly Migration[]) =>
    new Map(
      migrations.filter((m) => m.version > LAST_UNMARKED_MIGRATION).map((m) => [m.version, m]),
    );
  const dialects = { sqlite: later(sqlite), postgres: later(postgres) };
  const versions = [...new Set([...dialects.sqlite.keys(), ...dialects.postgres.keys()])].sort(
    (a, b) => a - b,
  );
  const problems: string[] = [];
  for (const version of versions) {
    const s = dialects.sqlite.get(version);
    const p = dialects.postgres.get(version);
    if (!s || !p) {
      problems.push(`${label((s ?? p)!)}: only in ${s ? "sqlite" : "postgres"}`);
      continue;
    }
    if (s.olderVersions === null) problems.push(`sqlite/${label(s)}: no older-versions mark`);
    if (p.olderVersions === null) problems.push(`postgres/${label(p)}: no older-versions mark`);
    if (
      s.olderVersions !== null &&
      p.olderVersions !== null &&
      s.olderVersions !== p.olderVersions
    ) {
      problems.push(
        `${label(s)}: older-versions is ${s.olderVersions} in sqlite but ${p.olderVersions} in postgres`,
      );
    }
  }
  return problems;
}

const asOlderVersions = (value: unknown): OlderVersions | null =>
  value === "run" || value === "refuse" ? value : null;

/** `server/sql`: one folder per dialect. */
const MIGRATIONS_ROOT = fileURLToPath(new URL("../../sql/", import.meta.url));

const FILE_NAME = /^(\d{4})-([a-z0-9-]+)\.sql$/;

/** The dialect's migration files, in version order; refuses gaps, duplicates and bad names. */
export function loadMigrations(dialect: SqlDialectName, root = MIGRATIONS_ROOT): Migration[] {
  const folder = join(root, dialect);
  const migrations = readdirSync(folder)
    .filter((file) => file.endsWith(".sql"))
    .map((file) => {
      const match = FILE_NAME.exec(file);
      if (!match) throw new Error(`Migration file names are NNNN-name.sql: ${file}`);
      const text = readFileSync(join(folder, file), "utf8");
      return {
        version: Number(match[1]),
        name: match[2]!,
        sql: text,
        olderVersions: olderVersionsOf(text),
      };
    })
    .sort((a, b) => a.version - b.version);
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      const previous = index === 0 ? "the start" : pad(migrations[index - 1]!.version);
      throw new Error(
        `Migrations must be numbered 0001, 0002, … without gaps: ${label(migration)}.sql follows ${previous}`,
      );
    }
  });
  return migrations;
}

/**
 * The statements of a migration file: split where a `;` ends a line (ADR 0024), with `--` comment
 * lines and blank lines dropped. A file never puts a `;` at the end of a line inside a statement.
 */
export function splitStatements(text: string): string[] {
  return text
    .split(/;[ \t]*(?:\r?\n|$)/)
    .map((chunk) =>
      chunk
        .split(/\r?\n/)
        .filter((line) => !/^\s*--/.test(line))
        .join("\n")
        .trim(),
    )
    .filter((statement) => statement !== "");
}

/** A constant key for PostgreSQL's advisory lock: the migrator's own, held until commit. */
const POSTGRES_LOCK_KEY = 4_211_201;

const createTable = (dialect: SqlDialectName) =>
  sql.raw(
    `create table if not exists schema_migrations (version integer primary key, name text not null, applied_at ${
      dialect === "postgres" ? "timestamptz(3)" : "text"
    } not null, older_versions text)`,
  );

/**
 * A database an older build migrated has `schema_migrations` without `older_versions`. PostgreSQL
 * adds it with `if not exists` to the table the search path finds (introspection would look in
 * every schema); SQLite has no `if not exists` for a column, so it looks first.
 */
async function addOlderVersionsColumn(
  db: Kysely<DatabaseSchema>,
  dialect: SqlDialectName,
): Promise<void> {
  if (dialect === "postgres") {
    await sql`alter table schema_migrations add column if not exists older_versions text`.execute(
      db,
    );
    return;
  }
  const tables = await db.introspection.getTables();
  const table = tables.find((t) => t.name === "schema_migrations");
  if (table?.columns.some((column) => column.name === "older_versions")) return;
  await sql`alter table schema_migrations add column older_versions text`.execute(db);
}

/** Reads `schema_migrations` with or without the `older_versions` column (`select *`). */
async function readApplied(db: Kysely<DatabaseSchema>): Promise<AppliedMigration[]> {
  const rows = await db.selectFrom("schema_migrations").selectAll().orderBy("version").execute();
  return rows.map((row) => ({
    version: Number(row.version),
    name: row.name,
    appliedAt: isoOf(row.applied_at),
    olderVersions: asOlderVersions(row.older_versions),
  }));
}

function compare(
  applied: readonly AppliedMigration[],
  migrations: readonly Migration[],
): MigrationStatus {
  const known = new Map(migrations.map((m) => [m.version, m]));
  const done = new Set(applied.map((m) => m.version));
  const unknown = applied.filter((m) => !known.has(m.version));
  return {
    applied,
    pending: [...migrations]
      .filter((m) => !done.has(m.version))
      .sort((a, b) => a.version - b.version),
    unknown,
    canStart: unknown.every((m) => m.olderVersions === "run"),
  };
}

/**
 * Which migrations the database has, and which it lacks. Writes nothing; also reads a
 * `schema_migrations` an older build wrote (without `older_versions`).
 */
export async function migrationStatus(
  database: SqlDatabase,
  migrations: readonly Migration[] = loadMigrations(database.dialect),
): Promise<MigrationStatus> {
  const tables = await database.db.introspection.getTables();
  const exists = tables.some((table) => table.name === "schema_migrations");
  return compare(exists ? await readApplied(database.db) : [], migrations);
}

/**
 * Applies the pending migrations in version order, all in one transaction under the migrator's
 * lock (SQLite: `BEGIN IMMEDIATE`; PostgreSQL: an advisory transaction lock), so two servers
 * starting together apply each migration once and a failure leaves the database as it was.
 * Before it changes anything it refuses a database a newer version migrated with a migration not
 * marked `run` (DatabaseTooNewError), and a recorded migration whose name differs
 * (MigrationMismatchError). With only `run`-marked unknown migrations it goes on and, after the
 * commit, calls `options.warn` naming them. It adds `older_versions` to `schema_migrations` when
 * missing and records each applied migration's mark there.
 */
export async function migrate(
  database: SqlDatabase,
  migrations: readonly Migration[] = loadMigrations(database.dialect),
  options: { readonly warn?: (message: string) => void } = {},
): Promise<MigrationRun> {
  return database.db.connection().execute(async (db) => {
    if (database.dialect === "sqlite") {
      await sql`begin immediate`.execute(db);
    } else {
      await sql`begin`.execute(db);
      await sql`select pg_advisory_xact_lock(${POSTGRES_LOCK_KEY})`.execute(db);
    }
    let status: MigrationStatus;
    try {
      await createTable(database.dialect).execute(db);
      await addOlderVersionsColumn(db, database.dialect);
      status = compare(await readApplied(db), migrations);
      const refusing = refusingMigrations(status);
      if (refusing.length > 0) throw new DatabaseTooNewError(refusing[0]!);
      const known = new Map(migrations.map((m) => [m.version, m]));
      for (const recorded of status.applied) {
        const migration = known.get(recorded.version);
        if (migration && migration.name !== recorded.name) {
          throw new MigrationMismatchError(recorded, migration);
        }
      }
      for (const migration of status.pending) {
        for (const statement of splitStatements(migration.sql)) {
          await sql.raw(statement).execute(db);
        }
        await db
          .insertInto("schema_migrations")
          .values({
            version: migration.version,
            name: migration.name,
            applied_at: new Date().toISOString(),
            older_versions: migration.olderVersions,
          })
          .execute();
      }
      await sql`commit`.execute(db);
    } catch (error) {
      await sql`rollback`.execute(db);
      throw error;
    }
    if (status.unknown.length > 0) options.warn?.(unknownMigrationsWarning(status.unknown));
    return { applied: status.pending };
  });
}
