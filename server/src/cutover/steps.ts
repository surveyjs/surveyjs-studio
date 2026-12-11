/**
 * The cutover's step machine (`pnpm cutover`): preflight, freeze, delta and reconcile, verify,
 * integrity, then go or no-go. Each step prints its plan, waits for the operator's `y`, runs,
 * shows its evidence and appends it to the record; no-go is offered at every step. Everything
 * printed or recorded goes through `mask` first.
 */
import type { CliIo } from "../cli/common.js";
import type { LastRun, MigrateStatus } from "../migrate/lock.js";
import { MARKS_MARGIN_MS } from "../migrate/marks.js";
import type { CheckResult, CutoverRecord, Evidence, RecordEntry, StepName } from "./record.js";
import type { CommandResult } from "./server-commands.js";
import { mask, type CutoverSettings } from "./settings.js";

type RunStep = Exclude<StepName, "decision">;

const ORDER: readonly StepName[] = [
  "preflight",
  "freeze",
  "delta-reconcile",
  "verify",
  "integrity",
  "decision",
];

/**
 * The steps `--resume` re-checks the freeze before (a lifted freeze goes back to `freeze`). The
 * decision is not among them: every run checks the freeze just before it offers go.
 */
const RECHECK_FREEZE: readonly StepName[] = ["delta-reconcile", "verify", "integrity"];

/** The deltas run daily: an older last read of the source asks the operator to type `continue`. */
export const DELTA_AGE_WARN_MS = 26 * 3_600_000;
/** How often a running `migrate-hosted` command is looked for again. */
export const RUNNING_POLL_MS = 15_000;
/** How often the freeze margin's countdown prints. */
const COUNTDOWN_TICK_MS = 30_000;
/** The last lines of a command's output kept as its evidence. */
const OUTPUT_TAIL = 20;

/**
 * The step to run next: the first one, in order, without a pass. A step's entry (any outcome)
 * takes back the passes of the steps after it, which ran before it; `closed` after a decision.
 */
export function nextStep(entries: readonly RecordEntry[]): StepName | "closed" {
  const passed = new Set<StepName>();
  for (const entry of entries) {
    if (entry.kind === "decision") return "closed";
    if (entry.kind !== "step") continue;
    for (const later of ORDER.slice(ORDER.indexOf(entry.step))) passed.delete(later);
    if (entry.outcome === "passed") passed.add(entry.step);
  }
  return ORDER.find((step) => !passed.has(step)) ?? "decision";
}

export type CutoverCommands = {
  run(args: readonly string[], onLine?: (line: string) => void): Promise<CommandResult>;
};

export type CutoverChecks = {
  checkFreeze(settings: CutoverSettings): Promise<CheckResult[]>;
  checkHealth(settings: CutoverSettings): Promise<CheckResult[]>;
  runIntegrityChecks(settings: CutoverSettings): Promise<CheckResult[]>;
};

export type CutoverDeps = {
  io: CliIo;
  /** One answer per question; a rejection (input closed, interrupted at a prompt) stops the run. */
  ask: (question: string) => Promise<string>;
  commands: CutoverCommands;
  checks: CutoverChecks;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Ctrl+C was pressed: the step under way is recorded as interrupted when it ends. */
  interrupted?: () => boolean;
};

type Outcome = "passed" | "failed" | "interrupted" | "no-go";

/** What a step collects: notes are printed as they come; command output was streamed. */
type Collector = {
  note(line: string): void;
  check(results: readonly CheckResult[]): boolean;
  output(name: string, result: CommandResult): void;
  /** Adds evidence gathered earlier (already printed) without printing it again. */
  carry(evidence: Evidence): void;
  evidence(): Evidence;
};

