# Data model (SQL providers)

Status: self-hosted track Step 3 (2026-10-29), with the hosted-only tables of hosted Step 8 (2026-11-25). Every table
below exists; a step that changes a table adds a migration and updates this page in the same PR.

This is the logical schema of the SQL providers: SQLite and PostgreSQL, one implementation with two dialects
([ADR 0023](../adr/0023-sqlite-driver-node-sqlite.md), [ADR 0024](../adr/0024-kysely-and-plain-sql-migrations.md)).
The self-hosted image uses it, and the hosted service moves to it in mode 1.3 ([spec-hosted.md](../../spec-hosted.md)
› Data model and mapping). The legacy Azure layout it replaces is in [legacy-data-layout.md](legacy-data-layout.md).

## Conventions

| Kind          | PostgreSQL       | SQLite                                                                   | In the code (`server/src/sql/values.ts`)                                                                                                                       |
| ------------- | ---------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GUID          | `uuid`           | `text`, lower-case                                                       | A lower-case string. A value that is not a GUID matches no row and is never sent to the database (paging cursors of surveys and history accept GUID ids only). |
| Timestamp     | `timestamptz(3)` | `text`, ISO 8601 UTC as `Date#toISOString` writes it (`…T10:00:00.000Z`) | Written as that text; read back in the same form (`isoOf`). In SQLite text order is time order.                                                                |
| Boolean       | `boolean`        | `integer`, 0 or 1                                                        | `flagOf`                                                                                                                                                       |
| JSON document | `jsonb`          | `text`                                                                   | Written as `JSON.stringify` text; read with `jsonOf`.                                                                                                          |
| Other text    | `text`           | `text`                                                                   |                                                                                                                                                                |

Two consequences of `jsonb`:

- **Key order is not kept.** PostgreSQL stores an object's keys in its own order. Nothing reads meaning into key order
  (the Creator builds its model from the JSON), but the text read back can differ from the text written. That is why a
  document's **version token is stored** (`definition_version`, `theme_version`: the SHA-256 of the JSON text
  written, as in the memory provider) and never computed from what is read back.
- **`\u0000` is refused** inside a JSON string, and PostgreSQL text holds no U+0000. The hosted migration mapping
  replaces it with U+FFFD in JSON and in the plain texts it copies.

Ids are kept as the domain gives them: survey, Post, Result, response, history entry, project and user ids are GUIDs;
file ids are 64 lower-case hex digits ([ADR 0013](../adr/0013-editor-uploads-and-files.md)).

Migrations are plain SQL, one set per dialect, `server/sql/{sqlite,postgres}/NNNN-name.sql`, with the same versions and
names in both. The table `schema_migrations` (`version` integer key, `name`, `applied_at`) records what is applied
([ADR 0024](../adr/0024-kysely-and-plain-sql-migrations.md)).

## Built

### `surveys` (0001)

One row per survey: the record, the definition and the theme. `SurveyStore` (`server/src/sql/survey-store.ts`).

| Column                | Type              | Notes                                                                                                                                                                    |
| --------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                  | GUID, primary key |                                                                                                                                                                          |
| `name`                | text              |                                                                                                                                                                          |
| `owner_user_id`       | GUID, null        | Set for a personal survey. Exactly one of the two owner columns is set (`surveys_one_owner`).                                                                            |
| `owner_project_id`    | GUID, null        | Set for a project survey. No foreign key to `projects` in the migrations (one was planned for self-hosted Step 2); hosted Step 8 decides.                                |
| `creator_id`          | GUID, null        | null for legacy rows whose creator is the all-zero GUID                                                                                                                  |
| `post_id`             | GUID, unique      | The legacy public id; the hosted compatibility layer looks surveys up by it                                                                                              |
| `result_id`           | GUID, unique      | The legacy public results id                                                                                                                                             |
| `published`           | boolean           | A new survey is published (ADR 0014 S1)                                                                                                                                  |
| `archived`            | boolean           |                                                                                                                                                                          |
| `public_results`      | boolean           |                                                                                                                                                                          |
| `store_respondent_ip` | boolean           |                                                                                                                                                                          |
| `use_cookies`         | boolean           | "Limit to one response"; set by `updateSurvey` (`settings.useCookies`)                                                                                                   |
| `legacy_publish_id`   | text, null        | 0009. The publish ID the old service gave the survey (lower-case GUID text); filled by the hosted migration, never changed by the app; index `surveys_legacy_publish_id` |
| `created_at`          | timestamp         |                                                                                                                                                                          |
| `updated_at`          | timestamp         | Moves on every record change and every definition or theme save                                                                                                          |
| `definition`          | JSON, null        | null: none stored, read as `{}`                                                                                                                                          |
| `definition_version`  | text              | The version token of `definition` (the hash of `""` when none)                                                                                                           |
| `theme`               | JSON, null        | null: none stored, read as `{}`                                                                                                                                          |
| `theme_version`       | text              | The version token of `theme`                                                                                                                                             |

