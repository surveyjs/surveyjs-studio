import { TableClient, TableServiceClient } from "@azure/data-tables";
import { BlobServiceClient } from "@azure/storage-blob";
import sql from "mssql";
import type { Clock } from "../../auth/session.js";
import type { AccountNoticesSetting, LegacyConfig } from "../../config.js";
import type {
  HistoryEntryRecord,
  NewSurvey,
  ProjectMember,
  ProjectMembership,
  ProjectRecord,
  SaveOutcome,
  SurveyChanges,
  SurveyDefinition,
  SurveyOwner,
  SurveyTheme,
  Versioned,
} from "../../domain/types.js";
import { contentVersion } from "../../domain/content-version.js";
import { demoAccountNotices, type AccountNotices } from "../../notices/account-notices.js";
import { licenceNotices } from "../../notices/licence-rule.js";
import {
  historyOrder,
  isAfterHistory,
  memberListOrder,
  projectListOrder,
  projectRecordOrder,
  surveyListOrder,
} from "../ordering.js";
import type {
  CloneOptions,
  HistoryPage,
  HistoryQuery,
  ProviderSet,
  ReadinessCheck,
  ReadinessName,
  SurveyPage,
  SurveyPageQuery,
  SurveyPosition,
} from "../types.js";
import { safeErrorCategory } from "../../safe-error.js";
import { LegacyStoreError, statusOf } from "./errors.js";
import { createAzureFileStore } from "./files.js";
import { createLegacyShareReader, type LegacyShareReader } from "./legacy-shares.js";
import { createAzureResultStore } from "./results.js";
import { createAzureCredentialStore } from "./credentials.js";
import { createAzureViewStore } from "./views.js";
import {
  UnmappableLegacyRowError,
  definitionFromLegacy,
  historyEntryFromBlob,
  isGuid,
  licenceExpiriesFromLegacy,
  membershipFromLegacy,
  projectFromLegacy,
  surveyFromLegacy,
  themeFromLegacy,
  userFromLegacy,
} from "./mapping.js";
import type {
  LegacyLicenceRow,
  LegacyOrganizationUserRow,
  LegacySurveyRow,
  LegacyUserRow,
} from "./rows.js";
import {
  API_TOKENS_TABLE,
  writeClonedSurvey,
  writeDefinitionSave,
  writeMemberAddition,
  writeMemberErasure,
  writeMemberRemoval,
  writeMemberRole,
  writeNewSurvey,
  writeProjectCreation,
  writeProjectDeletion,
  writeProjectRename,
  writeSurveyChanges,
  writeSurveyDeletion,
  writeThemeSave,
  type LegacyWriteTargets,
} from "./writes.js";
import { legacyStorageOptions, legacyTableOptions } from "../../legacy/storage-options.js";

/**
 * Provider over the legacy surveyjs.io stores (layout: docs/architecture/legacy-data-layout.md).
 * Survey records and the Directory come from SQL, survey definitions from the `surveyjson` blobs.
 * With `ACCOUNT_NOTICES=surveyjs-licenses` the account notices come from the site's licence
 * tables in the same database.
 *
 * This file holds SELECT statements and read-only SDK calls only (ESLint enforces it for the
 * folder): survey creation, update, clone, delete, the definition and theme saves and the
 * project and member writes (member erasure included) call the writers of writes.ts. Editor
 * files live in a container of their own (files.ts).
 * Connection strings are secrets: no error or log line built here holds one.
 */

