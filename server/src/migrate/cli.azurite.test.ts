import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobServiceClient } from "@azure/storage-blob";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTableClient } from "../legacy/local-clients.js";
import { replicaConfig } from "../legacy/replica-env.js";
import { readLegacyFixtures, type LegacyFixtures } from "../providers/azure-legacy/fixtures.js";
import { createStubShareReader } from "../providers/azure-legacy/legacy-shares-stub.js";
import { API_TOKENS_TABLE } from "../providers/azure-legacy/writes.js";
import { openDatabase, type DatabaseTarget } from "../sql/database.js";
import { scratchPostgres, scratchSqlite } from "../sql/scratch-databases.js";
import { run as runDispatcher } from "../cli/surveyjs-studio.js";
import { run } from "./cli.js";
import type { MigrateStatus } from "./lock.js";

// Runs in the `providers-azurite` Vitest project: the command line end to end against the local
// replica, into SQLite and (with DATABASE_URL set, `pnpm postgres:up`) into PostgreSQL. As the
// verify tests do, it takes the provider's own token rows and the users' editor files of no
// survey out of the replica for the run (the copy takes neither, so verify needs both stores
// empty) and puts them back.

const config = replicaConfig();
const blobs = BlobServiceClient.fromConnectionString(config.surveysStorageConnectionString);
const tokens = localTableClient(
  config.surveysStorageConnectionString,
  API_TOKENS_TABLE,
  "LEGACY_SURVEYS_STORAGE_CONNECTION_STRING",
);
const filesContainer = blobs.getContainerClient("my-surveys-files");

let fixtures: LegacyFixtures;
let tokenRows: Record<string, unknown>[] = [];
let userFiles: {
  name: string;
  content: Buffer;
  metadata: Record<string, string>;
  type?: string;
}[] = [];
const folders: string[] = [];

function capture() {
  let out = "";
  let err = "";
  return {
    io: { out: (t: string) => (out += t), err: (t: string) => (err += t) },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "surveyjs-studio-cli-e2e-"));
  folders.push(dir);
  return dir;
};

/** The command with the replica's stub shares (Azurite has no file service). */
const cli = (argv: string[], io: ReturnType<typeof capture>["io"]) =>
  run(argv, io, { env: process.env, shares: createStubShareReader(fixtures.files) });

/** A target env file for a SQLite target in a new folder: its path, files folder, file name. */
function sqliteTarget() {
  const dir = folder();
  const scratch = scratchSqlite();
  if (scratch.target.dialect !== "sqlite") throw new Error("unreachable");
  const filesPath = join(dir, "files");
  const envFile = join(dir, "target.env");
  writeFileSync(
    envFile,
    `STORAGE_PROVIDER=sqlite\nSQLITE_PATH=${scratch.target.path}\nFILE_STORE=local\nFILES_PATH=${filesPath}\n`,
  );
  return { target: scratch.target, filesPath, envFile, name: "test.db", drop: scratch.drop };
}

/** Every table and its row count (but not `schema_migrations`'s) of a database. */
async function rowCounts(target: DatabaseTarget): Promise<Record<string, number>> {
  const database = openDatabase(target);
  try {
    const { rows } =
      target.dialect === "sqlite"
        ? await sql<{ name: string }>`select name from sqlite_master
            where type = 'table' and name not like 'sqlite_%'`.execute(database.db)
        : await sql<{ name: string }>`select table_name as name from information_schema.tables
            where table_schema = current_schema() and table_type = 'BASE TABLE'`.execute(
            database.db,
          );
    const counts: Record<string, number> = {};
    for (const { name } of rows) {
      // Table names come from the catalog, never from input.
      const result = await sql<{
        n: number | string;
      }>`select count(*) as n from ${sql.table(name)}`.execute(database.db);
      counts[name] = Number(result.rows[0]!.n);
    }
    return counts;
  } finally {
    await database.close();
  }
}

