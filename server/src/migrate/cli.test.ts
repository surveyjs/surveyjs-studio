import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../sql/database.js";
import { migrate } from "../sql/migrator.js";
import type { LegacyConfig } from "../config.js";
import { RUN_SIGNALS, USAGE, parseArgs, run, type MigrateDeps, type SignalHooks } from "./cli.js";
import type { LegacySource } from "./source/index.js";
import { describeSource, sourceFingerprint } from "./source/fingerprint.js";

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

const LEGACY_ENV = {
  LEGACY_SQL_CONNECTION_STRING: "Server=sql.invalid;Password=secret-one",
  LEGACY_SURVEYS_STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true;x=secret-two",
  LEGACY_RESULTS_STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true;x=secret-three",
};

describe("migrate:hosted arguments", () => {
  it("reads each command", () => {
    for (const command of ["plan", "copy", "verify", "delta", "reconcile", "wipe", "status"]) {
      expect(parseArgs([command])).toMatchObject({ kind: "run", command, full: false });
    }
  });

  it("reads every flag, before or after the command, and skips a lone --", () => {
    expect(
      parseArgs([
        "--",
        "--source",
        "s.env",
        "verify",
        "--target",
        "t.env",
        "--sample",
        "0.25",
        "--include",
        "ids.txt",
        "--skip-responses",
        "skip.txt",
        "--report",
        "r.json",
        "--dump",
        "d",
        "--full",
        "--deep-sample",
        "3",
        "--deep-max-responses",
        "100",
        "--confirm",
        "name",
        "--no-pending",
        "--even-if-used",
      ]),
    ).toEqual({
      kind: "run",
      command: "verify",
      source: "s.env",
      target: "t.env",
      sample: 0.25,
      include: "ids.txt",
      skipResponses: "skip.txt",
      report: "r.json",
      dump: "d",
      full: true,
      deepSample: 3,
      deepMaxResponses: 100,
      confirm: "name",
      noPending: true,
      evenIfUsed: true,
      json: false,
    });
    expect(parseArgs(["status", "--json"])).toMatchObject({ command: "status", json: true });
  });

  it("--json on a command other than status is a usage error", () => {
    for (const command of ["plan", "copy", "verify", "delta", "reconcile", "wipe"]) {
      expect(parseArgs([command, "--json"]), command).toEqual({
        kind: "usage-error",
        message: "--json is for status only",
      });
    }
  });

  it("names the new switches in the usage", () => {
    expect(USAGE).toContain("--no-pending");
    expect(USAGE).toContain("--even-if-used");
    expect(USAGE).toContain("--skip-responses <file>");
  });

  it("--skip-responses is for copy, verify, delta and reconcile only", () => {
    for (const command of ["copy", "verify", "delta", "reconcile"]) {
      expect(parseArgs([command, "--skip-responses", "s.txt"])).toMatchObject({
        kind: "run",
        skipResponses: "s.txt",
      });
    }
    for (const command of ["plan", "wipe", "status"]) {
      expect(parseArgs([command, "--skip-responses", "s.txt"]), command).toEqual({
        kind: "usage-error",
        message: "--skip-responses is for copy, verify, delta and reconcile",
      });
    }
    expect(parseArgs(["copy"])).toMatchObject({ skipResponses: null });
  });

  it("refuses a missing or unknown command, an unknown flag and a flag without value", () => {
    expect(parseArgs([])).toMatchObject({ kind: "usage-error" });
    expect(parseArgs(["frobnicate"])).toMatchObject({ kind: "usage-error" });
    expect(parseArgs(["copy", "--nope"])).toMatchObject({ kind: "usage-error" });
    expect(parseArgs(["copy", "--target"])).toMatchObject({ kind: "usage-error" });
  });

  it("refuses a sample outside 0 to 1 or not a number, and takes the ends", () => {
    for (const bad of ["1.5", "-0.1", "abc"]) {
      expect(parseArgs(["copy", "--sample", bad])).toMatchObject({ kind: "usage-error" });
    }
    expect(parseArgs(["copy", "--sample", "0"])).toMatchObject({ sample: 0 });
    expect(parseArgs(["copy", "--sample", "1"])).toMatchObject({ sample: 1 });
  });

  it("refuses bad deep-walk numbers", () => {
    expect(parseArgs(["verify", "--deep-sample", "1.5"])).toMatchObject({ kind: "usage-error" });
    expect(parseArgs(["verify", "--deep-max-responses", "0"])).toMatchObject({
      kind: "usage-error",
    });
  });
});