Indexes: `surveys_personal_list` (`owner_user_id`, `archived`, `updated_at` desc, `id`) and `surveys_project_list`
(`owner_project_id`, …), both partial on their owner column. They serve the survey list and its keyed paging
(`listSurveyPage`: `updated_at` descending, then `id` ascending), so a page is a seek, never a scan.

A save is one statement: `update … set definition, definition_version, updated_at … where id = ? and
definition_version = ?`. No row changed means a conflict (the survey exists) or not found.

### `survey_history` (0001)

One row per saved definition. Deleted with the survey (`on delete cascade`).

| Column      | Type       | Notes                        |
| ----------- | ---------- | ---------------------------- |
| `survey_id` | GUID       | Foreign key to `surveys`     |
| `id`        | GUID       | Primary key with `survey_id` |
| `at`        | timestamp  |                              |
| `user_id`   | GUID, null | null for legacy entries      |
| `snapshot`  | JSON       | The definition saved         |

Index `survey_history_order` (`survey_id`, `at` desc, `id` desc) serves `listHistory` paging.

With `HISTORY_MAX_ENTRIES=N` (unset by default: no limit), every write that adds an entry deletes, in the same
transaction, the survey's entries beyond the newest N, in the `listHistory` order (`at` descending, then `id`
descending). A save that fails on a version conflict prunes nothing, and nothing prunes in the background
([ADR 0036](../adr/0036-history-snapshots-above-a-size-limit.md)).

### `survey_responses` (0002)

One row per stored response. Deleted with the survey (`on delete cascade`).

| Column          | Type       | Notes                                                                              |
| --------------- | ---------- | ---------------------------------------------------------------------------------- |
| `survey_id`     | GUID       | Foreign key to `surveys`                                                           |
| `id`            | GUID       | Primary key with `survey_id`: the contract's response id                           |
| `submitted_at`  | timestamp  |                                                                                    |
| `data`          | JSON       | The answers, a JSON object                                                         |
| `client_id`     | text, null | 1–256 characters (contract `ClientId`), matched exactly                            |
| `respondent_ip` | text, null | Only when the survey stores respondent addresses                                   |
| `partial`       | boolean    | A partial row (ADR 0038): written by the app, only for a response with a client id |

Index `survey_responses_order` (`survey_id`, `submitted_at`, `id`) serves `listResponsePage` (keyed paging in
submission order) and `stats`. `appendResponse` inserts with `on conflict do nothing` on the key, which makes a
repeated response id `exists`, and writes the client's marker (partial or complete) in the same transaction.

Migration 0007 adds `survey_responses_partial_clients` (`survey_id`, `client_id`, where `partial`) to find the
clients with a partial row, and `survey_responses_client` (`survey_id`, `client_id`, `submitted_at`, `id`, where
`client_id` is not null) to read a client's rows in order. `listResponsePage` folds a client's rows into runs
(`pageOfRuns`); `stats` counts complete rows only (`where partial = false`); `hasPartial` looks for a partial
marker.

### `completion_markers` (0002)

`survey_id` (FK, cascade), `client_id` (text, matched exactly), `partial` (boolean); primary key (`survey_id`,
`client_id`). `completion` reads it: no row is `none`.

### `saved_views`, `survey_layouts` and `private_questions` (0002, 0009)

| Table               | Columns                                                                                                                  | Notes                                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `saved_views`       | `survey_id`, `user_id` (GUIDs), `view` (`summary` or `table`), `state` (JSON, null), `updated_at`; primary key all three | A user's layout; a null `state` is a reset marker                                                                                                                                |
| `survey_layouts`    | `survey_id` (GUID), `kind` (`table`, `summary` or `columns`), `text` (text); primary key (`survey_id`, `kind`)           | 0009. A survey's shared layout (ADR 0040 point 4), the text verbatim; `getView`'s fallback when it parses to a JSON object. Filled by the app, the seed and the hosted migration |
| `private_questions` | `survey_id` (primary key), `names` (JSON array, no duplicates)                                                           | The questions hidden from public results                                                                                                                                         |