const PLANS: Record<StepName, string> = {
  preflight:
    "Step 1 of 6, preflight: on the server, migrate-hosted status on the target (no pending " +
    "schema migration, the copy finished, a green verify --full since, nothing running); " +
    "over HTTP, Studio's /healthz, the bridge and a forwarded path. Reads only.",
  freeze:
    "Step 2 of 6, freeze. First, by hand: set READ_ONLY on today's Studio and stop the old " +
    "service. This step checks both, records the freeze time, and then waits " +
    `${MARKS_MARGIN_MS / 60_000} minutes (the marks' margin) before the final delta may start.`,
  "delta-reconcile":
    "Step 3 of 6: migrate-hosted delta, then migrate-hosted reconcile, on the server. They " +
    "write to the new database only; the legacy stores are only read.",
  verify: "Step 4 of 6: migrate-hosted verify --no-pending on the server. Exit 0 is green.",
  integrity:
    "Step 5 of 6, integrity checks over HTTP on the test host names: the test account's " +
    "surveys and results, a write cycle on a new test survey (deleted afterwards), the " +
    "bridge with the migrated access key, the public run page and public results.",
  decision: "Step 6 of 6: go or no-go (the freeze was checked once more just now).",
};

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function duration(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}

function lastRunLine(command: string, run: LastRun | undefined, status: MigrateStatus): string {
  if (run === undefined) return `last ${command}: never`;
  const { running } = status;
  if (run.exitCode !== undefined && run.endedAt !== undefined) {
    return `last ${command}: exit ${run.exitCode}, ${run.startedAt} to ${run.endedAt}`;
  }
  const holds =
    running !== null && running.command === command && running.startedAt === run.startedAt;
  if (holds && !status.stale) return `last ${command}: running, started ${run.startedAt}`;
  return holds
    ? `last ${command}: did not finish (its lease is stale: that run stopped), started ${run.startedAt}`
    : `last ${command}: did not finish, started ${run.startedAt}`;
}

const migrationLabel = (m: { version: number; name: string }): string =>
  `${String(m.version).padStart(4, "0")}-${m.name}`;

/** `status`'s schema state, or null when it is missing or malformed (never skipped: refused). */
function schemaOf(value: unknown): MigrateStatus["schema"] | null {
  if (typeof value !== "object" || value === null) return null;
  const { pending, canStart } = value as Record<string, unknown>;
  if (!Array.isArray(pending) || typeof canStart !== "boolean") return null;
  const wellFormed = pending.every(
    (m: unknown) =>
      typeof m === "object" &&
      m !== null &&
      typeof (m as Record<string, unknown>).version === "number" &&
      typeof (m as Record<string, unknown>).name === "string",
  );
  return wellFormed ? { pending: pending as MigrateStatus["schema"]["pending"], canStart } : null;
}

