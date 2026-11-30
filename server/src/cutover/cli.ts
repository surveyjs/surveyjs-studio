/**
 * `pnpm cutover` / `surveyjs-studio cutover`: the guided script the operator follows through the
 * switch window (design: hosted Step 10). It reads its settings from one file, keeps a record
 * outside the repository, and asks before each step.
 */
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseFlags, type CliEnv, type CliIo } from "../cli/common.js";
import { checkFreeze, checkHealth, runIntegrityChecks } from "./checks.js";
import { openRecord, RecordRefused } from "./record.js";
import { serverCommands } from "./server-commands.js";
import { loadSettings, mask, SettingsError, type CutoverSettings } from "./settings.js";
import { runCutover, type CutoverChecks, type CutoverCommands } from "./steps.js";

export const USAGE = `Usage: pnpm cutover --settings <file> --record <file> [--resume]
       surveyjs-studio cutover --settings <file> --record <file> [--resume]

The cutover window, step by step: preflight, freeze, delta and reconcile, verify, integrity
checks, then go or no-go. Each step shows what it will do and runs after you type y; no-go is
offered at every step, go only after the freeze is checked once more. Server commands run
through CUTOVER_REMOTE (for example an ssh command), or here when it is empty.

Options:
  --settings <file>   The CUTOVER_* settings (read from the file only; see the hosted cutover
                      guide)
  --record <file>     The run's record, one JSON line per event; outside the repository. A new
                      run needs a new file
  --resume            Continue the run in --record after its last passed step (the freeze is
                      checked again first; a running migrate-hosted command is waited for)
  --help              Show this text

Ctrl+C records the step under way as interrupted once it ends; nothing new starts after it.
With the answers typed at a terminal, a command under way runs to its end. With piped input,
Ctrl+C reaches the command too and stops it (over CUTOVER_REMOTE it may keep running on the
server); --resume waits for it.

Exit codes: 0 go, 1 no-go or stopped, 2 usage error or refused`;

/** The repository (in the image: /app), which the record must stay out of. */
const REPOSITORY_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export type CutoverCliDeps = {
  /** Unused (the settings come from their file); kept for `surveyjs-studio`'s call. */
  env?: CliEnv;
  ask?: (question: string) => Promise<string>;
  commands?: CutoverCommands;
  checks?: CutoverChecks;
  repoRoot?: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
};

/** Questions on stdin, one line per answer (a pipe works too); Ctrl+C sets the interrupt. */
function terminal(io: CliIo, onInterrupt: () => void) {
  const lines: string[] = [];
  const waiting: { resolve: (line: string) => void; reject: (error: Error) => void }[] = [];
  let closed = false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on("line", (line) => {
    const next = waiting.shift();
    if (next) next.resolve(line);
    else lines.push(line);
  });
  rl.on("close", () => {
    closed = true;
    for (const next of waiting.splice(0)) next.reject(new Error("the input ended"));
  });
  const interrupt = () => {
    onInterrupt();
    // At a prompt nothing is running: stop there.
    for (const next of waiting.splice(0)) next.reject(new Error("interrupted"));
  };
  rl.on("SIGINT", interrupt);
  process.on("SIGINT", interrupt);
  return {
    ask(question: string): Promise<string> {
      io.out(question);
      const line = lines.shift();
      if (line !== undefined) return Promise.resolve(line);
      if (closed) return Promise.reject(new Error("the input ended"));
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    },
    close() {
      process.off("SIGINT", interrupt);
      rl.close();
    },
  };
}

/** Runs the cutover. Returns the exit code; never throws. */
export async function run(
  argv: readonly string[],
  io: CliIo,
  deps: CutoverCliDeps = {},
): Promise<number> {
  const flags = parseFlags(argv, {
    options: ["--settings", "--record"],
    switches: ["--resume"],
  });
  if (flags.kind === "help") {
    io.out(`${USAGE}\n`);
    return 0;
  }
  const usage = (message: string) => {
    io.err(`${message}\n\n${USAGE}\n`);
    return 2;
  };
  if (flags.kind === "usage-error") return usage(flags.message);
  const settingsFile = flags.values["--settings"];
  const recordFile = flags.values["--record"];
  if (settingsFile === undefined || recordFile === undefined) {
    return usage("--settings and --record are both needed");
  }
  const resume = flags.switches.has("--resume");

  let settings: CutoverSettings;
  try {
    settings = loadSettings(settingsFile);
  } catch (error) {
    // Never a value: a SettingsError names the settings only.
    io.err(
      `Refused: ${error instanceof SettingsError ? error.message : "cannot read the settings file"}\n`,
    );
    return 2;
  }
  const safe = (text: string) => mask(text, settings);
  let record;
  try {
    record = openRecord(recordFile, { resume, repoRoot: deps.repoRoot ?? REPOSITORY_ROOT });
  } catch (error) {
    if (error instanceof RecordRefused) {
      io.err(`Refused: ${safe(error.message)}\n`);
      return 2;
    }
    io.err(`Refused: cannot read the record: ${safe(String(error))}\n`);
    return 2;
  }

  let interrupts = 0;
  const onInterrupt = () => {
    interrupts += 1;
    if (interrupts > 1) {
      io.err("\nInterrupted again: exiting now. Continue later with --resume.\n");
      process.exit(1);
    }
    // At a terminal readline holds Ctrl+C, so the child never sees it; a pipe leaves the
    // terminal's SIGINT to reach the whole process group, the child included.
    io.err(
      process.stdin.isTTY
        ? "\nInterrupted: the command under way runs to its end, then the step is recorded as " +
            "interrupted; nothing new starts (interrupt again to exit at once).\n"
        : "\nInterrupted: the interrupt reaches the command under way too and stops it (on the " +
            "server it may keep running); the step is recorded as interrupted and nothing new " +
            "starts (interrupt again to exit at once).\n",
    );
  };
  const prompt = deps.ask === undefined ? terminal(io, onInterrupt) : null;
  try {
    return await runCutover(
      { settings, record, resume },
      {
        io,
        ask: deps.ask ?? prompt!.ask,
        commands: deps.commands ?? serverCommands(settings),
        checks: deps.checks ?? { checkFreeze, checkHealth, runIntegrityChecks },
        interrupted: () => interrupts > 0,
        ...(deps.now !== undefined && { now: deps.now }),
        ...(deps.sleep !== undefined && { sleep: deps.sleep }),
      },
    );
  } catch (error) {
    io.err(`Error: ${safe(error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  } finally {
    prompt?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2), {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}
