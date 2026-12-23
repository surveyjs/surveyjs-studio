/**
 * `migrate:hosted <command>`: the hosted migration tool's command line (design, Decisions). The
 * source (the legacy stores) is only read; the target is Studio's own database and file store.
 *
 *   plan | copy | verify | delta | reconcile | wipe | status
 *
 * Output is counts and ids, never content (rule 6): the summary on stdout, the full report (ids
 * and counts) where `--report` points, the inspection dump (full records) where `--dump` points.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { openByteStore, type ByteStore } from "../bytes/index.js";
import {
  parseFlags,
  readEnvFile,
  safeErrorText,
  withEnvFile,
  type CliEnv,
  type CliIo,
} from "../cli/common.js";
import { ConfigError, loadConfig, type LegacyConfig } from "../config.js";
import { LEGACY_VARIABLES } from "../legacy/endpoint-guard.js";
import { measureLegacyStores } from "../legacy/stats-source.js";
import { createAzureLegacyProviders } from "../providers/azure-legacy/index.js";
import { createSqlProviders } from "../providers/sql.js";
import { openDatabase, type SqlDatabase } from "../sql/database.js";
import {
  migrate,
  migrationStatus,
  refusingMigrations,
  type AppliedMigration,
} from "../sql/migrator.js";
import { runCopy } from "./copy.js";
import { runDelta } from "./delta.js";
import { openDumpWriter, type DumpWriter } from "./dump.js";
import { createReport, type Report } from "./map/report.js";
import {
  acquireLock,
  LOCK_STALE_MS,
  readMigrateStatus,
  recordLastRun,
  type LastRun,
  type LockHandle,
  type MigrateStatus,
} from "./lock.js";
import { changeTimeCheck, MARKS_MARGIN_MS, type HighWaterMarks } from "./marks.js";
import { runPlan } from "./plan.js";
import { runReconcile } from "./reconcile.js";
import { selectSample, type SampleSet } from "./sample.js";
import { parseSkipList } from "./skip.js";
import { describeSource, sourceFingerprint, type SourceFingerprint } from "./source/fingerprint.js";
import { openLegacySource, type LegacySource } from "./source/index.js";
import { probeLegacySource, probeResultsAccount } from "./source/probe.js";
import type { ListingShareReader } from "./source/shares.js";
import type { ChangeTimeDefaults } from "./source/sql.js";
import { createMigrationState, hasMigrationState, Refused, type MigrationState } from "./state.js";
import { openMigrationTarget } from "./target.js";
import { runVerify } from "./verify.js";
import { WipeRefused, wipeTarget } from "./wipe.js";

export const USAGE = `Usage: surveyjs-studio migrate-hosted <command> [options]

Copies the legacy surveyjs.io data into Studio's database and file store, checks the copy, and
keeps it current until the cutover. The legacy stores are only read. Output is counts and ids,
never content; in the repository the command is pnpm migrate:hosted.

Commands:
  plan        Count what a copy would move and estimate its size; writes nothing
  copy        Copy everything (or a sample); a stopped run is resumed by running it again
  verify      Compare the target with the source as of the copy's high-water marks
              (incremental, since the last full verify that passed, after a delta and
              then a reconcile; --full compares everything). Exit 1 on any difference
              (with --no-pending, also on any pending item)
  delta       Copy what changed in the source since the last copy or delta
  reconcile   Remove from the target what the source deleted, and re-map changed surveys
  wipe        Empty the target: every table but schema_migrations and every stored file
  status      Show the target database's pending migrations and whether this version starts
              on it, whether a copy finished, the marks, the last full verify that passed, a
              command still running, and each command's last run; reads only the target

Options:
  --source <env file>   The legacy stores: LEGACY_SQL_CONNECTION_STRING,
                        LEGACY_SURVEYS_STORAGE_CONNECTION_STRING and
                        LEGACY_RESULTS_STORAGE_CONNECTION_STRING. Given, they come from the
                        file only (the environment's are not used); otherwise from the
                        environment
  --target <env file>   The target: STORAGE_PROVIDER (sqlite or postgres), SQLITE_PATH or
                        DATABASE_URL, FILE_STORE, FILES_PATH or S3_*; the environment is not
                        used. Needed by verify, delta, reconcile, wipe and status. copy
                        without it uses a scratch SQLite database and files folder in a new
                        temporary folder, which is printed and left in place
  --sample <share>      Only a share (0 to 1) of the accounts, chosen by a hash of the account id,
                        with their projects (plan, copy, verify, delta, reconcile)
  --include <file>      Accounts always in the sample: a file of account ids (one per line)
  --skip-responses <file>
                        copy, verify, delta, reconcile: surveys whose responses stay behind, a
                        file of survey ids (one per line; blank lines and # comments skipped).
                        Their responses, completion markers and deletion copies are neither
                        read nor copied; the surveys, their history, layouts, views, files and
                        events still move. Give the copy's file to every command after it
  --report <path>       Write the report (ids and counts) as JSON to this file
  --dump <dir>          copy, delta: also write every record, in full, as NDJSON in this folder
                        (full records: private data when the source is production)
  --full                copy: copy surveys again that were copied; verify: compare everything;
                        reconcile: also count every survey's responses
  --deep-sample <n>     verify --full: surveys compared response by response (default 20)
  --deep-max-responses <n>
                        verify: skip that walk for a survey with more responses (default 50000)
  --no-pending          verify: a pending item (a source record changed after the marks) fails
                        the run too (exit 1); the window's verify uses it
  --confirm <name>      wipe: the target's name (the PostgreSQL database name, or the SQLite
                        file's name); wipe refuses without it and without --target
  --even-if-used        wipe: wipe a target that shows use (somebody signed in, or a sign-in
                        other than the migrated one); wipe refuses such a target without it
  --json                status: print it as JSON
  --help                Show this text

Every command but wipe and status prints the source it opened (server, database and account
names) and first checks that every store it reads answers, and that the results account holds
response tables and, of a remote source, is not the surveys account; it refuses (exit 2) a source
that fails a check. copy records the source in the target; verify, delta and reconcile refuse
(exit 2) another source, and a --sample, --include or --skip-responses list other than the copy's;
delta and reconcile refuse a target whose copy has not finished. The report and the progress lines give each
phase's duration.

copy, delta, reconcile, verify and wipe hold the target's run lock while they run: a second of
them on the same target refuses (exit 2) while the first runs, and takes over a lock not renewed
for ${LOCK_STALE_MS / 60_000} minutes (that run stopped). copy, delta, reconcile and verify record
their last run (start, end, exit code, arguments) in the target; status shows it.

Exit codes: 0 done or green, 1 failed or differences found, 2 usage error or refused`;

const COMMANDS = ["plan", "copy", "verify", "delta", "reconcile", "wipe", "status"] as const;
export type Command = (typeof COMMANDS)[number];

const OPTIONS = [
  "--source",
  "--target",
  "--sample",
  "--include",
  "--skip-responses",
  "--report",
  "--dump",
  "--deep-sample",
  "--deep-max-responses",
  "--confirm",
];

export type ParsedArgs =
  | {
      kind: "run";
      command: Command;
      source: string | null;
      target: string | null;
      sample: number | null;
      include: string | null;
      skipResponses: string | null;
      report: string | null;
      dump: string | null;
      full: boolean;
      deepSample: number | null;
      deepMaxResponses: number | null;
      confirm: string | null;
      noPending: boolean;
      evenIfUsed: boolean;
      json: boolean;
    }
  | { kind: "help" }
  | { kind: "usage-error"; message: string };

/** The command: the first argument that is neither a flag nor a flag's value; -1 for none. */
function commandIndex(argv: readonly string[]): number {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") continue;
    if (OPTIONS.includes(arg)) i++;
    else if (!arg.startsWith("--")) return i;
  }
  return -1;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const at = commandIndex(argv);
  const parsed = parseFlags(
    argv.filter((_, i) => i !== at),
    { options: OPTIONS, switches: ["--full", "--no-pending", "--even-if-used", "--json"] },
  );
  if (parsed.kind !== "run") return parsed;
  const command = argv[at];
  if (command === undefined) return { kind: "usage-error", message: "Missing command" };
  if (!(COMMANDS as readonly string[]).includes(command)) {
    return { kind: "usage-error", message: `Unknown command: ${command}` };
  }
  if (parsed.switches.has("--json") && command !== "status") {
    return { kind: "usage-error", message: "--json is for status only" };
  }
  if (
    parsed.values["--skip-responses"] !== undefined &&
    !["copy", "verify", "delta", "reconcile"].includes(command)
  ) {
    return {
      kind: "usage-error",
      message: "--skip-responses is for copy, verify, delta and reconcile",
    };
  }
  const number = (flag: string, whole: boolean): number | null | "bad" => {
    const text = parsed.values[flag]?.trim();
    if (text === undefined) return null;
    const value = Number(text);
    if (text === "" || !Number.isFinite(value) || (whole && !Number.isInteger(value))) return "bad";
    return value;
  };
  const sample = number("--sample", false);
  if (sample === "bad" || (sample !== null && (sample < 0 || sample > 1))) {
    return { kind: "usage-error", message: "--sample must be a number from 0 to 1" };
  }
  const deepSample = number("--deep-sample", true);
  if (deepSample === "bad" || (deepSample !== null && deepSample < 0)) {
    return { kind: "usage-error", message: "--deep-sample must be a whole number, 0 or more" };
  }
  const deepMax = number("--deep-max-responses", true);
  if (deepMax === "bad" || (deepMax !== null && deepMax < 1)) {
    return {
      kind: "usage-error",
      message: "--deep-max-responses must be a whole number, 1 or more",
    };
  }
  const value = (flag: string) => parsed.values[flag] ?? null;
  return {
    kind: "run",
    command: command as Command,
    source: value("--source"),
    target: value("--target"),
    sample,
    include: value("--include"),
    skipResponses: value("--skip-responses"),
    report: value("--report"),
    dump: value("--dump"),
    full: parsed.switches.has("--full"),
    deepSample,
    deepMaxResponses: deepMax,
    confirm: value("--confirm"),
    noPending: parsed.switches.has("--no-pending"),
    evenIfUsed: parsed.switches.has("--even-if-used"),
    json: parsed.switches.has("--json"),
  };
}

