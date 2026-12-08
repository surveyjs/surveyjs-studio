import { TableServiceClient } from "@azure/data-tables";
import { BlobServiceClient } from "@azure/storage-blob";
import { ShareServiceClient } from "@azure/storage-file-share";
import sql from "mssql";
import type { LegacyConfig } from "../config.js";
import { LegacyStoreError } from "../providers/azure-legacy/errors.js";
import { isLocalStorageString } from "./endpoint-guard.js";
import { legacyStorageOptions, legacyTableOptions } from "./storage-options.js";

/**
 * Lists the resources of the legacy stores for the SurveyJS team's list of what to remove after
 * the cutover. Read-only: table, container and share listings and one SELECT on
 * INFORMATION_SCHEMA.TABLES. Errors name the operation only (LegacyStoreError), never a
 * connection string. The listing holds names of resources, never keys or data.
 */

export interface AccountListing {
  /** The AccountName of the connection string, or "(unnamed)". */
  readonly name: string;
  /** Which settings reach this account: `surveys`, `results`. */
  readonly usedBy: readonly string[];
  readonly tables: readonly string[];
  readonly containers: readonly string[];
  /**
   * Null when shares were not listed; `sharesNote` says why.
   */
  readonly shares: readonly string[] | null;
  readonly sharesNote?: string;
}

export interface SiteTable {
  readonly name: string;
  readonly exists: boolean;
  /** True for the table the site keeps using after the cutover. */
  readonly stays: boolean;
}

export interface ResourceListing {
  readonly accounts: readonly AccountListing[];
  readonly siteTables: readonly SiteTable[];
}

/** The site database's My Surveys tables; `Users` stays because the site uses it. */
export const SITE_TABLES: readonly { name: string; stays: boolean }[] = [
  { name: "Surveys", stays: false },
  { name: "Organizations", stays: false },
  { name: "OrganizationUsers", stays: false },
  { name: "Users", stays: true },
];

/** The AccountName of a connection string (never its key). */
export function accountNameOf(connectionString: string): string {
  for (const part of connectionString.split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim().toLowerCase() === "accountname") {
      return part.slice(at + 1).trim() || "(unnamed)";
    }
  }
  return "(unnamed)";
}

/** The endpoint settings of a connection string, never its key. */
function endpointsOf(connectionString: string): string {
  return connectionString
    .split(";")
    .map((part) => part.trim())
    .filter((part) => /^(blob|table|file|queue)endpoint=/i.test(part))
    .sort()
    .join(";");
}

async function namesOf<T extends { name?: string }>(
  what: string,
  items: AsyncIterable<T>,
): Promise<string[]> {
  const found: string[] = [];
  try {
    for await (const item of items) if (item.name) found.push(item.name);
  } catch (error) {
    throw new LegacyStoreError(`list ${what}`, error);
  }
  return found.sort();
}

/** Opens the file service of a connection string; a seam for tests. */
export type ShareServiceFactory = (
  connectionString: string,
) => Pick<ShareServiceClient, "listShares">;

async function listAccount(
  connectionString: string,
  makeShareService?: ShareServiceFactory,
): Promise<Omit<AccountListing, "name" | "usedBy">> {
  const local = isLocalStorageString(connectionString);
  let tables: TableServiceClient;
  let blobs: BlobServiceClient;
  try {
    tables = TableServiceClient.fromConnectionString(
      connectionString,
      legacyTableOptions(connectionString),
    );
    blobs = BlobServiceClient.fromConnectionString(
      connectionString,
      legacyStorageOptions(connectionString),
    );
  } catch (error) {
    throw new LegacyStoreError("open a storage account", error);
  }
  let shares: string[] | null = null;
  let sharesNote = "(no file service in this connection string)";
  // Azurite serves no file shares, so the local replica has none to list.
  if (!local) {
    let shareService: Pick<ShareServiceClient, "listShares"> | null = null;
    try {
      shareService = (makeShareService ?? ShareServiceClient.fromConnectionString)(
        connectionString,
      );
    } catch {
      sharesNote = "(file shares not listed: could not open the file service)";
    }
    if (shareService !== null) shares = await namesOf("shares", shareService.listShares());
  }
  return {
    tables: await namesOf("tables", tables.listTables()),
    containers: await namesOf("containers", blobs.listContainers()),
    shares,
    ...(shares === null ? { sharesNote } : {}),
  };
}

