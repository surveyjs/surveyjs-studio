import { privateAnswers, type PrivateAnswers } from "@surveyjs-studio/column-layout";
import { parseStoredJson } from "@surveyjs-studio/legacy-json";
import { answerNamesOf, questionsOf } from "../../results/definition.js";
import { isUploadLegacyName } from "../../domain/legacy-file.js";
import { FILE_ID_PATTERN, surveyIdOfFile } from "../../domain/file-id.js";
import type {
  FileKind,
  HistoryEntryRecord,
  LayoutKind,
  ProjectMembership,
  ProjectRecord,
  SurveyDefinition,
  SurveyRecord,
  SurveyResponse,
  StoredFileRecord,
  SurveyTheme,
  User,
} from "../../domain/types.js";
import type { LegacyWarningLogger } from "./index.js";
import type {
  LegacyLicenceRow,
  LegacyOrganizationRow,
  LegacyOrganizationUserRow,
  LegacyResultEntity,
  LegacySurveyRow,
  LegacyUserRow,
} from "./rows.js";
import { GUID } from "../../domain/guid.js";
import type { ResultsPrivacy } from "../types.js";

/**
 * Pure legacy -> domain mapping. Rules: docs/architecture/legacy-data-layout.md section 9.
 * NULL columns get defaults where the domain can still represent the row; otherwise the mapping
 * throws UnmappableLegacyRowError, which carries only row ids, so a caller can skip the row.
 */

const ZERO_GUID = "00000000-0000-0000-0000-000000000000";
const EPOCH = new Date(0);

/** A legacy row the domain cannot represent. `ids` holds lower-case row ids only, never content. */
export class UnmappableLegacyRowError extends Error {
  constructor(
    readonly ids: Readonly<Record<string, string>>,
    reason: string,
  ) {
    super(`Legacy row cannot be mapped: ${reason}`);
    this.name = "UnmappableLegacyRowError";
  }
}

const guid = (value: string): string => value.toLowerCase();

/** A GUID with dashes, in any case: the only id form the legacy stores hold. */
export const isGuid = (value: string): boolean => GUID.test(value);

const flag = (value: number | null): boolean => value === 1;

/**
 * `Surveys.ispublished`: only 0 is unpublished. An empty (NULL) flag, which every survey has until
 * its first Publish or Unpublish, means published, as the old run page treats it (ADR 0014 S1).
 */
export const publishedFlag = (value: number | null): boolean => value !== 0;

export function surveyFromLegacy(
  row: LegacySurveyRow,
  ownerKind: "personal" | "project",
): SurveyRecord {
  const id = guid(row.id);
  const required = (column: "userid" | "postid" | "resultid"): string => {
    const value = row[column];
    if (value === null) throw new UnmappableLegacyRowError({ surveyId: id }, `NULL ${column}`);
    return guid(value);
  };
  const ownerId = required("userid");
  const postId = required("postid");
  const resultId = required("resultid");
  const creatorId = row.creatorid === null ? ZERO_GUID : guid(row.creatorid);
  const createdAt = row.createdat ?? row.timestamp ?? EPOCH;
  const updatedAt = row.timestamp ?? row.createdat ?? EPOCH;
  return {
    id,
    name: row.name ?? "",
    owner:
      ownerKind === "personal"
        ? { kind: "personal", userId: ownerId }
        : { kind: "project", projectId: ownerId },
    creatorId: creatorId === ZERO_GUID ? null : creatorId,
    postId,
    resultId,
    legacyPublishId: row.publishid === null ? null : guid(row.publishid),
    published: publishedFlag(row.ispublished),
    archived: flag(row.isarchived),
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    settings: {
      publicResults: flag(row.allowaccessresult),
      // The legacy reader parses this varchar column with GetValue<bool>: only "1" is true.
      storeRespondentIp: row.storeipaddress === "1",
      useCookies: flag(row.usecookies),
    },
  };
}

