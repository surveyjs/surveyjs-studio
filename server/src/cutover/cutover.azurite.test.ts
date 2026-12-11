import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TableServiceClient } from "@azure/data-tables";
import { BlobServiceClient } from "@azure/storage-blob";
import type { FastifyInstance } from "fastify";
import sql from "mssql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildBridge } from "../../../bridge/src/app.js";
import { loadSettings as loadBridgeSettings } from "../../../bridge/src/settings.js";
import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";
import { hashCredential, lastFour, newApiTokenValue } from "../credentials/format.js";
import { localTableClient } from "../legacy/local-clients.js";
import { replicaConfig, replicaEnv } from "../legacy/replica-env.js";
import { LOCK, type MigrateStatus, type RunLock } from "../migrate/lock.js";
import { MARKS_MARGIN_MS } from "../migrate/marks.js";
import { createMigrationState } from "../migrate/state.js";
import { createAzureLegacyProviders } from "../providers/azure-legacy/index.js";
import { LEGACY_SQL_TABLES, legacyFixtureSeed } from "../providers/azure-legacy/fixtures.js";
import { API_TOKENS_TABLE } from "../providers/azure-legacy/writes.js";
import { createProviders } from "../providers/index.js";
import { OWNER_ID, surveyDraft, surveyFeedback } from "../providers/suite/expected.js";
import type { ProviderSet } from "../providers/types.js";
import { openDatabase, type SqlDatabase } from "../sql/database.js";
import { run as runCutoverCli } from "./cli.js";
import type { RecordEntry } from "./record.js";
import { serverCommands } from "./server-commands.js";
import { loadSettings, type CutoverSettings } from "./settings.js";
import type { CutoverCommands } from "./steps.js";

// Runs in the `providers-azurite` Vitest project: the cutover window end to end, from the local
// replica to a SQLite target. Each scenario copies the replica into a new target and runs
// `verify --full` (through the real `surveyjs-studio` command, as a child process), then starts
// the new Studio on the target and the bridge in front of it. Today's Studio runs on the replica
// with READ_ONLY=true, the old service is a closed loopback port, and `demoapi` is a stand-in
// answering the forwarded path. The cutover itself is the real `pnpm cutover` (its settings file,
// its record outside the repository, the real HTTP checks), with CUTOVER_REMOTE empty, so every
// server command runs the real `surveyjs-studio` as a child process; only the answers are typed by
// the test, and the freeze margin passes on a virtual clock (the deps' `now` and `sleep`).
//
// As the migration tool's replica tests do, the provider's own token rows and the users' editor
// files of no survey are taken out of the replica for the run (the copy takes neither, so verify
// needs both stores empty) and put back afterwards.
//
// The real clock: `delta` takes its marks from the storage service's clock, a margin
// (MARKS_MARGIN_MS) back, and `verify --no-pending` fails on any source change after them. The
// global setup has just loaded the fixtures, so every replica row is a change of the last
// minutes. In the window the source is frozen at least that margin before the final delta (the
// window rule); here the replica is the frozen source, so beforeAll waits until its last write
// is a margin (and a few seconds of slack) old. No scenario writes to the replica after that.

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
/** Forward slashes: the settings' server paths take no backslash (Node takes both on Windows). */
const slashes = (path: string) => path.replaceAll("\\", "/");
const SOURCE_ENV = slashes(join(repoRoot, "docker", "azurite.env"));
const FORWARDED_PATH = "/forwarded/check";
/** The window's slowest step runs a handful of child processes. */
const SCENARIO_TIMEOUT = 300_000;

const config = replicaConfig();
const blobService = BlobServiceClient.fromConnectionString(config.surveysStorageConnectionString);
const tokens = localTableClient(
  config.surveysStorageConnectionString,
  API_TOKENS_TABLE,
  "LEGACY_SURVEYS_STORAGE_CONNECTION_STRING",
);
const filesContainer = blobService.getContainerClient("my-surveys-files");

let tokenRows: Record<string, unknown>[] = [];
let userFiles: {
  name: string;
  content: Buffer;
  metadata: Record<string, string>;
  type?: string;
}[] = [];
const folders: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
let todayStudioUrl = "";
let oldServiceUrl = "";
let demoapiUrl = "";
let accessKey = "";