The view store does not check that a survey exists, so these tables have **no foreign key**; `deleteSurvey` deletes
their rows in its transaction. A clone copies none of them; "delete all results" keeps them. Saving or deleting a
shared layout writes no history and leaves the survey's `updated_at` alone (ADR 0015 R7).

0009 replaced `legacy_views` (0002: `survey_id`, `view`, `state` JSON, the old per-survey layouts as the fallback of
a user's view): its rows moved into `survey_layouts` as text and the table was dropped.

### `projects` and `project_members` (0002)

**`projects`**: `id` (GUID, primary key), `name`, `creator_id` (GUID, null), `created_at`. The creator is the project's
`ownerId` while they have a membership row (R2); removing or erasing the creator clears `creator_id`, so a creator
added again is not the owner again.

**`project_members`**: `project_id` (FK, cascade), `user_id` (GUID), `role` (`admin` or `user`), `created_at`,
`updated_at`; primary key (`project_id`, `user_id`). One row per user: the hosted migration merges the legacy store's
repeated rows (an admin row wins). Index `project_members_user` serves a user's projects.

The project store asks the provider set's **user directory** whether each member's user exists and what it is called:
with `USER_DIRECTORY=local` one batched read of `users` on the store's own transaction, otherwise the memory
directory. A row whose user the directory does not know
is an orphan (R11): counted in `memberCount`, neither listed nor an admin. Projects and members are sorted in the code
with the shared orderings, because SQL's `lower()` and collations differ from JavaScript's.

The last-admin rule, member erasure, adding a member and project deletion run in one transaction each. On PostgreSQL
the project row is locked first (`select … for update`), so two role changes of one project are decided one after the
other; on SQLite every transaction already runs alone. `deleteProject` moves the project's surveys to the receiver's
personal scope (`updated_at` = now; id, creator, published, archived and settings unchanged) and deletes the project
with its members.

### `files` (0003, 0009)

The metadata of stored files ([ADR 0025](../adr/0025-file-storage-for-the-sql-providers.md)); the bytes are in the
byte store (`FILE_STORE`: a folder or an S3 bucket) under `{survey id}/{file id}`, or `uploads/{file id}` for an editor
file of no survey.

| Column          | Type              | Notes                                                                                   |
| --------------- | ----------------- | --------------------------------------------------------------------------------------- |
| `id`            | text, primary key | 64 lower-case hex digits ([ADR 0013](../adr/0013-editor-uploads-and-files.md)), checked |
| `survey_id`     | GUID, nullable    | No foreign key: the service deletes a survey's files first (R10)                        |
| `owner_user_id` | GUID, nullable    | 0009. The uploader of an editor file of no survey; no foreign key                       |
| `kind`          | text              | `asset` (editor) or `response` (respondent)                                             |
| `name`          | text              | The uploaded name                                                                       |
| `content_type`  | text              | One of the allowed types, or `application/octet-stream`                                 |
| `size`          | bigint / integer  | Bytes                                                                                   |
| `created_at`    | timestamp         |                                                                                         |

Exactly one of `survey_id` and `owner_user_id` is set (a check). `application/octet-stream` is the type of a respondent
file or an editor file of no survey that is not an allowed type.

Index `files_survey` (`survey_id`, `kind`) serves `usage` (the quota), per-survey deletes and asset copies. A new
file's row is written before its bytes and read again after them (a delete in between removes the bytes too); a delete
removes the bytes, then the rows, so a failed delete can be retried.

An editor file of no survey (`uploadLegacyFile`, [ADR 0040](../adr/0040-bridge-access-key-actions.md) point 3) has
`owner_user_id` instead of `survey_id`, kind `asset`, and a random id (64 hex digits, no survey or user id in it); a
`legacy_files` row (`asset`, a random lower-case GUID, the form the old service gave its uploads) names it, so
`getLegacyFile` serves it by that public name, with its stored type. The survey operations (`getFile`,
`deleteFile`, `usage`, per-survey deletes and copies) never see it; the account erasure deletes a user's files by index
`files_owner` (`owner_user_id`). Migration 0009 made `survey_id` nullable: on SQLite by rebuilding `files` and
`legacy_files` (`legacy_files` first, so dropping the old `files` cascades to nothing), keeping every row.

### `users` and `password_links` (0004, 0010)

The accounts of the local user directory (`USER_DIRECTORY=local`,
[ADR 0026](../adr/0026-revoking-stateless-sessions-with-an-epoch.md)). `pnpm seed` loads the fixture users here as
active accounts without a password (a blocked one disabled), and the seed's instance admin, Ivy Instance
(`instance-admin@example.com`), also when the directory is `memory`. A seed row replaces an account with its id or
email.

| Column                 | Type              | Notes                                                                                               |
| ---------------------- | ----------------- | --------------------------------------------------------------------------------------------------- |
| `id`                   | GUID, primary key | The user id of projects, members and sessions                                                       |
| `email`                | text, unique      | Lower-case                                                                                          |
| `display_name`         | text              |                                                                                                     |
| `instance_role`        | text              | `admin` or `user`                                                                                   |
| `status`               | text              | `invited`, `active` or `disabled`. Only `active` signs in; `disabled` is a blocked user             |
| `password_hash`        | text, null        | An argon2id PHC string; null before a password is set                                               |
| `must_change_password` | boolean           | The first admin from `ADMIN_PASSWORD`: every operation but three answers `401` until then           |
| `session_epoch`        | integer           | Starts at 0; raised by each password change and set-password link. Sessions must match it           |
| `site_blocked`         | boolean           | 0010. The site blocks the account (set at hosted sign-in); blocks like `disabled`, status unchanged |
| `licence_expires_at`   | timestamp, null   | 0010. When the licence ends, as the site reported it at sign-in                                     |
| `created_at`           | timestamp         |                                                                                                     |
| `last_sign_in_at`      | timestamp, null   | The last password sign-in (not written under `READ_ONLY=true`)                                      |

**`password_links`**: `token_hash` (text, primary key: the SHA-256 of the token, base64url; the token itself is never
stored), `user_id` (FK to `users`, cascade), `purpose` (`setup`, `invitation` or `reset`), `created_at`,
`expires_at`, `used_at` (null until used). Index `password_links_user` (`user_id`). A link is used by one
`UPDATE … WHERE used_at IS NULL AND expires_at > now RETURNING user_id`, so two uses at once cannot both succeed.
An instance admin's new user gets an `invitation` link, a reset a `reset` link (and the user's earlier unused links
are marked used); links expire after 7 days. The first admin's setup link is not a row: there is no account to point at yet, and the token lives in the server's
memory.