/** A target as the tool uses it. */
export interface OpenedTarget {
  database: SqlDatabase;
  bytes: ByteStore;
  /** The local file store's folder; null for S3. */
  localRoot: string | null;
  /** What `wipe --confirm` must say. */
  name: string;
  /** A SQLite file that does not exist (wipe refuses it rather than create one). */
  missing: boolean;
}

export interface MigrateDeps {
  /** Default `process.env`; the source settings come from it (and `--source`). */
  env?: CliEnv;
  /**
   * Default: `probeLegacySource` (every store answers, or a refusal), then `openLegacySource`
   * with `shares`, then `probeResultsAccount` (the results account holds response tables).
   */
  openSource?: (legacy: LegacyConfig) => LegacySource | Promise<LegacySource>;
  /** Default: the database and file store the `--target` file's settings name. */
  openTarget?: (env: Readonly<Record<string, string | undefined>>) => OpenedTarget;
  /** The legacy file shares; undefined: the real ones (the local replica has none: a stub). */
  shares?: ListingShareReader | null;
  /** Default `runVerify`. Tests only. */
  verify?: typeof runVerify;
  /** Default: the process's signals and `process.exit`. Tests only. */
  signals?: SignalHooks;
}

/** The signals that end a run early: Ctrl+C, a stop, and a dropped SSH connection. */
export const RUN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type RunSignal = (typeof RUN_SIGNALS)[number];