/** Reads a download stream to the end (a missing body is empty). */
async function streamToBuffer(stream: NodeJS.ReadableStream | undefined): Promise<Buffer> {
  const chunks: Buffer[] = [];
  if (stream) for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

export { LegacyStoreError } from "./errors.js";

/** Pino-compatible warning sink (Fastify's `app.log` fits). */
export interface LegacyWarningLogger {
  warn(details: Readonly<Record<string, string>>, message: string): void;
}

export interface AzureLegacyOptions {
  /** Upper bound for `ready()`; default 5 s. */
  readonly readyTimeoutMs?: number;
  /**
   * Told about each legacy row that is skipped because the domain cannot represent it. The
   * details hold row ids only. Default: no-op.
   */
  readonly logger?: LegacyWarningLogger;
  /** `ACCOUNT_NOTICES`; default `none`. `surveyjs-licenses` reads the legacy licence tables. */
  readonly accountNotices?: AccountNoticesSetting;
  /** Clock for the licence-expiry rule and the survey-delete audit row; default `Date.now`. */
  readonly now?: Clock;
  /** Blob container of the editor files in the surveys account; default `my-surveys-files`. Tests only. */
  readonly filesContainer?: string;
  /**
   * Reads the legacy file shares; default: over the accounts' connection strings, absent for the
   * local emulator (no file service). Tests only (a stub on Azurite).
   */
  readonly legacyShares?: LegacyShareReader | null;
  /**
   * Retry the old storage's failed requests for minutes, not seconds (`legacyTableOptions`): for
   * the migration tool's long runs. Default false: the app answers web requests with it.
   */
  readonly patientReads?: boolean;
}

/** The editor files' container (Step 7, R2), invisible to legacy code. */
const FILES_CONTAINER = "my-surveys-files";

/** Users.email is varchar(200) (layout section 3.11). */
const MAX_EMAIL_LENGTH = 200;
/** Ids per `missingUsers` query. */
const MISSING_USERS_CHUNK = 100;
const EPOCH = new Date(0);

const SURVEY_COLUMNS =
  "s.id, s.name, s.userid, s.creatorid, s.postid, s.resultid, s.createdat, s.[timestamp], " +
  "s.ispublished, s.isarchived, s.allowaccessresult, s.storeipaddress, s.usecookies, s.publishid, " +
  "CASE WHEN EXISTS (SELECT 1 FROM Organizations o WHERE o.id = s.userid) THEN 1 ELSE 0 END " +
  "AS isproject";
const SURVEY_SELECT = `SELECT ${SURVEY_COLUMNS} FROM Surveys s`;
const IS_PROJECT_SURVEY = "EXISTS (SELECT 1 FROM Organizations o WHERE o.id = s.userid)";

/**
 * List order of ordering.ts in SQL. The sort time has the mapping's `updatedAt` fallback. The
 * tie-break is the id text under a binary collation: SQL Server's own uniqueidentifier order is
 * not the text order, and a linguistic collation may ignore `-`. The cast text is upper-case,
 * whose binary order equals the code-point order of the lower-case ids.
 */
const SURVEY_SORT_TIME = "COALESCE(s.[timestamp], s.createdat, CAST('1970-01-01' AS datetime))";
const SURVEY_TIE_BREAK = "CAST(s.id AS char(36)) COLLATE Latin1_General_BIN2";
const ACTIVE_SURVEY = "(s.isarchived IS NULL OR s.isarchived <> 1)";
const ARCHIVED_SURVEY = "s.isarchived = 1";

/**
 * Every licence of a user (layout section 3.15): owned rows, each joined to its parent licence
 * (developer seats), then the licences transferred to the user.
 */
const LICENCE_SELECT =
  "SELECT l.id, l.expirationdate, l.parentlicenseid, p.id AS parentid, " +
  "p.expirationdate AS parentexpirationdate " +
  "FROM UserLicenses l LEFT JOIN UserLicenses p ON p.id = l.parentlicenseid " +
  "WHERE l.userid = @user " +
  "UNION ALL " +
  "SELECT t.id, l.expirationdate, NULL, NULL, NULL " +
  "FROM LicenseTransfers t LEFT JOIN UserLicenses l ON l.id = t.licenseid " +
  "WHERE t.userid = @user";

/**
 * Every membership row of every project the user belongs to, with its project's columns, so
 * projectFromLegacy can infer owner, creation time and member count (layout section 9.3).
 */
const PROJECT_MEMBERS_SELECT =
  "SELECT m.id, m.organizationid, m.userid, m.role, m.happendat, o.name, " +
  "o.happendat AS orghappendat " +
  "FROM OrganizationUsers m JOIN Organizations o ON o.id = m.organizationid " +
  "WHERE m.organizationid IN (SELECT organizationid FROM OrganizationUsers WHERE userid = @user)";

/** Every membership row with its project's columns: an instance admin's view (S17). */
const ALL_PROJECT_MEMBERS_SELECT =
  "SELECT m.id, m.organizationid, m.userid, m.role, m.happendat, o.name, " +
  "o.happendat AS orghappendat " +
  "FROM OrganizationUsers m JOIN Organizations o ON o.id = m.organizationid";

/** The membership rows of one project whose user exists, with the user's columns (R11). */
const PROJECT_MEMBER_USERS_SELECT =
  "SELECT m.userid, m.role, u.email, u.displayname, u.blocked " +
  "FROM OrganizationUsers m JOIN Users u ON u.id = m.userid WHERE m.organizationid = @project";

/** R12: every owner of a personal survey, archived ones included. */
const PERSONAL_OWNERS_SELECT = `SELECT DISTINCT s.userid FROM Surveys s WHERE s.userid IS NOT NULL AND NOT ${IS_PROJECT_SURVEY}`;
/** R12: every user with a membership row, orphans included. */
const MEMBER_USERS_SELECT = "SELECT DISTINCT userid FROM OrganizationUsers";
/**
 * R11: every project in which the user has a row, raw: whatever the role, and also when the
 * `Organizations` row is gone, so erasure reaches every row MEMBER_USERS_SELECT sees.
 */
const USER_PROJECT_IDS_SELECT =
  "SELECT DISTINCT organizationid FROM OrganizationUsers WHERE userid = @user";
const ZERO_GUID = "00000000-0000-0000-0000-000000000000";

type SurveyQueryRow = LegacySurveyRow & { isproject: number };
type MemberUserQueryRow = Omit<LegacyUserRow, "id"> & { userid: string; role: string | null };
type ProjectMemberQueryRow = LegacyOrganizationUserRow & {
  name: string | null;
  orghappendat: Date | null;
};

const ownerIdOf = (owner: SurveyOwner): string =>
  owner.kind === "personal" ? owner.userId : owner.projectId;

/** The list position of a raw row, with the mapping's `updatedAt` fallback. */
const positionOfRow = (row: LegacySurveyRow): SurveyPosition => ({
  updatedAt: (row.timestamp ?? row.createdat ?? EPOCH).toISOString(),
  id: row.id.toLowerCase(),
});

function sqlPool(connectionString: string): sql.ConnectionPool {
  let pool: sql.ConnectionPool;
  try {
    pool = new sql.ConnectionPool(connectionString);
  } catch {
    throw new Error("LEGACY_SQL_CONNECTION_STRING is not a valid SQL Server connection string");
  }
  // Failures reach callers through rejected promises; without a listener an emitted 'error'
  // event would crash the process.
  pool.on("error", () => undefined);
  return pool;
}

/** Table `surveys` of the surveys account, the survey event log (layout section 3.5). */
function surveyEventsTable(connectionString: string, patient: boolean): TableClient {
  try {
    return TableClient.fromConnectionString(
      connectionString,
      "surveys",
      legacyTableOptions(connectionString, patient),
    );
  } catch {
    throw new Error(
      "LEGACY_SURVEYS_STORAGE_CONNECTION_STRING is not a valid Azure Storage connection string",
    );
  }
}

/** Table `mysurveysapitokens` of the surveys account, ours: API tokens and revoked site keys. */
function apiTokensTable(connectionString: string, patient: boolean): TableClient {
  try {
    return TableClient.fromConnectionString(
      connectionString,
      API_TOKENS_TABLE,
      legacyTableOptions(connectionString, patient),
    );
  } catch {
    throw new Error(
      "LEGACY_SURVEYS_STORAGE_CONNECTION_STRING is not a valid Azure Storage connection string",
    );
  }
}

/** One table of the results account; a throw is wrapped, the SDK message may quote the string. */
function resultTableClient(connectionString: string, name: string, patient: boolean): TableClient {
  try {
    return TableClient.fromConnectionString(
      connectionString,
      name,
      legacyTableOptions(connectionString, patient),
    );
  } catch {
    throw new Error(
      "LEGACY_RESULTS_STORAGE_CONNECTION_STRING is not a valid Azure Storage connection string",
    );
  }
}

function storageClients(
  variable: string,
  connectionString: string,
  patient: boolean,
): { blobs: BlobServiceClient; tables: TableServiceClient } {
  try {
    return {
      blobs: BlobServiceClient.fromConnectionString(
        connectionString,
        legacyStorageOptions(connectionString, patient),
      ),
      // Plain http is allowed for a local emulator only.
      tables: TableServiceClient.fromConnectionString(
        connectionString,
        legacyTableOptions(connectionString, patient),
      ),
    };
  } catch {
    throw new Error(`${variable} is not a valid Azure Storage connection string`);
  }
}

export function createAzureLegacyProviders(
  legacy: LegacyConfig,
  options: AzureLegacyOptions = {},
): ProviderSet {
  const readyTimeoutMs = options.readyTimeoutMs ?? 5_000;
  const logger = options.logger ?? { warn: () => undefined };
  const now = options.now ?? Date.now;

  /** Maps each row; a row the domain cannot represent is skipped and reported by its ids. */
  function mapRows<R, T>(rows: readonly R[], map: (row: R) => T): T[] {
    const mapped: T[] = [];
    for (const row of rows) {
      try {
        mapped.push(map(row));
      } catch (error) {
        if (!(error instanceof UnmappableLegacyRowError)) throw error;
        logger.warn({ ...error.ids }, `Skipped a legacy row. ${error.message}`);
      }
    }
    return mapped;
  }
  const pool = sqlPool(legacy.sqlConnectionString);
  const patient = options.patientReads ?? false;
  const surveysAccount = storageClients(
    "LEGACY_SURVEYS_STORAGE_CONNECTION_STRING",
    legacy.surveysStorageConnectionString,
    patient,
  );
  const resultsAccount = storageClients(
    "LEGACY_RESULTS_STORAGE_CONNECTION_STRING",
    legacy.resultsStorageConnectionString,
    patient,
  );
  const surveyEvents = surveyEventsTable(legacy.surveysStorageConnectionString, patient);

  // The pool connects on first use, so the server starts (and /readyz answers 503) while the
  // database is down, and recovers when it comes back.
  let connecting: Promise<sql.ConnectionPool> | null = null;
  let closing: Promise<void> | null = null;
  const closedError = () => new Error("The azure-legacy provider is closed");
  /** The connected pool; refuses once close() has started, also for a connect already in flight. */
  async function connected(): Promise<sql.ConnectionPool> {
    if (closing) throw closedError();
    connecting ??= pool.connect().catch((error: unknown) => {
      connecting = null;
      throw error;
    });
    const ready = await connecting;
    if (closing) throw closedError();
    return ready;
  }

  /** Runs one parameterised SELECT; driver errors become LegacyStoreError. */
  async function select<T>(
    operation: string,
    text: string,
    bind: (request: sql.Request) => sql.Request = (request) => request,
  ): Promise<T[]> {
    try {
      const result = await bind((await connected()).request()).query<T>(text);
      return result.recordset;
    } catch (error) {
      throw new LegacyStoreError(operation, error);
    }
  }

  /** The surveyjs.io licence-expiry notices of a user, from the legacy licence tables. */
  const licenceNoticesFromSql: AccountNotices = {
    async noticesFor(userId) {
      if (!isGuid(userId)) return [];
      const rows = await select<LegacyLicenceRow>("licence list", LICENCE_SELECT, (request) =>
        request.input("user", sql.UniqueIdentifier, userId),
      );
      try {
        return licenceNotices(licenceExpiriesFromLegacy(rows), now());
      } catch (error) {
        // The legacy site fails the whole check on such a row and shows no dialog.
        if (!(error instanceof UnmappableLegacyRowError)) throw error;
        logger.warn({ ...error.ids }, `Skipped the licence notices. ${error.message}`);
        return [];
      }
    },
  };
  const accountNotices = options.accountNotices ?? "none";
  const notices =
    accountNotices === "surveyjs-licenses"
      ? licenceNoticesFromSql
      : demoAccountNotices(accountNotices);

  /** The user's memberships among the rows of PROJECT_MEMBERS_SELECT. */
  function membershipsFromRows(
    rows: readonly ProjectMemberQueryRow[],
    userId: string,
  ): ProjectMembership[] {
    const projectOf = (row: ProjectMemberQueryRow) => row.organizationid.toLowerCase();
    const user = userId.toLowerCase();
    const memberships: ProjectMembership[] = [];
    for (const projectId of new Set(rows.map(projectOf))) {
      const members = rows.filter((row) => projectOf(row) === projectId);
      const [first] = members as [ProjectMemberQueryRow]; // never empty: projectId comes from rows
      const project = projectFromLegacy(
        { id: first.organizationid, name: first.name, happendat: first.orghappendat },
        members,
      );
      const own = members.filter((row) => row.userid.toLowerCase() === user);
      memberships.push(...mapRows(own, (row) => membershipFromLegacy(project, row)));
    }
    return memberships.sort(projectListOrder);
  }

  /** The projects of the rows (every row of each project), in project list order. */
  function projectsFromRows(rows: readonly ProjectMemberQueryRow[]): ProjectRecord[] {
    const projectOf = (row: ProjectMemberQueryRow) => row.organizationid.toLowerCase();
    return [...new Set(rows.map(projectOf))]
      .map((projectId) => {
        const members = rows.filter((row) => projectOf(row) === projectId);
        const [first] = members as [ProjectMemberQueryRow]; // never empty: projectId comes from rows
        return projectFromLegacy(
          { id: first.organizationid, name: first.name, happendat: first.orghappendat },
          members,
        );
      })
      .sort(projectRecordOrder);
  }

  /**
   * One member per user among the rows of PROJECT_MEMBER_USERS_SELECT, `admin` when any of the
   * user's rows is admin (any case), in list order (R16). Rows whose role is neither `admin` nor
   * `user` are ignored; a user with only such rows is skipped and reported by ids.
   */
  function membersFromRows(
    projectId: string,
    rows: readonly MemberUserQueryRow[],
  ): ProjectMember[] {
    const userOf = (row: MemberUserQueryRow) => row.userid.toLowerCase();
    const members: ProjectMember[] = [];
    for (const userId of new Set(rows.map(userOf))) {
      const own = rows.filter((row) => userOf(row) === userId);
      const roles = own.map((row) => row.role?.toLowerCase());
      if (!roles.some((role) => role === "admin" || role === "user")) {
        logger.warn({ projectId, userId }, "Skipped a project member whose role is unknown.");
        continue;
      }
      // Never empty: userId comes from rows.
      const { userid, email, displayname, blocked } = own[0]!;
      members.push({
        user: userFromLegacy({ id: userid, email, displayname, blocked }),
        role: roles.includes("admin") ? "admin" : "user",
      });
    }
    return members.sort(memberListOrder);
  }

  async function getUserProject(userId: string, projectId: string) {
    if (!isGuid(userId) || !isGuid(projectId)) return null;
    const rows = await select<ProjectMemberQueryRow>(
      "project lookup",
      `${PROJECT_MEMBERS_SELECT} AND m.organizationid = @project`,
      (request) =>
        request
          .input("user", sql.UniqueIdentifier, userId)
          .input("project", sql.UniqueIdentifier, projectId),
    );
    return membershipsFromRows(rows, userId)[0] ?? null;
  }

  async function getUserById(id: string) {
    if (!isGuid(id)) return null;
    const rows = await select<LegacyUserRow>(
      "user lookup",
      "SELECT id, email, displayname, blocked FROM Users WHERE id = @id",
      (request) => request.input("id", sql.UniqueIdentifier, id),
    );
    return rows[0] ? userFromLegacy(rows[0]) : null;
  }

  async function getSurvey(id: string) {
    if (!isGuid(id)) return null;
    const rows = await select<SurveyQueryRow>(
      "survey lookup",
      `${SURVEY_SELECT} WHERE s.id = @id`,
      (request) => request.input("id", sql.UniqueIdentifier, id),
    );
    const [survey] = mapRows(rows, (row) =>
      surveyFromLegacy(row, row.isproject === 1 ? "project" : "personal"),
    );
    return survey ?? null;
  }

  /**
   * One page in list order, read with one SELECT of at most `limit + 1` rows. The extra row only
   * tells whether more follow. `next` is the position of the last row the page covered, also when
   * that row was skipped as unmappable, so a walk never loops or misses a row.
   */
  async function listSurveyPage({
    owner,
    archived,
    after,
    limit,
  }: SurveyPageQuery): Promise<SurveyPage> {
    const ownerId = ownerIdOf(owner);
    if (!isGuid(ownerId)) return { items: [], next: null };
    const conditions = [
      "s.userid = @owner",
      owner.kind === "project" ? IS_PROJECT_SURVEY : `NOT ${IS_PROJECT_SURVEY}`,
      archived ? ARCHIVED_SURVEY : ACTIVE_SURVEY,
    ];
    if (after) {
      conditions.push(
        `(${SURVEY_SORT_TIME} < @afterAt OR ` +
          `(${SURVEY_SORT_TIME} = @afterAt AND ${SURVEY_TIE_BREAK} > @afterId))`,
      );
    }
    const rows = await select<SurveyQueryRow>(
      "survey page",
      `SELECT TOP (@take) ${SURVEY_COLUMNS} FROM Surveys s WHERE ${conditions.join(" AND ")} ` +
        `ORDER BY ${SURVEY_SORT_TIME} DESC, ${SURVEY_TIE_BREAK} ASC`,
      (request) => {
        request.input("owner", sql.UniqueIdentifier, ownerId).input("take", sql.Int, limit + 1);
        if (after) {
          request
            .input("afterAt", sql.DateTime, new Date(after.updatedAt))
            .input("afterId", sql.VarChar(64), after.id.toUpperCase());
        }
        return request;
      },
    );
    const covered = rows.slice(0, limit);
    const last = covered.at(-1);
    return {
      items: mapRows(covered, (row) => surveyFromLegacy(row, owner.kind)),
      next: rows.length > limit && last ? positionOfRow(last) : null,
    };
  }

  async function getDefinition(id: string): Promise<Versioned<SurveyDefinition> | null> {
    const survey = await getSurvey(id);
    if (!survey) return null;
    let text: string;
    let version: string;
    try {
      const response = await surveysAccount.blobs
        .getContainerClient("surveyjson")
        .getBlobClient(survey.id)
        .download();
      // Body and ETag come from the same response, so the version names the text read.
      text = (await streamToBuffer(response.readableStreamBody)).toString("utf8");
      version = (response.etag ?? "").replaceAll('"', "");
    } catch (error) {
      // No blob until the first save (layout section 3.2).
      if (statusOf(error) === 404) return { content: {}, version: "none" };
      throw new LegacyStoreError("definition read", error);
    }
    // An empty surveyjson is a save that failed after replacing it (writeDefinitionSave): the
    // text is still in surveytext, written after it. The version stays surveyjson's, so the next
    // save with it rewrites both blobs.
    if (text === "") text = await surveyTextBlob(survey.id);
    // A version is never empty: without an ETag no save could be checked against this read.
    if (version === "") throw new LegacyStoreError("definition read", new Error("no ETag"));
    try {
      return { content: definitionFromLegacy(survey.id, text), version };
    } catch (error) {
      if (!(error instanceof UnmappableLegacyRowError)) throw error;
      logger.warn({ ...error.ids }, `Ignored a legacy survey definition. ${error.message}`);
      return { content: {}, version };
    }
  }

  /** The text of `surveytext/{id}`; "" when there is no such blob. */
  async function surveyTextBlob(id: string): Promise<string> {
    try {
      const response = await surveysAccount.blobs
        .getContainerClient("surveytext")
        .getBlobClient(id)
        .download();
      return (await streamToBuffer(response.readableStreamBody)).toString("utf8");
    } catch (error) {
      if (statusOf(error) === 404) return "";
      throw new LegacyStoreError("definition read", error);
    }
  }

  /** The raw `Surveys.theme` text of a survey; undefined when no survey has this id. */
  async function rawTheme(id: string): Promise<{ id: string; theme: string | null } | undefined> {
    const rows = await select<{ id: string; theme: string | null }>(
      "theme read",
      "SELECT id, theme FROM Surveys WHERE id = @id",
      (request) => request.input("id", sql.UniqueIdentifier, id),
    );
    return rows[0];
  }

  async function getTheme(id: string): Promise<Versioned<SurveyTheme> | null> {
    if (!isGuid(id)) return null;
    const row = await rawTheme(id);
    return row
      ? {
          content: themeFromLegacy(row.id, row.theme, logger),
          version: contentVersion(row.theme ?? ""),
        }
      : null;
  }

  /** Whether a `Surveys` row has this id (also one the mapping would skip). */
  async function surveyExists(operation: string, id: string): Promise<boolean> {
    const rows = await select(
      operation,
      "SELECT 1 AS found FROM Surveys WHERE id = @id",
      (request) => request.input("id", sql.UniqueIdentifier, id),
    );
    return rows.length > 0;
  }

  /** The history container of the surveys account (layout section 3.4). */
  const historyContainer = () => surveysAccount.blobs.getContainerClient("surveyjsonhistory");

  const writeTargets: LegacyWriteTargets = {
    pool: connected,
    blobs: surveysAccount.blobs,
    events: surveyEvents,
    resultTables: resultsAccount.tables,
    resultTable: (name) => resultTableClient(legacy.resultsStorageConnectionString, name, patient),
    logger,
  };

  /** `Surveys.publishid` in lower case; null when it is NULL or the survey has no row. */
  async function publishIdOf(surveyId: string): Promise<string | null> {
    if (!isGuid(surveyId)) return null;
    const rows = await select<{ publishid: string | null }>(
      "publish id read",
      "SELECT publishid FROM Surveys WHERE id = @id",
      (request) => request.input("id", sql.UniqueIdentifier, surveyId),
    );
    return rows[0]?.publishid?.toLowerCase() ?? null;
  }

  /** The survey as stored, read back after a write that made it. */
  async function storedSurvey(id: string) {
    const stored = await getSurvey(id);
    if (!stored) throw new Error(`Survey ${id} cannot be read back after it was stored`);
    return stored;
  }

  async function createSurvey(survey: NewSurvey, definition?: SurveyDefinition) {
    return storedSurvey(await writeNewSurvey(writeTargets, survey, definition));
  }

  async function updateSurvey(id: string, changes: SurveyChanges) {
    if (!isGuid(id)) return null;
    return (await writeSurveyChanges(writeTargets, id, changes)) ? getSurvey(id) : null;
  }

  async function cloneSurvey(sourceId: string, copy: NewSurvey, options?: CloneOptions) {
    if (!isGuid(sourceId)) return null;
    const id = await writeClonedSurvey(writeTargets, sourceId, copy, options?.rewriteText);
    return id === null ? null : storedSurvey(id);
  }

  async function saveDefinition(
    id: string,
    definition: SurveyDefinition,
    save: { readonly ifVersion: string; readonly userId: string; readonly savedAt: string },
  ): Promise<SaveOutcome> {
    if (!isGuid(id)) return { kind: "not-found" };
    return writeDefinitionSave(writeTargets, id, JSON.stringify(definition), {
      blobVersion: save.ifVersion,
      userId: save.userId,
      savedAt: save.savedAt,
    });
  }

  /**
   * The theme column has no version of its own: the stored text is read, its hash compared with
   * `ifVersion`, and the write is made only while the column still holds that text (R2).
   */
  async function saveTheme(
    id: string,
    theme: SurveyTheme,
    save: { readonly ifVersion: string; readonly savedAt: string },
  ): Promise<SaveOutcome> {
    if (!isGuid(id)) return { kind: "not-found" };
    const row = await rawTheme(id);
    if (!row) return { kind: "not-found" };
    const expectedRaw = row.theme ?? "";
    if (contentVersion(expectedRaw) !== save.ifVersion) return { kind: "conflict" };
    const outcome = await writeThemeSave(writeTargets, id, JSON.stringify(theme), {
      expectedRaw,
      savedAt: save.savedAt,
    });
    // The version of what the column holds now, which the next getTheme hashes too.
    return outcome.kind === "saved"
      ? { kind: "saved", version: contentVersion(outcome.stored) }
      : outcome;
  }

  /**
   * Every point under `surveyjsonhistory/{id}/` with its metadata, sorted in history order, then
   * paged (R9). An unknown survey has no history, whatever blobs are left under its id.
   */
  async function listHistory({ surveyId, after, limit }: HistoryQuery): Promise<HistoryPage> {
    const empty: HistoryPage = { items: [], next: null };
    if (!isGuid(surveyId)) return empty;
    const id = surveyId.toLowerCase();
    if (!(await surveyExists("history list", id))) return empty;
    const entries: HistoryEntryRecord[] = [];
    try {
      const blobs = historyContainer().listBlobsFlat({ prefix: `${id}/`, includeMetadata: true });
      for await (const blob of blobs) {
        const entry = historyEntryFromBlob(
          id,
          blob.name,
          blob.metadata,
          blob.properties.lastModified,
        );
        if (entry) entries.push(entry);
      }
    } catch (error) {
      if (statusOf(error) === 404) return empty; // no history container yet
      throw new LegacyStoreError("history list", error);
    }
    const matching = entries.sort(historyOrder).filter((e) => !after || isAfterHistory(e, after));
    const items = matching.slice(0, limit);
    const last = items.at(-1);
    return {
      items,
      next: matching.length > items.length && last ? { at: last.at, id: last.id } : null,
    };
  }

  async function getHistorySnapshot(
    surveyId: string,
    entryId: string,
  ): Promise<SurveyDefinition | null> {
    if (!isGuid(surveyId) || !isGuid(entryId)) return null;
    const id = surveyId.toLowerCase();
    if (!(await surveyExists("history read", id))) return null;
    let text: string;
    try {
      const blob = historyContainer().getBlobClient(`${id}/${entryId.toLowerCase()}`);
      text = (await blob.downloadToBuffer()).toString("utf8");
    } catch (error) {
      if (statusOf(error) === 404) return null;
      throw new LegacyStoreError("history read", error);
    }
    try {
      return definitionFromLegacy(id, text);
    } catch (error) {
      if (!(error instanceof UnmappableLegacyRowError)) throw error;
      logger.warn({ ...error.ids }, `Ignored a legacy history point. ${error.message}`);
      return {};
    }
  }

  /**
   * Reads the row raw, not through the mapping, so a survey the domain cannot represent (a NULL
   * `postid` or `resultid`) can be deleted too: erasure must reach every row (R11). The post id
   * names the results tables; without one there are none to delete.
   */
  async function deleteSurvey(id: string): Promise<boolean> {
    if (!isGuid(id)) return false;
    const [row] = await select<{ id: string; postid: string | null }>(
      "survey lookup",
      "SELECT id, postid FROM Surveys WHERE id = @id",
      (request) => request.input("id", sql.UniqueIdentifier, id),
    );
    if (!row) return false;
    return writeSurveyDeletion(
      writeTargets,
      { id: row.id, postId: row.postid },
      new Date(now()).toISOString(),
    );
  }

  /** The ids of a one-column `userid` SELECT: GUIDs only, lower-case, all-zero left out, distinct, sorted. */
  async function userIds(operation: string, text: string): Promise<string[]> {
    const rows = await select<{ userid: string | null }>(operation, text);
    const ids = rows
      .map((row) => row.userid?.toLowerCase() ?? "")
      .filter((id) => isGuid(id) && id !== ZERO_GUID);
    return [...new Set(ids)].sort();
  }

  // Not through select(): the check keeps the driver's error, whose code the log may show.
  async function sqlReady(): Promise<void> {
    await (await connected()).request().query("SELECT 1 AS ok");
  }

  const credentials = createAzureCredentialStore({
    table: apiTokensTable(legacy.surveysStorageConnectionString, patient),
    select,
  });

  // Both probes are account-level calls. A least-privilege container SAS cannot make them, so
  // /readyz would stay at 503 with such credentials. A narrower probe is open for later, with
  // least-privilege credentials (docs/architecture.md, "Open for later steps").
  async function storageReady(account: typeof surveysAccount, signal: AbortSignal) {
    await account.blobs.getProperties({ abortSignal: signal });
    await account.tables.listTables({ abortSignal: signal }).byPage({ maxPageSize: 1 }).next();
  }

  return {
    name: "azure-legacy",
    surveys: {
      getSurvey,

      async findSurveyByKey(
        key:
          | { readonly postId: string }
          | { readonly resultId: string }
          | { readonly legacyPublishId: string },
      ) {
        const [column, value] =
          "postId" in key
            ? (["postid", key.postId] as const)
            : "resultId" in key
              ? (["resultid", key.resultId] as const)
              : (["publishid", key.legacyPublishId] as const);
        if (!isGuid(value)) return null;
        const rows = await select<SurveyQueryRow>(
          "survey key lookup",
          `${SURVEY_SELECT} WHERE s.${column} = @key`,
          (request) => request.input("key", sql.UniqueIdentifier, value),
        );
        const surveys = mapRows(rows, (row) =>
          surveyFromLegacy(row, row.isproject === 1 ? "project" : "personal"),
        );
        if (rows.length > 1) {
          throw new LegacyStoreError(
            "survey key lookup",
            new Error(`${rows.length} surveys share one ${column}`),
          );
        }
        return surveys[0] ?? null;
      },

      async listSurveys(owner: SurveyOwner) {
        const ownerId = ownerIdOf(owner);
        if (!isGuid(ownerId)) return [];
        const scope = owner.kind === "project" ? IS_PROJECT_SURVEY : `NOT ${IS_PROJECT_SURVEY}`;
        const rows = await select<SurveyQueryRow>(
          "survey list",
          `${SURVEY_SELECT} WHERE s.userid = @owner AND ${scope}`,
          (request) => request.input("owner", sql.UniqueIdentifier, ownerId),
        );
        return mapRows(rows, (row) => surveyFromLegacy(row, owner.kind)).sort(surveyListOrder);
      },

      listSurveyPage,
      createSurvey,
      getDefinition,
      getTheme,
      saveDefinition,
      saveTheme,
      listHistory,
      getHistorySnapshot,
      updateSurvey,
      cloneSurvey,
      deleteSurvey,

      async listPersonalOwnerIds() {
        return userIds("personal owner list", PERSONAL_OWNERS_SELECT);
      },

      async listSurveyIds(owner: SurveyOwner) {
        const ownerId = ownerIdOf(owner);
        if (!isGuid(ownerId)) return [];
        const scope = owner.kind === "project" ? IS_PROJECT_SURVEY : `NOT ${IS_PROJECT_SURVEY}`;
        const rows = await select<{ id: string }>(
          "survey id list",
          `SELECT s.id FROM Surveys s WHERE s.userid = @owner AND ${scope}`,
          (request) => request.input("owner", sql.UniqueIdentifier, ownerId),
        );
        return rows.map((row) => row.id.toLowerCase()).sort();
      },
    },

    files: createAzureFileStore(surveysAccount.blobs, {
      container: options.filesContainer ?? FILES_CONTAINER,
      shares:
        options.legacyShares === undefined
          ? createLegacyShareReader(legacy, logger, patient)
          : options.legacyShares,
    }),

    results: createAzureResultStore({ targets: writeTargets, publishIdOf, mapRows, now }),

    views: createAzureViewStore({
      blobs: surveysAccount.blobs,
      logger,
      definitionOf: async (id) => (await getDefinition(id))?.content ?? null,
    }),
    credentials,

    users: {
      kind: "external",
      getUser: getUserById,

      async findUserByEmail(email) {
        // The legacy site stores and looks up lower-cased emails, and the database collation
        // (case-insensitive on Azure SQL by default) also finds rows stored in another case.
        // SQL only narrows the candidates; the exact case-insensitive match is checked here
        // (SQL Server would also ignore trailing spaces).
        const wanted = email.toLowerCase();
        if (wanted.trim() === "" || wanted.length > MAX_EMAIL_LENGTH) return null;
        const rows = await select<LegacyUserRow>(
          "user lookup by email",
          "SELECT id, email, displayname, blocked FROM Users WHERE email = @email",
          // varchar, like the column, so the email index can be used.
          (request) => request.input("email", sql.VarChar(MAX_EMAIL_LENGTH), wanted),
        );
        const found = rows.find((row) => row.email?.toLowerCase() === wanted);
        return found ? userFromLegacy(found) : null;
      },

      // An external directory never creates a user: the caller falls back to the claims.
      async signInUser(claims) {
        return getUserById(claims.sub);
      },

      async missingUsers(ids) {
        const asked = [...new Set(ids.filter((id) => isGuid(id)).map((id) => id.toLowerCase()))];
        const missing: string[] = [];
        for (let start = 0; start < asked.length; start += MISSING_USERS_CHUNK) {
          const chunk = asked.slice(start, start + MISSING_USERS_CHUNK);
          const names = chunk.map((_, index) => `@id${String(index)}`);
          const rows = await select<{ id: string }>(
            "user existence check",
            `SELECT id FROM Users WHERE id IN (${names.join(", ")})`,
            (request) => {
              chunk.forEach((id, index) =>
                request.input(`id${String(index)}`, sql.UniqueIdentifier, id),
              );
              return request;
            },
          );
          const found = new Set(rows.map((row) => row.id.toLowerCase()));
          missing.push(...chunk.filter((id) => !found.has(id)));
        }
        return missing;
      },
    },

    projects: {
      async listUserProjects(userId) {
        if (!isGuid(userId)) return [];
        const rows = await select<ProjectMemberQueryRow>(
          "project list",
          PROJECT_MEMBERS_SELECT,
          (request) => request.input("user", sql.UniqueIdentifier, userId),
        );
        return membershipsFromRows(rows, userId);
      },

      getUserProject,

      async listProjects() {
        return projectsFromRows(
          await select<ProjectMemberQueryRow>("all projects", ALL_PROJECT_MEMBERS_SELECT),
        );
      },

      async getProject(projectId) {
        if (!isGuid(projectId)) return null;
        const rows = await select<ProjectMemberQueryRow>(
          "project",
          `${ALL_PROJECT_MEMBERS_SELECT} WHERE m.organizationid = @project`,
          (request) => request.input("project", sql.UniqueIdentifier, projectId),
        );
        return projectsFromRows(rows)[0] ?? null;
      },

      async listMembers(projectId) {
        if (!isGuid(projectId)) return [];
        const rows = await select<MemberUserQueryRow>(
          "member list",
          PROJECT_MEMBER_USERS_SELECT,
          (request) => request.input("project", sql.UniqueIdentifier, projectId),
        );
        return membersFromRows(projectId.toLowerCase(), rows);
      },

      async createProject(project) {
        await writeProjectCreation(writeTargets, project);
        const id = project.id.toLowerCase();
        const membership = await getUserProject(project.creatorId, id);
        if (!membership) throw new Error(`Project ${id} cannot be read back after it was stored`);
        return membership;
      },

      async renameProject(projectId, name, { now: at }) {
        if (!isGuid(projectId)) return false;
        return writeProjectRename(writeTargets, projectId, name, at);
      },

      async deleteProject(projectId, { receiverId, now: at }) {
        if (!isGuid(projectId)) return null;
        const moved = await writeProjectDeletion(writeTargets, projectId, receiverId, at);
        if (moved === null) return null;
        // The project's API tokens go with it (ADR 0037). After the deletion, best effort: a token
        // of a project that is gone reaches nothing anyway.
        try {
          await credentials.revokeApiTokensOfProject(projectId, at);
        } catch (error) {
          logger.warn(
            { projectId: projectId.toLowerCase(), reason: safeErrorCategory(error) },
            "Could not revoke the API tokens of a deleted project; the project is deleted.",
          );
        }
        return moved;
      },

      async addMember(projectId, userId, role, { now: at }) {
        if (!isGuid(projectId)) return "not-found";
        return writeMemberAddition(writeTargets, projectId, userId, role, at);
      },

      async setMemberRole(projectId, userId, role, { now: at }) {
        // A user id that is not a GUID has no row (decideRoleChange's not-found).
        if (!isGuid(projectId) || !isGuid(userId)) return "not-found";
        return writeMemberRole(writeTargets, projectId, userId, role, at);
      },

      async removeMember(projectId, userId) {
        if (!isGuid(projectId) || !isGuid(userId)) return "not-found";
        return writeMemberRemoval(writeTargets, projectId, userId);
      },

      async eraseMember(projectId, userId, { now: at }) {
        // A user id that is not a GUID has no row (decideMemberErasure's not-member).
        if (!isGuid(projectId) || !isGuid(userId)) return { kind: "not-member" };
        return writeMemberErasure(writeTargets, projectId, userId, at);
      },

      async listMemberUserIds() {
        return userIds("member user list", MEMBER_USERS_SELECT);
      },

      async listUserProjectIds(userId) {
        if (!isGuid(userId)) return [];
        const rows = await select<{ organizationid: string }>(
          "user project list",
          USER_PROJECT_IDS_SELECT,
          (request) => request.input("user", sql.UniqueIdentifier, userId),
        );
        return [...new Set(rows.map((row) => row.organizationid.toLowerCase()))].sort();
      },
    },

    accounts: null,
    invitations: null,
    notices,

    readinessNames: ["sql", "surveys-storage", "results-storage"],

    async ready() {
      const signal = AbortSignal.timeout(readyTimeoutMs);
      // Each check has its own bound. A failure carries a safe category only (safeErrorCategory):
      // an error text never leaves here.
      const run = async (
        name: ReadinessName,
        check: () => Promise<void>,
      ): Promise<ReadinessCheck> => {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<ReadinessCheck>((resolve) => {
          timer = setTimeout(() => resolve({ name, ok: false, reason: "timeout" }), readyTimeoutMs);
        });
        try {
          return await Promise.race([
            check().then(
              (): ReadinessCheck => ({ name, ok: true }),
              (error: unknown): ReadinessCheck => ({
                name,
                ok: false,
                reason: safeErrorCategory(error),
              }),
            ),
            timeout,
          ]);
        } finally {
          clearTimeout(timer);
        }
      };
      return Promise.all([
        run("sql", sqlReady),
        run("surveys-storage", () => storageReady(surveysAccount, signal)),
        run("results-storage", () => storageReady(resultsAccount, signal)),
      ]);
    },

    close() {
      // mssql refuses to close a pool that is still connecting, so wait for an in-flight connect
      // (it may fail; that is fine here). Idempotent, and never rejects because of that connect.
      closing ??= (async () => {
        await connecting?.catch(() => undefined);
        await pool.close();
      })();
      return closing;
    },
  };
}