### `user_identities` and `project_invitations` (0005)

An account's sign-in identities at Google, GitHub, Facebook and surveyjs.io, and members added by email before they
have an account (`USER_DIRECTORY=local`). The hosted `profiles` directory (mode 1.3) keeps its users in `users` too
(built above); its blocked flag from UserInfo (ADR 0022) is `status` `disabled`, and the columns it does not use stay at
their defaults. `pnpm seed` adds one invitation: `invited@example.com` for Marketing, as a user.

**`user_identities`**: `provider` (`surveyjs`, `google`, `github` or `facebook`), `subject` (the provider's id of the
person), `user_id` (FK to `users`, cascade), `email` (null; lower-case, as the provider gave it when the identity was
linked), `email_verified` (boolean), `created_at`; primary key (`provider`, `subject`), so one identity belongs to one
account. Index `user_identities_user` (`user_id`).

**`project_invitations`**: `project_id` (FK to `projects`, cascade), `email` (lower-case), `role` (`admin` or `user`),
`invited_by` (GUID, no foreign key), `created_at`; primary key (`project_id`, `email`). Index
`project_invitations_email` (`email`). The table is not called `invitations`: that word already names a password-link
purpose and an account status. At a user's sign-in with that email, one transaction turns each invitation into a
`project_members` row with its role (none when the user is already a member) and deletes it.

### `api_tokens` (0006)

Bearer credentials for the API (ADR 0037). Only the SHA-256 hash of the value is stored, never the value.

**`api_tokens`**: `id` (GUID, primary key), `creator_id` (GUID, no foreign key: users are external to the table),
`project_id` (GUID, null; FK to `projects`, cascade: a token with a project is scoped to it and goes with it), `name`,
`token_hash` (unique), `last_four` (the last four characters of the value, to tell tokens apart), `created_at`,
`last_used_at` (null), `revoked_at` (null). Index `api_tokens_creator` (`creator_id`, `project_id`). A revoked token
keeps its row, so a presented value answers as revoked, not unknown.

### `legacy_files` (0008)

