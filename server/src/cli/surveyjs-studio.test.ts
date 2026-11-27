import { afterEach, describe, expect, it } from "vitest";
import { scratchSqlite, type ScratchDatabase } from "../sql/scratch-databases.js";
import { run } from "./surveyjs-studio.js";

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

describe("surveyjs-studio command", () => {
  const scratches: ScratchDatabase[] = [];
  afterEach(async () => {
    for (const scratch of scratches.splice(0)) await scratch.drop();
  });

  it("passes status on to the database command", async () => {
    const scratch = scratchSqlite();
    scratches.push(scratch);
    if (scratch.target.dialect !== "sqlite") throw new Error("unreachable");
    const env = { STORAGE_PROVIDER: "sqlite", SQLITE_PATH: scratch.target.path };
    const result = capture();
    expect(await run(["status"], result.io, { env })).toBe(0);
    expect(result.out).toMatch(/^Database: sqlite, .+test\.db\n/);
    expect(result.out).toContain("Applied: none");
  });

  it("refuses an unknown command or none, with the usage", async () => {
    const unknown = capture();
    expect(await run(["frobnicate"], unknown.io, { env: {} })).toBe(2);
    expect(unknown.err).toContain("Unknown command: frobnicate");
    expect(unknown.err).toContain("Usage: surveyjs-studio <command>");
    const none = capture();
    expect(await run([], none.io, { env: {} })).toBe(2);
    expect(none.err).toContain("Usage: surveyjs-studio <command>");
  });

  it("prints the usage for --help", async () => {
    const result = capture();
    expect(await run(["--help"], result.io, { env: {} })).toBe(0);
    expect(result.out).toContain("Usage: surveyjs-studio <command>");
    for (const command of [
      "backup",
      "restore",
      "migrate",
      "status",
      "seed",
      "s3-bucket",
      "rebase-urls",
      "purge-deleted-responses",
      "migrate-hosted",
      "cutover",
    ]) {
      expect(result.out).toContain(`  ${command}`);
    }
  });

  it("does not list migrate-hosted in the self-hosted edition's usage", async () => {
    const result = capture();
    expect(await run(["--help"], result.io, { env: { APP_EDITION: "self-hosted" } })).toBe(0);
    expect(result.out).toContain("  purge-deleted-responses");
    expect(result.out).not.toContain("migrate-hosted");
    expect(result.out).not.toContain("cutover");
  });

  it("refuses migrate-hosted in the self-hosted edition, even its --help", async () => {
    for (const argv of [
      ["migrate-hosted", "--help"],
      ["migrate-hosted", "plan"],
    ]) {
      const result = capture();
      expect(await run(argv, result.io, { env: { APP_EDITION: "self-hosted" } })).toBe(2);
      expect(result.out).toBe("");
      expect(result.err).toContain("migrate-hosted is part of the hosted edition only");
      expect(result.err).not.toContain("Usage: surveyjs-studio migrate-hosted");
    }
  });

  it("refuses migrate-hosted, exit 2, in an image without the tool, whatever APP_EDITION says", async () => {
    const gone = () =>
      Promise.reject(
        Object.assign(new Error("Cannot find module '../migrate/cli.js'"), {
          code: "ERR_MODULE_NOT_FOUND",
        }),
      );
    for (const env of [{ APP_EDITION: "hosted" }, {}]) {
      const result = capture();
      expect(
        await run(["migrate-hosted", "plan"], result.io, { env, loadMigrateHosted: gone }),
      ).toBe(2);
      expect(result.err).toContain("migrate-hosted is part of the hosted edition only");
      expect(result.err).not.toContain("Cannot find module");
    }
  });

  it("cutover refuses in the self-hosted edition", async () => {
    for (const argv of [["cutover", "--help"], ["cutover"]]) {
      const result = capture();
      expect(await run(argv, result.io, { env: { APP_EDITION: "self-hosted" } })).toBe(2);
      expect(result.out).toBe("");
      expect(result.err).toContain("cutover is part of the hosted edition only");
    }
  });

  it("cutover refuses when the module is missing", async () => {
    const gone = () =>
      Promise.reject(
        Object.assign(new Error("Cannot find module '../cutover/cli.js'"), {
          code: "ERR_MODULE_NOT_FOUND",
        }),
      );
    for (const env of [{ APP_EDITION: "hosted" }, {}]) {
      const result = capture();
      expect(await run(["cutover", "--help"], result.io, { env, loadCutover: gone })).toBe(2);
      expect(result.err).toContain("cutover is part of the hosted edition only");
      expect(result.err).not.toContain("Cannot find module");
    }
  });

  it("passes cutover on: its --help prints its own usage", async () => {
    const result = capture();
    expect(await run(["cutover", "--help"], result.io, { env: {} })).toBe(0);
    expect(result.out).toContain("Usage: pnpm cutover");
  });

  it("passes migrate-hosted on: its --help prints its own usage", async () => {
    const result = capture();
    expect(await run(["migrate-hosted", "--help"], result.io, { env: {} })).toBe(0);
    expect(result.out).toContain("Usage: surveyjs-studio migrate-hosted <command>");
    const unknown = capture();
    expect(await run(["migrate-hosted", "frobnicate"], unknown.io, { env: {} })).toBe(2);
  });

  it("passes s3-bucket on with the rest of its arguments", async () => {
    const result = capture();
    expect(await run(["s3-bucket", "create", "Not_A_Bucket"], result.io, { env: {} })).toBe(2);
    expect(result.err).toContain("Not a bucket name: Not_A_Bucket");
  });

  it("passes rebase-urls on", async () => {
    const result = capture();
    expect(await run(["rebase-urls", "--from", "http://a.example"], result.io, { env: {} })).toBe(
      2,
    );
    expect(result.err).toContain("--from and --to are both needed");
  });

  it("passes purge-deleted-responses on", async () => {
    const result = capture();
    expect(await run(["purge-deleted-responses"], result.io, { env: {} })).toBe(2);
    expect(result.err).toContain("--before");
  });

  it("passes backup on", async () => {
    const result = capture();
    expect(await run(["backup"], result.io, { env: { STORAGE_PROVIDER: "postgres" } })).toBe(2);
    expect(result.err).toContain("pg_dump");
  });
});
