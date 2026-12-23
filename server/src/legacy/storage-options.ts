/**
 * Options for every client of the old service's storage (tables, blobs, file shares), so that a
 * long read (a migration run takes hours) outlasts a network problem of a few minutes:
 *
 * - one shared connection agent whose DNS lookup retries a temporary failure (`EAI_AGAIN`), which
 *   the clients' own retries do not cover: Node looks the name up for each new connection;
 * - retries for minutes instead of seconds: the clients retry a reset or timed-out connection,
 *   a 5xx and a 408 with waits from 2 seconds to a minute.
 *
 * A local emulator (Azurite) keeps the clients' defaults: plain HTTP, no agent.
 */
import { lookup as dnsLookup } from "node:dns";
import { Agent } from "node:https";
import type { LookupFunction } from "node:net";
import type { TableServiceClientOptions } from "@azure/data-tables";
import { isLocalStorageString } from "./endpoint-guard.js";

/** DNS failures that say "try again later", not "no such name". */
const TEMPORARY_LOOKUP_CODES = new Set(["EAI_AGAIN"]);

/** The waits between lookups of a name whose lookup failed temporarily: about 5 minutes in all. */
export const LOOKUP_RETRY_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000, 60_000, 60_000, 60_000,
];

/** The clients' own retries: waits doubling from 2 seconds up to a minute, a few minutes in all. */
const RETRY_DELAY_MS = 2_000;
const MAX_RETRY_DELAY_MS = 60_000;
const TABLE_RETRIES = 9;
const STORAGE_TRIES = 10;

/**
 * The waits before reading a listing page again whose answer the client could not read (it
 * retries only a cut-off one itself): as its own retries, doubling from 2 seconds up to a minute,
 * `STORAGE_TRIES` tries in all.
 */
export const LISTING_RETRY_DELAYS_MS: readonly number[] = Array.from(
  { length: STORAGE_TRIES - 1 },
  (_, tried) => Math.min(RETRY_DELAY_MS * 2 ** tried, MAX_RETRY_DELAY_MS),
);

/** A lookup that tries again, after each of `delays`, while the failure is temporary. */
export function retryingLookup(
  lookup: LookupFunction = dnsLookup as LookupFunction,
  delays: readonly number[] = LOOKUP_RETRY_DELAYS_MS,
  wait: (run: () => void, ms: number) => void = (run, ms) => {
    setTimeout(run, ms).unref();
  },
): LookupFunction {
  return (hostname, options, callback) => {
    const attempt = (tried: number) => {
      lookup(hostname, options, (error, address, family) => {
        const temporary =
          error !== null && TEMPORARY_LOOKUP_CODES.has(String((error as { code?: unknown }).code));
        if (temporary && tried < delays.length) {
          wait(() => attempt(tried + 1), delays[tried]!);
          return;
        }
        callback(error, address, family);
      });
    };
    attempt(0);
  };
}

let shared: Agent | undefined;
/** One agent for every cloud client: its connections are kept alive and reused. */
function legacyAgent(): Agent {
  shared ??= new Agent({ keepAlive: true, lookup: retryingLookup() });
  return shared;
}

/**
 * Options for a `TableClient` or `TableServiceClient` of the old service's storage. `patient`:
 * the long retries and the shared agent (a long run); without it, the clients' defaults (a web
 * request must not wait minutes).
 */
export function legacyTableOptions(
  connectionString: string,
  patient = true,
): TableServiceClientOptions & { allowInsecureConnection: boolean } {
  const local = isLocalStorageString(connectionString);
  return {
    allowInsecureConnection: local,
    ...(patient &&
      !local && {
        agent: legacyAgent(),
        retryOptions: {
          maxRetries: TABLE_RETRIES,
          retryDelayInMs: RETRY_DELAY_MS,
          maxRetryDelayInMs: MAX_RETRY_DELAY_MS,
        },
      }),
  };
}

/** What `legacyStorageOptions` sets: both clients' option types accept it. */
export interface StorageOptions {
  agent?: Agent;
  retryOptions?: { maxTries: number; retryDelayInMs: number; maxRetryDelayInMs: number };
}

/**
 * Options for a `BlobServiceClient` or `ShareServiceClient` of the old service's storage. Their
 * option types do not name `agent`, but the clients pass it on to their pipeline (tested).
 */
export function legacyStorageOptions(connectionString: string, patient = true): StorageOptions {
  if (!patient || isLocalStorageString(connectionString)) return {};
  return {
    agent: legacyAgent(),
    retryOptions: {
      maxTries: STORAGE_TRIES,
      retryDelayInMs: RETRY_DELAY_MS,
      maxRetryDelayInMs: MAX_RETRY_DELAY_MS,
    },
  };
}
