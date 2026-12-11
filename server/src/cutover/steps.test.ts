import { describe, expect, it } from "vitest";
import type { MigrateStatus } from "../migrate/lock.js";
import { MARKS_MARGIN_MS } from "../migrate/marks.js";
import type { CheckResult, CutoverRecord, RecordEntry, StepName } from "./record.js";
import type { CommandResult } from "./server-commands.js";
import type { CutoverSettings } from "./settings.js";
import { nextStep, runCutover } from "./steps.js";

const settings: CutoverSettings = {
  studioUrl: "https://new.example.test",
  bridgeUrl: "https://bridge.example.test",
  forwardedPath: "/forwarded/ping",
  todayStudioUrl: "https://today.example.test",
  oldServiceUrl: "https://old.example.test",
  remote: [],
  sourceEnv: "/srv/source.env",
  targetEnv: "/srv/target.env",
  // `+`, `/`, `=`, a space and `&`: their encoded forms differ from the raw ones.
  apiToken: "tok+SECRET/1=",
  accessKey: "key SECRET&2=+",
  publicSurveyId: "pub-1",
};

const START = Date.parse("2026-11-27T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 3_600_000;

const greenStatus = (): MigrateStatus => ({
  copyComplete: { at: iso(START - 24 * HOUR) },
  marks: {
    tables: iso(START - 9 * HOUR),
    blobs: iso(START - 9 * HOUR),
    takenAt: iso(START - 8 * HOUR),
  },
  fullVerify: { at: iso(START - 20 * HOUR) },
  running: null,
  stale: false,
  last: {
    delta: {
      startedAt: iso(START - 8 * HOUR),
      endedAt: iso(START - 8 * HOUR + 60_000),
      exitCode: 0,
      options: [],
    },
  },
  schema: { pending: [], canStart: true },
});

const ok = (stdout = ""): CommandResult => ({
  exitCode: 0,
  connectionLost: false,
  stdout,
  stderr: "",
});

const okChecks = (...names: string[]): CheckResult[] =>
  names.map((name) => ({ name, ok: true, detail: `${name} fine` }));

type CommandKey = "migrate-hosted status" | "delta" | "reconcile" | "verify";

/** Every command the cutover runs on the server is a `migrate-hosted` one. */
function keyOf(args: readonly string[]): CommandKey {
  if (args[0] !== "migrate-hosted") throw new Error(`unexpected command: ${args.join(" ")}`);
  return (args[1] === "status" ? "migrate-hosted status" : args[1]) as CommandKey;
}

function memoryRecord(initial: RecordEntry[] = []): CutoverRecord {
  const list = [...initial];
  return {
    entries: () => list,
    append(entry) {
      list.push(JSON.parse(JSON.stringify(entry)) as RecordEntry);
    },
    get closed() {
      return list.some((entry) => entry.kind === "decision");
    },
  };
}

type Options = {
  answers: string[];
  entries?: RecordEntry[];
  resume?: boolean;
  /** Per command, the results in order (the last one repeats); defaults are green. */
  results?: Partial<Record<CommandKey, (CommandResult | (() => CommandResult))[]>>;
  freeze?: CheckResult[][];
  health?: CheckResult[][];
  integrity?: CheckResult[][];
  interruptAfter?: CommandKey;
  /** Ctrl+C during the n-th sleep (1-based). */
  interruptOnSleep?: number;
  /** Settings other than the defaults above. */
  settings?: Partial<CutoverSettings>;
};

function harness(options: Options) {
  let clock = START;
  let out = "";
  const asked: string[] = [];
  const calls: { key: CommandKey; args: readonly string[]; at: number }[] = [];
  const sleeps: number[] = [];
  const checkCalls: string[] = [];
  const record = memoryRecord(options.entries);
  const answers = [...options.answers];
  let interrupted = false;
  const counters = new Map<string, number>();
  const nth = <T>(name: string, list: T[] | undefined, fallback: T): T => {
    const index = counters.get(name) ?? 0;
    counters.set(name, index + 1);
    if (list === undefined || list.length === 0) return fallback;
    return list[Math.min(index, list.length - 1)]!;
  };
  const defaults: Record<CommandKey, CommandResult> = {
    "migrate-hosted status": ok(JSON.stringify(greenStatus())),
    delta: ok("delta: 3 surveys copied"),
    reconcile: ok("reconcile: 0 removed"),
    verify: ok("verify: no differences"),
  };
  const deps = {
    io: { out: (text: string) => (out += text), err: (text: string) => (out += text) },
    ask: async (question: string) => {
      asked.push(question);
      const answer = answers.shift();
      if (answer === undefined) throw new Error("no more answers");
      return answer;
    },
    commands: {
      run: async (args: readonly string[], onLine?: (line: string) => void) => {
        const key = keyOf(args);
        calls.push({ key, args, at: clock });
        const picked = nth(key, options.results?.[key], defaults[key]);
        const result = typeof picked === "function" ? picked() : picked;
        for (const line of `${result.stdout}${result.stderr}`.split("\n")) {
          if (line !== "") onLine?.(line);
        }
        if (options.interruptAfter === key) interrupted = true;
        return result;
      },
    },
    checks: {
      checkFreeze: async () => {
        checkCalls.push("freeze");
        return nth(
          "freeze",
          options.freeze,
          okChecks("freeze:read-only", "freeze:old-service-stopped"),
        );
      },
      checkHealth: async () => {
        checkCalls.push("health");
        return nth("health", options.health, okChecks("health:studio", "health:bridge"));
      },
      runIntegrityChecks: async () => {
        checkCalls.push("integrity");
        return nth("integrity", options.integrity, okChecks("integrity:list", "integrity:delete"));
      },
    },
    now: () => new Date(clock),
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
      if (sleeps.length === options.interruptOnSleep) interrupted = true;
    },
    interrupted: () => interrupted,
  };
  return {
    run: () =>
      runCutover(
        { settings: { ...settings, ...options.settings }, record, resume: options.resume ?? false },
        deps,
      ),
    get out() {
      return out;
    },
    asked,
    calls,
    sleeps,
    checkCalls,
    record,
    steps: () =>
      record
        .entries()
        .filter((entry): entry is Extract<RecordEntry, { kind: "step" }> => entry.kind === "step"),
    decision: () => record.entries().find((entry) => entry.kind === "decision"),
  };
}