export interface SignalHooks {
  on(signal: RunSignal, handler: () => Promise<void>): void;
  off(signal: RunSignal, handler: () => Promise<void>): void;
  exit(code: number): void;
}

const processSignals: SignalHooks = {
  on: (signal, handler) => process.on(signal, handler),
  off: (signal, handler) => process.off(signal, handler),
  exit: (code) => process.exit(code),
};

function openFromSettings(env: Readonly<Record<string, string | undefined>>): OpenedTarget {
  const config = loadConfig({ ...env }, { skipIdentityRules: true });
  if (
    (config.storageProvider !== "sqlite" && config.storageProvider !== "postgres") ||
    config.database === null ||
    config.files === null
  ) {
    throw new ConfigError("STORAGE_PROVIDER: the target must be sqlite or postgres");
  }
  const database = openDatabase(config.database);
  const bytes = openByteStore(config.files);
  const localRoot = config.files.kind === "local" ? config.files.path : null;
  if (config.database.dialect === "sqlite") {
    const { path } = config.database;
    return {
      database,
      bytes,
      localRoot,
      name: basename(path),
      missing: path !== ":memory:" && !existsSync(path),
    };
  }
  const name = decodeURIComponent(new URL(config.database.url).pathname.replace(/^\//, ""));
  return { database, bytes, localRoot, name, missing: false };
}

/** A scratch target in a new temporary folder. */
function openScratch(): { opened: OpenedTarget; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "surveyjs-studio-migrate-"));
  const files = join(dir, "files");
  return {
    dir,
    opened: {
      database: openDatabase({ dialect: "sqlite", path: join(dir, "target.db") }),
      bytes: openByteStore({ kind: "local", path: files }),
      localRoot: files,
      name: "target.db",
      missing: false,
    },
  };
}

