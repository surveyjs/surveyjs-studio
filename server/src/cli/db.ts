import { pathToFileURL } from "node:url";
import { openByteStore, type ByteStore } from "../bytes/index.js";
import { loadConfig } from "../config.js";
import { openDatabase, type DatabaseTarget, type SqlDatabase } from "../sql/database.js";
import { withSeedInvitation } from "../providers/seed-invitations.js";
import { legacyFixtureSeed } from "../providers/azure-legacy/fixtures.js";
import {
  DatabaseTooNewError,
  migrate,
  migrationStatus,
  refusingMigrations,
  type AppliedMigration,
  type MigrationStatus,
  type OlderVersions,
} from "../sql/migrator.js";
import { seedSqlStores } from "../sql/seed.js";
import { parseFlags, safeErrorText, withEnvFile, type CliEnv, type CliIo } from "./common.js";

export const USAGE = `Usage: pnpm db:migrate [--env-file <path>]
       pnpm db:status [--env-file <path>] [--json] [--can-start]
       pnpm seed [--env-file <path>]

db:migrate applies the database migrations this version has and the database lacks, in one
transaction (the server also does this when it starts). db:status lists the applied and the
pending migrations, each newer version's migration with its older-versions mark, and writes
nothing. seed migrates, then loads the shared seed (the golden fixtures): each seed survey is
replaced, every other survey stays. With FILES_PATH or FILE_STORE set, it also writes the
fixtures' legacy files to that file store; otherwise it skips them. STORAGE_PROVIDER must be
sqlite or postgres (for the local PostgreSQL run pnpm seed:postgres, which also sets FILES_PATH
to the demo's folder).

This version starts on a database a newer version migrated only when every migration it does
not know is marked older-versions: run (additive); then it starts and logs a warning.

Options:
  --env-file <path>   Load environment variables from this file first;
                      variables already set in the environment win
  --json              db:status: print {"applied","pending","unknown","canStart"} as JSON
                      (applied lists every recorded migration, unknown the newer version's);
                      exit 0 when read
  --can-start         db:status: print one line saying whether this version can start on the
                      database and why; exit 0 when it can, 1 when it would refuse. With
                      --json, the JSON is printed instead of the line
  --help              Show this text

With READ_ONLY=true, db:migrate and seed are refused (exit 2).

Exit codes: 0 success, 1 database error or a database this version cannot start on (a newer
version's migration not marked older-versions: run), 2 usage error, no SQL storage provider or
READ_ONLY=true with db:migrate or seed`;

export interface DbCommandDeps {
  /** Default `process.env` (never changed: `--env-file` values go into a copy). */
  readonly env?: CliEnv;
}

const label = (m: { version: number; name: string }) =>
  `${String(m.version).padStart(4, "0")}-${m.name}`;

/** Where the database is, for people: the SQLite file, or PostgreSQL's host, port and name. */
export function describeTarget(target: DatabaseTarget): string {
  if (target.dialect === "sqlite") return `sqlite, ${target.path}`;
  const url = new URL(target.url);
  return `postgres, ${url.hostname}:${url.port || "5432"}${url.pathname}`;
}

const markText = (mark: OlderVersions | null): string =>
  mark === null ? "no older-versions mark" : `older-versions: ${mark}`;

/** One line: whether this version starts on the database, and why. */
function canStartLine(status: MigrationStatus): string {
  const { pending, unknown } = status;
  if (!status.canStart) {
    const refusing = refusingMigrations(status);
    const list = refusing.map((m) => `${label(m)} (${markText(m.olderVersions)})`).join(", ");
    return `Cannot start: the database has ${refusing.length === 1 ? "a migration" : "migrations"} this version does not know and older versions cannot run on: ${list}.`;
  }
  if (unknown.length > 0) {
    const one = unknown.length === 1;
    return `Can start: the migration${one ? "" : "s"} this version does not know (${unknown.map(label).join(", ")}) ${one ? "is" : "are"} marked older-versions: run.`;
  }
  if (pending.length > 0) {
    return `Can start: this version applies the ${pending.length} pending migration${pending.length === 1 ? "" : "s"}.`;
  }
  return "Can start: the database is up to date.";
}

/** `--json`: the status as one JSON object. */
function statusJson(status: MigrationStatus): string {
  const applied = (m: AppliedMigration) => ({
    version: m.version,
    name: m.name,
    appliedAt: m.appliedAt,
    olderVersions: m.olderVersions,
  });
  return JSON.stringify({
    applied: status.applied.map(applied),
    pending: status.pending.map((m) => ({
      version: m.version,
      name: m.name,
      olderVersions: m.olderVersions,
    })),
    unknown: status.unknown.map(applied),
    canStart: status.canStart,
  });
}

interface StatusOutput {
  readonly json: boolean;
  readonly canStart: boolean;
}

