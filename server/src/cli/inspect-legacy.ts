import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig, type LegacyConfig } from "../config.js";
import { insideRepository } from "../cutover/record.js";
import type { ProjectMembership, SurveyRecord, User } from "../domain/types.js";
import {
  formatResourceList,
  listLegacyResources,
  resourceCounts,
  type ResourceListing,
} from "../legacy/resources-source.js";
import { measureLegacyStores, type MeasureOptions } from "../legacy/stats-source.js";
import { formatStats, summariseStats, type StatsMeasurements } from "../legacy/stats.js";
import { createProviders, type ProviderSet } from "../providers/index.js";
import { GUID, safeErrorText, withEnvFile, type CliEnv, type CliIo } from "./common.js";

export type { CliIo } from "./common.js";

export type ParsedArgs =
  | { kind: "run"; user: string; envFile: string | null }
  | { kind: "stats"; envFile: string | null; json: boolean; resultBytes: boolean }
  | { kind: "resources"; out: string; envFile: string | null }
  | { kind: "help" }
  | { kind: "usage-error"; message: string };

export const USAGE = `Usage: pnpm inspect:legacy --user <id|email> [--env-file <path>]
       pnpm inspect:legacy --stats [--json] [--result-bytes] [--env-file <path>]
       pnpm inspect:legacy --resources --out <file> [--env-file <path>]

--user lists the surveys of one user (personal and per project) from the configured store.
STORAGE_PROVIDER must be set (for the local replica pass --env-file docker/azurite.env); a
memory store needs MEMORY_SEED=legacy-fixtures.

--stats prints counts and sizes of the legacy stores: SQL rows, Azure tables by kind, blob
containers. It reads the three LEGACY_* connection strings. Its output holds no names or
values from the data, but production figures are private: keep them out of the repository.

--resources lists the tables, blob containers and file shares of the legacy storage accounts
and the site database's My Surveys tables, as a Markdown list of the resources to remove after
the cutover. It writes the list to --out, which must be a new file outside the repository (the
names are private), and prints only counts.

Read-only: it never writes to a store.

Options:
  --user <id|email>   User GUID or email address
  --stats             Counts and sizes instead of one user's surveys
  --json              With --stats: print the summary as JSON
  --out <file>        With --resources: the new file to write the list to
  --result-bytes      With --stats: also sum the length of every response; reads all
                      response data, so it takes as long as copying it
  --env-file <path>   Load environment variables from this file first;
                      variables already set in the environment win
  --help              Show this text

Exit codes: 0 success, 1 user not found or store error, 2 usage error or no store to inspect`;

const STATS_SWITCHES: readonly string[] = ["--stats", "--json", "--result-bytes"];

export function parseArgs(argv: readonly string[]): ParsedArgs {
  let user: string | null = null;
  let envFile: string | null = null;
  let out: string | null = null;
  const switches = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help") return { kind: "help" };
    // Node reads --env-file anywhere on its command line; the package script ends with "--"
    // so that Node leaves our arguments alone and this tool reports a missing file itself.
    if (arg === "--") continue;
    if (STATS_SWITCHES.includes(arg)) {
      switches.add(arg);
    } else if (arg === "--resources") {
      switches.add(arg);
    } else if (arg === "--user" || arg === "--env-file" || arg === "--out") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { kind: "usage-error", message: `${arg} needs a value` };
      }
      i++;
      if (arg === "--user") user = value;
      else if (arg === "--out") out = value;
      else envFile = value;
    } else {
      return { kind: "usage-error", message: `Unknown argument: ${arg}` };
    }
  }
  const stats = switches.has("--stats");
  if (switches.has("--resources")) {
    if (stats || user !== null) {
      return { kind: "usage-error", message: "Give only one of --user, --stats and --resources" };
    }
    const statsOnly = [...switches].find((name) => STATS_SWITCHES.includes(name));
    if (statsOnly !== undefined) {
      return { kind: "usage-error", message: `${statsOnly} needs --stats` };
    }
    if (out === null) return { kind: "usage-error", message: "--resources needs --out <file>" };
    return { kind: "resources", out, envFile };
  }
  if (out !== null) return { kind: "usage-error", message: "--out needs --resources" };
  if (stats && user !== null) {
    return { kind: "usage-error", message: "Give --user or --stats, not both" };
  }
  if (stats) {
    return {
      kind: "stats",
      envFile,
      json: switches.has("--json"),
      resultBytes: switches.has("--result-bytes"),
    };
  }
  const statsOnly = [...switches][0];
  if (statsOnly !== undefined) {
    return { kind: "usage-error", message: `${statsOnly} needs --stats` };
  }
  if (user === null) return { kind: "usage-error", message: "--user or --stats is required" };
  return { kind: "run", user, envFile };
}