/** The JSON object in `text`; empty text is `{}`; anything else throws with the survey id only. */
function objectFromLegacy(surveyId: string, text: string, what: string): Record<string, unknown> {
  if (text.trim() === "") return {};
  const read = parseStoredJson(text);
  if (read === undefined) {
    throw new UnmappableLegacyRowError({ surveyId: guid(surveyId) }, `${what} is not JSON`);
  }
  const parsed = read.value;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new UnmappableLegacyRowError(
      { surveyId: guid(surveyId) },
      `${what} is not a JSON object`,
    );
  }
  return parsed as Record<string, unknown>;
}

/**
 * A survey definition from the text of its `surveyjson` blob (layout section 3.2). An empty blob
 * is an empty survey; text that is not a JSON object cannot be represented.
 */
export function definitionFromLegacy(surveyId: string, text: string): SurveyDefinition {
  return objectFromLegacy(surveyId, text, "definition");
}

/**
 * A survey theme from the `Surveys.theme` column (layout section 3.3). NULL or empty text is no
 * theme (`{}`). Text that is not a JSON object is reported to `logger` with the survey id only
 * and read as `{}`, so one damaged theme does not break the survey.
 */
export function themeFromLegacy(
  surveyId: string,
  text: string | null,
  logger: LegacyWarningLogger,
): SurveyTheme {
  if (text === null) return {};
  try {
    return objectFromLegacy(surveyId, text, "theme");
  } catch (error) {
    if (!(error instanceof UnmappableLegacyRowError)) throw error;
    logger.warn({ ...error.ids }, `Ignored a legacy survey theme. ${error.message}`);
    return {};
  }
}

/** ISO 8601 UTC as `savedat` holds it (Date.toISOString, milliseconds optional). */
const SAVED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/**
 * A history entry from a blob of container `surveyjsonhistory` (layout section 3.4, ADR 0012 R8).
 * Only `{surveyId}/{pointId}` with a GUID point id is an entry of that survey; any other name
 * (the root-level points of the current legacy port, deeper paths) gives null. The time is the
 * `savedat` metadata when it is ISO 8601 UTC, else the blob's last-modified time; the user is the
 * `userid` metadata when it is a GUID, else null (legacy points carry no metadata).
 */
export function historyEntryFromBlob(
  surveyId: string,
  name: string,
  metadata: Readonly<Record<string, string>> | undefined,
  lastModified: Date,
): HistoryEntryRecord | null {
  const prefix = `${guid(surveyId)}/`;
  // (Not startsWith: the folder's read-only lint rule refuses calls named start….)
  if (name.slice(0, prefix.length) !== prefix) return null;
  const pointId = name.slice(prefix.length);
  if (!isGuid(pointId)) return null;
  const savedAt = metadata?.savedat;
  const at =
    savedAt !== undefined && SAVED_AT.test(savedAt) && Number.isFinite(Date.parse(savedAt))
      ? new Date(savedAt)
      : lastModified;
  const userId = metadata?.userid;
  return {
    id: guid(pointId),
    at: at.toISOString(),
    userId: userId !== undefined && isGuid(userId) ? guid(userId) : null,
  };
}

const isFileKind = (value: string | undefined): value is FileKind =>
  value === "asset" || value === "response";

/** The `name` metadata decoded (it is URI-encoded: metadata is ASCII only); null when unreadable. */
function decodedFileName(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return decodeURIComponent(value) || null;
  } catch {
    return null;
  }
}

/**
 * Where the users' editor files of no survey are, in the files container: `uploads/{legacyName}`,
 * the file id and the owner in the blob's `fileid` and `owner` metadata (the name is public, so it
 * does not name the owner).
 */
export const UPLOADS_PREFIX = "uploads/";

