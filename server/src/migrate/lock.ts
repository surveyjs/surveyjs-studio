/**
 * The run lock of `migrate-hosted` (design, "Where it runs"): a lease in `migration_state` that
 * `copy`, `delta`, `reconcile`, `verify` and `wipe` hold while they run. A command the cutover
 * started over SSH may keep running on the server after the connection drops; a second run on the
 * same target refuses while its lease is live, and takes over a lease nobody renewed for
 * `LOCK_STALE_MS` (its run stopped). Also the last-run records those commands leave, and the
 * status that reads both with the copy's and verify's own state.
 */
import { hostname } from "node:os";
import { safeErrorText } from "../cli/common.js";
import type { HighWaterMarks } from "./marks.js";
import { COPY_COMPLETE, Refused, type MigrationState } from "./state.js";
import { FULL_VERIFY } from "./verify.js";

/** State key `lock`: the run holding the target (`RunLock`). */
// Only this file writes the key: the compare-and-set on its stored time depends on it.
export const LOCK = "lock";
/** A lease not renewed for this long is stale: its run stopped, and the next run takes it over. */
export const LOCK_STALE_MS = 5 * 60_000;
/** How often a held lease is renewed. */
export const LOCK_RENEW_MS = 30_000;

export interface RunLock {
  command: string;
  host: string;
  pid: number;
  startedAt: string;
  renewedAt: string;
}

export interface LockHandle {
  /** When the lock was taken: the run's start. */
  readonly startedAt: string;
  /** Stops renewing and removes the lock (unless another run took it over); twice is once. */
  release(): Promise<void>;
}

export interface LockDeps {
  now?: () => Date;
  /** Default: this machine's name. */
  host?: string;
  /** Default: this process's id. */
  pid?: number;
  /** A taken-over lease, or one that could not be renewed. */
  warn?: (line: string) => void;
}

/** A lease is stale when its last renewal is `LOCK_STALE_MS` or more back (or unreadable). */
export function lockIsStale(lock: RunLock, now: Date): boolean {
  return !(now.getTime() - Date.parse(lock.renewedAt) < LOCK_STALE_MS);
}

const describeLock = (lock: RunLock): string =>
  `${lock.command} on ${lock.host} (pid ${lock.pid}, started ${lock.startedAt}, ` +
  `renewed ${lock.renewedAt})`;

function heldBy(lock: RunLock): Refused {
  return new Refused(
    `another migrate-hosted ${lock.command} holds the run lock of this target: ` +
      `${describeLock(lock)}. Wait until it ends (migrate-hosted status shows it); a lock not ` +
      `renewed for ${LOCK_STALE_MS / 60_000} minutes is taken over`,
  );
}

/**
 * Takes the target's run lock for `command`, or throws `Refused` while another run's lease is
 * live; a stale lease is taken over (with a warning). The write is conditional on the lease read
 * (absent, or renewed at the time read), so of two runs that race for it exactly one wins. The
 * lease is renewed every `LOCK_RENEW_MS` until released.
 */