const passed = (step: StepName, at = START - HOUR): RecordEntry => ({
  kind: "step",
  step,
  startedAt: iso(at),
  endedAt: iso(at + 1000),
  outcome: "passed",
  evidence: { lines: [] },
});

const FREEZE_AT = START - HOUR;
/** The record of a run that passed every step before `step` (with the freeze entry). */
function passedBefore(step: StepName): RecordEntry[] {
  const order: StepName[] = ["preflight", "freeze", "delta-reconcile", "verify", "integrity"];
  const entries: RecordEntry[] = [{ kind: "start", at: iso(START - 2 * HOUR) }];
  for (const name of order) {
    if (name === step) break;
    entries.push(passed(name));
    if (name === "freeze") entries.push({ kind: "freeze", at: iso(FREEZE_AT) });
  }
  return entries;
}

describe("nextStep", () => {
  it("nextStep orders the steps and closes after a decision", () => {
    expect(nextStep([])).toBe("preflight");
    expect(nextStep(passedBefore("freeze"))).toBe("freeze");
    expect(nextStep(passedBefore("verify"))).toBe("verify");
    const all = passedBefore("decision");
    expect(nextStep(all)).toBe("decision");
    const failedVerify: RecordEntry = { ...passed("verify"), outcome: "failed" } as RecordEntry;
    expect(nextStep([...passedBefore("verify"), failedVerify])).toBe("verify");
    // A freeze step after later passes takes them back: they ran before this freeze.
    const freezeFailed = { ...passed("freeze"), outcome: "failed" } as RecordEntry;
    expect(nextStep([...passedBefore("integrity"), freezeFailed])).toBe("freeze");
    expect(nextStep([...passedBefore("integrity"), freezeFailed, passed("freeze")])).toBe(
      "delta-reconcile",
    );
    expect(
      nextStep([...all, { kind: "decision", at: iso(START), decision: "go", atStep: "decision" }]),
    ).toBe("closed");
  });
});

