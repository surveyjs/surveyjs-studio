import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRecord, RecordRefused, type RecordEntry } from "./record.js";

let dir: string;
let repoRoot: string;
let outside: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cutover-record-"));
  repoRoot = join(dir, "repo");
  outside = join(dir, "private");
  mkdirSync(repoRoot);
  mkdirSync(outside);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const start: RecordEntry = { kind: "start", at: "2026-11-27T10:00:00.000Z" };
const decision: RecordEntry = {
  kind: "decision",
  at: "2026-11-27T11:00:00.000Z",
  decision: "go",
  atStep: "decision",
};

describe("openRecord", () => {
  it("refuses a path inside the repository", () => {
    expect(() => openRecord(join(repoRoot, "record.jsonl"), { resume: false, repoRoot })).toThrow(
      RecordRefused,
    );
    expect(() =>
      openRecord(join(repoRoot, "sub", "..", "record.jsonl"), { resume: false, repoRoot }),
    ).toThrow(RecordRefused);
  });

  it("refuses a path that reaches the repository through a link", () => {
    const link = join(dir, "link");
    try {
      symlinkSync(repoRoot, link, "junction");
    } catch {
      return; // links are not permitted here
    }
    expect(() => openRecord(join(link, "record.jsonl"), { resume: false, repoRoot })).toThrow(
      RecordRefused,
    );
  });

  it("a new run refuses an existing record", () => {
    const path = join(outside, "record.jsonl");
    writeFileSync(path, "");
    expect(() => openRecord(path, { resume: false, repoRoot })).toThrow(/already exists/);
  });

  it("resume refuses a missing record", () => {
    expect(() => openRecord(join(outside, "record.jsonl"), { resume: true, repoRoot })).toThrow(
      /no record/,
    );
  });

  it("resume refuses a closed record", () => {
    const path = join(outside, "record.jsonl");
    const record = openRecord(path, { resume: false, repoRoot });
    record.append(start);
    record.append(decision);
    expect(record.closed).toBe(true);
    expect(() => openRecord(path, { resume: true, repoRoot })).toThrow(/closed/);
  });

  it("append survives a reopen", () => {
    const path = join(outside, "record.jsonl");
    const record = openRecord(path, { resume: false, repoRoot });
    expect(record.closed).toBe(false);
    const step: RecordEntry = {
      kind: "step",
      step: "verify",
      startedAt: "2026-11-27T10:01:00.000Z",
      endedAt: "2026-11-27T10:02:00.000Z",
      outcome: "passed",
      evidence: {
        lines: ["ok"],
        exitCodes: { verify: 0 },
        checks: [{ name: "a", ok: true, detail: "d" }],
      },
    };
    record.append(start);
    record.append(step);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ version: 1, kind: "start" });

    const reopened = openRecord(path, { resume: true, repoRoot });
    expect(reopened.entries()).toEqual([start, step]);
    reopened.append({ kind: "freeze", at: "2026-11-27T10:03:00.000Z" });
    expect(openRecord(path, { resume: true, repoRoot }).entries()).toHaveLength(3);
  });

  it("resume refuses a torn last line and an unsupported version, naming no content", () => {
    const path = join(outside, "record.jsonl");
    writeFileSync(
      path,
      `${JSON.stringify({ version: 1, ...start })}
{"version":1,"kind":"ste`,
    );
    expect(() => openRecord(path, { resume: true, repoRoot })).toThrow(
      "record line 2 is not valid JSON",
    );
    writeFileSync(
      path,
      `${JSON.stringify({ version: 2, kind: "start", at: "SECRET" })}
`,
    );
    let message = "";
    try {
      openRecord(path, { resume: true, repoRoot });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("unsupported version");
    expect(message).not.toContain("SECRET");
  });
});
