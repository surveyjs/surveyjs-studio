import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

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
  | { kind: "decision"; at: string; decision: "go" | "no-go"; atStep: StepName };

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

/** Whether `path` is `root` or inside it; letter case ignored on Windows. */
function isInside(path: string, root: string): boolean {
  const fold = (text: string) => (process.platform === "win32" ? text.toLowerCase() : text);
  const rest = relative(fold(root), fold(path));
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Whether the path, as written and as it really is, lies inside the repository. */
function insideRepository(path: string, repoRoot: string): boolean {
  const roots = [resolve(repoRoot), realOrSelf(repoRoot)];
  const written = resolve(path);
  const real = existsSync(written)
    ? realOrSelf(written)
    : join(realOrSelf(dirname(written)), basename(written));
  return roots.some((root) => isInside(written, root) || isInside(real, root));
}

function parse(path: string): RecordEntry[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const entry = JSON.parse(line) as { version?: number } & Record<string, unknown>;
      delete entry.version;
      return entry as RecordEntry;
    });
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