export async function acquireLock(
  state: MigrationState,
  command: string,
  deps: LockDeps = {},
): Promise<LockHandle> {
  const now = deps.now ?? (() => new Date());
  const held = await state.get<RunLock>(LOCK);
  const startedAt = now().toISOString();
  if (held !== null && !lockIsStale(held, new Date(startedAt))) throw heldBy(held);
  let current: RunLock = {
    command,
    host: deps.host ?? hostname(),
    pid: deps.pid ?? process.pid,
    startedAt,
    renewedAt: startedAt,
  };
  if (!(await state.setIf(LOCK, current, startedAt, held?.renewedAt ?? null))) {
    // Another run wrote the lock since it was read.
    const winner = await state.get<RunLock>(LOCK);
    throw winner !== null ? heldBy(winner) : new Refused("another run took the run lock just now");
  }
  if (held !== null) {
    deps.warn?.(
      `took over the run lock of ${describeLock(held)}: not renewed for ` +
        `${LOCK_STALE_MS / 60_000} minutes, so that run has stopped`,
    );
  }

  let renewing: Promise<void> | null = null;
  let released = false;
  const renew = async () => {
    const at = now().toISOString();
    const next = { ...current, renewedAt: at };
    if (await state.setIf(LOCK, next, at, current.renewedAt)) {
      current = next;
      return;
    }
    clearInterval(timer);
    // Gone (wipe empties the table): nothing to renew. Taken over: this run is no longer alone.
    const other = await state.get<RunLock>(LOCK);
    if (other !== null) {
      deps.warn?.(
        `the run lock was taken over by ${describeLock(other)}; another run may be writing ` +
          "to this target",
      );
    }
  };
  const timer = setInterval(() => {
    if (renewing !== null) return;
    renewing = renew()
      .catch((error: unknown) =>
        deps.warn?.(`the run lock was not renewed: ${safeErrorText(error)}`),
      )
      .finally(() => {
        renewing = null;
      });
  }, LOCK_RENEW_MS);
  timer.unref();

  return {
    startedAt,
    async release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      await renewing;
      await state.deleteIf(LOCK, current.renewedAt);
    },
  };
}

/** State key prefix `last:`: `last:<command>` is that command's last run (`LastRun`). */
export const LAST = "last:";

/**
 * Written when the run takes the lock (`startedAt` and `options` only) and again when it ends. An
 * entry with no `endedAt`/`exitCode` did not finish: it is running (the lock is its), or it was
 * killed.
 */
export interface LastRun {
  startedAt: string;
  endedAt?: string;
  exitCode?: number;
  /** The arguments but the command: flags, their values and paths as given (never a file's content). */
  options: string[];
}

/** Records the command's run as its `last:` entry. */
export async function recordLastRun(
  state: MigrationState,
  command: string,
  run: LastRun,
): Promise<void> {
  await state.set(LAST + command, run, run.endedAt ?? run.startedAt);
}

const LAST_COMMANDS = ["copy", "delta", "reconcile", "verify"] as const;
type LastCommand = (typeof LAST_COMMANDS)[number];

/** What `migrate-hosted status --json` prints. */
export interface MigrateStatus {
  copyComplete: { at: string } | null;
  marks: { tables: string; blobs: string; takenAt: string } | null;
  /** The last full verify that passed (a red one removes it). */
  fullVerify: { at: string } | null;
  running: RunLock | null;
  /** The running command's lease is stale: that run stopped, and the next run takes it over. */
  stale: boolean;
  last: Partial<Record<LastCommand, LastRun>>;
  /**
   * The target database's schema as this version sees it (`migrationStatus`, read from the
   * `--target` database): the migrations it would apply, and whether it starts on the database.
   */
  schema: { pending: { version: number; name: string }[]; canStart: boolean };
}

/** Reads the target's migration state as `status` shows it (all but the schema); writes nothing. */
export async function readMigrateStatus(
  state: MigrationState,
  now: Date = new Date(),
): Promise<Omit<MigrateStatus, "schema">> {
  const copy = await state.get<{ at: string }>(COPY_COMPLETE);
  const marks = await state.get<HighWaterMarks>("marks");
  const verify = await state.get<{ at: string }>(FULL_VERIFY);
  const running = await state.get<RunLock>(LOCK);
  const last: MigrateStatus["last"] = {};
  for (const command of LAST_COMMANDS) {
    const run = await state.get<LastRun>(LAST + command);
    if (run !== null) last[command] = run;
  }
  return {
    copyComplete: copy === null ? null : { at: copy.at },
    marks:
      marks === null ? null : { tables: marks.tables, blobs: marks.blobs, takenAt: marks.takenAt },
    fullVerify: verify === null ? null : { at: verify.at },
    running,
    stale: running !== null && lockIsStale(running, now),
    last,
  };
}