const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "surveyjs-studio-cutover-e2e-"));
  folders.push(dir);
  return dir;
};

const origin = (server: { address(): AddressInfo | string | null }): string =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  closers.push(() => app.close());
  return origin(app.server);
}

/** A loopback port nothing listens on: the stopped old service (connection refused). */
async function closedPort(): Promise<string> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = origin(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return url;
}

/** The stand-in for `demoapi`: answers the forwarded path, 404 for anything else. */
async function demoapiStandIn(): Promise<string> {
  const server: Server = createServer((request, response) => {
    const ok = request.url === FORWARDED_PATH;
    response.writeHead(ok ? 200 : 404, { "content-type": "text/plain" });
    response.end(ok ? "forwarded" : "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return origin(server);
}

/** Every SQL row, table entity (with its etag) and blob (with its etag) of the replica. */
async function replicaSnapshot(): Promise<Record<string, string[]>> {
  const snapshot: Record<string, string[]> = {};
  const pool = await new sql.ConnectionPool(config.sqlConnectionString).connect();
  try {
    for (const table of LEGACY_SQL_TABLES) {
      // Table names come from the fixtures' fixed list, never from input.
      const { recordset } = await pool.request().query(`SELECT * FROM dbo.${table}`);
      snapshot[`sql/${table}`] = recordset.map((row) => JSON.stringify(row)).sort();
    }
  } finally {
    await pool.close();
  }
  // Both storage settings; one account named by both (as the replica's are) is read once.
  const accounts = new Map<string, string>();
  for (const [variable, connectionString] of [
    ["LEGACY_SURVEYS_STORAGE_CONNECTION_STRING", config.surveysStorageConnectionString],
    ["LEGACY_RESULTS_STORAGE_CONNECTION_STRING", config.resultsStorageConnectionString],
  ] as const) {
    if (!accounts.has(connectionString)) accounts.set(connectionString, variable);
  }
  for (const [connectionString, variable] of accounts) {
    const tableService = TableServiceClient.fromConnectionString(connectionString, {
      allowInsecureConnection: true,
    });
    for await (const table of tableService.listTables()) {
      const name = table.name ?? "";
      const client = localTableClient(connectionString, name, variable);
      const rows: string[] = [];
      for await (const entity of client.listEntities()) {
        rows.push(`${entity.partitionKey}/${entity.rowKey}/${entity.etag}`);
      }
      snapshot[`${variable}/table/${name}`] = rows.sort();
    }
    const blobs = BlobServiceClient.fromConnectionString(connectionString);
    for await (const container of blobs.listContainers()) {
      const names: string[] = [];
      for await (const blob of blobs.getContainerClient(container.name).listBlobsFlat()) {
        names.push(`${blob.name}/${blob.properties.etag}`);
      }
      snapshot[`${variable}/blob/${container.name}`] = names.sort();
    }
  }
  return snapshot;
}

/**
 * The storage service's clock (Azurite stamps the table and blob change times; one process
 * serves both), from the Date header of an answer: whole seconds, rounded down.
 */
async function storageClock(): Promise<number> {
  const answer = await blobService.getProperties();
  const date = Date.parse(answer._response.headers.get("date") ?? "");
  if (!Number.isFinite(date)) throw new Error("the storage service sent no Date header");
  return date;
}

/** The virtual clock of one window: `sleep` moves it on, and ages a held run lock as much. */
function virtualClock(target: SqlDatabase) {
  let offset = 0;
  const state = createMigrationState(target.db, "sqlite");
  return {
    now: () => new Date(Date.now() + offset),
    async sleep(ms: number) {
      offset += ms;
      // A lease the killed command left: the time the cutover waited passes for it too.
      const lock = await state.get<RunLock>(LOCK);
      if (lock !== null) {
        const renewedAt = new Date(Date.parse(lock.renewedAt) - ms).toISOString();
        await state.set(LOCK, { ...lock, renewedAt }, renewedAt);
      }
    },
  };
}

type Window = {
  dir: string;
  settingsFile: string;
  settings: CutoverSettings;
  targetEnv: string;
  database: SqlDatabase;
  commands: ReturnType<typeof serverCommands>;
  clock: ReturnType<typeof virtualClock>;
  /** Runs one `pnpm cutover`, the answers typed in order; the questions it asked and its output. */
  cutover(
    record: string,
    answers: string[],
    options?: { resume?: boolean; settingsFile?: string; commands?: CutoverCommands },
  ): Promise<{ code: number; out: string; err: string; questions: string[] }>;
  status(): Promise<MigrateStatus>;
};

/**
 * A copied and fully verified target, the new Studio on it, the bridge, and the settings.
 * `skipResponses`: surveys whose responses the copy leaves behind (`--skip-responses`, and
 * `CUTOVER_SKIP_RESPONSES` in the settings).
 */
async function openWindow(options: { skipResponses?: string[] } = {}): Promise<Window> {
  const dir = folder();
  const sqlitePath = join(dir, "target.db");
  const filesPath = join(dir, "files");
  const targetEnv = slashes(join(dir, "target.env"));
  writeFileSync(
    targetEnv,
    `STORAGE_PROVIDER=sqlite\nSQLITE_PATH=${slashes(sqlitePath)}\nFILE_STORE=local\nFILES_PATH=${slashes(filesPath)}\n`,
  );
  const commands = serverCommands({ remote: [] });
  const migrate = (command: string, ...extra: string[]) =>
    commands.run([
      "migrate-hosted",
      command,
      "--source",
      SOURCE_ENV,
      "--target",
      targetEnv,
      ...extra,
    ]);
  const skipFile = slashes(join(dir, "skip-responses.txt"));
  const skipping: string[] = [];
  if (options.skipResponses) {
    writeFileSync(skipFile, options.skipResponses.map((id) => `${id}\n`).join(""));
    skipping.push("--skip-responses", skipFile);
  }
  const copied = await migrate("copy", ...skipping);
  expect(copied.exitCode, copied.stderr).toBe(0);
  const verified = await migrate("verify", "--full", ...skipping);
  expect(verified.stdout, verified.stderr).toMatch(/verify --full: OK, 0 differences/);
  expect(verified.exitCode).toBe(0);

  // The new Studio on the target, as the hosted edition runs it (the users from the database).
  const webRoot = join(dir, "web");
  mkdirSync(webRoot);
  writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>Studio</title>");
  const loaded = loadConfig({
    NODE_ENV: "test",
    STORAGE_PROVIDER: "sqlite",
    SQLITE_PATH: sqlitePath,
    FILE_STORE: "local",
    FILES_PATH: filesPath,
    USER_DIRECTORY: "local",
    IDENTITY_PROVIDER: "dev",
    WEB_ROOT: webRoot,
  });
  // Hosted after loading: the dev sign-in is refused with APP_EDITION=hosted, and no test signs in.
  const studioConfig = { ...loaded, edition: "hosted" as const };
  const providers: ProviderSet = await createProviders(studioConfig);
  closers.push(() => providers.close());
  const studioUrl = await listen(await buildApp(studioConfig, providers));

  // The test account's API token, created in the target as the operator creates it before the window.
  const apiToken = newApiTokenValue();
  await providers.credentials.createApiToken(
    {
      id: randomUUID(),
      creatorId: OWNER_ID,
      projectId: null,
      name: "Cutover checks",
      lastFour: lastFour(apiToken),
      createdAt: new Date().toISOString(),
    },
    hashCredential(apiToken, "api-token"),
  );

  const bridgeUrl = await listen(
    buildBridge(
      loadBridgeSettings({
        BRIDGE_STUDIO_URL: `${studioUrl}/api/v1`,
        BRIDGE_LEGACY_URL: demoapiUrl,
      }),
      { logger: false },
    ),
  );

  const settingsText = (publicSurveyId: string) =>
    [
      `CUTOVER_STUDIO_URL=${studioUrl}`,
      `CUTOVER_BRIDGE_URL=${bridgeUrl}`,
      `CUTOVER_FORWARDED_PATH=${FORWARDED_PATH}`,
      `CUTOVER_TODAY_STUDIO_URL=${todayStudioUrl}`,
      `CUTOVER_OLD_SERVICE_URL=${oldServiceUrl}`,
      "CUTOVER_REMOTE=",
      `CUTOVER_SOURCE_ENV=${SOURCE_ENV}`,
      `CUTOVER_TARGET_ENV=${targetEnv}`,
      `CUTOVER_API_TOKEN=${apiToken}`,
      `CUTOVER_ACCESS_KEY=${accessKey}`,
      `CUTOVER_PUBLIC_SURVEY_ID=${publicSurveyId}`,
      ...(options.skipResponses ? [`CUTOVER_SKIP_RESPONSES=${skipFile}`] : []),
      "",
    ].join("\n");
  const settingsFile = join(dir, "cutover.env");
  writeFileSync(settingsFile, settingsText(surveyFeedback.id));
  const settings = loadSettings(settingsFile);

  const database = openDatabase({ dialect: "sqlite", path: sqlitePath });
  closers.push(() => database.close());
  const clock = virtualClock(database);

  return {
    dir,
    settingsFile,
    settings,
    targetEnv,
    database,
    commands,
    clock,
    async cutover(record, answers, options = {}) {
      let out = "";
      let err = "";
      const questions: string[] = [];
      const queue = [...answers];
      const code = await runCutoverCli(
        [
          "--settings",
          options.settingsFile ?? settingsFile,
          "--record",
          record,
          ...(options.resume ? ["--resume"] : []),
        ],
        { out: (text) => (out += text), err: (text) => (err += text) },
        {
          ask: (question) => {
            questions.push(question);
            const answer = queue.shift();
            return answer === undefined
              ? Promise.reject(new Error("no answer left"))
              : Promise.resolve(answer);
          },
          commands: options.commands ?? commands,
          now: clock.now,
          sleep: clock.sleep,
        },
      );
      return { code, out, err, questions };
    },
    async status() {
      const result = await commands.run([
        "migrate-hosted",
        "status",
        "--target",
        targetEnv,
        "--json",
      ]);
      expect(result.exitCode, result.stderr).toBe(0);
      return JSON.parse(result.stdout) as MigrateStatus;
    },
  };
}

/** The record's entries (one JSON line each). */
const entriesOf = (record: string): (RecordEntry & { version: number })[] =>
  readFileSync(record, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as RecordEntry & { version: number });

const stepsOf = (entries: readonly RecordEntry[]) =>
  entries.flatMap((entry) => (entry.kind === "step" ? [[entry.step, entry.outcome]] : []));

const PASSED_WINDOW = [
  ["preflight", "passed"],
  ["freeze", "passed"],
  ["delta-reconcile", "passed"],
  ["verify", "passed"],
  ["integrity", "passed"],
];

/** The evidence lines of the record's last entry for `step`. */
function evidenceOf(entries: readonly RecordEntry[], step: string): string[] {
  const found = [...entries].reverse().find((e) => e.kind === "step" && e.step === step);
  expect(found, `a ${step} entry`).toBeDefined();
  const entry = found as Extract<RecordEntry, { kind: "step" }>;
  return [
    ...entry.evidence.lines,
    ...(entry.evidence.checks ?? []).map((c) => `${c.name} ${c.ok} ${c.detail}`),
  ];
}

/** Neither secret anywhere: the output, the errors, the record. */
function expectNoSecrets(window: Window, ...texts: string[]): void {
  for (const text of texts) {
    expect(text).not.toContain(window.settings.apiToken);
    expect(text).not.toContain(window.settings.accessKey);
  }
}

beforeAll(async () => {
  // The replica's last write (the global setup's fixture load, or an earlier file's restore) is
  // before now, on this machine's clock and on the storage service's (a second up for its
  // whole-second Date header).
  const replicaWrittenBy = Math.max(Date.now(), (await storageClock()) + 1000);

  for await (const row of tokens.listEntities<Record<string, unknown>>()) {
    tokenRows.push(
      Object.fromEntries(
        Object.entries(row).filter(([key]) => key !== "etag" && key !== "timestamp"),
      ),
    );
  }
  for (const row of tokenRows) {
    await tokens.deleteEntity(String(row.partitionKey), String(row.rowKey));
  }
  await filesContainer.createIfNotExists();
  for await (const blob of filesContainer.listBlobsFlat({
    includeMetadata: true,
    prefix: "uploads/",
  })) {
    userFiles.push({
      name: blob.name,
      content: await filesContainer.getBlobClient(blob.name).downloadToBuffer(),
      metadata: blob.metadata ?? {},
      ...(blob.properties.contentType && { type: blob.properties.contentType }),
    });
  }
  for (const { name } of userFiles) await filesContainer.deleteBlob(name);

  const seed = await legacyFixtureSeed();
  accessKey = seed.legacyAccessKeys?.[OWNER_ID] ?? "";
  expect(accessKey).not.toBe("");
  expect(seed.revokedLegacyKeys ?? []).not.toContain(OWNER_ID);

  // Today's Studio, on the replica, set read-only for the window.
  const todayConfig = loadConfig({
    NODE_ENV: "test",
    ...replicaEnv(),
    STORAGE_PROVIDER: "azure-legacy",
    // docker/azurite.env's mock sign-in server (nothing signs in: only /config is asked).
    OIDC_ISSUER_URL: process.env.OIDC_ISSUER_URL,
    OIDC_CLIENT_ID: process.env.OIDC_CLIENT_ID,
    OIDC_CLIENT_SECRET: process.env.OIDC_CLIENT_SECRET,
    READ_ONLY: "true",
  });
  const todayProviders = createAzureLegacyProviders(replicaConfig(), {});
  closers.push(() => todayProviders.close());
  todayStudioUrl = await listen(await buildApp(todayConfig, todayProviders));
  oldServiceUrl = await closedPort();
  demoapiUrl = await demoapiStandIn();

  // Deletions leave no change time: the last write is the one before this file started.
  // The marks take the earlier of the two clocks, so both must be past the margin (and a few
  // seconds of slack), whichever of them runs behind.
  const readyAt = replicaWrittenBy + MARKS_MARGIN_MS + 10_000;
  for (;;) {
    const behind = readyAt - Math.min(Date.now(), await storageClock());
    if (behind <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(behind, 30_000)));
  }
}, MARKS_MARGIN_MS + 120_000);

afterAll(async () => {
  for (const close of closers.reverse()) await close().catch(() => undefined);
  for (const row of tokenRows) {
    await tokens.upsertEntity(row as { partitionKey: string; rowKey: string }, "Replace");
  }
  tokenRows = [];
  for (const { name, content, metadata, type } of userFiles) {
    await filesContainer.getBlockBlobClient(name).uploadData(content, {
      metadata,
      ...(type && { blobHTTPHeaders: { blobContentType: type } }),
    });
  }
  userFiles = [];
  for (const dir of folders) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

describe("pnpm cutover from the local replica to a SQLite target", () => {
  it("every step green, then go", { timeout: SCENARIO_TIMEOUT }, async () => {
    const window = await openWindow();
    const record = join(window.dir, "record.jsonl");
    const before = await replicaSnapshot();
    const result = await window.cutover(record, ["y", "y", "y", "y", "y", "go"]);
    expect(result.err).toBe("");
    expect(result.code, result.out).toBe(0);

    const entries = entriesOf(record);
    expect(entries.every((entry) => entry.version === 1)).toBe(true);
    expect(stepsOf(entries)).toEqual(PASSED_WINDOW);
    expect(entries.filter((entry) => entry.kind === "freeze")).toHaveLength(1);
    expect(entries.at(-1)).toMatchObject({ kind: "decision", decision: "go", atStep: "decision" });
    expect(evidenceOf(entries, "delta-reconcile")).toEqual(
      expect.arrayContaining(["delta: exit 0", "reconcile: exit 0"]),
    );
    expect(evidenceOf(entries, "verify")).toEqual(
      expect.arrayContaining(["verify: exit 0", "verify | verify: OK, 0 differences, 0 pending"]),
    );
    const integrity = evidenceOf(entries, "integrity");
    expect(integrity.filter((line) => line.startsWith("integrity:"))).toHaveLength(10);
    expect(integrity.every((line) => / true /.test(line))).toBe(true);
    expect(result.out).toContain("Go. Next, by hand:");
    expectNoSecrets(window, result.out, result.err, readFileSync(record, "utf8"));

    const status = await window.status();
    expect(status.running).toBeNull();
    expect(status.last.delta).toMatchObject({ exitCode: 0 });
    expect(status.last.reconcile).toMatchObject({ exitCode: 0 });
    expect(status.last.verify).toMatchObject({ exitCode: 0 });

    // The whole window, the integrity checks' writes included, wrote nothing to the replica.
    expect(await replicaSnapshot()).toEqual(before);
  });

  it(
    "with responses left behind (CUTOVER_SKIP_RESPONSES): every step green, then go",
    { timeout: SCENARIO_TIMEOUT },
    async () => {
      // A survey with responses that the integrity checks do not use.
      const campaign = "22222222-0000-4000-8000-a00000000004";
      const window = await openWindow({ skipResponses: [campaign] });
      const record = join(window.dir, "record.jsonl");
      const result = await window.cutover(record, ["y", "y", "y", "y", "y", "go"]);
      expect(result.err).toBe("");
      expect(result.code, result.out).toBe(0);
      expect(stepsOf(entriesOf(record))).toEqual(PASSED_WINDOW);
      const status = await window.status();
      for (const command of ["delta", "reconcile", "verify"] as const) {
        expect(status.last[command], command).toMatchObject({ exitCode: 0 });
        expect(status.last[command]?.options, command).toContain("--skip-responses");
      }
      const held = await window.database.db
        .selectFrom("survey_responses")
        .select("id")
        .where("survey_id", "=", campaign)
        .execute();
      expect(held).toEqual([]);
      expectNoSecrets(window, result.out, result.err, readFileSync(record, "utf8"));
    },
  );

  it(
    "a row changed in the target before verify: no-go at verify, nothing written to the replica",
    { timeout: SCENARIO_TIMEOUT },
    async () => {
      const window = await openWindow();
      const record = join(window.dir, "record.jsonl");
      const before = await replicaSnapshot();
      // After delta and reconcile, just before verify: a survey renamed in the target.
      const commands: CutoverCommands = {
        async run(args, onLine) {
          if (args[0] === "migrate-hosted" && args[1] === "verify") {
            await window.database.db
              .updateTable("surveys")
              .set({ name: "renamed in the target" })
              .where("id", "=", surveyFeedback.id)
              .execute();
          }
          return window.commands.run(args, onLine);
        },
      };
      const result = await window.cutover(record, ["y", "y", "y", "y", "no-go"], { commands });
      expect(result.code, result.out).toBe(1);
      expect(result.questions.at(-1)).toBe("The step failed. Type retry or no-go: ");

      const entries = entriesOf(record);
      expect(stepsOf(entries)).toEqual([...PASSED_WINDOW.slice(0, 3), ["verify", "failed"]]);
      expect(entries.at(-1)).toMatchObject({
        kind: "decision",
        decision: "no-go",
        atStep: "verify",
      });
      expect(evidenceOf(entries, "verify")).toEqual(
        expect.arrayContaining([
          "verify: exit 1",
          "verify | verify: FAILED, 1 differences, 0 pending",
        ]),
      );
      expect(result.out).toContain("No-go. Next, by hand:");
      expectNoSecrets(window, result.out, result.err, readFileSync(record, "utf8"));

      expect(await replicaSnapshot()).toEqual(before);
    },
  );

  it(
    "a second attempt after a no-go at integrity stays green",
    { timeout: SCENARIO_TIMEOUT },
    async () => {
      const window = await openWindow();
      // The first attempt names a survey without public results: integrity fails after its write
      // cycle created, filled and deleted a test survey in the target.
      const firstSettings = join(window.dir, "first.env");
      writeFileSync(
        firstSettings,
        readFileSync(window.settingsFile, "utf8").replace(
          `CUTOVER_PUBLIC_SURVEY_ID=${surveyFeedback.id}`,
          `CUTOVER_PUBLIC_SURVEY_ID=${surveyDraft.id}`,
        ),
      );
      const first = join(window.dir, "first.jsonl");
      const failed = await window.cutover(first, ["y", "y", "y", "y", "y", "no-go"], {
        settingsFile: firstSettings,
      });
      expect(failed.code, failed.out).toBe(1);
      const firstEntries = entriesOf(first);
      expect(stepsOf(firstEntries)).toEqual([
        ...PASSED_WINDOW.slice(0, 4),
        ["integrity", "failed"],
      ]);
      expect(firstEntries.at(-1)).toMatchObject({ decision: "no-go", atStep: "integrity" });
      const firstIntegrity = evidenceOf(firstEntries, "integrity");
      for (const check of ["create", "definition", "post", "read-back", "delete"]) {
        expect(firstIntegrity).toEqual(
          expect.arrayContaining([expect.stringMatching(new RegExp(`^integrity:${check} true `))]),
        );
      }
      expect(firstIntegrity).toEqual(
        expect.arrayContaining([expect.stringMatching(/^integrity:public-results false /)]),
      );

      // The second attempt: a new record, the same target.
      const second = join(window.dir, "second.jsonl");
      const result = await window.cutover(second, ["y", "y", "y", "y", "y", "go"]);
      expect(result.code, result.out).toBe(0);
      const entries = entriesOf(second);
      expect(stepsOf(entries)).toEqual(PASSED_WINDOW);
      expect(entries.at(-1)).toMatchObject({ decision: "go", atStep: "decision" });
      expect(evidenceOf(entries, "delta-reconcile")).toEqual(
        expect.arrayContaining(["delta: exit 0", "reconcile: exit 0"]),
      );
      expect(evidenceOf(entries, "verify")).toEqual(
        expect.arrayContaining(["verify: exit 0", "verify | verify: OK, 0 differences, 0 pending"]),
      );
      expectNoSecrets(
        window,
        failed.out,
        failed.err,
        readFileSync(first, "utf8"),
        result.out,
        result.err,
        readFileSync(second, "utf8"),
      );
    },
  );

  it(
    "resume after an interrupted delta runs it again and goes on",
    { timeout: SCENARIO_TIMEOUT },
    async () => {
      const window = await openWindow();
      const record = join(window.dir, "record.jsonl");
      // The first delta is stopped under way: its process killed once it reports progress, with
      // SIGKILL so that no handler of its own runs on any platform. No result, as when the
      // connection drops, and its run lock is left behind until it goes stale.
      let deltas = 0;
      const killing = serverCommands(
        { remote: [] },
        {
          spawn: ((command: string, args: readonly string[], options: object) => {
            const child = nodeSpawn(command, args, options);
            if (args.includes("delta") && ++deltas === 1) {
              child.stderr?.once("data", () => child.kill("SIGKILL"));
            }
            return child;
          }) as typeof nodeSpawn,
        },
      );
      const stopped = await window.cutover(record, ["y", "y", "y"], { commands: killing });
      expect(stopped.code, stopped.out).toBe(1);
      expect(stopped.out).toContain("Step delta-reconcile is recorded as interrupted.");
      expect(stepsOf(entriesOf(record))).toEqual([
        ...PASSED_WINDOW.slice(0, 2),
        ["delta-reconcile", "interrupted"],
      ]);

      const resumed = await window.cutover(record, ["y", "y", "y", "go"], {
        resume: true,
        commands: killing,
      });
      expect(resumed.code, resumed.out).toBe(0);
      expect(resumed.out).toContain("Resuming at delta-reconcile: checking the freeze again.");
      // The killed delta's lease was waited out on the virtual clock, then taken over.
      expect(resumed.out).toContain("migrate-hosted delta is still running");
      expect(resumed.out).toContain("took over the run lock of delta");
      expect(deltas).toBe(2);
      const entries = entriesOf(record);
      expect(stepsOf(entries)).toEqual([
        ...PASSED_WINDOW.slice(0, 2),
        ["delta-reconcile", "interrupted"],
        ...PASSED_WINDOW.slice(2),
      ]);
      expect(entries.at(-1)).toMatchObject({ decision: "go", atStep: "decision" });
      expect(evidenceOf(entries, "verify")).toEqual(
        expect.arrayContaining(["verify | verify: OK, 0 differences, 0 pending"]),
      );
      const status = await window.status();
      expect(status.running).toBeNull();
      expect(status.last.delta).toMatchObject({ exitCode: 0 });
      expectNoSecrets(
        window,
        stopped.out,
        stopped.err,
        resumed.out,
        resumed.err,
        readFileSync(record, "utf8"),
      );
    },
  );
});