describe("runCutover", () => {
  it("preflight refuses without a finished copy", async () => {
    const h = harness({
      answers: ["y", "no-go"],
      results: {
        "migrate-hosted status": [ok(JSON.stringify({ ...greenStatus(), copyComplete: null }))],
      },
    });
    expect(await h.run()).toBe(1);
    expect(h.out).toContain("the copy has not finished");
    expect(h.asked.at(-1)).toMatch(/retry or no-go/);
    expect(h.steps().map((s) => [s.step, s.outcome])).toEqual([["preflight", "failed"]]);
    expect(h.decision()).toMatchObject({ decision: "no-go", atStep: "preflight" });
    expect(h.calls.map((c) => c.key)).not.toContain("delta");
  });

  it("preflight refuses without a green full verify after the copy", async () => {
    for (const fullVerify of [null, { at: iso(START - 30 * HOUR) }]) {
      const h = harness({
        answers: ["y", "no-go"],
        results: {
          "migrate-hosted status": [ok(JSON.stringify({ ...greenStatus(), fullVerify }))],
        },
      });
      expect(await h.run()).toBe(1);
      expect(h.out).toContain("no green verify --full since the copy");
      expect(h.decision()).toMatchObject({ decision: "no-go", atStep: "preflight" });
    }
  });

  it("preflight refuses a pending migration, a failed health check or a running command", async () => {
    const schema = (value: unknown) => ok(JSON.stringify({ ...greenStatus(), schema: value }));
    const running = {
      ...greenStatus(),
      running: {
        command: "delta",
        host: "h",
        pid: 1,
        startedAt: iso(START - 60_000),
        renewedAt: iso(START - 1000),
      },
    };
    const cases: [Options, string][] = [
      [
        {
          answers: [],
          results: {
            "migrate-hosted status": [
              schema({ pending: [{ version: 13, name: "next" }], canStart: true }),
            ],
          },
        },
        "the new database has pending migrations",
      ],
      [
        {
          answers: [],
          results: { "migrate-hosted status": [schema({ pending: [], canStart: false })] },
        },
        "this version would refuse to start on the new database",
      ],
      [
        {
          answers: [],
          health: [[{ name: "health:studio", ok: false, detail: "GET /healthz -> 503" }]],
        },
        "a health check failed",
      ],
      [
        { answers: [], results: { "migrate-hosted status": [ok(JSON.stringify(running))] } },
        "migrate-hosted delta is running",
      ],
    ];
    for (const [options, why] of cases) {
      const h = harness({ ...options, answers: ["y", "no-go"] });
      expect(await h.run()).toBe(1);
      expect(h.steps().map((s) => s.outcome)).toEqual(["failed"]);
      expect(h.out).toContain(`refused: ${why}`);
    }
  });

  it("preflight refuses a status with no schema state or a malformed one, never skips it", async () => {
    const withoutSchema: Partial<MigrateStatus> = greenStatus();
    delete withoutSchema.schema;
    for (const status of [
      withoutSchema,
      { ...greenStatus(), schema: null },
      { ...greenStatus(), schema: { pending: "none", canStart: true } },
      { ...greenStatus(), schema: { pending: [], canStart: "yes" } },
    ]) {
      const h = harness({
        answers: ["y", "no-go"],
        results: { "migrate-hosted status": [ok(JSON.stringify(status))] },
      });
      expect(await h.run()).toBe(1);
      expect(h.steps().map((s) => [s.step, s.outcome])).toEqual([["preflight", "failed"]]);
      expect(h.out).toContain("refused: migrate-hosted status shows no schema state");
      expect(h.decision()).toMatchObject({ decision: "no-go", atStep: "preflight" });
    }
  });

  it("preflight asks to type continue for a delta older than 26 hours", async () => {
    const stale = greenStatus();
    stale.marks = { ...stale.marks!, takenAt: iso(START - 27 * HOUR) };
    const h = harness({
      answers: ["y", "yes", "continue", "no-go"],
      results: { "migrate-hosted status": [ok(JSON.stringify(stale))] },
    });
    expect(await h.run()).toBe(1);
    expect(h.out).toMatch(/older than 26 hours/);
    expect(h.asked.filter((q) => /Type continue/.test(q))).toHaveLength(2);
    expect(h.steps().map((s) => [s.step, s.outcome])).toEqual([["preflight", "passed"]]);
    expect(h.decision()).toMatchObject({ decision: "no-go", atStep: "freeze" });
  });

  it("the freeze waits out the margin before delta", async () => {
    const h = harness({ answers: ["y", "y", "y", "no-go"] });
    expect(await h.run()).toBe(1);
    const freeze = h.record.entries().find((entry) => entry.kind === "freeze");
    expect(freeze).toBeDefined();
    const delta = h.calls.find((c) => c.key === "delta");
    expect(delta!.at).toBeGreaterThanOrEqual(Date.parse(freeze!.at) + MARKS_MARGIN_MS);
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(MARKS_MARGIN_MS);
    expect(h.out).toMatch(/until .*the final delta may start/);
    expect(delta!.args).toEqual([
      "migrate-hosted",
      "delta",
      "--source",
      settings.sourceEnv,
      "--target",
      settings.targetEnv,
    ]);
    const reconcile = h.calls.findIndex((c) => c.key === "reconcile");
    expect(reconcile).toBeGreaterThan(h.calls.indexOf(delta!));
  });

  it("passes the skip-responses file to delta, reconcile and verify, never to status", async () => {
    const skipResponses = "/srv/skip-responses.txt";
    const h = harness({ answers: ["y", "y", "y", "y", "y", "go"], settings: { skipResponses } });
    expect(await h.run()).toBe(0);
    for (const key of ["delta", "reconcile", "verify"] as const) {
      const call = h.calls.find((c) => c.key === key);
      expect(call, key).toBeDefined();
      const at = call!.args.indexOf("--skip-responses");
      expect(at, key).toBeGreaterThan(1);
      expect(call!.args[at + 1], key).toBe(skipResponses);
    }
    const statuses = h.calls.filter((c) => c.key === "migrate-hosted status");
    expect(statuses.length).toBeGreaterThan(0);
    for (const call of statuses) expect(call.args).not.toContain("--skip-responses");
    // Without the setting, no command gets the flag.
    const plain = harness({ answers: ["y", "y", "y", "y", "y", "go"] });
    expect(await plain.run()).toBe(0);
    for (const call of plain.calls) expect(call.args).not.toContain("--skip-responses");
  });

  it("a failed verify offers retry or no-go and records no-go", async () => {
    const red: CommandResult = {
      exitCode: 1,
      connectionLost: false,
      stdout: "1 difference",
      stderr: "",
    };
    const h = harness({
      answers: ["y", "y", "y", "y", "maybe", "retry", "no-go"],
      results: { verify: [red] },
    });
    expect(await h.run()).toBe(1);
    const verifies = h.calls.filter((c) => c.key === "verify");
    expect(verifies).toHaveLength(2);
    expect(verifies[0]!.args).toContain("--no-pending");
    expect(
      h
        .steps()
        .filter((s) => s.step === "verify")
        .map((s) => s.outcome),
    ).toEqual(["failed", "failed"]);
    expect(h.steps().find((s) => s.step === "verify")!.evidence.exitCodes).toEqual({ verify: 1 });
    expect(h.decision()).toMatchObject({ decision: "no-go", atStep: "verify" });
    expect(h.out).toContain("start the old service");
  });

  it("no-go from every step records a decision and exits 1", async () => {
    const steps: StepName[] = [
      "preflight",
      "freeze",
      "delta-reconcile",
      "verify",
      "integrity",
      "decision",
    ];
    for (const step of steps) {
      const resume = step !== "preflight";
      const h = harness({
        answers: ["no-go"],
        entries: resume ? passedBefore(step) : [],
        resume,
      });
      expect(await h.run()).toBe(1);
      expect(h.decision()).toMatchObject({ decision: "no-go", atStep: step });
      expect(h.out).toContain("turn READ_ONLY off on today's Studio");
      expect(h.out).toContain("legacy stores were only read");
      expect(h.calls.filter((c) => c.key !== "migrate-hosted status")).toEqual([]);
    }
  });

  it("go prints the backup and the host-name switch, exits 0", async () => {
    const h = harness({ answers: ["y", "y", "y", "y", "y", "go"] });
    expect(await h.run()).toBe(0);
    expect(h.steps().map((s) => [s.step, s.outcome])).toEqual([
      ["preflight", "passed"],
      ["freeze", "passed"],
      ["delta-reconcile", "passed"],
      ["verify", "passed"],
      ["integrity", "passed"],
    ]);
    expect(h.record.entries()[0]).toMatchObject({ kind: "start" });
    expect(h.decision()).toMatchObject({ decision: "go", atStep: "decision" });
    // The schema state comes from migrate-hosted status: no other command runs on the server.
    expect(h.calls.every((c) => c.args[0] === "migrate-hosted")).toBe(true);
    // The freeze is checked once more just before the decision, and the summary shows it.
    expect(h.checkCalls.filter((c) => c === "freeze")).toHaveLength(2);
    expect(h.checkCalls.at(-1)).toBe("freeze");
    const evidence = h.out.slice(h.out.indexOf("Evidence of each step:"));
    expect(evidence).toContain("freeze checked again before the decision");
    expect(evidence).toContain("freeze:old-service-stopped | ok");
    // The record holds that check on the decision entry.
    const decision = h.decision();
    expect(decision?.kind === "decision" && decision.evidence).toEqual({
      lines: ["checked again before the decision"],
      checks: okChecks("freeze:read-only", "freeze:old-service-stopped"),
    });
    expect(h.out).toContain("take a full database backup on the new server");
    expect(h.out).toContain("switch both host names (studio and api)");
    // The summary shows each step's evidence before the decision.
    const summary = h.out.lastIndexOf("delta: 3 surveys copied");
    expect(summary).toBeGreaterThan(-1);
    expect(summary).toBeLessThan(h.out.indexOf("take a full database backup"));
  });

  it("resume continues after the last passed step", async () => {
    const h = harness({
      answers: ["y", "no-go"],
      entries: passedBefore("delta-reconcile"),
      resume: true,
    });
    expect(await h.run()).toBe(1);
    expect(h.checkCalls).toEqual(["freeze"]);
    expect(h.calls.map((c) => c.key)).toContain("delta");
    expect(h.record.entries().filter((e) => e.kind === "start")).toHaveLength(1);
    expect(h.decision()).toMatchObject({ decision: "no-go", atStep: "verify" });
    // The re-check on --resume is recorded on the resumed step, and only there.
    const resumed = h.steps().find((s) => s.step === "delta-reconcile")!;
    expect(resumed.evidence.lines[0]).toBe("checked again on --resume, before delta-reconcile");
    expect(resumed.evidence.checks).toEqual(
      okChecks("freeze:read-only", "freeze:old-service-stopped"),
    );
    expect(h.decision()).not.toHaveProperty("evidence");
  });

  it("resume after the freeze was lifted restarts at the freeze step", async () => {
    const lifted: CheckResult[] = [
      { name: "freeze:read-only", ok: false, detail: "today's Studio /config readOnly is false" },
      { name: "freeze:old-service-stopped", ok: true, detail: "stopped" },
    ];
    const h = harness({
      answers: ["y", "y", "no-go"],
      entries: passedBefore("verify"),
      resume: true,
      freeze: [lifted, okChecks("freeze:read-only", "freeze:old-service-stopped")],
    });
    expect(await h.run()).toBe(1);
    expect(h.out).toMatch(/freeze was lifted/);
    const after = h.record.entries().slice(passedBefore("verify").length);
    expect(after.map((e) => (e.kind === "step" ? `${e.step}:${e.outcome}` : e.kind))).toEqual([
      "freeze:failed",
      "freeze:passed",
      "freeze",
      "delta-reconcile:passed",
      "decision",
    ]);
    const freezes = h.record.entries().filter((e) => e.kind === "freeze");
    const newFreeze = Date.parse(freezes.at(-1)!.at);
    expect(newFreeze).toBeGreaterThan(FREEZE_AT);
    const delta = h.calls.find((c) => c.key === "delta");
    expect(delta!.at).toBeGreaterThanOrEqual(newFreeze + MARKS_MARGIN_MS);
    expect(h.decision()).toMatchObject({ atStep: "verify" });
  });

  const lifted: CheckResult[] = [
    { name: "freeze:read-only", ok: false, detail: "today's Studio /config readOnly is false" },
    { name: "freeze:old-service-stopped", ok: true, detail: "stopped" },
  ];
  const tail = (h: ReturnType<typeof harness>, from: number) =>
    h.record
      .entries()
      .slice(from)
      .map((e) => (e.kind === "step" ? `${e.step}:${e.outcome}` : e.kind));
  const offeredGo = (h: ReturnType<typeof harness>) => h.asked.includes("Type go or no-go: ");

  it("a freeze lifted before the decision goes back to the freeze step, never offers go", async () => {
    const h = harness({
      answers: ["y", "y", "y", "y", "y", "no-go"],
      freeze: [okChecks("freeze:read-only", "freeze:old-service-stopped"), lifted],
    });
    expect(await h.run()).toBe(1);
    expect(offeredGo(h)).toBe(false);
    expect(h.out).toMatch(/freeze was lifted/);
    expect(tail(h, 0).slice(-3)).toEqual(["integrity:passed", "freeze:failed", "decision"]);
    const failed = h.steps().at(-1)!;
    expect(failed.evidence.checks).toEqual(lifted);
    expect(failed.evidence.lines).toContain("checked again before the decision");
    expect(h.asked.at(-1)).toBe("Type y to run it, or no-go to stop the cutover: ");
    expect(h.decision()).toMatchObject({ decision: "no-go", atStep: "freeze" });
  });

  it("resume at the decision with a lifted freeze goes back to the freeze step, never offers go", async () => {
    const entries = passedBefore("decision");
    const h = harness({ answers: ["no-go"], entries, resume: true, freeze: [lifted] });
    expect(await h.run()).toBe(1);
    expect(h.checkCalls).toEqual(["freeze"]);
    expect(offeredGo(h)).toBe(false);
    expect(h.asked).toEqual(["Type y to run it, or no-go to stop the cutover: "]);
    expect(tail(h, entries.length)).toEqual(["freeze:failed", "decision"]);
    expect(h.decision()).toMatchObject({ decision: "no-go", atStep: "freeze" });
  });

  it("resume at the decision checks the freeze once more before offering go", async () => {
    const h = harness({ answers: ["go"], entries: passedBefore("decision"), resume: true });
    expect(await h.run()).toBe(0);
    expect(h.checkCalls).toEqual(["freeze"]);
    expect(h.decision()).toMatchObject({ decision: "go", atStep: "decision" });
  });

  it("resume waits while status shows a running delta", async () => {
    const startedAt = iso(START - 3 * 60_000);
    const running = (stale: boolean) =>
      ok(
        JSON.stringify({
          ...greenStatus(),
          running: { command: "delta", host: "h", pid: 7, startedAt, renewedAt: iso(START) },
          stale,
          last: { delta: { startedAt, options: [] } },
        }),
      );
    const interrupted: RecordEntry = {
      ...passed("delta-reconcile"),
      outcome: "interrupted",
    } as RecordEntry;
    const h = harness({
      answers: ["y", "no-go"],
      entries: [...passedBefore("delta-reconcile"), interrupted],
      resume: true,
      results: {
        "migrate-hosted status": [
          running(false),
          running(false),
          ok(JSON.stringify(greenStatus())),
        ],
      },
    });
    expect(await h.run()).toBe(1);
    expect(h.sleeps.filter((ms) => ms === 15_000)).toHaveLength(2);
    expect(h.out).toContain(`migrate-hosted delta is still running (started ${startedAt})`);
    const keys = h.calls.map((c) => c.key);
    expect(keys.slice(0, 4)).toEqual([
      "migrate-hosted status",
      "migrate-hosted status",
      "migrate-hosted status",
      "delta",
    ]);
    expect(h.steps().at(-1)).toMatchObject({ step: "delta-reconcile", outcome: "passed" });
  });

  it("a lost connection records the step as interrupted", async () => {
    const lost: CommandResult = { exitCode: 255, connectionLost: true, stdout: "", stderr: "" };
    const h = harness({ answers: ["y", "y", "y"], results: { delta: [lost] } });
    expect(await h.run()).toBe(1);
    expect(h.steps().at(-1)).toMatchObject({ step: "delta-reconcile", outcome: "interrupted" });
    expect(h.calls.map((c) => c.key)).not.toContain("reconcile");
    expect(h.decision()).toBeUndefined();
    expect(h.out).toContain("--resume");
  });

  it("Ctrl+C during a command records the step as interrupted once it ends, whatever its exit code", async () => {
    const h = harness({
      answers: ["y", "y", "y"],
      results: { delta: [{ exitCode: 1, connectionLost: false, stdout: "", stderr: "stopped" }] },
      interruptAfter: "delta",
    });
    expect(await h.run()).toBe(1);
    expect(h.steps().at(-1)).toMatchObject({ step: "delta-reconcile", outcome: "interrupted" });
    expect(h.calls.map((c) => c.key)).not.toContain("reconcile");
    expect(h.decision()).toBeUndefined();
  });

  it("masks the token and the key in command output, check details and the record", async () => {
    const leaky: CommandResult = {
      exitCode: 1,
      connectionLost: false,
      stdout: `token ${settings.apiToken} encoded ${encodeURIComponent(settings.apiToken)}`,
      stderr:
        `key ${encodeURIComponent(settings.accessKey)} ` +
        `form ${new URLSearchParams({ k: settings.accessKey }).toString().slice(2)}`,
    };
    const h = harness({
      answers: ["y", "y", "y", "y", "retry", "y", "no-go"],
      results: { verify: [leaky, ok()] },
      integrity: [[{ name: "integrity:list", ok: false, detail: `bad ${settings.accessKey}` }]],
    });
    // verify fails, passes on the retry; integrity fails, then no-go.
    expect(await h.run()).toBe(1);
    expect(h.decision()).toMatchObject({ atStep: "integrity" });
    const recorded = JSON.stringify(h.record.entries());
    for (const secret of [settings.apiToken, settings.accessKey]) {
      for (const form of [
        secret,
        encodeURIComponent(secret),
        new URLSearchParams({ k: secret }).toString().slice(2),
      ]) {
        expect(h.out).not.toContain(form);
        expect(recorded).not.toContain(form);
      }
    }
    expect(h.out).toContain("token *** encoded ***");
    expect(h.out).toContain("key *** form ***");
  });

  it("Ctrl+C in the last countdown tick starts no delta and stops with the --resume hint", async () => {
    // The margin is ten ticks of 30 s; the interrupt comes during the tenth.
    const h = harness({ answers: ["y", "y", "y"], interruptOnSleep: 10 });
    expect(await h.run()).toBe(1);
    expect(h.sleeps).toHaveLength(10);
    expect(h.calls.map((c) => c.key)).not.toContain("delta");
    expect(h.out).toContain("Stopped during the margin's countdown");
    expect(h.out).toContain("Run again with --resume");
    expect(h.asked).toHaveLength(2);
    expect(h.decision()).toBeUndefined();
    expect(h.steps().map((s) => [s.step, s.outcome])).toEqual([
      ["preflight", "passed"],
      ["freeze", "passed"],
    ]);
  });

  it("Ctrl+C while waiting for a running command starts no delta", async () => {
    const running = ok(
      JSON.stringify({
        ...greenStatus(),
        running: {
          command: "delta",
          host: "h",
          pid: 7,
          startedAt: iso(START - 60_000),
          renewedAt: iso(START),
        },
      }),
    );
    const h = harness({
      answers: ["y"],
      entries: passedBefore("delta-reconcile"),
      resume: true,
      results: { "migrate-hosted status": [running, ok(JSON.stringify(greenStatus()))] },
      interruptOnSleep: 1,
    });
    expect(await h.run()).toBe(1);
    expect(h.calls.map((c) => c.key)).toEqual(["migrate-hosted status", "migrate-hosted status"]);
    expect(h.steps().at(-1)).toMatchObject({ step: "delta-reconcile", outcome: "interrupted" });
    expect(h.out).toContain("Run again with --resume");
  });

  it("a record without a confirmed freeze time goes back to the freeze step, no delta without a margin", async () => {
    const noFreezeTime = passedBefore("delta-reconcile").filter((e) => e.kind !== "freeze");
    const h = harness({ answers: ["y", "no-go"], entries: noFreezeTime, resume: true });
    expect(await h.run()).toBe(1);
    const after = h.record.entries().slice(noFreezeTime.length);
    expect(after.map((e) => (e.kind === "step" ? `${e.step}:${e.outcome}` : e.kind))).toEqual([
      "freeze:failed",
      "freeze:passed",
      "freeze",
      "decision",
    ]);
    expect(h.out).toContain("no confirmed freeze time");
    expect(h.calls.map((c) => c.key)).not.toContain("delta");
    expect(h.decision()).toMatchObject({ atStep: "delta-reconcile" });
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(MARKS_MARGIN_MS);
  });

  it("no-go at the 26-hour continue prompt records preflight failed and a no-go", async () => {
    const stale = greenStatus();
    stale.marks = { ...stale.marks!, takenAt: iso(START - 27 * HOUR) };
    const h = harness({
      answers: ["y", "no-go"],
      results: { "migrate-hosted status": [ok(JSON.stringify(stale))] },
    });
    expect(await h.run()).toBe(1);
    expect(h.steps().map((s) => [s.step, s.outcome])).toEqual([["preflight", "failed"]]);
    expect(h.steps()[0]!.evidence.lines).toContain("the operator answered no-go");
    expect(h.decision()).toMatchObject({ decision: "no-go", atStep: "preflight" });
    expect(h.out).toContain("start the old service");
  });

  it("the end of input at the 26-hour continue prompt records preflight interrupted, no decision", async () => {
    const stale = greenStatus();
    stale.marks = { ...stale.marks!, takenAt: iso(START - 27 * HOUR) };
    const h = harness({
      answers: ["y"],
      results: { "migrate-hosted status": [ok(JSON.stringify(stale))] },
    });
    expect(await h.run()).toBe(1);
    expect(h.steps().map((s) => [s.step, s.outcome])).toEqual([["preflight", "interrupted"]]);
    expect(h.decision()).toBeUndefined();
    expect(h.out).toContain("Run again with --resume");
  });

  it("preflight shows a stale lease's last run as did not finish, not running", async () => {
    const startedAt = iso(START - HOUR);
    const status = {
      ...greenStatus(),
      running: { command: "delta", host: "h", pid: 7, startedAt, renewedAt: startedAt },
      stale: true,
      last: { delta: { startedAt, options: [] } },
    };
    const h = harness({
      answers: ["y", "no-go"],
      results: { "migrate-hosted status": [ok(JSON.stringify(status))] },
    });
    expect(await h.run()).toBe(1);
    expect(h.out).toContain(`last delta: did not finish (its lease is stale`);
    expect(h.out).not.toContain("last delta: running");
  });

  it("refuses a closed record, exit 2", async () => {
    const h = harness({
      answers: [],
      entries: [
        ...passedBefore("decision"),
        { kind: "decision", at: iso(START), decision: "no-go", atStep: "verify" },
      ],
      resume: true,
    });
    expect(await h.run()).toBe(2);
    expect(h.calls).toEqual([]);
  });
});