/** Runs the cutover from the record's next step. 0 after go, 1 after no-go or a stop, 2 refused. */
export async function runCutover(
  options: { settings: CutoverSettings; record: CutoverRecord; resume: boolean },
  deps: CutoverDeps,
): Promise<number> {
  const { settings, record } = options;
  const now = deps.now ?? (() => new Date());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const interrupted = deps.interrupted ?? (() => false);
  const say = (text: string) => deps.io.out(`${mask(text, settings)}\n`);
  const at = () => now().toISOString();

  const first = nextStep(record.entries());
  if (first === "closed") {
    deps.io.err("Refused: that run is closed (a decision was recorded); start a new record.\n");
    return 2;
  }
  if (!options.resume && record.entries().length > 0) {
    deps.io.err("Refused: the record already has entries; use --resume to continue that run.\n");
    return 2;
  }
  if (record.entries().length === 0) record.append({ kind: "start", at: at() });

  /** The answer, trimmed and in lower case, once it is one of `accepted`; null: stopped. */
  const askFor = async (question: string, accepted: readonly string[]): Promise<string | null> => {
    for (;;) {
      if (interrupted()) return null;
      let answer: string;
      try {
        answer = (await deps.ask(question)).trim().toLowerCase();
      } catch {
        return null;
      }
      if (accepted.includes(answer)) return answer;
    }
  };

  const resumeHint = () =>
    say(
      "Run again with --resume (the same --settings and --record): it waits for a running " +
        "migrate-hosted command to end and checks the freeze again.",
    );

  const stopped = (): number => {
    say("Stopped. Continue this run later with --resume (the same --settings and --record).");
    return 1;
  };

  const collector = (): Collector => {
    const lines: string[] = [];
    const exitCodes: Record<string, number | null> = {};
    const checks: CheckResult[] = [];
    return {
      note(line) {
        say(line);
        lines.push(line);
      },
      check(results) {
        for (const result of results) {
          say(`  ${result.name} | ${result.ok ? "ok" : "FAILED"} | ${result.detail}`);
          checks.push(result);
        }
        return results.every((result) => result.ok);
      },
      output(name, result) {
        exitCodes[name] = result.exitCode;
        const tail = `${result.stdout}\n${result.stderr}`
          .split(/\r?\n/)
          .filter((line) => line.trim() !== "")
          .slice(-OUTPUT_TAIL);
        for (const line of tail) lines.push(`${name} | ${line}`);
      },
      carry(evidence) {
        lines.push(...evidence.lines);
        checks.push(...(evidence.checks ?? []));
      },
      evidence() {
        return {
          lines: [...lines],
          ...(Object.keys(exitCodes).length > 0 && { exitCodes: { ...exitCodes } }),
          ...(checks.length > 0 && { checks: [...checks] }),
        };
      },
    };
  };

  const masked = (evidence: Evidence): Evidence => ({
    ...evidence,
    lines: evidence.lines.map((line) => mask(line, settings)),
    ...(evidence.checks && {
      checks: evidence.checks.map((check) => ({
        name: mask(check.name, settings),
        ok: check.ok,
        detail: mask(check.detail, settings),
      })),
    }),
  });

  /** A freeze re-check that held, kept for the next entry written. */
  let heldFreeze: Evidence | undefined;
  const takeHeldFreeze = (): Evidence | undefined => {
    const held = heldFreeze;
    heldFreeze = undefined;
    return held;
  };

  const appendStep = (
    step: StepName,
    startedAt: string,
    outcome: "passed" | "failed" | "interrupted",
    evidence: Evidence,
  ): string => {
    const endedAt = at();
    record.append({ kind: "step", step, startedAt, endedAt, outcome, evidence: masked(evidence) });
    return endedAt;
  };

  /** Runs a check function; its throw becomes a failed check. */
  const safeChecks = async (
    name: string,
    run: () => Promise<CheckResult[]>,
  ): Promise<CheckResult[]> => {
    try {
      return await run();
    } catch (error) {
      return [{ name, ok: false, detail: errorText(error) }];
    }
  };

  /** Runs a server command with its output streamed; `lost` also when Ctrl+C was pressed. */
  const runCommand = async (
    c: Collector,
    name: string,
    args: readonly string[],
  ): Promise<"ok" | "failed" | "lost"> => {
    // Ctrl+C before the command: nothing is started.
    if (interrupted()) return "lost";
    say(`$ surveyjs-studio ${args.join(" ")}`);
    const result = await deps.commands.run(args, (line) => say(`  | ${line}`));
    c.output(name, result);
    if (result.connectionLost) {
      c.note(
        `${name}: no result (the connection was lost or the command was stopped, exit ` +
          `${result.exitCode ?? "none"}); it may still be running on the server`,
      );
      return "lost";
    }
    if (interrupted()) return "lost";
    c.note(`${name}: exit ${result.exitCode}`);
    return result.exitCode === 0 ? "ok" : "failed";
  };

  type Read<T> = { kind: "ok"; value: T } | { kind: "failed"; why: string } | { kind: "lost" };

  /** Runs a read-only `--json` command and parses its output. */
  const readJson = async <T>(name: string, args: readonly string[]): Promise<Read<T>> => {
    const result = await deps.commands.run(args);
    if (result.connectionLost) return { kind: "lost" };
    if (result.exitCode !== 0) {
      const why = result.stderr.trim().split(/\r?\n/).slice(-3).join(" / ");
      return { kind: "failed", why: `${name} exit ${result.exitCode}${why ? `: ${why}` : ""}` };
    }
    try {
      return { kind: "ok", value: JSON.parse(result.stdout.trim()) as T };
    } catch {
      return { kind: "failed", why: `${name} printed no JSON` };
    }
  };

  const readStatus = () =>
    readJson<MigrateStatus>("migrate-hosted status", [
      "migrate-hosted",
      "status",
      "--target",
      settings.targetEnv,
      "--json",
    ]);

  /** Waits while another `migrate-hosted` command holds the target (not stale). */
  const waitWhileRunning = async (c: Collector): Promise<"clear" | "failed" | "lost"> => {
    for (;;) {
      const status = await readStatus();
      if (status.kind === "lost") {
        c.note("migrate-hosted status: no result (the connection was lost)");
        return "lost";
      }
      if (status.kind === "failed") {
        c.note(status.why);
        return "failed";
      }
      if (interrupted()) return "lost";
      const { running, stale } = status.value;
      if (running === null || stale) return "clear";
      say(
        `migrate-hosted ${running.command} is still running (started ${running.startedAt}); ` +
          `checking again in ${RUNNING_POLL_MS / 1000} s`,
      );
      await sleep(RUNNING_POLL_MS);
    }
  };

  /** The freeze time recorded after the last passed freeze step; undefined: none. */
  const lastFreezeAt = (): string | undefined => {
    const entries = record.entries();
    let index = -1;
    entries.forEach((entry, i) => {
      if (entry.kind === "step" && entry.step === "freeze" && entry.outcome === "passed") {
        index = i;
      }
    });
    if (index < 0) return undefined;
    const freeze = entries.slice(index + 1).find((entry) => entry.kind === "freeze");
    return freeze?.kind === "freeze" ? freeze.at : undefined;
  };

  /** Waits until the marks' margin after the last confirmed freeze. */
  const waitForMargin = async (): Promise<"ok" | "interrupted" | "no-freeze"> => {
    const freezeAt = lastFreezeAt();
    if (freezeAt === undefined) return "no-freeze";
    const until = Date.parse(freezeAt) + MARKS_MARGIN_MS;
    for (;;) {
      if (interrupted()) return "interrupted";
      const left = until - now().getTime();
      if (left <= 0) return "ok";
      say(
        `${duration(left)} left until ${new Date(until).toISOString()}, when the final delta may ` +
          "start (the marks' margin after the freeze)",
      );
      await sleep(Math.min(left, COUNTDOWN_TICK_MS));
    }
  };

  const migrateArgs = (command: string, ...extra: string[]): string[] => [
    "migrate-hosted",
    command,
    "--source",
    settings.sourceEnv,
    "--target",
    settings.targetEnv,
    // The copy's list: delta, reconcile and verify refuse to run without it.
    ...(settings.skipResponses !== undefined ? ["--skip-responses", settings.skipResponses] : []),
    ...extra,
  ];

  const steps: Record<RunStep, (c: Collector) => Promise<Outcome>> = {
    async preflight(c) {
      const problems: string[] = [];
      const health = await safeChecks("health", () => deps.checks.checkHealth(settings));
      if (!c.check(health)) problems.push("a health check failed");

      const read = await readStatus();
      if (read.kind === "lost") return "interrupted";
      let status: MigrateStatus | null = null;
      if (read.kind === "failed") {
        problems.push(read.why);
      } else {
        status = read.value;
        // The schema of the --target database, as migrate-hosted reads it (never the environment's).
        const schema = schemaOf(status.schema);
        if (schema === null) {
          problems.push(
            "migrate-hosted status shows no schema state (an image older than this script?)",
          );
        } else {
          const pending = schema.pending.map(migrationLabel).join(", ") || "none";
          c.note(`database: can start ${schema.canStart}, pending migrations: ${pending}`);
          if (!schema.canStart) {
            problems.push("this version would refuse to start on the new database");
          }
          if (schema.pending.length > 0) {
            problems.push("the new database has pending migrations: run surveyjs-studio migrate");
          }
        }
        const { copyComplete, fullVerify, marks, running } = status;
        c.note(`copy finished: ${copyComplete?.at ?? "no"}`);
        c.note(`last green verify --full: ${fullVerify?.at ?? "none"}`);
        c.note(`source read up to (marks taken): ${marks?.takenAt ?? "none"}`);
        for (const command of ["delta", "reconcile", "verify"] as const) {
          c.note(lastRunLine(command, status.last[command], status));
        }
        if (copyComplete === null) problems.push("the copy has not finished");
        else if (fullVerify === null || Date.parse(fullVerify.at) < Date.parse(copyComplete.at)) {
          problems.push(
            "there is no green verify --full since the copy: the window's verify would refuse",
          );
        }
        if (marks === null) problems.push("the new database has no high-water marks");
        if (running !== null && !status.stale) {
          problems.push(
            `migrate-hosted ${running.command} is running (started ${running.startedAt}); ` +
              "wait for it to end",
          );
        }
      }
      if (problems.length > 0) {
        for (const problem of problems) c.note(`refused: ${problem}`);
        return "failed";
      }

      const readAt = Date.parse(status!.marks!.takenAt);
      const age = now().getTime() - readAt;
      if (age > DELTA_AGE_WARN_MS) {
        c.note(
          `warning: the last delta (or the copy) read the source at ${status!.marks!.takenAt}, ` +
            `${Math.floor(age / 3_600_000)} hours ago: older than 26 hours (the deltas run daily)`,
        );
        const answer = await askFor("Type continue to go on anyway, or no-go: ", [
          "continue",
          "no-go",
        ]);
        if (answer === null) return "interrupted";
        c.note(`the operator answered ${answer}`);
        if (answer === "no-go") return "no-go";
      }
      return "passed";
    },

    async freeze(c) {
      const checks = await safeChecks("freeze", () => deps.checks.checkFreeze(settings));
      return c.check(checks) ? "passed" : "failed";
    },

    async "delta-reconcile"(c) {
      const margin = await waitForMargin();
      if (margin === "interrupted") return "interrupted";
      if (margin === "no-freeze") {
        // Never a delta without a margin after a confirmed freeze.
        c.note("refused: the record holds no confirmed freeze time");
        return "failed";
      }
      for (const command of ["delta", "reconcile"] as const) {
        const clear = await waitWhileRunning(c);
        if (clear !== "clear") return clear === "lost" ? "interrupted" : "failed";
        const result = await runCommand(c, command, migrateArgs(command));
        if (result !== "ok") return result === "lost" ? "interrupted" : "failed";
      }
      return "passed";
    },

    async verify(c) {
      const clear = await waitWhileRunning(c);
      if (clear !== "clear") return clear === "lost" ? "interrupted" : "failed";
      const result = await runCommand(c, "verify", migrateArgs("verify", "--no-pending"));
      return result === "ok" ? "passed" : result === "lost" ? "interrupted" : "failed";
    },

    async integrity(c) {
      const checks = await safeChecks("integrity", () => deps.checks.runIntegrityChecks(settings));
      return c.check(checks) ? "passed" : "failed";
    },
  };

  /** Runs one step and records it. */
  const runOne = async (step: RunStep): Promise<"passed" | "failed" | "no-go" | "stopped"> => {
    const startedAt = at();
    const c = collector();
    const held = takeHeldFreeze();
    if (held !== undefined) c.carry(held);
    let outcome: Outcome;
    try {
      outcome = await steps[step](c);
    } catch (error) {
      c.note(`error: ${errorText(error)}`);
      outcome = "failed";
    }
    // Ctrl+C during the step: whatever it returned, it did not run to a result the operator saw through.
    if (outcome !== "no-go" && interrupted()) outcome = "interrupted";
    const endedAt = appendStep(
      step,
      startedAt,
      outcome === "no-go" ? "failed" : outcome,
      c.evidence(),
    );
    if (outcome === "interrupted") {
      say(`Step ${step} is recorded as interrupted. A command may still be running on the server.`);
      resumeHint();
      return "stopped";
    }
    if (outcome !== "passed") {
      say(`Step ${step}: ${outcome === "no-go" ? "no-go" : "failed"}.`);
      return outcome;
    }
    say(`Step ${step}: passed.`);
    if (step === "freeze") {
      record.append({ kind: "freeze", at: endedAt });
      say(`Freeze confirmed at ${endedAt}.`);
      if ((await waitForMargin()) !== "ok") {
        say("Stopped during the margin's countdown.");
        resumeHint();
        return "stopped";
      }
    }
    return "passed";
  };

  const decide = (decision: "go" | "no-go", atStep: StepName): number => {
    const held = takeHeldFreeze();
    record.append({
      kind: "decision",
      at: at(),
      decision,
      atStep,
      ...(held !== undefined && { evidence: masked(held) }),
    });
    if (decision === "go") {
      say(
        "Go. Next, by hand: take a full database backup on the new server, then switch both " +
          "host names (studio and api) to it.",
      );
      return 0;
    }
    say(
      "No-go. Next, by hand: start the old service, then turn READ_ONLY off on today's Studio. " +
        "The legacy stores were only read: there is nothing to undo in them.",
    );
    return 1;
  };

  /**
   * Checks the freeze again (`when` says why). Lifted: recorded as a failed freeze step, which
   * sends the run back to the freeze step, and null. Held: the checks, and their evidence goes on
   * the next entry written (the resumed step's, or the decision's).
   */
  const recheckFreeze = async (when: string): Promise<CheckResult[] | null> => {
    const startedAt = at();
    const c = collector();
    c.note(`checked again ${when}`);
    const results = await safeChecks("freeze", () => deps.checks.checkFreeze(settings));
    if (c.check(results)) {
      heldFreeze = c.evidence();
      return results;
    }
    appendStep("freeze", startedAt, "failed", c.evidence());
    say(
      "The freeze was lifted: back to the freeze step (a new freeze time and a new margin; " +
        "delta and reconcile run again).",
    );
    return null;
  };

  const summary = (freeze: readonly CheckResult[]): void => {
    say("Evidence of each step:");
    for (const step of ORDER.slice(0, -1)) {
      const entry = [...record.entries()]
        .reverse()
        .find(
          (e): e is Extract<RecordEntry, { kind: "step" }> => e.kind === "step" && e.step === step,
        );
      if (entry === undefined) continue;
      say(`- ${step}: ${entry.outcome}, ${entry.startedAt} to ${entry.endedAt}`);
      for (const line of entry.evidence.lines) say(`    ${line}`);
      for (const check of entry.evidence.checks ?? []) {
        say(`    ${check.name} | ${check.ok ? "ok" : "FAILED"} | ${check.detail}`);
      }
    }
    say("- freeze checked again before the decision: held");
    for (const check of freeze) {
      say(`    ${check.name} | ${check.ok ? "ok" : "FAILED"} | ${check.detail}`);
    }
  };

  if (options.resume && RECHECK_FREEZE.includes(first)) {
    say(`Resuming at ${first}: checking the freeze again.`);
    await recheckFreeze(`on --resume, before ${first}`);
  }

  for (;;) {
    const step = nextStep(record.entries());
    if (step === "closed") return 2;
    if (step === "decision") {
      // Go is never offered on a lifted freeze, in a continuous run or a resumed one.
      say("Before the decision: checking the freeze again.");
      const freeze = await recheckFreeze("before the decision");
      if (freeze === null) continue;
      summary(freeze);
      say(PLANS.decision);
      const answer = await askFor("Type go or no-go: ", ["go", "no-go"]);
      if (answer === null) return stopped();
      return decide(answer as "go" | "no-go", "decision");
    }
    if (step === "delta-reconcile" && lastFreezeAt() === undefined) {
      appendStep("freeze", at(), "failed", {
        lines: ["the record holds no confirmed freeze time after the last freeze step"],
      });
      say("The record holds no confirmed freeze time: back to the freeze step.");
      continue;
    }
    say(PLANS[step]);
    const answer = await askFor("Type y to run it, or no-go to stop the cutover: ", ["y", "no-go"]);
    if (answer === null) return stopped();
    if (answer === "no-go") return decide("no-go", step);
    for (;;) {
      const result = await runOne(step);
      if (result === "passed") break;
      if (result === "stopped") return 1;
      if (result === "no-go") return decide("no-go", step);
      const again = await askFor("The step failed. Type retry or no-go: ", ["retry", "no-go"]);
      if (again === null) return stopped();
      if (again === "no-go") return decide("no-go", step);
    }
  }
}