const lines = (counts: Record<string, number>): string =>
  Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, n]) => `  ${key}: ${n}\n`)
    .join("");

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function lastLine(command: string, run: LastRun | undefined, status: MigrateStatus): string {
  if (run === undefined) return `Last ${command}: never`;
  const { running } = status;
  const outcome =
    run.exitCode !== undefined
      ? `exit ${run.exitCode}, ${run.startedAt} to ${run.endedAt}`
      : running !== null &&
          running.command === command &&
          running.startedAt === run.startedAt &&
          !status.stale
        ? `running, started ${run.startedAt}`
        : `did not finish (killed, or stopped before it recorded an end), started ${run.startedAt}`;
  return (
    `Last ${command}: ${outcome}` + (run.options.length > 0 ? `, ${run.options.join(" ")}` : "")
  );
}

const migrationLabel = (m: { version: number; name: string }): string =>
  `${String(m.version).padStart(4, "0")}-${m.name}`;

/** The schema line of `status`: the pending migrations, and whether this version starts on it. */
function schemaLine(
  schema: MigrateStatus["schema"],
  refusing: readonly AppliedMigration[],
): string {
  const { pending } = schema;
  const applies =
    pending.length === 0
      ? "up to date"
      : `${pending.length} pending migration${pending.length === 1 ? "" : "s"} ` +
        `(${pending.map(migrationLabel).join(", ")})`;
  const starts = schema.canStart
    ? "this version can start on it"
    : "this version would refuse to start on it (a newer version applied " +
      `${refusing.map(migrationLabel).join(", ")}, not marked older-versions: run)`;
  return `Schema: ${applies}, ${starts}`;
}

/** `status` for a person. */
function statusText(status: MigrateStatus, refusing: readonly AppliedMigration[]): string {
  const { marks, running } = status;
  return (
    [
      schemaLine(status.schema, refusing),
      `Copy finished: ${status.copyComplete?.at ?? "no"}`,
      `Marks: ${marks ? `tables ${marks.tables}, blobs ${marks.blobs} (taken ${marks.takenAt})` : "none"}`,
      `Last green full verify: ${status.fullVerify?.at ?? "none"}`,
      "Running: " +
        (running === null
          ? "nothing"
          : `${running.command} on ${running.host} (pid ${running.pid}), ` +
            `started ${running.startedAt}, renewed ${running.renewedAt}` +
            (status.stale
              ? `; stale: not renewed for ${LOCK_STALE_MS / 60_000} minutes, that run ` +
                "stopped and the next run takes the lock over"
              : "")),
      lastLine("copy", status.last.copy, status),
      lastLine("delta", status.last.delta, status),
      lastLine("reconcile", status.last.reconcile, status),
      lastLine("verify", status.last.verify, status),
    ].join("\n") + "\n"
  );
}

/** What outlives the command's own run: its run lock, and how the target closes after it. */
interface RunSession {
  state: MigrationState | null;
  lock: LockHandle | null;
  /** The command whose last run is recorded when it ends; null: none (wipe empties the table). */
  record: Command | null;
  /** Closes the target's database (after verify, the target providers' close, which closes it). */
  close: (() => Promise<void>) | null;
  /** The signal handler, installed while the lock is held. */
  onSignal: (() => Promise<void>) | null;
  /** `endRun` under way or done (at the end, or on a signal): it runs once. */
  ending: Promise<void> | null;
}

/** The arguments but the command: what a last run records as its options. */
function runOptions(argv: readonly string[]): string[] {
  const at = commandIndex(argv);
  return argv.filter((arg, i) => i !== at && arg !== "--");
}

