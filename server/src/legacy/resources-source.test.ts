import { describe, expect, it, vi } from "vitest";
import { formatResourceList, listLegacyResources } from "./resources-source.js";

vi.mock("mssql", () => {
  class ConnectionPool {
    on() {}
    async connect() {}
    request() {
      return {
        query: async () => ({
          recordset: [{ TABLE_NAME: "Surveys" }, { TABLE_NAME: "Users" }],
        }),
      };
    }
    async close() {}
  }
  return { default: { ConnectionPool } };
});
vi.mock("@azure/data-tables", () => ({
  TableServiceClient: {
    fromConnectionString: () => ({
      listTables: () =>
        (async function* () {
          yield { name: "T1" };
        })(),
    }),
  },
}));
vi.mock("@azure/storage-blob", () => ({
  BlobServiceClient: {
    fromConnectionString: () => ({
      listContainers: () =>
        (async function* () {
          yield { name: "c1" };
        })(),
    }),
  },
}));

const sqlConnectionString = "Server=sql.invalid;Password=Secret-Sql-1";
const remote = (extra: string) => `DefaultEndpointsProtocol=https;AccountKey=Secret-Key-1;${extra}`;

describe("listLegacyResources", () => {
  it("lists the shares of a remote account through the file service", async () => {
    const listing = await listLegacyResources(
      {
        sqlConnectionString,
        surveysStorageConnectionString: remote("AccountName=acct;EndpointSuffix=core.invalid"),
        resultsStorageConnectionString: remote("AccountName=acct;EndpointSuffix=core.invalid"),
      },
      () => ({
        listShares: () =>
          (async function* () {
            yield { name: "files" };
            yield { name: "surveyfiles" };
          })() as never,
      }),
    );
    expect(listing.accounts).toHaveLength(1);
    expect(listing.accounts[0]).toMatchObject({
      name: "acct",
      usedBy: ["surveys", "results"],
      shares: ["files", "surveyfiles"],
    });
    const text = formatResourceList(listing);
    expect(text).toContain("File shares\n- files\n- surveyfiles\n");
    expect(text).not.toContain("Secret");
  });

  it("says the shares were not listed when the file service cannot be opened", async () => {
    const listing = await listLegacyResources(
      {
        sqlConnectionString,
        surveysStorageConnectionString: remote("AccountName=acct;EndpointSuffix=core.invalid"),
        resultsStorageConnectionString: remote("AccountName=acct;EndpointSuffix=core.invalid"),
      },
      () => {
        throw new Error("no file endpoint");
      },
    );
    expect(listing.accounts[0]!.shares).toBeNull();
    expect(formatResourceList(listing)).toContain(
      "- (file shares not listed: could not open the file service)",
    );
  });

  it("keeps two accounts without an AccountName apart when their endpoints differ", async () => {
    const listing = await listLegacyResources(
      {
        sqlConnectionString,
        surveysStorageConnectionString: remote(
          "BlobEndpoint=https://a.invalid;TableEndpoint=https://a.invalid",
        ),
        resultsStorageConnectionString: remote(
          "BlobEndpoint=https://b.invalid;TableEndpoint=https://b.invalid",
        ),
      },
      () => ({ listShares: () => (async function* () {})() as never }),
    );
    expect(listing.accounts.map((a) => a.usedBy)).toEqual([["surveys"], ["results"]]);
  });

  it("merges two unnamed strings with the same endpoints", async () => {
    const same = remote("BlobEndpoint=https://a.invalid;TableEndpoint=https://a.invalid");
    const listing = await listLegacyResources(
      {
        sqlConnectionString,
        surveysStorageConnectionString: same,
        resultsStorageConnectionString: same,
      },
      () => ({ listShares: () => (async function* () {})() as never }),
    );
    expect(listing.accounts).toHaveLength(1);
  });
});
