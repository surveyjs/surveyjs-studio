import { TableServiceClient } from "@azure/data-tables";
import { BlobServiceClient } from "@azure/storage-blob";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { replicaConfig } from "../legacy/replica-env.js";
import { run } from "./inspect-legacy.js";

// Runs in the `providers-azurite` Vitest project, against the local replica. Read-only.

async function snapshot() {
  const config = replicaConfig();
  const tables: string[] = [];
  const tableService = TableServiceClient.fromConnectionString(
    config.surveysStorageConnectionString,
    { allowInsecureConnection: true },
  );
  for await (const table of tableService.listTables()) tables.push(table.name ?? "");
  const blobs: string[] = [];
  const service = BlobServiceClient.fromConnectionString(config.surveysStorageConnectionString);
  for await (const container of service.listContainers()) {
    blobs.push(container.name);
    for await (const blob of service.getContainerClient(container.name).listBlobsFlat()) {
      blobs.push(`${container.name}/${blob.name}/${blob.properties.etag}`);
    }
  }
  return { tables: tables.sort(), blobs: blobs.sort() };
}

describe("inspect-legacy --resources on the replica", () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "resources-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it("lists the replica's tables, containers and shares and the site tables, and writes nothing to the stores", async () => {
    const before = await snapshot();
    expect(before.tables.length).toBeGreaterThan(0);
    const out: string[] = [];
    const err: string[] = [];
    const file = join(folder, "resources.md");
    const code = await run(
      ["--resources", "--out", file],
      { out: (t) => out.push(t), err: (t) => err.push(t) },
      undefined,
      { env: process.env },
    );
    expect(err.join("")).toBe("");
    expect(code).toBe(0);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("## Storage account devstoreaccount1");
    for (const table of before.tables) expect(text).toContain(`- ${table}\n`);
    expect(text).toContain("- (no file service in this connection string)");
    expect(text).toMatch(/^- Surveys: remove$/m);
    expect(text).toMatch(/^- Organizations: remove$/m);
    expect(text).toMatch(/^- OrganizationUsers: remove$/m);
    expect(text).toMatch(/^- Users: stays \(the site uses it\)$/m);
    expect(text).toContain("added by hand");
    expect(text).not.toContain(replicaConfig().surveysStorageConnectionString);
    expect(out.join("")).toMatch(/^1 storage account\(s\): \d+ tables, \d+ blob containers/);
    expect(await snapshot()).toEqual(before);
  });
});
