import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

export type CommandResult = {
  exitCode: number | null;
  /** The command gave no result: the remote prefix failed (exit 255), the child was killed, or a binary could not start (nothing ran). */
  connectionLost: boolean;
  stdout: string;
  stderr: string;
};

const cliPath = fileURLToPath(new URL("../cli/surveyjs-studio.ts", import.meta.url));

const defaultLocal = (): readonly string[] => [process.execPath, "--import", "tsx", cliPath];

/** Runs `surveyjs-studio` commands on the server (through the remote prefix) or locally; no shell. */
export function serverCommands(
  settings: { remote: readonly string[] },
  deps: { spawn?: typeof nodeSpawn; local?: readonly string[] } = {},
): { run(args: readonly string[], onLine?: (line: string) => void): Promise<CommandResult> } {
  const spawn = deps.spawn ?? nodeSpawn;
  const remote = settings.remote.length > 0;
  return {
    run(args, onLine) {
      const argv = remote
        ? [...settings.remote, "surveyjs-studio", ...args]
        : [...(deps.local ?? defaultLocal()), ...args];
      return new Promise<CommandResult>((resolve) => {
        let stdout = "";
        let stderr = "";
        const pending = { out: "", err: "" };
        const feed = (which: "out" | "err", chunk: string) => {
          pending[which] += chunk;
          const parts = pending[which].split(/\r?\n/);
          pending[which] = parts.pop() ?? "";
          for (const line of parts) onLine?.(line);
        };
        const flush = () => {
          for (const which of ["out", "err"] as const) {
            if (pending[which] !== "") onLine?.(pending[which]);
            pending[which] = "";
          }
        };
        let done = false;
        const finish = (exitCode: number | null, signal: NodeJS.Signals | null, lost = false) => {
          if (done) return;
          done = true;
          flush();
          resolve({
            exitCode,
            connectionLost: lost || (remote && exitCode === 255) || signal !== null,
            stdout,
            stderr,
          });
        };
        const [command = "", ...rest] = argv;
        const child: ChildProcess = spawn(command, rest, {
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          stdout += chunk;
          feed("out", chunk);
        });
        child.stderr?.on("data", (chunk: string) => {
          stderr += chunk;
          feed("err", chunk);
        });
        // The command could not even start (for example no ssh): nothing ran, so not a result.
        child.on("error", (error) => {
          stderr += String(error);
          finish(null, null, true);
        });
        child.on("close", (code, signal) => finish(code, signal));
      });
    },
  };
}
