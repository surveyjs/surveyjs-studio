import { TableServiceClient } from "@azure/data-tables";
import { BlobServiceClient } from "@azure/storage-blob";
import { ShareServiceClient } from "@azure/storage-file-share";
import sql from "mssql";
import type { LegacyConfig } from "../config.js";
import { LegacyStoreError } from "../providers/azure-legacy/errors.js";
import { isLocalStorageString } from "./endpoint-guard.js";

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
  /** Null when the connection string reaches no file service (the local replica). */
  readonly shares: readonly string[] | null;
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

async function listAccount(
  connectionString: string,
): Promise<Omit<AccountListing, "name" | "usedBy">> {
  const local = isLocalStorageString(connectionString);
  let tables: TableServiceClient;
  let blobs: BlobServiceClient;
  try {
    tables = TableServiceClient.fromConnectionString(connectionString, {
      allowInsecureConnection: local,
    });
    blobs = BlobServiceClient.fromConnectionString(connectionString);
  } catch (error) {
    throw new LegacyStoreError("open a storage account", error);
  }
  let shareService: ShareServiceClient | null = null;
  try {
    shareService = ShareServiceClient.fromConnectionString(connectionString);
  } catch {
    // A connection string without a file endpoint: no shares to list.
  }
  // Azurite serves no file shares, so the local replica has none to list.
  const shares =
    shareService === null || local ? null : await namesOf("shares", shareService.listShares());
  return {
    tables: await namesOf("tables", tables.listTables()),
    containers: await namesOf("containers", blobs.listContainers()),
    shares,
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
export async function listLegacyResources(legacy: LegacyConfig): Promise<ResourceListing> {
  const settings = [
    { role: "surveys", connectionString: legacy.surveysStorageConnectionString },
    { role: "results", connectionString: legacy.resultsStorageConnectionString },
  ];
  const accounts: AccountListing[] = [];
  const seen = new Map<string, string[]>();
  for (const { role, connectionString } of settings) {
    const name = accountNameOf(connectionString);
    const key = `${name}|${isLocalStorageString(connectionString)}`;
    const roles = seen.get(key);
    if (roles !== undefined) {
      roles.push(role);
      continue;
    }
    const usedBy = [role];
    seen.set(key, usedBy);
    accounts.push({ name, usedBy, ...(await listAccount(connectionString)) });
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
      ...bullets(account.shares ?? [], "(no file service in this connection string)"),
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
