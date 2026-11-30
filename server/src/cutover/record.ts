import { appendFileSync, closeSync, existsSync, fsyncSync, openSync, readFileSync } from "node:fs";
import { insideRepository } from "../cli/paths.js";

export type CheckResult = { name: string; ok: boolean; detail: string };

export type StepName =
  "preflight" | "freeze" | "delta-reconcile" | "verify" | "integrity" | "decision";

export type Evidence = {
  lines: string[];
  exitCodes?: Record<string, number | null>;
  checks?: CheckResult[];
};

export type RecordEntry =
  | { kind: "start"; at: string }
  | {
      kind: "step";
      step: StepName;
      startedAt: string;
      endedAt: string;
      outcome: "passed" | "failed" | "interrupted";
      evidence: Evidence;
    }
  | { kind: "freeze"; at: string }
  | {
      kind: "decision";
      at: string;
      decision: "go" | "no-go";
      atStep: StepName;
      /** The freeze check that held just before this decision, when one ran. */
      evidence?: Evidence;
    };

export type CutoverRecord = {
  entries(): readonly RecordEntry[];
  /** Writes one JSON line and fsyncs it. Evidence is masked by the caller. */
  append(entry: RecordEntry): void;
  /** A decision has been written: the run is over. */
  readonly closed: boolean;
};

/** Thrown when the record path is inside the repository or the run/resume state does not allow it. */
export class RecordRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordRefused";
  }
}

function parse(path: string): RecordEntry[] {
  const entries: RecordEntry[] = [];
  readFileSync(path, "utf8")
    .split(/\r?\n/)
    .forEach((line, index) => {
      if (line.trim() === "") return;
      let entry: { version?: unknown } & Record<string, unknown>;
      try {
        entry = JSON.parse(line) as typeof entry;
      } catch {
        throw new RecordRefused(`record line ${index + 1} is not valid JSON`);
      }
      if (entry === null || typeof entry !== "object" || entry.version !== 1) {
        throw new RecordRefused(`record line ${index + 1} has an unsupported version`);
      }
      delete entry.version;
      entries.push(entry as RecordEntry);
    });
  return entries;
}

export function openRecord(
  path: string,
  options: { resume: boolean; repoRoot: string },
): CutoverRecord {
  if (insideRepository(path, options.repoRoot)) {
    throw new RecordRefused("the record path is inside the repository; keep the record outside it");
  }
  const exists = existsSync(path);
  if (options.resume) {
    if (!exists) throw new RecordRefused("--resume: there is no record at that path");
  } else if (exists) {
    throw new RecordRefused("the record already exists; use --resume to continue that run");
  }
  const list: RecordEntry[] = exists ? parse(path) : [];
  const isClosed = () => list.some((entry) => entry.kind === "decision");
  if (options.resume && isClosed()) {
    throw new RecordRefused("--resume: that run is closed (a decision was recorded)");
  }
  return {
    entries: () => list,
    append(entry) {
      const fd = openSync(path, "a");
      try {
        appendFileSync(fd, `${JSON.stringify({ version: 1, ...entry })}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      list.push(entry);
    },
    get closed() {
      return isClosed();
    },
  };
}