const filesLeft = (path: string): string[] =>
  existsSync(path)
    ? readdirSync(path, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
    : [];

beforeAll(async () => {
  fixtures = await readLegacyFixtures();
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
});

afterAll(async () => {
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

describe("migrate:hosted against the local replica", () => {
  it("plans without a target and writes the volumes where --report points", async () => {
    const report = join(folder(), "plan.json");
    const result = capture();
    expect(await cli(["plan", "--report", report], result.io)).toBe(0);
    expect(result.out).toMatch(/^Plan: \d+ users/m);
    // The replica's SQL server is on UTC and its change-time columns have no defaults.
    expect(result.out).toContain("SQL change times: the server's UTC offset +00:00;");
    const written = JSON.parse(readFileSync(report, "utf8")) as {
      plan: { volumes: { surveys: number } };
    };
    expect(written.plan.volumes.surveys).toBeGreaterThan(0);
    expect(result.out).not.toContain("UseDevelopmentStorage");
  });

  it("copies, verifies green, then wipes: every table empty but schema_migrations, files gone", async () => {
    const t = sqliteTarget();
    try {
      const reportDir = folder();
      const copyReport = join(reportDir, "copy.json");
      const verifyReport = join(reportDir, "verify.json");
      const dump = join(reportDir, "dump");

      const copied = capture();
      expect(
        await cli(
          ["copy", "--target", t.envFile, "--report", copyReport, "--dump", dump],
          copied.io,
        ),
      ).toBe(0);
      expect(copied.out).toContain("copy: done");
      expect(existsSync(join(dump, "records.ndjson"))).toBe(true);
      expect(JSON.parse(readFileSync(copyReport, "utf8"))).toHaveProperty("counts");
      const before = await rowCounts(t.target);
      expect(before.surveys).toBeGreaterThan(0);
      expect(before.survey_responses).toBeGreaterThan(0);
      expect(filesLeft(t.filesPath).length).toBeGreaterThan(0);

      const verified = capture();
      expect(
        await cli(
          ["verify", "--full", "--target", t.envFile, "--report", verifyReport],
          verified.io,
        ),
      ).toBe(0);
      expect(verified.out).toContain("verify --full: OK, 0 differences");
      const checks = JSON.parse(readFileSync(verifyReport, "utf8")) as {
        differences: unknown[];
      };
      expect(checks.differences).toEqual([]);

      // A delta, then the incremental verify: red until a reconcile follows the delta; green after.
      expect(await cli(["delta", "--target", t.envFile], capture().io)).toBe(0);
      const unreconciled = capture();
      expect(await cli(["verify", "--target", t.envFile], unreconciled.io)).toBe(1);
      expect(unreconciled.out).toContain("difference:reconcile");
      expect(await cli(["reconcile", "--target", t.envFile], capture().io)).toBe(0);
      const reconciled = capture();
      expect(await cli(["verify", "--target", t.envFile], reconciled.io)).toBe(0);
      expect(reconciled.out).toContain("verify: OK, 0 differences");

      // Review focus 5: the wrong name changes nothing.
      const wrong = capture();
      expect(
        await cli(["wipe", "--target", t.envFile, "--confirm", "elsewhere.db"], wrong.io),
      ).toBe(2);
      expect((await rowCounts(t.target)).surveys).toBe(before.surveys);

      const wiped = capture();
      expect(await cli(["wipe", "--target", t.envFile, "--confirm", t.name], wiped.io)).toBe(0);
      const after = await rowCounts(t.target);
      for (const [table, n] of Object.entries(after)) {
        if (table === "schema_migrations") expect(n).toBeGreaterThan(0);
        else expect({ table, n }).toEqual({ table, n: 0 });
      }
      expect(filesLeft(t.filesPath)).toEqual([]);
    } finally {
      await t.drop();
    }
  });

  it("verify --no-pending fails a run with pending items; verify alone stays green", async () => {
    const t = sqliteTarget();
    const table = localTableClient(
      config.resultsStorageConnectionString,
      "post33333333000040008000a00000000004",
      "LEGACY_RESULTS_STORAGE_CONNECTION_STRING",
    );
    const rowId = "66666666-0000-4000-8000-a0000000beef";
    try {
      expect(await cli(["copy", "--target", t.envFile], capture().io)).toBe(0);
      // A response posted after the copy's marks: pending, not a difference.
      await table.createEntity({
        partitionKey: "*",
        rowKey: rowId,
        id: rowId,
        happendat: new Date(),
        result: JSON.stringify({ satisfaction: 4 }),
      });
      const green = capture();
      expect(await cli(["verify", "--full", "--target", t.envFile], green.io)).toBe(0);
      expect(green.out).toMatch(/verify --full: OK, 0 differences, [1-9]\d* pending/);
      const strict = capture();
      expect(
        await cli(["verify", "--full", "--no-pending", "--target", t.envFile], strict.io),
      ).toBe(1);
      expect(strict.out).toMatch(/verify --full: FAILED, 0 differences, [1-9]\d* pending/);
    } finally {
      await table.deleteEntity("*", rowId).catch(() => undefined);
      await t.drop();
    }
  });

  /** `status --json` of a target. */
  async function statusOf(envFile: string): Promise<MigrateStatus> {
    const result = capture();
    expect(await cli(["status", "--json", "--target", envFile], result.io)).toBe(0);
    return JSON.parse(result.out) as MigrateStatus;
  }

  it("copy then verify --full record last:copy and last:verify with exit codes, and leave no lock", async () => {
    const t = sqliteTarget();
    try {
      const startedBefore = new Date().toISOString();
      expect(await cli(["copy", "--target", t.envFile], capture().io)).toBe(0);
      expect(await cli(["verify", "--full", "--target", t.envFile], capture().io)).toBe(0);
      const status = await statusOf(t.envFile);
      expect(status.running).toBeNull();
      expect(status.stale).toBe(false);
      expect(status.copyComplete).not.toBeNull();
      expect(status.marks).not.toBeNull();
      expect(status.fullVerify).not.toBeNull();
      expect(status.last.copy).toMatchObject({ exitCode: 0, options: ["--target", t.envFile] });
      expect(status.last.verify).toMatchObject({
        exitCode: 0,
        options: ["--full", "--target", t.envFile],
      });
      const copy = status.last.copy!;
      expect(copy.startedAt >= startedBefore).toBe(true);
      expect(copy.endedAt! >= copy.startedAt).toBe(true);
      expect(status.last.verify!.startedAt >= copy.endedAt!).toBe(true);
      expect(status.last.delta).toBeUndefined();
    } finally {
      await t.drop();
    }
  });

  it("a failed verify records exit 1 and releases the lock", async () => {
    const t = sqliteTarget();
    try {
      expect(await cli(["copy", "--target", t.envFile], capture().io)).toBe(0);
      const database = openDatabase(t.target);
      try {
        const survey = await database.db
          .selectFrom("surveys")
          .select("id")
          .orderBy("id")
          .executeTakeFirstOrThrow();
        await database.db
          .updateTable("surveys")
          .set({ name: "renamed in the target" })
          .where("id", "=", survey.id)
          .execute();
      } finally {
        await database.close();
      }
      const failed = capture();
      expect(await cli(["verify", "--full", "--target", t.envFile], failed.io)).toBe(1);
      expect(failed.out).toContain("verify --full: FAILED");
      const status = await statusOf(t.envFile);
      expect(status.running).toBeNull();
      expect(status.fullVerify).toBeNull();
      expect(status.last.verify).toMatchObject({ exitCode: 1 });
      expect(status.last.copy).toMatchObject({ exitCode: 0 });
    } finally {
      await t.drop();
    }
  });

  it("copies and verifies a sample of the accounts", async () => {
    const t = sqliteTarget();
    try {
      const include = join(folder(), "ids.txt");
      writeFileSync(include, "11111111-0000-4000-8000-a00000000001\n");
      const copied = capture();
      expect(
        await cli(
          ["copy", "--target", t.envFile, "--sample", "0", "--include", include],
          copied.io,
        ),
      ).toBe(0);
      expect(copied.out).toMatch(/Sample: 1 accounts/);
      const verified = capture();
      expect(
        await cli(
          ["verify", "--full", "--target", t.envFile, "--sample", "0", "--include", include],
          verified.io,
        ),
      ).toBe(0);
      // Without the copy's --sample and --include, the commands after it refuse.
      const refused = capture();
      expect(await cli(["reconcile", "--target", t.envFile], refused.io)).toBe(2);
      expect(refused.err).toContain("Refused: the target holds a sample");
      expect(await cli(["verify", "--target", t.envFile], capture().io)).toBe(2);
    } finally {
      await t.drop();
    }
  });

  it("leaves the responses of the surveys --skip-responses names behind, and verifies green", async () => {
    const t = sqliteTarget();
    try {
      const FEEDBACK = "22222222-0000-4000-8000-a00000000001";
      const skip = join(folder(), "skip.txt");
      writeFileSync(skip, `# left behind\n\n${FEEDBACK.toUpperCase()}\n`);
      const report = join(folder(), "copy.json");
      expect(
        await cli(
          ["copy", "--target", t.envFile, "--skip-responses", skip, "--report", report],
          capture().io,
        ),
      ).toBe(0);
      const notes = (
        JSON.parse(readFileSync(report, "utf8")) as { notes: { kind: string; ids: unknown }[] }
      ).notes.filter((note) => note.kind === "responses_skipped");
      expect(notes).toEqual([{ kind: "responses_skipped", ids: { surveyId: FEEDBACK } }]);
      const database = openDatabase(t.target);
      try {
        for (const table of [
          "survey_responses",
          "completion_markers",
          "deleted_responses",
        ] as const) {
          const rows = await database.db
            .selectFrom(table)
            .select("survey_id")
            .where("survey_id", "=", FEEDBACK)
            .execute();
          expect(rows, table).toEqual([]);
        }
        expect(
          await database.db.selectFrom("surveys").select("id").where("id", "=", FEEDBACK).execute(),
        ).toHaveLength(1);
      } finally {
        await database.close();
      }
      const verified = capture();
      expect(
        await cli(
          ["verify", "--full", "--target", t.envFile, "--skip-responses", skip],
          verified.io,
        ),
      ).toBe(0);
      expect(verified.out).toContain("verify --full: OK");
      // Without the copy's list, the commands after it refuse.
      const refused = capture();
      expect(await cli(["delta", "--target", t.envFile], refused.io)).toBe(2);
      expect(refused.err).toContain("Refused: the target's copy left the responses of 1 survey");
      expect(
        await cli(["reconcile", "--target", t.envFile, "--skip-responses", skip], capture().io),
      ).toBe(0);
    } finally {
      await t.drop();
    }
  });

  it("without --target copies into a scratch target it prints and leaves", async () => {
    const result = capture();
    expect(await cli(["copy", "--sample", "0"], result.io)).toBe(0);
    const dir = /scratch target in (.+?) \(/.exec(result.out)?.[1];
    expect(dir).toBeTruthy();
    folders.push(dir!);
    expect(existsSync(join(dir!, "target.db"))).toBe(true);
  });

  it("is on the image's command: surveyjs-studio migrate-hosted --help", async () => {
    const result = capture();
    expect(await runDispatcher(["migrate-hosted", "--help"], result.io, { env: {} })).toBe(0);
    expect(result.out).toContain("Usage: surveyjs-studio migrate-hosted <command>");
  });

  it.runIf(Boolean(process.env.DATABASE_URL))(
    "copies into a PostgreSQL database, verifies green, and wipes it",
    async () => {
      const scratch = await scratchPostgres();
      if (scratch.target.dialect !== "postgres") throw new Error("unreachable");
      try {
        const dir = folder();
        const filesPath = join(dir, "files");
        const envFile = join(dir, "target.env");
        writeFileSync(
          envFile,
          `STORAGE_PROVIDER=postgres\nDATABASE_URL=${scratch.target.url}\nFILE_STORE=local\nFILES_PATH=${filesPath}\n`,
        );
        const name = new URL(scratch.target.url).pathname.slice(1);

        expect(await cli(["copy", "--target", envFile], capture().io)).toBe(0);
        const verified = capture();
        expect(await cli(["verify", "--full", "--target", envFile], verified.io)).toBe(0);
        expect(verified.out).toContain("verify --full: OK");
        const before = await rowCounts(scratch.target);
        expect(before.surveys).toBeGreaterThan(0);

        expect(await cli(["wipe", "--target", envFile, "--confirm", "other"], capture().io)).toBe(
          2,
        );
        expect((await rowCounts(scratch.target)).surveys).toBe(before.surveys);
        expect(await cli(["wipe", "--target", envFile, "--confirm", name], capture().io)).toBe(0);
        for (const [table, n] of Object.entries(await rowCounts(scratch.target))) {
          if (table !== "schema_migrations") expect({ table, n }).toEqual({ table, n: 0 });
        }
        expect(filesLeft(filesPath)).toEqual([]);
      } finally {
        await scratch.drop();
      }
    },
  );
});