describe("migrate:hosted run", () => {
  const folders: string[] = [];
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), "surveyjs-studio-cli-test-"));
    folders.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of folders.splice(0))
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const SURVEY = "11111111-2222-4333-8444-555555555555";
  const FILE = "a".repeat(64);

  /** A migrated SQLite target with a user, a state value and a stored file, and its env file. */
  async function targetFolder() {
    const dir = folder();
    const path = join(dir, "hosted.db");
    const filesPath = join(dir, "files");
    const envFile = join(dir, "target.env");
    writeFileSync(
      envFile,
      `STORAGE_PROVIDER=sqlite\nSQLITE_PATH=${path}\nFILE_STORE=local\nFILES_PATH=${filesPath}\n`,
    );
    const database = openDatabase({ dialect: "sqlite", path });
    await migrate(database);
    await database.db
      .insertInto("users")
      .values({
        id: "99999999-2222-4333-8444-555555555555",
        email: "someone@example.com",
        display_name: "Someone",
        instance_role: "user",
        status: "active",
        must_change_password: 0,
        session_epoch: 0,
        site_blocked: 0,
        created_at: "2026-01-01T00:00:00.000Z",
      } as never)
      .execute();
    await database.db
      .insertInto("migration_state")
      .values({ key: "k", value: "{}", updated_at: "2026-01-01T00:00:00.000Z" } as never)
      .execute();
    await database.db
      .insertInto("files")
      .values({
        id: FILE,
        survey_id: SURVEY,
        owner_user_id: null,
        kind: "asset",
        name: "x.png",
        content_type: "image/png",
        size: 5,
        created_at: "2026-01-01T00:00:00.000Z",
      } as never)
      .execute();
    await database.close();
    mkdirSync(join(filesPath, SURVEY), { recursive: true });
    writeFileSync(join(filesPath, SURVEY, FILE), "bytes");
    // A stray file no row names.
    writeFileSync(join(filesPath, SURVEY, "b".repeat(64)), "stray");
    return { dir, path, filesPath, envFile };
  }

  const count = async (path: string, table: "users" | "files" | "migration_state") => {
    const database = openDatabase({ dialect: "sqlite", path });
    try {
      const row = await database.db
        .selectFrom(table)
        .select((eb) => eb.fn.countAll().as("n"))
        .executeTakeFirstOrThrow();
      return Number(row.n);
    } finally {
      await database.close();
    }
  };

  it("prints the usage for --help and exits 2 for a usage error", async () => {
    const help = capture();
    expect(await run(["--help"], help.io, { env: {} })).toBe(0);
    expect(help.out).toBe(USAGE + "\n");
    const bad = capture();
    expect(await run(["copy", "--sample", "2"], bad.io, { env: LEGACY_ENV })).toBe(2);
    expect(bad.err).toContain("--sample");
  });

  it("needs the source settings, and names the missing ones only", async () => {
    const result = capture();
    expect(await run(["plan"], result.io, { env: {} })).toBe(2);
    expect(result.err).toContain("LEGACY_SQL_CONNECTION_STRING");
    const noFile = capture();
    expect(
      await run(["plan", "--source", join(folder(), "nope.env")], noFile.io, { env: {} }),
    ).toBe(2);
  });

  it("without --target uses a scratch target, says where, and leaves it", async () => {
    const result = capture();
    const code = await run(["copy"], result.io, { env: LEGACY_ENV, openSource: untouchable });
    expect(code).toBe(1);
    const dir = /scratch target in (.+?) \(/.exec(result.out)?.[1];
    expect(dir).toBeTruthy();
    folders.push(dir!);
    expect(existsSync(join(dir!, "target.db"))).toBe(true);
    expect(result.out + result.err).not.toContain("secret-");
  });

  it("verify, delta and reconcile refuse without --target (exit 2)", async () => {
    for (const command of ["verify", "delta", "reconcile"]) {
      const result = capture();
      expect(await run([command], result.io, { env: LEGACY_ENV })).toBe(2);
      expect(result.err).toContain(`${command} needs --target`);
      expect(result.out).not.toContain("scratch");
    }
  });

  it("wipe refuses a target lacking one of its tables, before any byte is deleted", async () => {
    const t = await targetFolder();
    const database = openDatabase({ dialect: "sqlite", path: t.path });
    await sql`drop table password_links`.execute(database.db);
    await database.close();
    const result = capture();
    expect(
      await run(["wipe", "--target", t.envFile, "--confirm", "hosted.db"], result.io, { env: {} }),
    ).toBe(2);
    expect(result.err).toContain("password_links");
    expect(await count(t.path, "files")).toBe(1);
    expect(existsSync(join(t.filesPath, SURVEY, FILE))).toBe(true);
  });

  it("wipe refuses without --target and touches nothing", async () => {
    const result = capture();
    expect(await run(["wipe", "--confirm", "hosted.db"], result.io, { env: {} })).toBe(2);
    expect(result.err).toContain("--target");
  });

  it("wipe refuses without --confirm or with another name, and changes nothing", async () => {
    const t = await targetFolder();
    const none = capture();
    expect(await run(["wipe", "--target", t.envFile], none.io, { env: {} })).toBe(2);
    const wrong = capture();
    expect(
      await run(["wipe", "--target", t.envFile, "--confirm", "other.db"], wrong.io, { env: {} }),
    ).toBe(2);
    expect(wrong.err).toContain("does not match");
    expect(await count(t.path, "users")).toBe(1);
    expect(await count(t.path, "files")).toBe(1);
    expect(existsSync(join(t.filesPath, SURVEY, FILE))).toBe(true);
  });

  it("wipe refuses a SQLite file that does not exist, and does not create it", async () => {
    const dir = folder();
    const envFile = join(dir, "t.env");
    writeFileSync(
      envFile,
      `STORAGE_PROVIDER=sqlite\nSQLITE_PATH=${join(dir, "missing.db")}\nFILES_PATH=${join(dir, "f")}\n`,
    );
    const result = capture();
    expect(
      await run(["wipe", "--target", envFile, "--confirm", "missing.db"], result.io, { env: {} }),
    ).toBe(2);
    expect(existsSync(join(dir, "missing.db"))).toBe(false);
  });

  it("wipe with the right name empties every table but schema_migrations, and the files", async () => {
    const t = await targetFolder();
    const result = capture();
    expect(
      await run(["wipe", "--target", t.envFile, "--confirm", "hosted.db"], result.io, { env: {} }),
    ).toBe(0);
    for (const table of ["users", "files", "migration_state"] as const) {
      expect(await count(t.path, table)).toBe(0);
    }
    const database = openDatabase({ dialect: "sqlite", path: t.path });
    try {
      const applied = await database.db.selectFrom("schema_migrations").selectAll().execute();
      expect(applied.length).toBeGreaterThan(0);
    } finally {
      await database.close();
    }
    expect(readdirSync(t.filesPath)).toEqual([]);
    expect(result.out).toContain("1 stray files");
  });

  /** Writes migration_state values into a target database. */
  async function setState(path: string, values: Record<string, unknown>) {
    const database = openDatabase({ dialect: "sqlite", path });
    try {
      for (const [key, value] of Object.entries(values)) {
        await database.db
          .insertInto("migration_state")
          .values({
            key,
            value: JSON.stringify(value),
            updated_at: "2026-01-01T00:00:00.000Z",
          } as never)
          .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify(value) }))
          .execute();
      }
    } finally {
      await database.close();
    }
  }

  async function getState(path: string, key: string): Promise<unknown> {
    const database = openDatabase({ dialect: "sqlite", path });
    try {
      const row = await database.db
        .selectFrom("migration_state")
        .select("value")
        .where("key", "=", key)
        .executeTakeFirst();
      return row === undefined ? undefined : JSON.parse(String(row.value));
    } finally {
      await database.close();
    }
  }

  /** A source that must not be read: the command refuses, or stops, before. */
  const UTC_DEFAULTS = {
    utcOffsetMinutes: 0,
    defaults: { users: "none", surveys: "none", organizations: "none", organizationUsers: "none" },
  };
  /** A source whose every read throws but the change-time check, which answers `changeTimes`. */
  const untouchableWith = (changeTimes: unknown): LegacySource =>
    new Proxy({} as LegacySource, {
      get: (_, key) =>
        key === "close"
          ? () => Promise.resolve()
          : key === "then"
            ? undefined
            : key === "changeTimeDefaults"
              ? () => Promise.resolve(changeTimes)
              : () => {
                  throw new Error(`the source was read (${String(key)})`);
                },
    });
  /** The same, its SQL change times stamped on UTC. */
  const untouchable = (): LegacySource => untouchableWith(UTC_DEFAULTS);

  const OTHER_ENV = {
    LEGACY_SQL_CONNECTION_STRING: "Server=other.invalid;Database=elsewhere;Password=secret-one",
    LEGACY_SURVEYS_STORAGE_CONNECTION_STRING: "AccountName=otheracct;AccountKey=c2VjcmV0",
    LEGACY_RESULTS_STORAGE_CONNECTION_STRING: "AccountName=otheracct;AccountKey=c2VjcmV0",
  };
  const legacyOf = (env: Record<string, string>): LegacyConfig => ({
    sqlConnectionString: env.LEGACY_SQL_CONNECTION_STRING!,
    surveysStorageConnectionString: env.LEGACY_SURVEYS_STORAGE_CONNECTION_STRING!,
    resultsStorageConnectionString: env.LEGACY_RESULTS_STORAGE_CONNECTION_STRING!,
  });

  it("--source: the file's settings win over the environment's, which are not used", async () => {
    const file = join(folder(), "source.env");
    writeFileSync(
      file,
      [
        "LEGACY_SQL_CONNECTION_STRING=Server=readonly.invalid;User Id=ro",
        "LEGACY_SURVEYS_STORAGE_CONNECTION_STRING=UseDevelopmentStorage=true;x=ro-surveys",
        "LEGACY_RESULTS_STORAGE_CONNECTION_STRING=UseDevelopmentStorage=true;x=ro-results",
      ].join("\n"),
    );
    // As `docker compose run <app service>` gives it: the app's env_file (read-write login).
    const appEnv = {
      LEGACY_SQL_CONNECTION_STRING: "Server=readwrite.invalid;User Id=app",
      LEGACY_SURVEYS_STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true;x=app-surveys",
      LEGACY_RESULTS_STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true;x=app-results",
    };
    let used: LegacyConfig | null = null;
    const result = capture();
    const code = await run(["plan", "--source", file], result.io, {
      env: appEnv,
      openSource: (legacy) => {
        used = legacy;
        throw new Error("stop here");
      },
    });
    expect(code).toBe(1);
    expect(used).toEqual({
      sqlConnectionString: "Server=readonly.invalid;User Id=ro",
      surveysStorageConnectionString: "UseDevelopmentStorage=true;x=ro-surveys",
      resultsStorageConnectionString: "UseDevelopmentStorage=true;x=ro-results",
    });
    expect(result.err).toContain("LEGACY_SQL_CONNECTION_STRING");
    expect(result.err).toMatch(/environment.*not used/);
    expect(result.out + result.err).not.toContain("app-surveys");
  });

  it("--source: a setting the file lacks is not taken from the environment", async () => {
    const file = join(folder(), "source.env");
    writeFileSync(file, "LEGACY_SQL_CONNECTION_STRING=Server=readonly.invalid\n");
    const result = capture();
    expect(await run(["plan", "--source", file], result.io, { env: LEGACY_ENV })).toBe(2);
    expect(result.err).toContain("LEGACY_SURVEYS_STORAGE_CONNECTION_STRING");
    expect(result.err).toContain("LEGACY_RESULTS_STORAGE_CONNECTION_STRING");
  });

  it("prints the source it opened: server, database and account names, never a secret", async () => {
    const result = capture();
    await run(["plan"], result.io, {
      env: OTHER_ENV,
      openSource: () => {
        throw new Error("stop here");
      },
    });
    expect(result.out).toContain(
      "Source: SQL server other.invalid, database elsewhere; " +
        "storage accounts otheracct (surveys), otheracct (results)",
    );
    expect(result.out + result.err).not.toContain("secret");
    expect(result.out + result.err).not.toContain("c2VjcmV0");
  });

  it("a remote source whose file shares cannot be read is refused before anything is written", async () => {
    const dir = folder();
    const path = join(dir, "new.db");
    const envFile = join(dir, "target.env");
    writeFileSync(
      envFile,
      `STORAGE_PROVIDER=sqlite\nSQLITE_PATH=${path}\nFILE_STORE=local\nFILES_PATH=${join(dir, "f")}\n`,
    );
    // A read-only SAS without a file endpoint: the file SDK cannot use it.
    const sas =
      "BlobEndpoint=https://acct.blob.core.windows.net/;" +
      "TableEndpoint=https://acct.table.core.windows.net/;" +
      "SharedAccessSignature=sv=2022-11-02&ss=bt&srt=sco&sp=rl&sig=abc";
    const result = capture();
    const code = await run(["copy", "--target", envFile], result.io, {
      env: {
        LEGACY_SQL_CONNECTION_STRING: "Server=sql.invalid;Database=x;Password=secret-one",
        LEGACY_SURVEYS_STORAGE_CONNECTION_STRING: sas,
        LEGACY_RESULTS_STORAGE_CONNECTION_STRING: sas.replaceAll("acct", "results"),
      },
    });
    expect(code).toBe(2);
    expect(result.err).toContain("surveyfiles");
    expect(result.err).toContain("LEGACY_SURVEYS_STORAGE_CONNECTION_STRING");
    expect(result.err).not.toContain("sig=abc");
    expect(existsSync(path)).toBe(false);
  });

  it("plan and copy print the SQL change-time defaults; copy refuses a local-time one off UTC", async () => {
    const planned = capture();
    await run(["plan"], planned.io, { env: LEGACY_ENV, openSource: untouchable });
    expect(planned.out).toContain(
      "SQL change times: the server's UTC offset +00:00; column defaults: users none, " +
        "surveys none, organizations none, organizationUsers none.",
    );

    const dir = folder();
    const path = join(dir, "new.db");
    const envFile = join(dir, "target.env");
    writeFileSync(
      envFile,
      `STORAGE_PROVIDER=sqlite
SQLITE_PATH=${path}
FILE_STORE=local
FILES_PATH=${join(dir, "f")}
`,
    );
    const local = {
      utcOffsetMinutes: 60,
      defaults: { ...UTC_DEFAULTS.defaults, users: "(getdate())" },
    };
    const refused = capture();
    const code = await run(["copy", "--target", envFile], refused.io, {
      env: LEGACY_ENV,
      openSource: () => untouchableWith(local),
    });
    expect(code).toBe(2);
    expect(refused.out).toContain("offset +01:00; column defaults: users (getdate())");
    expect(refused.err).toContain("Refused: the change-time default of users takes the SQL");
    expect(refused.err).toContain("Nothing was changed.");
    // Refused before the target is opened: not even created.
    expect(existsSync(path)).toBe(false);

    // plan only prints it.
    const plannedLocal = capture();
    await run(["plan"], plannedLocal.io, {
      env: LEGACY_ENV,
      openSource: () => untouchableWith(local),
    });
    expect(plannedLocal.err).not.toContain("Refused");
  });

  it("copy records the source it read, and refuses a target holding another source's copy", async () => {
    const fresh = await targetFolder();
    expect(
      await run(["copy", "--target", fresh.envFile], capture().io, {
        env: LEGACY_ENV,
        openSource: untouchable,
      }),
    ).toBe(1);
    expect(await getState(fresh.path, "source")).toEqual(sourceFingerprint(legacyOf(LEGACY_ENV)));

    const held = await targetFolder();
    await setState(held.path, { sample: null, source: sourceFingerprint(legacyOf(OTHER_ENV)) });
    const result = capture();
    expect(
      await run(["copy", "--target", held.envFile], result.io, {
        env: LEGACY_ENV,
        openSource: untouchable,
      }),
    ).toBe(2);
    expect(result.err).toContain("another source");
    expect(result.err).toContain(describeSource(sourceFingerprint(legacyOf(OTHER_ENV))));
    expect(await getState(held.path, "source")).toEqual(sourceFingerprint(legacyOf(OTHER_ENV)));
  });

  it("delta, reconcile and verify refuse a source other than the copy's (exit 2)", async () => {
    for (const command of ["delta", "reconcile", "verify"]) {
      const t = await targetFolder();
      await setState(t.path, {
        sample: null,
        "copy:complete": { at: "2026-01-01T00:00:00.000Z" },
        source: sourceFingerprint(legacyOf(OTHER_ENV)),
      });
      const result = capture();
      expect(
        await run([command, "--target", t.envFile], result.io, {
          env: LEGACY_ENV,
          openSource: untouchable,
        }),
        command,
      ).toBe(2);
      expect(result.err, command).toContain("another source");
      // The refused run is recorded, and its lock released.
      expect(await getState(t.path, "lock"), command).toBeUndefined();
      expect(await getState(t.path, `last:${command}`), command).toMatchObject({
        exitCode: 2,
        options: ["--target", t.envFile],
      });
    }
  });

  it("an unreadable --skip-responses file is a usage error (exit 2), before anything is opened", async () => {
    const result = capture();
    const missing = join(folder(), "nope.txt");
    expect(
      await run(["copy", "--skip-responses", missing], result.io, {
        env: LEGACY_ENV,
        openSource: untouchable,
      }),
    ).toBe(2);
    expect(result.err).toContain(`Cannot read the skip-responses file: ${missing}`);
    expect(result.out).not.toContain("scratch");
  });

  it("delta, reconcile and verify refuse (exit 2) a --skip-responses list other than the copy's", async () => {
    const list = (...ids: string[]) => {
      const path = join(folder(), "skip.txt");
      writeFileSync(path, ids.map((id) => `${id}\n`).join(""));
      return path;
    };
    const A = "22222222-0000-4000-8000-a00000000001";
    const B = "22222222-0000-4000-8000-a00000000002";
    const cases: { stored: string[] | undefined; given: string[] | null; why: string }[] = [
      { stored: [A], given: null, why: "pass the copy's --skip-responses" },
      { stored: [A], given: [B], why: "pass the copy's --skip-responses" },
      { stored: [], given: [A], why: "took every survey's responses" },
      // A copy from before the option recorded no list: it took every survey's responses.
      { stored: undefined, given: [A], why: "took every survey's responses" },
    ];
    for (const command of ["delta", "reconcile", "verify"]) {
      for (const { stored, given, why } of cases) {
        const t = await targetFolder();
        await setState(t.path, {
          sample: null,
          "copy:complete": { at: "2026-01-01T00:00:00.000Z" },
          source: sourceFingerprint(legacyOf(LEGACY_ENV)),
          ...(stored !== undefined && { "skip-responses": stored }),
        });
        const result = capture();
        const argv = [command, "--target", t.envFile];
        if (given !== null) argv.push("--skip-responses", list(...given));
        expect(
          await run(argv, result.io, { env: LEGACY_ENV, openSource: untouchable }),
          `${command} ${JSON.stringify({ stored, given })}`,
        ).toBe(2);
        expect(result.err).toContain(`Refused: the target's copy`);
        expect(result.err).toContain(why);
        expect(await getState(t.path, "skip-responses")).toEqual(stored);
      }
    }
  });

  it("copy refuses (exit 2) a --skip-responses list other than the one a started copy recorded", async () => {
    const path = join(folder(), "skip.txt");
    writeFileSync(path, "22222222-0000-4000-8000-a00000000002\n");
    const t = await targetFolder();
    const stored = ["22222222-0000-4000-8000-a00000000001"];
    await setState(t.path, {
      sample: null,
      source: sourceFingerprint(legacyOf(LEGACY_ENV)),
      "skip-responses": stored,
    });
    const result = capture();
    expect(
      await run(["copy", "--target", t.envFile, "--skip-responses", path], result.io, {
        env: LEGACY_ENV,
        openSource: untouchable,
      }),
    ).toBe(2);
    expect(result.err).toContain("pass the copy's --skip-responses, or wipe the target");
    expect(await getState(t.path, "skip-responses")).toEqual(stored);
  });

  it("a target copied before sources were recorded takes the current one, with a note", async () => {
    const t = await targetFolder();
    await setState(t.path, { sample: null, "copy:complete": { at: "2026-01-01T00:00:00.000Z" } });
    const result = capture();
    // The untouchable source stops the run right after the guards.
    await run(["delta", "--target", t.envFile], result.io, {
      env: LEGACY_ENV,
      openSource: untouchable,
    });
    expect(result.err).toContain("no recorded source");
    expect(await getState(t.path, "source")).toEqual(sourceFingerprint(legacyOf(LEGACY_ENV)));
  });

  it("verify --no-pending failing on pending items only prints the marks and the window's rule", async () => {
    const marks = {
      takenAt: "2026-12-01T10:05:00.000Z",
      sql: {
        users: "2026-12-01T10:00:00.000Z",
        surveys: "2026-12-01T10:00:00.000Z",
        organizations: "2026-12-01T10:00:00.000Z",
        organizationUsers: "2026-12-01T10:00:00.000Z",
      },
      tables: "2026-12-01T10:00:01.000Z",
      blobs: "2026-12-01T10:00:02.000Z",
    };
    const verifyWith =
      (difference: boolean): NonNullable<MigrateDeps["verify"]> =>
      async (_source, _sourceReads, _targetReads, _target, options) => {
        options.report.pending("responses", { surveyId: SURVEY, responseId: "r1" });
        if (difference) options.report.difference("response_counts", { surveyId: SURVEY });
        return { ok: !difference };
      };
    for (const difference of [false, true]) {
      const t = await targetFolder();
      await setState(t.path, { marks });
      const result = capture();
      expect(
        await run(["verify", "--no-pending", "--target", t.envFile], result.io, {
          env: LEGACY_ENV,
          openSource: untouchable,
          verify: verifyWith(difference),
        }),
      ).toBe(1);
      expect(result.out).toContain(`FAILED, ${difference ? 1 : 0} differences, 1 pending`);
      if (difference) {
        expect(result.err).not.toContain("final delta");
      } else {
        expect(result.err).toContain("tables 2026-12-01T10:00:01.000Z");
        expect(result.err).toContain("blobs 2026-12-01T10:00:02.000Z");
        expect(result.err).toContain("taken 2026-12-01T10:05:00.000Z");
        expect(result.err).toMatch(/final delta must start at least 5 minutes after the freeze/);
      }
    }
  });

  /** Every migration_state row of a target database. */
  async function allState(path: string): Promise<unknown[]> {
    const database = openDatabase({ dialect: "sqlite", path });
    try {
      return await database.db.selectFrom("migration_state").selectAll().orderBy("key").execute();
    } finally {
      await database.close();
    }
  }

  it("status --json reports copy, marks, full verify, running and last runs", async () => {
    const t = await targetFolder();
    const now = new Date().toISOString();
    const marks = {
      takenAt: "2026-12-01T10:05:00.000Z",
      sql: {
        users: "2026-12-01T10:00:00.000Z",
        surveys: "2026-12-01T10:00:00.000Z",
        organizations: "2026-12-01T10:00:00.000Z",
        organizationUsers: "2026-12-01T10:00:00.000Z",
      },
      tables: "2026-12-01T10:00:01.000Z",
      blobs: "2026-12-01T10:00:02.000Z",
    };
    const lock = { command: "delta", host: "box", pid: 42, startedAt: now, renewedAt: now };
    const lastCopy = {
      startedAt: "2026-12-01T09:00:00.000Z",
      endedAt: "2026-12-01T10:00:00.000Z",
      exitCode: 0,
      options: ["--target", "t.env"],
    };
    const lastVerify = { ...lastCopy, exitCode: 1, options: ["--full", "--target", "t.env"] };
    await setState(t.path, {
      "copy:complete": { at: "2026-12-01T10:00:00.000Z" },
      marks,
      "verify:full": { at: "2026-12-01T11:00:00.000Z", marks, sample: false },
      lock,
      "last:copy": lastCopy,
      "last:verify": lastVerify,
    });
    const before = await allState(t.path);
    const result = capture();
    expect(await run(["status", "--json", "--target", t.envFile], result.io, { env: {} })).toBe(0);
    expect(JSON.parse(result.out)).toEqual({
      copyComplete: { at: "2026-12-01T10:00:00.000Z" },
      marks: {
        tables: "2026-12-01T10:00:01.000Z",
        blobs: "2026-12-01T10:00:02.000Z",
        takenAt: "2026-12-01T10:05:00.000Z",
      },
      fullVerify: { at: "2026-12-01T11:00:00.000Z" },
      running: lock,
      stale: false,
      last: { copy: lastCopy, verify: lastVerify },
      schema: { pending: [], canStart: true },
    });
    // status reads the target, takes no lock and needs no source.
    expect(await allState(t.path)).toEqual(before);

    const text = capture();
    expect(await run(["status", "--target", t.envFile], text.io, { env: {} })).toBe(0);
    expect(text.out).toContain("Copy finished: 2026-12-01T10:00:00.000Z");
    expect(text.out).toContain("tables 2026-12-01T10:00:01.000Z");
    expect(text.out).toContain("Last green full verify: 2026-12-01T11:00:00.000Z");
    expect(text.out).toContain("Running: delta on box (pid 42)");
    expect(text.out).toMatch(/Last verify: exit 1, .*--full --target t\.env/);
    expect(text.out).toContain("Schema: up to date, this version can start on it");
    expect(text.out).not.toContain("Source:");

    // A target with none of it.
    const empty = capture();
    const fresh = await targetFolder();
    expect(await run(["status", "--target", fresh.envFile], empty.io, { env: {} })).toBe(0);
    expect(empty.out).toContain("Copy finished: no");
    expect(empty.out).toContain("Running: nothing");
  });

  it("status reports the target's schema from the --target database, and applies nothing", async () => {
    const t = await targetFolder();
    const database = openDatabase({ dialect: "sqlite", path: t.path });
    const last = await database.db
      .selectFrom("schema_migrations")
      .select(["version", "name"])
      .orderBy("version", "desc")
      .executeTakeFirstOrThrow();
    await database.db.deleteFrom("schema_migrations").where("version", "=", last.version).execute();
    await database.db
      .insertInto("schema_migrations")
      .values({
        version: 9999,
        name: "reshape",
        applied_at: "2026-01-01T00:00:00.000Z",
        older_versions: "refuse",
      } as never)
      .execute();
    const rows = async () =>
      database.db.selectFrom("schema_migrations").selectAll().orderBy("version").execute();
    const before = await rows();
    await database.close();
    // The environment names another database: status reads the --target file's only.
    const env = { STORAGE_PROVIDER: "sqlite", SQLITE_PATH: join(t.dir, "elsewhere.db") };
    const json = capture();
    expect(await run(["status", "--json", "--target", t.envFile], json.io, { env })).toBe(0);
    expect(JSON.parse(json.out).schema).toEqual({
      pending: [{ version: last.version, name: last.name }],
      canStart: false,
    });
    const text = capture();
    expect(await run(["status", "--target", t.envFile], text.io, { env })).toBe(0);
    const label = `${String(last.version).padStart(4, "0")}-${last.name}`;
    expect(text.out).toContain(
      `Schema: 1 pending migration (${label}), this version would refuse to start on it ` +
        "(a newer version applied 9999-reshape, not marked older-versions: run)",
    );
    const after = openDatabase({ dialect: "sqlite", path: t.path });
    try {
      expect(
        await after.db.selectFrom("schema_migrations").selectAll().orderBy("version").execute(),
      ).toEqual(before);
    } finally {
      await after.close();
    }
    expect(existsSync(join(t.dir, "elsewhere.db"))).toBe(false);
  });

  it("status shows a stale lease's last run as did not finish, not running", async () => {
    const t = await targetFolder();
    // Renewed long ago: the lease is stale, its run stopped.
    const started = "2026-01-01T09:00:00.000Z";
    await setState(t.path, {
      "last:delta": { startedAt: started, options: [] },
      lock: { command: "delta", host: "box", pid: 42, startedAt: started, renewedAt: started },
    });
    const text = capture();
    expect(await run(["status", "--target", t.envFile], text.io, { env: {} })).toBe(0);
    expect(text.out).toContain(`Last delta: did not finish`);
    expect(text.out).not.toContain("Last delta: running");
  });

  it("status without --target exits 2", async () => {
    const result = capture();
    expect(await run(["status"], result.io, { env: {} })).toBe(2);
    expect(result.err).toContain("status needs --target");
    expect(result.out).not.toContain("scratch");
    // Nor creates a SQLite file that is not there.
    const dir = folder();
    const envFile = join(dir, "target.env");
    const path = join(dir, "none.db");
    writeFileSync(
      envFile,
      `STORAGE_PROVIDER=sqlite\nSQLITE_PATH=${path}\nFILE_STORE=local\nFILES_PATH=${join(dir, "files")}\n`,
    );
    const missing = capture();
    expect(await run(["status", "--target", envFile], missing.io, { env: {} })).toBe(2);
    expect(existsSync(path)).toBe(false);
  });

  it("--json on a command other than status exits 2 before anything is opened", async () => {
    const result = capture();
    expect(await run(["copy", "--json"], result.io, { env: LEGACY_ENV })).toBe(2);
    expect(result.err).toContain("--json is for status only");
    expect(result.out).toBe("");
  });

  it("status refuses (exit 2) a database that is not a migration target, and leaves it so", async () => {
    const dir = folder();
    const path = join(dir, "other.db");
    const database = openDatabase({ dialect: "sqlite", path });
    await sql`create table something (id text)`.execute(database.db);
    await database.close();
    const envFile = join(dir, "target.env");
    writeFileSync(
      envFile,
      `STORAGE_PROVIDER=sqlite\nSQLITE_PATH=${path}\nFILE_STORE=local\nFILES_PATH=${join(dir, "files")}\n`,
    );
    const result = capture();
    expect(await run(["status", "--target", envFile], result.io, { env: {} })).toBe(2);
    expect(result.err).toContain("other.db is not a migration target");
    expect(result.err).toContain("run copy into it first");
    expect(result.err).not.toMatch(/no such table|SQLITE/i);
    const check = openDatabase({ dialect: "sqlite", path });
    try {
      const { rows } = await sql<{ name: string }>`select name from sqlite_master
        where type = 'table'`.execute(check.db);
      expect(rows.map((row) => row.name)).toEqual(["something"]);
    } finally {
      await check.close();
    }
  });

  it("status shows a run that never recorded its end as unfinished, or running while it holds the lock", async () => {
    const t = await targetFolder();
    const started = "2026-12-01T09:00:00.000Z";
    const unfinished = { startedAt: started, options: ["--target", "t.env"] };
    await setState(t.path, { "last:delta": unfinished });
    const json = capture();
    expect(await run(["status", "--json", "--target", t.envFile], json.io, { env: {} })).toBe(0);
    const status = JSON.parse(json.out) as { last: { delta: unknown }; running: unknown };
    expect(status.last.delta).toEqual(unfinished);
    expect(status.running).toBeNull();
    const killed = capture();
    expect(await run(["status", "--target", t.envFile], killed.io, { env: {} })).toBe(0);
    expect(killed.out).toContain(
      `Last delta: did not finish (killed, or stopped before it recorded an end), started ${started}, --target t.env`,
    );

    const now = new Date().toISOString();
    await setState(t.path, {
      "last:delta": { startedAt: now, options: [] },
      lock: { command: "delta", host: "box", pid: 42, startedAt: now, renewedAt: now },
    });
    const running = capture();
    expect(await run(["status", "--target", t.envFile], running.io, { env: {} })).toBe(0);
    expect(running.out).toContain(`Last delta: running, started ${now}`);
  });

  it("a run records its start when it takes the lock; a signal records exit 1, releases the lock and exits 1", async () => {
    const t = await targetFolder();
    const handlers = new Map<string, () => Promise<void>>();
    const exits: number[] = [];
    const signals: SignalHooks = {
      on: (signal, handler) => handlers.set(signal, handler),
      off: (signal, handler) => {
        if (handlers.get(signal) === handler) handlers.delete(signal);
      },
      exit: (code) => exits.push(code),
    };
    let during: { start: unknown; lock: unknown; installed: string[] } | null = null;
    let afterSignal: { last: unknown; lock: unknown; exits: number[] } | null = null;
    const verify: NonNullable<MigrateDeps["verify"]> = async () => {
      during = {
        start: await getState(t.path, "last:verify"),
        lock: await getState(t.path, "lock"),
        installed: [...handlers.keys()].sort(),
      };
      // SIGHUP: the SSH connection that started the run dropped.
      await handlers.get("SIGHUP")!();
      afterSignal = {
        last: await getState(t.path, "last:verify"),
        lock: await getState(t.path, "lock"),
        exits: [...exits],
      };
      return { ok: true };
    };
    await run(["verify", "--full", "--target", t.envFile], capture().io, {
      env: LEGACY_ENV,
      openSource: untouchable,
      verify,
      signals,
    });
    expect(during).not.toBeNull();
    const { start, lock, installed } = during!;
    expect(start).toEqual({
      startedAt: (lock as { startedAt: string }).startedAt,
      options: ["--full", "--target", t.envFile],
    });
    expect(lock).toMatchObject({ command: "verify", pid: process.pid });
    expect(installed).toEqual([...RUN_SIGNALS].sort());
    expect(afterSignal).toEqual({
      last: {
        startedAt: (lock as { startedAt: string }).startedAt,
        endedAt: expect.any(String),
        exitCode: 1,
        options: ["--full", "--target", t.envFile],
      },
      lock: undefined,
      exits: [1],
    });
    // The run's own end (the process would have exited) records nothing more; the handler is gone.
    expect(await getState(t.path, "last:verify")).toMatchObject({ exitCode: 1 });
    expect(handlers.size).toBe(0);
  });

  it("a run that ends normally removes its signal handler", async () => {
    const t = await targetFolder();
    const handlers = new Set<string>();
    const signals: SignalHooks = {
      on: (signal) => handlers.add(signal),
      off: (signal) => handlers.delete(signal),
      exit: () => {
        throw new Error("no exit expected");
      },
    };
    let installed = 0;
    const verify: NonNullable<MigrateDeps["verify"]> = async () => {
      installed = handlers.size;
      return { ok: true };
    };
    expect(
      await run(["verify", "--target", t.envFile], capture().io, {
        env: LEGACY_ENV,
        openSource: untouchable,
        verify,
        signals,
      }),
    ).toBe(0);
    expect(installed).toBe(RUN_SIGNALS.length);
    expect(handlers.size).toBe(0);
    expect(await getState(t.path, "last:verify")).toMatchObject({ exitCode: 0 });
  });

  it("delta refuses (exit 2) while another delta holds the lock, and writes nothing", async () => {
    const t = await targetFolder();
    const now = new Date().toISOString();
    await setState(t.path, {
      sample: null,
      "copy:complete": { at: "2026-01-01T00:00:00.000Z" },
      source: sourceFingerprint(legacyOf(LEGACY_ENV)),
      lock: { command: "delta", host: "box", pid: 42, startedAt: now, renewedAt: now },
    });
    const before = await allState(t.path);
    const result = capture();
    expect(
      await run(["delta", "--target", t.envFile], result.io, {
        env: LEGACY_ENV,
        openSource: untouchable,
      }),
    ).toBe(2);
    expect(result.err).toMatch(/Refused: another migrate-hosted delta holds the run lock/);
    expect(result.err).toContain("box (pid 42");
    expect(result.err).not.toContain("the source was read");
    expect(await allState(t.path)).toEqual(before);
  });

  it("wipe refuses a target that names no database, and an empty --confirm", async () => {
    const t = await targetFolder();
    // As a DATABASE_URL without a database path opens.
    const nameless = () => ({
      database: openDatabase({ dialect: "sqlite", path: t.path }),
      bytes: { delete: () => Promise.resolve() } as never,
      localRoot: null,
      name: "",
      missing: false,
    });
    for (const confirm of ["", "anything"]) {
      const result = capture();
      expect(
        await run(["wipe", "--target", t.envFile, "--confirm", confirm], result.io, {
          env: {},
          openTarget: nameless,
        }),
        confirm,
      ).toBe(2);
      expect(result.err).toContain(confirm === "" ? "wipe needs --confirm" : "names no database");
    }
    expect(await count(t.path, "users")).toBe(1);
  });

  it("wipe refuses a target somebody has used, unless --even-if-used", async () => {
    const signedIn = await targetFolder();
    const database = openDatabase({ dialect: "sqlite", path: signedIn.path });
    await database.db
      .updateTable("users")
      .set({ last_sign_in_at: "2026-02-01T00:00:00.000Z" } as never)
      .execute();
    await database.close();
    const refused = capture();
    expect(
      await run(["wipe", "--target", signedIn.envFile, "--confirm", "hosted.db"], refused.io, {
        env: {},
      }),
    ).toBe(2);
    expect(refused.err).toContain("--even-if-used");
    expect(await count(signedIn.path, "users")).toBe(1);
    expect(existsSync(join(signedIn.filesPath, SURVEY, FILE))).toBe(true);
    expect(
      await run(
        ["wipe", "--target", signedIn.envFile, "--confirm", "hosted.db", "--even-if-used"],
        capture().io,
        { env: {} },
      ),
    ).toBe(0);
    expect(await count(signedIn.path, "users")).toBe(0);

    const linked = await targetFolder();
    const other = openDatabase({ dialect: "sqlite", path: linked.path });
    await other.db
      .insertInto("user_identities")
      .values({
        provider: "google",
        subject: "g-1",
        user_id: "99999999-2222-4333-8444-555555555555",
        email: null,
        email_verified: 0,
        created_at: "2026-01-01T00:00:00.000Z",
      } as never)
      .execute();
    await other.close();
    const refusedLinked = capture();
    expect(
      await run(["wipe", "--target", linked.envFile, "--confirm", "hosted.db"], refusedLinked.io, {
        env: {},
      }),
    ).toBe(2);
    expect(await count(linked.path, "users")).toBe(1);
  });

  it("wipe takes the migrated surveyjs sign-in as no use", async () => {
    const t = await targetFolder();
    const database = openDatabase({ dialect: "sqlite", path: t.path });
    await database.db
      .insertInto("user_identities")
      .values({
        provider: "surveyjs",
        subject: "99999999-2222-4333-8444-555555555555",
        user_id: "99999999-2222-4333-8444-555555555555",
        email: "someone@example.com",
        email_verified: 1,
        created_at: "2026-01-01T00:00:00.000Z",
      } as never)
      .execute();
    await database.close();
    expect(
      await run(["wipe", "--target", t.envFile, "--confirm", "hosted.db"], capture().io, {
        env: {},
      }),
    ).toBe(0);
  });
});

