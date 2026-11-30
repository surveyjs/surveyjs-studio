import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "./cli.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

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

const SETTINGS = [
  "CUTOVER_STUDIO_URL=https://studio.example.test",
  "CUTOVER_BRIDGE_URL=https://api.example.test",
  "CUTOVER_FORWARDED_PATH=/ping",
  "CUTOVER_TODAY_STUDIO_URL=https://today.example.test",
  "CUTOVER_OLD_SERVICE_URL=https://old.example.test",
  "CUTOVER_SOURCE_ENV=/srv/source.env",
  "CUTOVER_TARGET_ENV=/srv/target.env",
  "CUTOVER_API_TOKEN=tok-SECRET",
  "CUTOVER_ACCESS_KEY=key-SECRET",
  "CUTOVER_PUBLIC_SURVEY_ID=pub-1",
].join("\n");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cutover-cli-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const noAsk = () => Promise.reject(new Error("not asked"));

describe("pnpm cutover", () => {
  it("usage errors exit 2", async () => {
    const settings = join(dir, "cutover.env");
    writeFileSync(settings, SETTINGS);
    for (const argv of [
      [],
      ["--settings", settings],
      ["--record", join(dir, "record.jsonl")],
      ["--settings", settings, "--record", join(dir, "record.jsonl"), "--frobnicate"],
      ["--settings"],
    ]) {
      const result = capture();
      expect(await run(argv, result.io, { ask: noAsk })).toBe(2);
      expect(result.err).toContain("Usage: pnpm cutover");
    }
    const help = capture();
    expect(await run(["--help"], help.io, { ask: noAsk })).toBe(0);
    expect(help.out).toContain("Usage: pnpm cutover");
  });

  it("refuses unreadable or invalid settings, exit 2, without a value", async () => {
    const settings = join(dir, "cutover.env");
    writeFileSync(
      settings,
      SETTINGS.replace("https://old.example.test", "http://old.example.test"),
    );
    const result = capture();
    const argv = ["--settings", settings, "--record", join(dir, "record.jsonl")];
    expect(await run(argv, result.io, { ask: noAsk })).toBe(2);
    expect(result.err).toContain("CUTOVER_OLD_SERVICE_URL");
    expect(result.err).not.toContain("SECRET");
  });

  it("a record inside the repository is refused", async () => {
    const settings = join(dir, "cutover.env");
    writeFileSync(settings, SETTINGS);
    const record = join(repoRoot, "server", "cutover-record-test.jsonl");
    const result = capture();
    expect(await run(["--settings", settings, "--record", record], result.io, { ask: noAsk })).toBe(
      2,
    );
    expect(result.err).toContain("inside the repository");
    expect(existsSync(record)).toBe(false);
  });

  it("refuses --resume without a record, exit 2", async () => {
    const settings = join(dir, "cutover.env");
    writeFileSync(settings, SETTINGS);
    const result = capture();
    const argv = ["--settings", settings, "--record", join(dir, "none.jsonl"), "--resume"];
    expect(await run(argv, result.io, { ask: noAsk })).toBe(2);
    expect(result.err).toContain("there is no record");
  });
});