/**
 * A stored file from a blob of the files container (Step 7, R2). Only `{surveyId}/{fileId}` in
 * lower case, with the survey part equal to the one the id names, is a survey's file; a user's
 * editor file of no survey (`saveUserFile`) is `uploads/{legacyName}` (a lower-case GUID), its id
 * in metadata `fileid`, and has no survey. Only a blob with a known `kind` metadata, a content
 * type and a length is a file. Other blobs give null (treated as missing). The name is the decoded
 * `name` metadata, else the file id; the time is the `createdat` metadata when it is ISO 8601 UTC,
 * else the epoch.
 */
export function fileRecordFromBlob(
  blobName: string,
  properties: {
    readonly contentType?: string | undefined;
    readonly contentLength?: number | undefined;
  },
  metadata: Readonly<Record<string, string | undefined>> | undefined,
): StoredFileRecord | null {
  const slash = blobName.indexOf("/");
  const folder = blobName.slice(0, slash + 1);
  const upload = folder === UPLOADS_PREFIX;
  if (upload && !isUploadLegacyName(blobName.slice(slash + 1))) return null;
  const id = upload ? (metadata?.fileid ?? "") : blobName.slice(slash + 1);
  if (slash < 0 || !FILE_ID_PATTERN.test(id)) return null;
  const surveyId = upload ? null : surveyIdOfFile(id);
  if (surveyId !== null && folder !== `${surveyId}/`) return null;
  const kind = metadata?.kind;
  const { contentType, contentLength } = properties;
  if (!isFileKind(kind) || !contentType || contentLength === undefined) return null;
  const createdAt = metadata?.createdat;
  return {
    id,
    surveyId,
    kind,
    name: decodedFileName(metadata?.name) ?? id,
    contentType,
    size: contentLength,
    createdAt:
      createdAt !== undefined && SAVED_AT.test(createdAt) && Number.isFinite(Date.parse(createdAt))
        ? new Date(createdAt).toISOString()
        : EPOCH.toISOString(),
  };
}

/**
 * A stored response from a `post{postId}` row. A `result` the old reader could not read (strict or
 * its lenient syntax), or not a JSON object, cannot be represented: the mapping throws UnmappableLegacyRowError naming the row id.
 */
export function responseFromLegacy(entity: LegacyResultEntity): SurveyResponse {
  const id = guid(entity.id);
  const read = parseStoredJson(entity.result);
  if (read === undefined) {
    throw new UnmappableLegacyRowError({ responseId: id }, "result is not JSON");
  }
  const data = read.value;
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new UnmappableLegacyRowError({ responseId: id }, "result is not a JSON object");
  }
  return {
    id,
    submittedAt: entity.happendat.toISOString(),
    data: data as Record<string, unknown>,
    ...(entity.clientid ? { clientId: entity.clientid } : {}),
    ...(entity.ipaddress ? { respondentIp: entity.ipaddress } : {}),
    partial: entity.ispartialcompleted === true,
  };
}

export function userFromLegacy(row: LegacyUserRow): User {
  const email = row.email ?? "";
  const displayName = row.displayname?.trim() ? row.displayname : email;
  return { id: guid(row.id), email, displayName, blocked: flag(row.blocked) };
}

/**
 * A project from its `Organizations` row and every `OrganizationUsers` row of it. Legacy has no
 * owner or creation column (layout 3.12, 9.3). The owner is the creator while still a member (R2):
 * the user of the creator's membership row (its id equals the project id), else null; no other
 * member is promoted to owner. The creation time is the creator row's `happendat`, else the
 * project's `happendat` (which moves on a legacy rename), else the epoch.
 */
export function projectFromLegacy(
  org: LegacyOrganizationRow,
  members: readonly LegacyOrganizationUserRow[],
): ProjectRecord {
  const id = guid(org.id);
  if (members.length === 0) {
    throw new UnmappableLegacyRowError({ organizationId: id }, "project without members");
  }
  const creator = members.find((row) => guid(row.id) === id);
  return {
    id,
    name: org.name ?? "",
    ownerId: creator ? guid(creator.userid) : null,
    createdAt: (creator?.happendat ?? org.happendat ?? EPOCH).toISOString(),
    memberCount: members.length,
  };
}