async function readSiteTables(connectionString: string): Promise<SiteTable[]> {
  let pool: sql.ConnectionPool;
  try {
    pool = new sql.ConnectionPool(connectionString);
  } catch (error) {
    throw new LegacyStoreError("SQL connect", error);
  }
  pool.on("error", () => undefined);
  try {
    await pool.connect();
    const rows = (
      await pool
        .request()
        .query("SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_TYPE = 'BASE TABLE'")
    ).recordset as { TABLE_NAME: string }[];
    const present = new Set(rows.map((row) => row.TABLE_NAME.toLowerCase()));
    return SITE_TABLES.map(({ name, stays }) => ({
      name,
      stays,
      exists: present.has(name.toLowerCase()),
    }));
  } catch (error) {
    throw new LegacyStoreError("SQL tables", error);
  } finally {
    await pool.close().catch(() => undefined);
  }
}

/** One account when both strings name the same account, the way the stores are shared. */
export async function listLegacyResources(
  legacy: LegacyConfig,
  makeShareService?: ShareServiceFactory,
): Promise<ResourceListing> {
  const settings = [
    { role: "surveys", connectionString: legacy.surveysStorageConnectionString },
    { role: "results", connectionString: legacy.resultsStorageConnectionString },
  ];
  const accounts: AccountListing[] = [];
  const seen = new Map<string, string[]>();
  for (const { role, connectionString } of settings) {
    const name = accountNameOf(connectionString);
    // Without an AccountName, two strings are told apart by their endpoints.
    const key = `${name}|${isLocalStorageString(connectionString)}|${
      name === "(unnamed)" ? endpointsOf(connectionString) : ""
    }`;
    const roles = seen.get(key);
    if (roles !== undefined) {
      roles.push(role);
      continue;
    }
    const usedBy = [role];
    seen.set(key, usedBy);
    accounts.push({ name, usedBy, ...(await listAccount(connectionString, makeShareService)) });
  }
  return { accounts, siteTables: await readSiteTables(legacy.sqlConnectionString) };
}

function bullets(items: readonly string[], empty = "(none)"): string[] {
  return items.length === 0 ? [`- ${empty}`] : items.map((name) => `- ${name}`);
}

/** The Markdown list; it ends with the note that other resources are added by hand. */
export function formatResourceList(listing: ResourceListing): string {
  const lines = [
    "# Legacy resources to remove after the cutover",
    "",
    "Private: this file names production resources. Keep it outside the repository.",
    "",
  ];
  for (const account of listing.accounts) {
    lines.push(
      `## Storage account ${account.name}`,
      "",
      `Used as: ${account.usedBy.join(", ")}`,
      "",
      "Tables",
      ...bullets(account.tables),
      "",
      "Blob containers",
      ...bullets(account.containers),
      "",
      "File shares",
      ...bullets(account.shares ?? [], account.sharesNote),
      "",
    );
  }
  lines.push("## Site database (My Surveys)", "");
  for (const table of listing.siteTables) {
    const note = !table.exists ? "not found" : table.stays ? "stays (the site uses it)" : "remove";
    lines.push(`- ${table.name}: ${note}`);
  }
  lines.push(
    "",
    "## Added by hand",
    "",
    "This list covers what the migration's connection strings reach. Other resources of the old " +
      "service (other storage accounts, app services, functions, and the like) need " +
      "subscription-level access and are added by hand.",
    "",
  );
  return lines.join("\n");
}

/** Counts for stdout: no names. */
export function resourceCounts(listing: ResourceListing): string {
  const sum = (pick: (a: AccountListing) => readonly string[] | null) =>
    listing.accounts.reduce((total, a) => total + (pick(a)?.length ?? 0), 0);
  return (
    `${listing.accounts.length} storage account(s): ${sum((a) => a.tables)} tables, ` +
    `${sum((a) => a.containers)} blob containers, ${sum((a) => a.shares)} file shares; ` +
    `${listing.siteTables.filter((t) => t.exists && !t.stays).length} site tables to remove\n`
  );
}