describe("the source fingerprint", () => {
  const legacy = (sql: string, surveys: string, results = surveys): LegacyConfig => ({
    sqlConnectionString: sql,
    surveysStorageConnectionString: surveys,
    resultsStorageConnectionString: results,
  });

  it("takes names only, the same for read-only and read-write credentials", () => {
    const readWrite = sourceFingerprint(
      legacy(
        "Server=tcp:db.example.net,1433;Initial Catalog=Legacy;User Id=app;Password=p",
        "DefaultEndpointsProtocol=https;AccountName=Surveys1;AccountKey=a2V5;EndpointSuffix=core.windows.net",
        "DefaultEndpointsProtocol=https;AccountName=results1;AccountKey=a2V5",
      ),
    );
    const readOnly = sourceFingerprint(
      legacy(
        "Data Source=db.example.net;Database=legacy;User Id=ro;Password=q",
        "BlobEndpoint=https://surveys1.blob.core.windows.net/;SharedAccessSignature=sv=1&sig=x",
        "TableEndpoint=https://results1.table.core.windows.net;SharedAccessSignature=sv=1&sig=y",
      ),
    );
    expect(readWrite).toEqual({
      sqlServer: "db.example.net",
      sqlDatabase: "legacy",
      surveysAccount: "surveys1",
      resultsAccount: "results1",
    });
    expect(readOnly).toEqual(readWrite);
    expect(JSON.stringify(readWrite)).not.toMatch(/a2V5|sig=|Password/);
  });

  it("names the local replica's account", () => {
    expect(
      sourceFingerprint(
        legacy(
          "Server=127.0.0.1,14333;Database=surveyjs_legacy;Password=x",
          "DefaultEndpointsProtocol=http;BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;" +
            "TableEndpoint=http://127.0.0.1:10002/devstoreaccount1;",
          "UseDevelopmentStorage=true",
        ),
      ),
    ).toEqual({
      sqlServer: "127.0.0.1,14333",
      sqlDatabase: "surveyjs_legacy",
      surveysAccount: "devstoreaccount1",
      resultsAccount: "devstoreaccount1",
    });
  });
});
