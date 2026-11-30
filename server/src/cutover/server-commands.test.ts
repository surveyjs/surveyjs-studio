import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { serverCommands } from "./server-commands.js";

/** A fake remote: `node -e <script> --`, so the argv after the prefix reaches the script. */
const remoteOf = (script: string) => [process.execPath, "-e", script];

describe("serverCommands", () => {
  it("builds the remote argv without a shell", async () => {
    const spawnSpy = vi.fn(spawn) as unknown as typeof spawn;
    const script = "console.log(JSON.stringify(process.argv.slice(1)))";
    const result = await serverCommands({ remote: remoteOf(script) }, { spawn: spawnSpy }).run([
      "migrate-hosted",
      "status",
      "a b; echo hi",
    ]);
    expect(JSON.parse(result.stdout)).toEqual([
      "surveyjs-studio",
      "migrate-hosted",
      "status",
      "a b; echo hi",
    ]);
    const [command, args, options] =
      (spawnSpy as unknown as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
    expect(command).toBe(process.execPath);
    expect(args.slice(0, 2)).toEqual(["-e", script]);
    expect(options.shell).toBe(false);
    expect(result).toMatchObject({ exitCode: 0, connectionLost: false });
  });

  it("runs the local command when remote is empty", async () => {
    const result = await serverCommands(
      { remote: [] },
      {
        local: [
          process.execPath,
          "-e",
          "console.log(JSON.stringify(process.argv.slice(1)));process.exit(3)",
        ],
      },
    ).run(["x", "y"]);
    expect(JSON.parse(result.stdout)).toEqual(["x", "y"]);
    expect(result).toMatchObject({ exitCode: 3, connectionLost: false });
  });

  it("treats exit 255 of a remote prefix as a lost connection", async () => {
    const remote = await serverCommands({ remote: remoteOf("process.exit(255)") }).run(["x"]);
    expect(remote).toMatchObject({ exitCode: 255, connectionLost: true });
    const local = await serverCommands(
      { remote: [] },
      { local: [process.execPath, "-e", "process.exit(255)"] },
    ).run([]);
    expect(local).toMatchObject({ exitCode: 255, connectionLost: false });
  });

  it("treats a remote prefix that cannot start as a lost connection", async () => {
    const result = await serverCommands({ remote: ["definitely-not-a-command-xyz"] }).run(["x"]);
    expect(result).toMatchObject({ exitCode: null, connectionLost: true });
  });

  it("streams lines as they come", async () => {
    const script =
      "process.stdout.write('one\\ntw');setTimeout(()=>{process.stdout.write('o\\n');process.stderr.write('err\\nlast')},150)";
    const seen: Array<{ line: string; at: number }> = [];
    const started = Date.now();
    const result = await serverCommands(
      { remote: [] },
      { local: [process.execPath, "-e", script] },
    ).run([], (line) => seen.push({ line, at: Date.now() - started }));
    // The two pipes are not ordered against each other; each keeps its own order.
    const lines = seen.map((entry) => entry.line);
    expect(lines.filter((line) => line === "one" || line === "two")).toEqual(["one", "two"]);
    expect(lines.filter((line) => line === "err" || line === "last")).toEqual(["err", "last"]);
    const at = (text: string) => seen.find((entry) => entry.line === text)?.at ?? Infinity;
    expect(at("one")).toBeLessThan(at("two"));
    expect(result.stdout).toBe("one\ntwo\n");
    expect(result.stderr).toBe("err\nlast");
  });

  it("treats a child killed by a signal as a lost connection", async () => {
    const fake = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const fakeSpawn = (() => {
      queueMicrotask(() => fake.emit("close", null, "SIGTERM"));
      return fake;
    }) as unknown as typeof spawn;
    const result = await serverCommands({ remote: ["ssh", "host"] }, { spawn: fakeSpawn }).run([
      "x",
    ]);
    expect(result).toMatchObject({ exitCode: null, connectionLost: true });
    const local = await serverCommands({ remote: [] }, { spawn: fakeSpawn, local: ["x"] }).run([]);
    expect(local).toMatchObject({ exitCode: null, connectionLost: true });
  });
});