/** The membership of one `OrganizationUsers` row in a project built by projectFromLegacy. */
export function membershipFromLegacy(
  project: ProjectRecord,
  member: LegacyOrganizationUserRow,
): ProjectMembership {
  const normalised = member.role?.toLowerCase();
  if (normalised !== "admin" && normalised !== "user") {
    throw new UnmappableLegacyRowError(
      { membershipId: guid(member.id), organizationId: guid(member.organizationid) },
      member.role === null ? "NULL project role" : "unknown project role",
    );
  }
  return { project, role: normalised };
}

/**
 * The expiry of each licence of a user, as the legacy licence list resolves it (layout section
 * 3.15): a developer seat (non-empty `parentlicenseid`) takes its parent's expiry; any other
 * licence keeps its own. NULL stays null. A seat whose parent row is missing throws, because the
 * legacy site then fails the whole check and shows no dialog.
 */
export function licenceExpiriesFromLegacy(rows: readonly LegacyLicenceRow[]): (Date | null)[] {
  return rows.map((row) => {
    const parent = row.parentlicenseid === null ? ZERO_GUID : guid(row.parentlicenseid);
    if (parent === ZERO_GUID) return row.expirationdate;
    if (row.parentid === null) {
      throw new UnmappableLegacyRowError(
        { licenceId: guid(row.id) },
        "developer seat without its parent licence",
      );
    }
    return row.parentexpirationdate;
  });
}

/**
 * The surveys-account container of each shared results layout kind (layout section 3.10; ADR 0040
 * point 4): the old service's per-survey layouts, one append blob `{surveyId}` (lower case) each.
 */
export const LAYOUT_CONTAINERS_BY_KIND: Readonly<Record<LayoutKind, string>> = {
  table: "surveyresulttablestate",
  summary: "surveyresultsummarystate",
  columns: "surveyresultcolumns",
};

/**
 * The names of the questions a legacy `surveyresultpermissions` blob hides from public results: the
 * `name` of each element that is a plain object with a non-empty string `name` and `isPublic` exactly
 * `false`, first occurrence only, in array order. Anything else counts as public. Strips one leading
 * byte-order mark; null when the text is not a JSON array.
 */
export function privateQuestionsFromLegacy(text: string): string[] | null {
  const value = permissionsListFromLegacy(text);
  if (value === null) return null;
  const names: string[] = [];
  for (const element of value) {
    if (typeof element !== "object" || element === null || Array.isArray(element)) continue;
    const { name, isPublic } = element as Record<string, unknown>;
    if (typeof name === "string" && name !== "" && isPublic === false && !names.includes(name)) {
      names.push(name);
    }
  }
  return names;
}

/**
 * A legacy `surveyresultpermissions` text as a list (one BOM stripped), read as the old service read
 * it (strict JSON, else its reader's lenient syntax); null when no JSON array.
 */
export function permissionsListFromLegacy(text: string): unknown[] | null {
  const value = parseStoredJson(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)?.value;
  return Array.isArray(value) ? (value as unknown[]) : null;
}

/** A setting of the old public results that can be unreadable. */
export type PublicResultsSetting = "permissions" | "columns";

/**
 * The names a survey's public results hide, by the old public results' rule (`privateAnswers`),
 * from the texts of its `surveyresultpermissions` and `surveyresultcolumns` blobs (null: no blob;
 * a layout text that is empty or blank is none too; one BOM stripped from each) among
 * `answerNames`. `unreadable` names each setting the old calculation failed on (a caller turns
 * public results off for it); the names then follow the rule as if that setting were absent.
 */