const COLUMNS = ["Id", "Name", "Published", "Archived", "Created", "Updated"] as const;

/** Fixed-width text table of surveys; `(no surveys)` when empty. */
export function formatSurveyTable(surveys: readonly SurveyRecord[]): string {
  if (surveys.length === 0) return "(no surveys)";
  const yesNo = (value: boolean) => (value ? "yes" : "no");
  const rows = surveys.map((s) => [
    s.id,
    s.name,
    yesNo(s.published),
    yesNo(s.archived),
    s.createdAt,
    s.updatedAt,
  ]);
  const widths = COLUMNS.map((title, c) =>
    Math.max(title.length, ...rows.map((r) => r[c]!.length)),
  );
  const line = (cells: readonly string[]) =>
    cells
      .map((cell, c) => cell.padEnd(widths[c]!))
      .join("  ")
      .trimEnd();
  return [line(COLUMNS), ...rows.map(line)].join("\n");
}

export function formatReport(
  user: User,
  providerName: string,
  personal: readonly SurveyRecord[],
  projects: readonly { membership: ProjectMembership; surveys: readonly SurveyRecord[] }[],
): string {
  const parts = [
    `User: ${user.id}  ${user.email}  ${user.displayName}  (provider: ${providerName})`,
    `Personal\n${formatSurveyTable(personal)}`,
    ...projects.map(
      ({ membership, surveys }) =>
        `Project ${membership.project.name} (${membership.project.id}, role ${membership.role})\n${formatSurveyTable(surveys)}`,
    ),
  ];
  return parts.join("\n\n") + "\n";
}

const SET_THE_STORE =
  "Pass --env-file docker/azurite.env for the local replica, or set STORAGE_PROVIDER and the " +
  "variables of that store.";

/**
 * Why the environment names nothing to inspect, or null. Without this check the config defaults
 * to an empty memory store and every user looks missing.
 */
export function storeProblem(env: Readonly<Record<string, string | undefined>>): string | null {
  const provider = env.STORAGE_PROVIDER?.trim();
  if (!provider) return `No store to inspect: STORAGE_PROVIDER is not set. ${SET_THE_STORE}`;
  const seed = env.MEMORY_SEED?.trim();
  if (provider === "memory" && (!seed || seed === "empty")) {
    return (
      "No store to inspect: STORAGE_PROVIDER=memory without MEMORY_SEED=legacy-fixtures is " +
      `empty. ${SET_THE_STORE}`
    );
  }
  return null;
}

export interface StatsDeps {
  /** Default `process.env` (never changed: `--env-file` values go into a copy). */
  readonly env?: CliEnv;
  /** Default `measureLegacyStores`. */
  readonly measure?: (legacy: LegacyConfig, options: MeasureOptions) => Promise<StatsMeasurements>;
  /** Default `listLegacyResources`. */
  readonly listResources?: (legacy: LegacyConfig) => Promise<ResourceListing>;
  /** Default: this repository. `--resources` refuses an output inside it. */
  readonly repoRoot?: string;
}

const REPOSITORY_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const LEGACY_STRINGS = [
  "LEGACY_SQL_CONNECTION_STRING",
  "LEGACY_SURVEYS_STORAGE_CONNECTION_STRING",
  "LEGACY_RESULTS_STORAGE_CONNECTION_STRING",
] as const;

/**
 * The three LEGACY_* connection strings from the environment (and `--env-file`), or the exit
 * code 2 after saying what is missing. Never prints a connection string.
 */
function legacyFrom(
  envFile: string | null,
  baseEnv: CliEnv,
  io: CliIo,
  purpose: string,
): LegacyConfig | 2 {
  let env: CliEnv = baseEnv;
  if (envFile !== null) {
    const loaded = withEnvFile(env, envFile);
    if (loaded === null) {
      io.err(`Cannot read the env file: ${envFile}\n`);
      return 2;
    }
    env = loaded;
  }
  const missing = LEGACY_STRINGS.filter((variable) => !env[variable]?.trim());
  if (missing.length > 0) {
    io.err(
      `Not set: ${missing.join(", ")}. Pass --env-file ` +
        `docker/azurite.env for the local replica, or set them for the stores to ${purpose}.\n`,
    );
    return 2;
  }
  const value = (variable: string) => env[variable]!.trim();
  return {
    sqlConnectionString: value("LEGACY_SQL_CONNECTION_STRING"),
    surveysStorageConnectionString: value("LEGACY_SURVEYS_STORAGE_CONNECTION_STRING"),
    resultsStorageConnectionString: value("LEGACY_RESULTS_STORAGE_CONNECTION_STRING"),
  };
}