Files under the old service's names ([ADR 0039](../adr/0039-bridge-public-actions.md) point 3), which sites still
reference: `kind` (`asset`, an editor image, or `response`, a respondent upload), `legacy_name` (as stored, case
included), `file_id` (FK to `files`, cascade: deleting the file deletes its names); primary key (`kind`,
`legacy_name`); index `legacy_files_file` (`file_id`). `getFileByLegacyName` reads the file through it, with the legacy
name as the file's name and the type of its extension as its content type (`application/octet-stream` without one, for
an unknown extension, and for HTML and script); an editor file of no survey keeps its stored type. A name that is not one path segment of letters, digits, `.`, `-` and
`_` (at most 100 characters, not only dots) is unknown without a query. The hosted migration fills the table;
`pnpm seed` adds the fixtures' two files as `files` rows of the all-zero survey (their ids are derived from kind and
name, so a second seed replaces them), with their bytes in the byte store, when `FILES_PATH` or `FILE_STORE` is set;
otherwise it skips them and says so.

### Hosted-only tables (0011)

Migration `0011-hosted-archives-and-keys` adds three tables for the hosted edition. They exist in every database (one
migration history) and stay empty and unused in the self-hosted image. None has a foreign key to `users`, as
`api_tokens.creator_id`: users are external to the tables, and the archives outlive their surveys.

#### `legacy_access_keys`

The keys of the old API, hashed ([ADR 0037](../adr/0037-access-keys-and-api-tokens.md)): `key_hash` (primary key: the
SHA-256 of the lower-cased value), `user_id` (GUID), `last_four` (the last four characters, so the API tokens page can
tell keys apart), `created_at`, `revoked_at` (null). Index `legacy_access_keys_user` (`user_id`, `created_at`). A
user's key is their newest row by (`created_at` desc, `key_hash` desc). Revoking a key revokes every unrevoked row of
the user, and a revoked row stays, so a presented value answers as revoked, not unknown. A replace (`POST
/me/credential` with a legacy key) revokes the key and adds a row with a new 32-digit hexadecimal key. On PostgreSQL
the writes take a per-user advisory lock. The hosted migration fills the table; `pnpm seed` fills it with the
fixtures' keys (demo data).

#### `survey_events`

`id` (primary key), `survey_id` (GUID, no foreign key: the log outlives the survey), `type`, `at`, `payload` (JSON,
null). Index `survey_events_survey` (`survey_id`, `at`). Shaped as a general audit table; the hosted migration fills it
from the legacy event log. Studio does not read it.

#### `deleted_responses`

The copies the old service kept when a response was deleted: `survey_id`, `response_id`, `deleted_at`, `response`
(JSON); primary key (`survey_id`, `response_id`); index `deleted_responses_deleted_at` (`deleted_at`). The hosted
migration fills it and Studio does not read it. `pnpm purge:deleted-responses --before <date>` deletes the rows before
a date (a dry run unless `--apply`; [Operations](../operations.md#purging-the-deleted-response-copies)).

#### `migration_state`

The hosted migration tool's own state: `key` (primary key), `value` (JSON), `updated_at`. One row per remembered item
(the current run, the high-water marks, the surveys already copied). Hosted only: the table is empty and unused in any
other deployment, and Studio does not read it.

## Mapping to the provider interfaces

| Interface (`server/src/providers/types.ts`) | Tables                                                   | State           |
| ------------------------------------------- | -------------------------------------------------------- | --------------- |
| `SurveyStore`                               | `surveys`, `survey_history`                              | Built           |
| `ResultStore`                               | `survey_responses`, `completion_markers`                 | Built           |
| `ViewStore`                                 | `saved_views`, `survey_layouts`, `private_questions`     | Built           |
| `ProjectStore`                              | `projects`, `project_members`, (`surveys` for the moves) | Built           |
| `FileStore`                                 | `files`, `legacy_files` and the byte store               | Built           |
| `UserDirectory`, `LocalAccountStore`        | `users`, `password_links`, `user_identities`             | Built (`local`) |
| `InvitationStore`                           | `project_invitations`                                    | Built (`local`) |
| `CredentialStore`                           | `api_tokens`, `legacy_access_keys`                       | Built           |

With `USER_DIRECTORY=memory` (the default for `sqlite` and `postgres`) the SQL providers keep the **users** in memory
(the memory provider's, seeded by `MEMORY_SEED`). The server says so at start-up and refuses `NODE_ENV=production`
with them; `USER_DIRECTORY=local` keeps them in `users`.
