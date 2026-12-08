import type { LookupAddress, LookupOptions } from "node:dns";
import { Agent } from "node:https";
import type { LookupFunction } from "node:net";
import { TableClient } from "@azure/data-tables";
import { BlobServiceClient } from "@azure/storage-blob";
import { ShareServiceClient } from "@azure/storage-file-share";
import { describe, expect, it } from "vitest";
import {
  legacyStorageOptions,
  legacyTableOptions,
  LOOKUP_RETRY_DELAYS_MS,
  retryingLookup,
} from "./storage-options.js";

type Callback = Parameters<LookupFunction>[2];
const failure = (code: string) => Object.assign(new Error(`getaddrinfo ${code} host`), { code });

/** A lookup answering from a script: an error code, or an address. */
function scripted(answers: (string | { address: string })[]) {
  const calls: string[] = [];
  const lookup: LookupFunction = (hostname, _options, callback) => {
    calls.push(hostname);
    const answer = answers.shift() ?? { address: "192.0.2.1" };
    if (typeof answer === "string") callback(failure(answer), "", 4);
    else callback(null, answer.address, 4);
  };
  return { lookup, calls };
}

function resolve(lookup: LookupFunction) {
  return new Promise<{ error: NodeJS.ErrnoException | null; address: string | LookupAddress[] }>(
    (done) => {
      const callback: Callback = (error, address) => done({ error, address });
      lookup("account.table.core.windows.net", {} as LookupOptions, callback);
    },
  );
}

const instantly = (run: () => void) => {
  run();
};

describe("retryingLookup", () => {
  it("retries a temporary DNS failure (EAI_AGAIN) until the name resolves", async () => {
    const { lookup, calls } = scripted(["EAI_AGAIN", "EAI_AGAIN", { address: "192.0.2.7" }]);
    const waits: number[] = [];
    const result = await resolve(
      retryingLookup(lookup, [10, 20, 30], (run, ms) => {
        waits.push(ms);
        run();
      }),
    );
    expect(result).toEqual({ error: null, address: "192.0.2.7" });
    expect(calls).toHaveLength(3);
    expect(waits).toEqual([10, 20]);
  });

  it("passes any other failure on at once", async () => {
    const { lookup, calls } = scripted(["ENOTFOUND"]);
    const result = await resolve(retryingLookup(lookup, [10, 20], instantly));
    expect(result.error?.code).toBe("ENOTFOUND");
    expect(calls).toHaveLength(1);
  });

  it("gives up after its waits, with the last failure", async () => {
    const { lookup, calls } = scripted(["EAI_AGAIN", "EAI_AGAIN", "EAI_AGAIN", "EAI_AGAIN"]);
    const result = await resolve(retryingLookup(lookup, [10, 20], instantly));
    expect(result.error?.code).toBe("EAI_AGAIN");
    expect(calls).toHaveLength(3);
  });

  it("waits a few minutes in all by default", () => {
    const total = LOOKUP_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeGreaterThanOrEqual(4 * 60_000);
    expect(total).toBeLessThanOrEqual(10 * 60_000);
  });
});

const CLOUD =
  "DefaultEndpointsProtocol=https;AccountName=account;AccountKey=a2V5;EndpointSuffix=core.windows.net";
const LOCAL =
  "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=a2V5;" +
  "BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;TableEndpoint=http://127.0.0.1:10002/devstoreaccount1;";

describe("the legacy storage clients' options", () => {
  it("give a cloud store's clients the shared agent and minutes of retries", () => {
    const table = legacyTableOptions(CLOUD);
    const storage = legacyStorageOptions(CLOUD);
    expect(table.agent).toBeInstanceOf(Agent);
    expect(storage.agent).toBe(table.agent);
    expect(table.retryOptions?.maxRetries).toBeGreaterThanOrEqual(8);
    expect(storage.retryOptions?.maxTries).toBeGreaterThanOrEqual(9);
    expect(table.allowInsecureConnection).toBe(false);
  });

  it("leave a local emulator's clients on plain HTTP, with no agent", () => {
    expect(legacyTableOptions(LOCAL).agent).toBeUndefined();
    expect(legacyStorageOptions(LOCAL).agent).toBeUndefined();
    expect(legacyTableOptions(LOCAL).allowInsecureConnection).toBe(true);
  });

  // The storage clients' option types do not name `agent`: each client must really use it.
  describe("each client looks names up through the agent", () => {
    function probeAgent() {
      const hosts: string[] = [];
      const lookup: LookupFunction = (hostname, _options, callback) => {
        hosts.push(hostname);
        callback(failure("EAI_FAIL"), "", 4);
      };
      return { agent: new Agent({ lookup }), hosts };
    }

    it("tables", async () => {
      const { agent, hosts } = probeAgent();
      const client = TableClient.fromConnectionString(CLOUD, "events", {
        ...legacyTableOptions(CLOUD),
        agent,
        retryOptions: { maxRetries: 0 },
      });
      await expect(client.getEntity("*", "row")).rejects.toThrow();
      expect(hosts).toContain("account.table.core.windows.net");
    });

    it("blobs", async () => {
      const { agent, hosts } = probeAgent();
      const client = BlobServiceClient.fromConnectionString(CLOUD, {
        ...legacyStorageOptions(CLOUD),
        agent,
        retryOptions: { maxTries: 1 },
      } as Parameters<typeof BlobServiceClient.fromConnectionString>[1]);
      await expect(client.getContainerClient("surveyjson").exists()).rejects.toThrow();
      expect(hosts).toContain("account.blob.core.windows.net");
    });

    it("file shares", async () => {
      const { agent, hosts } = probeAgent();
      const client = ShareServiceClient.fromConnectionString(CLOUD, {
        ...legacyStorageOptions(CLOUD),
        agent,
        retryOptions: { maxTries: 1 },
      } as Parameters<typeof ShareServiceClient.fromConnectionString>[1]);
      await expect(client.getShareClient("files").exists()).rejects.toThrow();
      expect(hosts).toContain("account.file.core.windows.net");
    });
  });
});