/** `--stats`: measures the legacy stores and prints the summary. Never prints a connection string. */
async function runStats(
  args: Extract<ParsedArgs, { kind: "stats" }>,
  io: CliIo,
  deps: StatsDeps,
): Promise<number> {
  const legacy = legacyFrom(args.envFile, deps.env ?? process.env, io, "measure");
  if (legacy === 2) return 2;
  try {
    const measurements = await (deps.measure ?? measureLegacyStores)(legacy, {
      resultBytes: args.resultBytes,
      progress: (line) => io.err(`${line}\n`),
    });
    const summary = summariseStats(measurements);
    io.out(args.json ? `${JSON.stringify(summary, null, 2)}\n` : formatStats(summary));
    return 0;
  } catch (error) {
    io.err(`Error: ${safeErrorText(error)}\n`);
    return 1;
  }
}

/**
 * `--resources`: lists the legacy resources into a new private file outside the repository and
 * prints counts only. The output is checked before anything is read from a store.
 */
async function runResources(
  args: Extract<ParsedArgs, { kind: "resources" }>,
  io: CliIo,
  deps: StatsDeps,
): Promise<number> {
  const target = resolve(args.out);
  if (insideRepository(target, deps.repoRoot ?? REPOSITORY_ROOT)) {
    io.err(
      "--out is inside the repository; write the list outside it (it names private resources)\n",
    );
    return 2;
  }
  if (existsSync(target)) {
    io.err("--out already exists; give a new file so that nothing is overwritten\n");
    return 2;
  }
  const legacy = legacyFrom(args.envFile, deps.env ?? process.env, io, "list");
  if (legacy === 2) return 2;
  let listing: ResourceListing;
  try {
    listing = await (deps.listResources ?? listLegacyResources)(legacy);
  } catch (error) {
    io.err(`Error: ${safeErrorText(error)}\n`);
    return 1;
  }
  try {
    writeFileSync(target, formatResourceList(listing), { flag: "wx" });
  } catch {
    io.err("Cannot write --out: check that its folder exists and the file is new\n");
    return 2;
  }
  io.out(resourceCounts(listing));
  return 0;
}

/** Runs the inspector. Returns the exit code; never throws. Calls only read methods. */
export async function run(
  argv: readonly string[],
  io: CliIo,
  makeProviders: typeof createProviders = createProviders,
  statsDeps: StatsDeps = {},
): Promise<number> {
  const args = parseArgs(argv);
  if (args.kind === "help") {
    io.out(USAGE + "\n");
    return 0;
  }
  if (args.kind === "usage-error") {
    io.err(`${args.message}\n\n${USAGE}\n`);
    return 2;
  }
  if (args.kind === "stats") return runStats(args, io, statsDeps);
  if (args.kind === "resources") return runResources(args, io, statsDeps);
  if (args.envFile !== null) {
    try {
      process.loadEnvFile(args.envFile); // does not override variables that are already set
    } catch {
      io.err(`Cannot read the env file: ${args.envFile}\n`);
      return 2;
    }
  }
  const problem = storeProblem(process.env);
  if (problem !== null) {
    io.err(`${problem}\n`);
    return 2;
  }
  let providers: ProviderSet | null = null;
  try {
    const config = loadConfig(process.env, { skipIdentityRules: true });
    providers = await makeProviders(config, {
      logger: {
        warn: (details, message) => io.err(`warning: ${message} ${JSON.stringify(details)}\n`),
      },
    });
    const user = GUID.test(args.user)
      ? await providers.users.getUser(args.user)
      : await providers.users.findUserByEmail(args.user);
    if (user === null) {
      io.err(`User not found in the ${providers.name} store: ${args.user}\n`);
      return 1;
    }
    const personal = await providers.surveys.listSurveys({ kind: "personal", userId: user.id });
    const memberships = await providers.projects.listUserProjects(user.id);
    const projects = [];
    for (const membership of memberships) {
      const surveys = await providers.surveys.listSurveys({
        kind: "project",
        projectId: membership.project.id,
      });
      projects.push({ membership, surveys });
    }
    io.out(formatReport(user, providers.name, personal, projects));
    return 0;
  } catch (error) {
    io.err(`Error: ${safeErrorText(error)}\n`);
    return 1;
  } finally {
    if (providers) await providers.close().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2), {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}