/**
 * Records the last run and releases the run lock: after the command, before the target's
 * database closes. A failure here is a warning; the command's exit code stands.
 */
function endRun(
  session: RunSession,
  argv: readonly string[],
  code: number,
  io: CliIo,
  signals: SignalHooks,
): Promise<void> {
  session.ending ??= finishRun(session, argv, code, io, signals);
  return session.ending;
}

async function finishRun(
  session: RunSession,
  argv: readonly string[],
  code: number,
  io: CliIo,
  signals: SignalHooks,
): Promise<void> {
  const { state, lock } = session;
  if (state === null || lock === null) return;
  if (session.record !== null) {
    try {
      await recordLastRun(state, session.record, {
        startedAt: lock.startedAt,
        endedAt: new Date().toISOString(),
        exitCode: code,
        options: runOptions(argv),
      });
    } catch (error) {
      io.err(`warning: the run was not recorded: ${safeErrorText(error)}\n`);
    }
  }
  try {
    await lock.release();
  } catch (error) {
    io.err(
      `warning: the run lock was not released (the next run takes it over after ` +
        `${LOCK_STALE_MS / 60_000} minutes): ${safeErrorText(error)}\n`,
    );
  }
  if (session.onSignal !== null) {
    for (const signal of RUN_SIGNALS) signals.off(signal, session.onSignal);
    session.onSignal = null;
  }
}

/**
 * Installs the handler that ends a run on a signal while it holds the lock: the first signal
 * records the run (exit 1) and releases the lock, then exits 1; a second exits at once.
 */
function installSignalHandler(
  session: RunSession,
  argv: readonly string[],
  io: CliIo,
  signals: SignalHooks,
): void {
  let stopping = false;
  const onSignal = async () => {
    if (stopping) {
      signals.exit(1);
      return;
    }
    stopping = true;
    io.err(
      "\nInterrupted: recording the run and releasing the run lock, then exiting " +
        "(interrupt again to exit at once).\n",
    );
    await endRun(session, argv, 1, io, signals);
    signals.exit(1);
  };
  session.onSignal = onSignal;
  for (const signal of RUN_SIGNALS) signals.on(signal, onSignal);
}

/** Runs the command. Returns the exit code; never throws. */
export async function run(
  argv: readonly string[],
  io: CliIo,
  deps: MigrateDeps = {},
): Promise<number> {
  const session: RunSession = {
    state: null,
    lock: null,
    record: null,
    close: null,
    onSignal: null,
    ending: null,
  };
  const signals = deps.signals ?? processSignals;
  let code = 1;
  try {
    code = await runCommand(argv, io, deps, session, signals);
    return code;
  } finally {
    await endRun(session, argv, code, io, signals);
    await session.close?.().catch(() => undefined);
  }
}