export function privateAnswersFromLegacy(
  permissionsText: string | null,
  layoutText: string | null,
  answerNames: Iterable<string>,
): PrivateAnswers & { unreadable: PublicResultsSetting[] } {
  const unreadable: PublicResultsSetting[] = [];
  let permissions: unknown[] | undefined;
  if (permissionsText !== null) {
    const list = permissionsListFromLegacy(permissionsText);
    if (list === null) unreadable.push("permissions");
    else permissions = list;
  }
  let layout: unknown;
  if (layoutText !== null && layoutText.trim() !== "") {
    const read = parseStoredJson(
      layoutText.charCodeAt(0) === 0xfeff ? layoutText.slice(1) : layoutText,
    );
    layout = read === undefined ? null : read.value;
  }
  const names = [...answerNames];
  let result = privateAnswers(permissions, layout, names);
  if (result === null) {
    unreadable.push("columns");
    result = privateAnswers(permissions, undefined, names)!;
  }
  return { ...result, unreadable };
}

/**
 * Studio's private questions on the old stores (`ViewStore.getResultsPrivacy`), by the old public
 * results' rule (`privateAnswersFromLegacy`) on the permissions and column layout texts (as
 * there), among the definition's question names and answer keys (`answerNamesOf`). `lockedQuestions`:
 * with both settings, the definition's questions the layout does not list.
 */
export function resultsPrivacyFromLegacy(
  permissionsText: string | null,
  layoutText: string | null,
  definition: SurveyDefinition,
): ResultsPrivacy & { unreadable: PublicResultsSetting[] } {
  const questions = questionsOf(definition).map(({ name }) => name);
  const rule = privateAnswersFromLegacy(
    permissionsText,
    layoutText,
    new Set([...questions, ...answerNamesOf(definition)]),
  );
  const listed = rule.listedUnderPermissions;
  return {
    privateQuestions: rule.privateNames,
    publicOnly: rule.publicOnly,
    lockedQuestions: listed === null ? [] : questions.filter((name) => !listed.has(name)),
    unreadable: rule.unreadable,
  };
}

/**
 * The permissions blob text for a list of private names, in the old service's full form (what its
 * Summary saved): each of `questionNames` (the definition's) with `isPublic` true or false, then
 * the other names of the `stored` text (one BOM stripped; ignored when no JSON array), then the
 * other private names. A stored name the definition does not have is public unless now private;
 * with `keepStoredMarks` (the survey has an old results layout, where a name the list does not
 * mark public is private) it keeps its stored mark instead: public only when stored exactly
 * `isPublic: true` (and never `false`) and not now private, so a list that leaves a stored private
 * name out (an old-API caller sends its private names only) never makes it public. With both old
 * settings only a name marked public is public, so a list of private entries only would make
 * every answer private.
 */
export function privateQuestionsToLegacy(
  names: readonly string[],
  questionNames: readonly string[] = [],
  stored: string | null = null,
  keepStoredMarks = false,
): string {
  const hidden = new Set(names);
  const questions = new Set(questionNames);
  const storedNames: string[] = [];
  const storedPublic = new Set<string>();
  const storedPrivate = new Set<string>();
  for (const element of (stored === null ? null : permissionsListFromLegacy(stored)) ?? []) {
    if (typeof element !== "object" || element === null || Array.isArray(element)) continue;
    const { name, isPublic } = element as Record<string, unknown>;
    if (typeof name !== "string" || name === "") continue;
    storedNames.push(name);
    if (isPublic === true) storedPublic.add(name);
    else storedPrivate.add(name);
  }
  const isPublic = (name: string) =>
    !hidden.has(name) &&
    (questions.has(name) ||
      !keepStoredMarks ||
      (storedPublic.has(name) && !storedPrivate.has(name)));
  const written = new Set([...questionNames, ...storedNames, ...names]);
  return JSON.stringify([...written].map((name) => ({ name, isPublic: isPublic(name) })));
}