async function status(database: SqlDatabase, io: CliIo, output: StatusOutput): Promise<number> {
  const result = await migrationStatus(database);
  const verdict = result.canStart ? 0 : 1;
  if (output.json) {
    io.out(`${statusJson(result)}\n`);
    return output.canStart ? verdict : 0;
  }
  if (output.canStart) {
    io.out(`${canStartLine(result)}\n`);
    return verdict;
  }
  const { applied, pending, unknown } = result;
  const known = applied.filter((m) => !unknown.includes(m));
  const mark = (m: AppliedMigration) => (m.olderVersions ? `  ${markText(m.olderVersions)}` : "");
  io.out(
    known.length === 0
      ? "Applied: none\n"
      : `Applied:\n${known.map((m) => `  ${label(m)}  ${m.appliedAt}${mark(m)}\n`).join("")}`,
  );
  io.out(
    pending.length === 0
      ? "Pending: none\n"
      : `Pending:\n${pending.map((m) => `  ${label(m)}\n`).join("")}`,
  );
  if (unknown.length === 0) return 0;
  io.out(
    `Applied by a newer version:\n${unknown
      .map((m) => `  ${label(m)}  ${m.appliedAt}  ${markText(m.olderVersions)}\n`)
      .join("")}`,
  );
  if (result.canStart) {
    io.out(`${canStartLine(result)}\n`);
    return 0;
  }
  io.err(`${new DatabaseTooNewError(refusingMigrations(result)[0]!).message}\n`);
  return 1;
}

async function apply(database: SqlDatabase, io: CliIo): Promise<number> {
  const { applied } = await migrate(database, undefined, { warn: (line) => io.err(`${line}\n`) });
  io.out(
    applied.length === 0
      ? "Nothing to apply: the database is up to date.\n"
      : `Applied ${applied.length} migration${applied.length === 1 ? "" : "s"}: ${applied.map(label).join(", ")}\n`,
  );
  return 0;
}

/**
 * `bytes`: the file store for the fixtures' legacy files, or null when neither FILES_PATH nor
 * FILE_STORE is set: the default folder (/data/files, the image's volume) may not exist or be
 * writable here, so the files are skipped then.
 */
async function seed(database: SqlDatabase, bytes: ByteStore | null, io: CliIo): Promise<number> {
  await apply(database, io);
  const report = await seedSqlStores(database, withSeedInvitation(await legacyFixtureSeed()), {
    ...(bytes && { bytes }),
  });
  io.out(`Seeded ${report.surveys} surveys and ${report.projects} projects.\n`);
  if (!bytes) io.out("Legacy files skipped: set FILES_PATH or FILE_STORE to load them.\n");
  return 0;
}

const COMMANDS = ["migrate", "status", "seed"] as const;
type Command = (typeof COMMANDS)[number];

/** How the providers without a database load the shared seed. */
const SEED_ELSEWHERE: Partial<Record<string, string>> = {
  memory: "memory loads the seed at start-up with MEMORY_SEED=legacy-fixtures.",
  "azure-legacy": "azure-legacy loads it into the local replica with pnpm legacy:load.",
};

/** Runs `migrate`, `status` or `seed`. Returns the exit code; never throws. */
export async function run(
  argv: readonly string[],
  io: CliIo,
  deps: DbCommandDeps = {},
): Promise<number> {
  const [first, ...rest] = argv;
  if (first === "--help" || rest.includes("--help")) {
    io.out(USAGE + "\n");
    return 0;
  }
  const command = COMMANDS.find((name) => name === first) as Command | undefined;
  if (command === undefined) {
    io.err(`Unknown command: ${first ?? "(none)"}\n\n${USAGE}\n`);
    return 2;
  }
  const flags = parseFlags(rest, {
    options: ["--env-file"],
    switches: command === "status" ? ["--json", "--can-start"] : [],
  });
  if (flags.kind === "usage-error") {
    io.err(`${flags.message}\n\n${USAGE}\n`);
    return 2;
  }
  const output: StatusOutput = {
    json: flags.kind === "run" && flags.switches.has("--json"),
    canStart: flags.kind === "run" && flags.switches.has("--can-start"),
  };
  let env: CliEnv = deps.env ?? process.env;
  const envFile = flags.kind === "run" ? flags.values["--env-file"] : undefined;
  if (envFile !== undefined) {
    const loaded = withEnvFile(env, envFile);
    if (loaded === null) {
      io.err(`Cannot read the env file: ${envFile}\n`);
      return 2;
    }
    env = loaded;
  }
  const provider = env.STORAGE_PROVIDER?.trim();
  if (provider !== "sqlite" && provider !== "postgres") {
    const elsewhere = command === "seed" ? SEED_ELSEWHERE[provider ?? "memory"] : undefined;
    io.err(
      `STORAGE_PROVIDER must be sqlite or postgres: no other provider has a database.${elsewhere ? ` ${elsewhere}` : ""}\n`,
    );
    return 2;
  }
  let database: SqlDatabase | null = null;
  try {
    const config = loadConfig({ ...env }, { skipIdentityRules: true });
    if (command !== "status" && config.readOnly) {
      io.err(
        `Refused: READ_ONLY=true. Nothing was ${command === "seed" ? "seeded" : "migrated"}.\n`,
      );
      return 2;
    }
    database = openDatabase(config.database!);
    // --json and --can-start print only their answer.
    if (!output.json && !output.canStart) {
      io.out(`Database: ${describeTarget(config.database!)}\n`);
    }
    if (command === "seed") {
      const fileStoreSet = Boolean(env.FILES_PATH?.trim() || env.FILE_STORE?.trim());
      return await seed(database, fileStoreSet ? openByteStore(config.files!) : null, io);
    }
    return command === "migrate" ? await apply(database, io) : await status(database, io, output);
  } catch (error) {
    io.err(`Error: ${safeErrorText(error)}\n`);
    return 1;
  } finally {
    if (database) await database.close().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2), {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}