async function runCommand(
  argv: readonly string[],
  io: CliIo,
  deps: MigrateDeps,
  session: RunSession,
  signals: SignalHooks,
): Promise<number> {
  const args = parseArgs(argv.includes("--help") ? ["--help"] : argv);
  if (args.kind === "help") {
    io.out(USAGE + "\n");
    return 0;
  }
  if (args.kind === "usage-error") {
    io.err(`${args.message}\n\n${USAGE}\n`);
    return 2;
  }
  const usage = (message: string) => {
    io.err(`${message}\n`);
    return 2;
  };
  const { command } = args;

  // Everything that can be wrong with the arguments is found before anything is opened.
  if (command === "wipe") {
    if (args.target === null) return usage("wipe needs --target: it never wipes a scratch target.");
    if (args.confirm === null || args.confirm.trim() === "") {
      return usage(
        "wipe needs --confirm <target name> (the database name or the SQLite file name).",
      );
    }
  }
  if (command === "status" && args.target === null) {
    return usage("status needs --target: it reads what the migration recorded in a target.");
  }
  if (
    args.target === null &&
    (command === "verify" || command === "delta" || command === "reconcile")
  ) {
    return usage(
      `${command} needs --target: it works on what a copy already put there, and a scratch target is empty.`,
    );
  }
  let include: string[] = [];
  if (args.include !== null) {
    try {
      include = readFileSync(args.include, "utf8")
        .split(/[\s,]+/)
        .filter((id) => id !== "");
    } catch {
      return usage(`Cannot read the include file: ${args.include}`);
    }
  }
  /** The surveys whose responses stay behind (lower-case ids); undefined: none listed. */
  let skipResponses: ReadonlySet<string> | undefined;
  if (args.skipResponses !== null) {
    try {
      skipResponses = new Set(parseSkipList(readFileSync(args.skipResponses, "utf8")));
    } catch {
      return usage(`Cannot read the skip-responses file: ${args.skipResponses}`);
    }
  }
  let targetEnv: Record<string, string | undefined> | null = null;
  if (args.target !== null) {
    targetEnv = withEnvFile({}, args.target);
    if (targetEnv === null) return usage(`Cannot read the env file: ${args.target}`);
  }
  let legacy: LegacyConfig | null = null;
  let fingerprint: SourceFingerprint | undefined;
  if (command !== "wipe" && command !== "status") {
    let env: CliEnv = deps.env ?? process.env;
    if (args.source !== null) {
      // The file's settings, and only those: in the hosted image the app's own (read-write)
      // LEGACY_* are in the environment, and must not stand in for the file's read-only ones.
      const file = readEnvFile(args.source);
      if (file === null) return usage(`Cannot read the env file: ${args.source}`);
      const ignored = LEGACY_VARIABLES.filter(
        (name) => env[name]?.trim() && env[name]?.trim() !== file[name]?.trim(),
      );
      if (ignored.length > 0) {
        io.err(
          `Note: --source is given, so ${ignored.join(", ")} from the environment ` +
            "are not used.\n",
        );
      }
      env = Object.fromEntries(LEGACY_VARIABLES.map((name) => [name, file[name]]));
    }
    const missing = LEGACY_VARIABLES.filter((name) => !env[name]?.trim());
    if (missing.length > 0) {
      return usage(
        `Not set: ${missing.join(", ")}. ` +
          (args.source !== null
            ? `Set them in ${args.source}.`
            : "Set them, or pass --source <env file> (docker/azurite.env for the local replica)."),
      );
    }
    legacy = {
      sqlConnectionString: env.LEGACY_SQL_CONNECTION_STRING!.trim(),
      surveysStorageConnectionString: env.LEGACY_SURVEYS_STORAGE_CONNECTION_STRING!.trim(),
      resultsStorageConnectionString: env.LEGACY_RESULTS_STORAGE_CONNECTION_STRING!.trim(),
    };
    fingerprint = sourceFingerprint(legacy);
    io.out(`Source: ${describeSource(fingerprint)}.\n`);
  }

  const report: Report = createReport();
  let opened: OpenedTarget | null = null;
  let source: LegacySource | null = null;
  let dump: DumpWriter | null = null;
  let changeTimes: ChangeTimeDefaults | null = null;
  try {
    // The source first: a source that does not answer is refused before the target is opened
    // (or created, or migrated).
    if (legacy !== null) {
      const open =
        deps.openSource ??
        (async (l: LegacyConfig) => {
          await probeLegacySource(l, { shares: deps.shares });
          const reading = openLegacySource(l, {
            shares: deps.shares,
            warn: (message) => io.err(`warning: ${message}\n`),
            // A listing page whose answer could not be read, read again: noted, and told now.
            onListingRetry: (operation) => {
              report.note("listing_retried", { operation });
              io.err(`warning: ${operation}: a page could not be read, reading it again\n`);
            },
          });
          try {
            await probeResultsAccount(reading);
          } catch (error) {
            await reading.close();
            throw error;
          }
          return reading;
        });
      source = await open(legacy);
      // The marks' one assumption, checked before the target is opened: a refused copy changes
      // nothing.
      if (command === "plan" || command === "copy") {
        changeTimes = await source.changeTimeDefaults();
        const check = changeTimeCheck(changeTimes);
        io.out(`${check.summary}\n`);
        if (command === "copy" && check.refusal !== null) {
          return usage(`Refused: ${check.refusal}. Nothing was changed.`);
        }
      }
    }

    if (command !== "plan") {
      if (targetEnv !== null) {
        opened = (deps.openTarget ?? openFromSettings)(targetEnv);
      } else {
        const scratch = openScratch();
        opened = scratch.opened;
        io.out(
          `No --target: using a scratch target in ${scratch.dir} (target.db and files/); ` +
            "it is left in place, delete the folder when done.\n",
        );
      }
      const { database } = opened;
      session.close = () => database.close();
    }

    /**
     * Takes the target's run lock for the command (refused while another run holds it), ends the
     * run cleanly on a signal while it is held, and, for a command whose runs are recorded, writes
     * the run's start as its `last:` entry: a run killed outright reads as not finished.
     */
    const lockTarget = async (database: SqlDatabase, record: boolean): Promise<void> => {
      const state = createMigrationState(database.db, database.dialect);
      session.lock = await acquireLock(state, command, {
        warn: (line) => io.err(`warning: ${line}\n`),
      });
      session.state = state;
      installSignalHandler(session, argv, io, signals);
      if (record) {
        session.record = command;
        await recordLastRun(state, command, {
          startedAt: session.lock.startedAt,
          options: runOptions(argv),
        });
      }
    };

    if (command === "status") {
      const target = opened!;
      if (target.missing) {
        return usage(`Refused: the target database ${target.name} does not exist.`);
      }
      const { db, dialect } = target.database;
      if (!(await hasMigrationState(db, dialect))) {
        return usage(
          `Refused: ${target.name} is not a migration target (it has no migration state): ` +
            "run copy into it first.",
        );
      }
      // The schema of the --target database (never migrated here: status writes nothing).
      const schema = await migrationStatus(target.database);
      const status: MigrateStatus = {
        ...(await readMigrateStatus(createMigrationState(db, dialect))),
        schema: {
          pending: schema.pending.map(({ version, name }) => ({ version, name })),
          canStart: schema.canStart,
        },
      };
      io.out(
        args.json
          ? `${JSON.stringify(status, null, 2)}\n`
          : statusText(status, refusingMigrations(schema)),
      );
      return 0;
    }

    if (command === "wipe") {
      const target = opened!;
      if (target.name.trim() === "") {
        return usage(
          "Refused: the target names no database (DATABASE_URL without a database name). " +
            "Nothing was changed.",
        );
      }
      if (target.name !== args.confirm) {
        return usage(
          `Refused: --confirm does not match the target's name (${target.name}). ` +
            "Nothing was changed.",
        );
      }
      if (target.missing) {
        return usage(`Refused: the target database ${target.name} does not exist.`);
      }
      const result = await wipeTarget(target.database, target.bytes, {
        localRoot: target.localRoot,
        evenIfUsed: args.evenIfUsed,
        // Its checks passed: the lock is taken before the first delete (and goes with the table).
        beforeDelete: () => lockTarget(target.database, false),
      });
      io.out(
        `Wiped ${target.name}: ${result.rows} rows in ${result.tables} tables, ` +
          `${result.files} stored files deleted` +
          (result.strayFiles === null
            ? " (S3: only the files the database names; other objects in the bucket are not listed or touched)"
            : `, ${result.strayFiles} stray files under the folder removed`) +
          ".\n",
      );
      return 0;
    }

    if (opened !== null) {
      await migrate(opened.database, undefined, { warn: (line) => io.err(`${line}\n`) });
      await lockTarget(opened.database, true);
    }
    if (source === null) throw new Error("unreachable: no source");

    let sample: SampleSet | undefined;
    if (args.sample !== null || args.include !== null) {
      sample = await selectSample(source, args.sample ?? 0, include, report);
      io.out(
        `Sample: ${sample.accounts.size} accounts, ${sample.projects.size} projects, ` +
          `${sample.surveys.size} surveys.\n`,
      );
    }
    const progress = (line: string) => io.err(`${line}\n`);
    if (args.dump !== null && (command === "copy" || command === "delta")) {
      dump = openDumpWriter(args.dump);
    }
    if (skipResponses) {
      io.out(`Responses left behind: ${skipResponses.size} listed surveys.\n`);
    }
    const sampled = {
      ...(sample && { sample }),
      ...(skipResponses && { skipResponses }),
    };
    const dumped = dump ? { dump } : {};
    const fingerprinted = fingerprint ? { fingerprint } : {};

    if (command === "plan") {
      const plan = await runPlan(source, {
        ...sampled,
        measure: () => measureLegacyStores(legacy!, { resultBytes: false, progress }),
      });
      const v = plan.volumes;
      io.out(
        `Plan: ${v.users} users (${v.usersWithAccessKey} with an access key), ` +
          `${v.surveys} surveys, ${v.projects} projects, ${v.members} members.\n`,
      );
      if (plan.sample) {
        io.out(
          `Plan sample: ${plan.sample.surveys.length} surveys, ` +
            `${plan.sample.keyHashes.length} access keys.\n`,
        );
      }
      if (plan.estimate) io.out(`Estimate: ${JSON.stringify(plan.estimate)}\n`);
      if (args.report !== null) {
        writeJson(args.report, { plan, changeTimes, ...(report.toJSON() as object) });
      }
      return 0;
    }

    const target = openMigrationTarget(opened!.database, opened!.bytes);
    let ok = true;
    let verifiedMarks: HighWaterMarks | null = null;
    if (command === "copy") {
      await runCopy(source, target, {
        report,
        ...sampled,
        ...dumped,
        ...fingerprinted,
        full: args.full,
        progress,
      });
    } else if (command === "delta") {
      await runDelta(source, target, { report, ...sampled, ...dumped, ...fingerprinted, progress });
    } else if (command === "reconcile") {
      await runReconcile(source, target, {
        report,
        ...sampled,
        ...fingerprinted,
        full: args.full,
        progress,
      });
    } else {
      const sourceProviders = createAzureLegacyProviders(legacy!, {
        patientReads: true,
        ...(deps.shares !== undefined && { legacyShares: deps.shares }),
      });
      const targetProviders = createSqlProviders(opened!.database, {
        bytes: opened!.bytes,
        localAccounts: true,
      });
      // Closes the target's database too: after the last run is recorded and the lock released.
      session.close = () => targetProviders.close();
      try {
        // The marks this verify compares as of (the --no-pending note names them).
        verifiedMarks = await target.state.get<HighWaterMarks>("marks");
        ({ ok } = await (deps.verify ?? runVerify)(
          source,
          sourceProviders,
          targetProviders,
          target,
          {
            full: args.full,
            ...sampled,
            deepSample: args.deepSample ?? 20,
            ...(args.deepMaxResponses !== null && { deepMaxResponses: args.deepMaxResponses }),
            ...fingerprinted,
            report,
            progress,
          },
        ));
      } finally {
        await sourceProviders.close().catch(() => undefined);
      }
    }

    const counts = report.counts();
    const total = (prefix: string) =>
      Object.entries(counts)
        .filter(([key]) => key.startsWith(prefix))
        .reduce((sum, [, n]) => sum + n, 0);
    const differences = total("difference:");
    const pending = total("pending:");
    // The window's verify: a record changed after the marks means the source was not frozen.
    if (command === "verify" && args.noPending && pending > 0) {
      if (ok && differences === 0) {
        // Pending only: most likely writes of the live service from just before the freeze,
        // which the marks (taken a margin back of the source's clocks) still count as after.
        const marks = verifiedMarks;
        io.err(
          (marks
            ? `The pending items changed after the marks (tables ${marks.tables}, ` +
              `blobs ${marks.blobs}; taken ${marks.takenAt}). `
            : "The pending items changed after the marks. ") +
            `In the window the final delta must start at least ${MARKS_MARGIN_MS / 60_000} ` +
            "minutes after the freeze (the marks' margin, plus any storage clock skew), or " +
            "the last writes before the freeze stay pending.\n",
        );
      }
      ok = false;
    }
    io.out(
      command === "verify"
        ? `verify${args.full ? " --full" : ""}: ${ok ? "OK" : "FAILED"}, ` +
            `${differences} differences, ${pending} pending\n`
        : `${command}: done\n`,
    );
    if (Object.keys(counts).length > 0) io.out(`Report counts:\n${lines(counts)}`);
    if (args.report !== null) {
      writeJson(args.report, report.toJSON());
      io.out(`Report written to ${args.report}\n`);
    }
    return ok ? 0 : 1;
  } catch (error) {
    if (error instanceof WipeRefused) return usage(`Refused: ${error.message}`);
    if (error instanceof Refused) return usage(`Refused: ${error.message}. Nothing was changed.`);
    if (error instanceof ConfigError) return usage(`Error: ${error.message}`);
    io.err(`Error: ${safeErrorText(error)}\n`);
    return 1;
  } finally {
    await dump?.close().catch(() => undefined);
    await source?.close().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2), {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}
