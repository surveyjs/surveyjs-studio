# Hosted migration: running the tool

`migrate:hosted` copies the data of today's service from the old stores into Studio's database and file store, checks
the copy, and keeps it current until the switch. The decisions behind it are in
[ADR 0044](../adr/0044-the-hosted-migration-tool.md); the order of the whole cutover is in
[ADR 0042](../adr/0042-one-switch-to-the-new-server.md). The old stores are only read: nothing the tool does can change
them. In the switch window, the guided script of [Hosted cutover](hosted-cutover.md) runs the final commands.

## Where it runs

- **On the new server,** in the hosted image: `surveyjs-studio migrate-hosted <command> [options]`. The bytes then cross
  the network once, into the new server's object storage.
- **From a checkout,** for development and tests: `pnpm migrate:hosted <command> [options]`.

Both run the same code. `--help` prints the usage.

On the server the command runs in a one-off container of the hosted image, next to the running app. The two env files
(`--source`, `--target`) and the folders for `--report` and `--dump` live in one private folder on the host, mounted
into the container; the paths given to the flags are the paths inside it. With the deployment's Compose file, for
example:

```sh
docker compose run --rm -v /srv/migration:/migration <the app service> \
  surveyjs-studio migrate-hosted copy --source /migration/source.env --target /migration/target.env \
  --report /migration/reports/copy.json
```

The image runs as the user `node` (uid 1000): the mounted folder must be writable by it. The target file names the same
database and bucket as the app's own settings; a progress line goes to the error output at the end of every phase, so
run long commands under `nohup` or in a terminal multiplexer, and keep their output with the report.

## The settings

**The source** (the old stores) comes from three variables. Given `--source`, they come from that file only: the
environment's are not used (in the hosted image the app's own read-write settings are in the environment, and must not
stand in for the file's read-only ones; the tool prints a note naming any it ignores). Without `--source` they come from
the environment.

| Variable                                   | What it is                                                     |
| ------------------------------------------ | -------------------------------------------------------------- |
| `LEGACY_SQL_CONNECTION_STRING`             | The old database                                               |
| `LEGACY_SURVEYS_STORAGE_CONNECTION_STRING` | The old storage account of definitions, history and event logs |
| `LEGACY_RESULTS_STORAGE_CONNECTION_STRING` | The old storage account of responses                           |

Use read-only credentials: a read-only SQL login, and storage and file-share access that can read and list only. The
tool never writes, but a credential that cannot write is a second guard. For the local replica use
`--source docker/azurite.env`.

Every command but `wipe` prints the source it opened, by names only (the SQL server and database, the two storage
accounts; never a key or a password), and first checks that every store it reads answers: the file shares, the
containers and the event table every source holds, and the results account's table list. One that does not answer is
named and the command refuses (exit 2) before anything is written: credentials that cannot read the file shares would
otherwise read as "no file", and the copy would take none. It also refuses a results account that lists no response
table while the SQL database holds surveys, and a remote source whose two storage settings name the same account: a
wrong results account that exists would read as "no responses". `copy` records the source in the target; `verify`,
`delta` and `reconcile` refuse (exit 2) another one, so a `reconcile` against the wrong stores cannot remove what they
lack. The names are the same for a read-only and a read-write login to the same stores. A target copied before sources
were recorded takes the source of its next run, with a printed note. That does not make it current: any target the
tool copied before 2026-11-26 must be wiped and copied again. It holds private lists from the old rule, response ids
taken from a field of the row, times put in for rows without one, no published-snapshot entries, and event payloads
with respondent addresses.

`plan` and `copy` also print the SQL server's offset from UTC and the defaults of the change-time columns: the
high-water marks assume the database stamps those times on UTC. `copy` refuses (exit 2) when a default takes the
server's local time and the server is not on UTC, before the target is opened. A server whose time zone is on UTC in
winter but keeps daylight saving time passes this check in winter with such defaults, and its times move an hour at
the change: run the copy and the window on the same side of a change, or ask the SurveyJS team. A default the login
may not read (`unreadable`: it lacks VIEW DEFINITION) and a trigger that sets the times are not checked: confirm them
by hand.

**The target** comes from the file given to `--target`; the environment is not used, so a shell that happens to hold
the production settings cannot reach production by mistake.

| Variable                        | What it is                                             |
| ------------------------------- | ------------------------------------------------------ |
| `STORAGE_PROVIDER`              | `sqlite` or `postgres`                                 |
| `SQLITE_PATH` or `DATABASE_URL` | The database file, or the PostgreSQL connection string |
| `FILE_STORE`                    | `local` or `s3`                                        |
| `FILES_PATH` or the `S3_*`      | The files folder, or the bucket settings               |

`plan` opens no target. Without `--target`, `copy` uses a scratch target: a SQLite database and a files folder in a new
temporary folder, which the tool prints and leaves in place. `verify`, `delta`, `reconcile` and `wipe` need `--target`:
they act on what a copy already put there, and a scratch target is empty. `delta` and `reconcile` also refuse a target
whose `copy` has not finished (a stopped copy is run again until it ends with `copy: done`): what it never reached, no
`delta` would read.

## Commands

| Command     | What it does                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------- |
| `plan`      | Counts what a copy would move and estimates its size and time. Writes nothing to the target.       |
| `copy`      | Copies everything (or the sample). A stopped run is resumed by running the same command again.     |
| `delta`     | Copies what changed in the source since the last `copy` or `delta`.                                |
| `reconcile` | Removes from the target what the source deleted, and maps again surveys that a deletion changed.   |
| `verify`    | Compares the target with the source as of the high-water marks. Exit 1 on any difference.          |
| `wipe`      | Empties the target: every table but `schema_migrations`, and every stored file. Needs `--confirm`. |
| `status`    | Shows what the migration recorded in the target ([`status`](#status)). Reads only the target.      |

| Option                     | Meaning                                                                                                                       |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `--source <env file>`      | The source settings; given, the environment's are not used                                                                    |
| `--target <env file>`      | The target settings (see above)                                                                                               |
| `--sample <share>`         | Only a share (0 to 1) of the accounts, with their projects: `plan`, `copy`, `verify`, `delta`, `reconcile`                    |
| `--include <file>`         | Accounts always in the sample: a file of account ids, one per line                                                            |
| `--skip-responses <file>`  | Surveys whose responses stay behind ([Responses left behind](#responses-left-behind)): `copy`, `verify`, `delta`, `reconcile` |
| `--report <path>`          | Writes the report (ids and counts) as JSON to this file                                                                       |
| `--dump <dir>`             | `copy` and `delta`: also writes every record, in full, as NDJSON in this folder                                               |
| `--full`                   | `copy`: copy again the surveys already copied. `verify`: compare everything. `reconcile`: count every survey's responses      |
| `--deep-sample <n>`        | `verify --full`: how many surveys are compared response by response (default 20)                                              |
| `--deep-max-responses <n>` | `verify`: surveys with more responses get counts and checksums only (default 50000)                                           |
| `--no-pending`             | `verify`: a pending item fails the run too (exit 1). The window's `verify` uses it                                            |
| `--confirm <name>`         | `wipe`: the target's name, the PostgreSQL database name or the SQLite file's name                                             |
| `--even-if-used`           | `wipe`: wipe a target that shows use ([`wipe`](#wipe)); without it such a target is refused                                   |
| `--json`                   | `status`: print it as JSON                                                                                                    |

Exit codes: 0 done or green, 1 failed or differences found, 2 a usage error or a refusal (a missing flag, a refused
`wipe`, a store of the source that does not answer, a source, a sample or a `--skip-responses` list other than the copy's, a copy that has not
finished, a change-time default in local time on a SQL server not on UTC, another run holding the target's
[run lock](#the-run-lock)). A refused command changes nothing. The
progress goes to the error output; the summary and the counts of the report go to the standard output.

### The sample

An account is in the sample when a hash of its id falls below the share, or when it is listed in `--include`, so every
run picks the same set. The sample holds whole accounts: the account's personal surveys; every project it belongs to,
with that project's surveys and members; and profiles of everyone the included data names. It is not transitive: a
member's own personal surveys are not pulled in. Use the same `--sample` and `--include` on every command of a test
migration: `copy` records them in the target, and `verify`, `delta` and `reconcile` refuse others (exit 2), so a
`reconcile --sample` cannot empty a full target and a `delta` without `--sample` cannot grow a sample into a full copy.
Once a copy has started in the target (one that stopped early too), a later `copy` refuses another sample, or none on a
sample target, for the same reason: it would rewrite the recorded sample and a `reconcile --sample` after it would
delete everything outside the new one. To copy something else into a target, `wipe` it first.
`plan --sample` also writes the survey ids and key hashes of the sample, which the replay's filter needs.

### Responses left behind

`--skip-responses <file>` names surveys whose responses are not migrated, by decision (a survey whose responses are too
many to move in time, say). The file holds one survey id per line; blank lines and `#` comments are skipped, and case
does not matter. For each listed survey the tool never reads the source's response tables (responses, completion
markers, deletion copies) and writes none of them: the target holds the survey with no responses. The survey itself
still moves, with its history, layouts, permissions, saved views, files, events and its owner's access key. The private
questions are computed without the responses' answer names, which only matters for answers the target does not hold.

Use the same file on every command: `copy` records the list in the target, and `delta`, `reconcile` and `verify` refuse
another list, or none (exit 2), as they refuse another sample; so does a later `copy` once a copy has started, until
`wipe`. A target copied before this option took every survey's responses: a list is refused there. To change the list,
`wipe` the target and copy again. It works with and without `--sample`.

- `delta` copies no response of a listed survey; `reconcile` reads and deletes none of them.
- `verify` does not compare their responses (counts, new responses, deletions, the deep walk), so they are neither
  differences nor pending. Instead it checks that the target holds none of them (`skipped_responses`).
- The report notes each listed survey once (`responses_skipped`: `copy` as it copies the survey, `verify` as it checks
  it), and an id that is no survey of the source (`skip_responses_unknown`); such an id is ignored.
- Legacy files that only those responses link are not copied, as nothing links them in the target.

## The run order

1. **Before everything:** the SurveyJS team's inputs (below); `plan` on the real source for the volumes; a test
   migration (`copy --sample`, `verify --sample`, then `wipe`).
2. **Pre-copy,** days before the window, the old service live: `copy` on the real target. It takes one to two days.
3. **Daily:** `delta`, then `reconcile`, until the window. Each is smaller than the one before, and each measures the
   time of the window's own runs ([Timing the window](#timing-the-window)).
4. **The day before the window,** after that day's `delta` and then `reconcile`: `verify --full`. Read the report; fix
   or explain every difference. The `reconcile` must come after the `delta`: only then are deletions the old app leaves
   no trace of (a layout, a member, a saved view) made during the long run pending rather than differences.
5. **In the window,** once the old service is stopped and today's Studio is read-only: the final `delta` (its marks are
   taken after the freeze), `reconcile`, then an incremental `verify --no-pending` (after the freeze nothing may be
   pending). Start the final `delta` at least 5 minutes after the freeze (the marks' safety margin, plus any skew of the
   old storage's clock): its marks are taken that margin back, so writes the live service made in the last minutes
   before the freeze would otherwise count as after the marks, and the `verify` would fail on them. An incremental
   `verify` after a `delta` with no `reconcile` after it fails (the difference `reconcile`). Do not use Studio on the
   copied surveys between the final `reconcile` and the window's `verify` (saving views, uploading files, changing
   table layouts): what the target holds that the source lacks shows red until `reconcile` runs again. All three pass:
   go. Any difference: no-go, and the old side starts again
   ([ADR 0042](../adr/0042-one-switch-to-the-new-server.md)).

One command at a time on a target: the [run lock](#the-run-lock) refuses a second.

## The run lock

`copy`, `delta`, `reconcile`, `verify` and `wipe` hold the target's run lock while they run: a lease in the target's
migration state that names the command, the machine, the process and the start time. A second of these commands on the
same target refuses (exit 2) and names the run that holds it. This matters most in the window: a command started over
`ssh` may keep running on the server after the connection drops.

- **Renewed every 30 seconds,** and released when the run ends. A lease not renewed for **5 minutes** is stale: its run
  stopped, and the next run takes it over with a warning.
- **On Ctrl+C, a stop or a dropped `ssh` session** (`SIGINT`, `SIGTERM`, `SIGHUP`) the run records its end (exit 1),
  releases the lock and exits 1; a second signal exits at once. A run killed outright (`SIGKILL`, the machine gone)
  cannot do that: its lease goes stale after 5 minutes, and `status` shows its last run as not finished.
- **Taken after the schema migrations** each command applies to the target first. Two runs on a target that is not yet
  migrated can both enter the migrator; it runs in one transaction, and the window's target is migrated long before.
  `wipe` takes the lock after its checks, before its first delete.
- `plan` and `status` take no lock.

`copy`, `delta`, `reconcile` and `verify` also record their last run in the target: the start, written when the lock is
taken, then the end and the exit code, and the arguments as given (flags and paths, never a file's content).

## `status`

```sh
surveyjs-studio migrate-hosted status --target <env file> [--json]
```

Reads the target only (no source) and prints the target database's schema state, whether the copy finished, the marks
and when they were taken, the last passed full `verify`, a command still running (its lease, with `stale` when it was
not renewed for 5 minutes), and the last `copy`, `delta`, `reconcile` and `verify`. A last run with no end did not
finish: it is running (the lock is its, and its lease is not stale), or it was killed. It refuses (exit 2) a target
database that does not exist and one with no migration state yet.

The schema state is read from the `--target` file's database, never from the environment, and `status` applies no
migration. The first line says it, for example `Schema: up to date, this version can start on it`, or
`Schema: 1 pending migration (0021-…), this version can start on it`; a database a newer version migrated with a
migration not marked `older-versions: run` reads `this version would refuse to start on it` and names that migration
([ADR 0024](../adr/0024-kysely-and-plain-sql-migrations.md#changed-2026-11-27-older-versions-run-on-additive-migrations)).

`--json` prints one object, which [`pnpm cutover`](hosted-cutover.md) reads:

| Field          | Holds                                                                                                                                                                |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `copyComplete` | `{ at }` when a `copy` finished, else `null`                                                                                                                         |
| `marks`        | The high-water marks (`tables`, `blobs`) and `takenAt`, else `null`                                                                                                  |
| `fullVerify`   | `{ at }` of the last full `verify` that passed (a red one removes it), else `null`                                                                                   |
| `running`      | The lease: `command`, `host`, `pid`, `startedAt`, `renewedAt`; `null` when nothing holds the lock                                                                    |
| `stale`        | `true` when that lease was not renewed for 5 minutes                                                                                                                 |
| `last`         | Per command: `startedAt`, and `endedAt` and `exitCode` once it ended, and `options`                                                                                  |
| `schema`       | The `--target` database's schema: `pending` (`version` and `name` of each migration this version would apply) and `canStart` (`true` when this version starts on it) |

## Timing the window

The window holds the final `delta`, `reconcile` and an incremental `verify`. [ADR 0033](../adr/0033-hosted-target-stores.md)
estimated it at under an hour; its length is what the daily runs measure, not a fixed target (spec-hosted › Cutover).
Every report has `durations`, each phase's milliseconds, and each phase ends with a progress line that gives the same
figure. Time the daily runs from the first `delta` on; the last few, made when little changes, are the closest to the
window's.

What each phase reads, and why some cost the same whatever changed:

| Command     | Phase                | What it reads                                                                                                               |
| ----------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `delta`     | `changes`            | The SQL rows changed since the marks; the layout, permission and published-snapshot containers listed (small)               |
|             | `people`             | Every user, project and member row (small tables); the history of the changed surveys only                                  |
|             | `surveys`            | Each survey's responses, markers and deletion copies changed since the marks, 16 surveys at once                            |
|             | `events`             | The event log changed since the marks (a sample that gained a survey: the whole log, once)                                  |
|             | `views`, `files`     | The view and file containers listed (small), the changed blobs read; a survey copied whole: all its views and files         |
| `reconcile` | the first four       | `surveys`, `projects`, `remap`, `people_views_files`: the SQL rows; the layout, permission, view and file containers listed |
|             | `responses`          | The deletion copies since the last `reconcile` (each id read once), their surveys' markers; the changed surveys counted     |
| `verify`    | `stores`             | The token table and the file container (listings); the results account's table list; the event log since the last verify    |
|             | `people`, `projects` | The user, project and member rows; the target's rows of each                                                                |
|             | `surveys`            | Each survey's record; its responses and deletion copies since the last full verify; the changed surveys in full; counts     |
|             |                      | The markers of every survey with a deletion copy since the baseline (a large survey with one costs its whole marker table)  |
|             | `keys`               | Incremental: the layout, permission, view and file containers listed (small, as `reconcile`), against the target's keys     |
|             | `tables`             | Full: the events, views and files counted, and the legacy file names                                                        |
| `copy`      | `marks`              | The marks taken (the SQL clocks and the storage services' times)                                                            |
|             | `people`, `projects` | Every user, project and member row                                                                                          |
|             | `surveys`            | Every survey in full, 8 at once; `events`, `views` and `files` after it                                                     |

The event log and each survey's response, marker and deletion-copy tables are read by change time, and the old store
answers such a filter with a full scan on its side: the time those scans take grows with the size of the tables, not
with the number of changes. That is why the window's runs cost about as much as the last daily ones, and why the daily
figures are the estimate.

## The report

`--report` writes one JSON file. It holds ids and counts, never content, so it can be read and kept without exposing
survey data, but the ids still identify records: **it goes to the private location, never to the repository, a pull
request or an Actions log** (plan-hosted rule 6). The fields:

| Field         | Holds                                                                                                          |
| ------------- | -------------------------------------------------------------------------------------------------------------- |
| `counts`      | A number for each kind of finding: `skipped:<entity>`, each note kind, `difference:<check>`, `pending:<check>` |
| `skipped`     | Rows left out of the copy: the entity, its ids and the reason                                                  |
| `notes`       | Things the owners should know that did not stop a row: the kind and its ids                                    |
| `checks`      | `verify` only: for each check, how many items were compared, how many differences, how many pending, `pass`    |
| `differences` | `verify` only: each difference, with its check, ids and counts                                                 |
| `pending`     | `verify` only: each record that changed in the source after the marks                                          |
| `durations`   | Each phase's time in milliseconds ([Timing the window](#timing-the-window))                                    |

`plan` adds the volumes and the estimate under `plan`.

### What is skipped

A row is skipped and reported by its ids when the data cannot be mapped: an id that is not a GUID, a survey with no
owner, a project none of whose members has a known role, a history snapshot that is not a JSON object (strict or in the old reader's lenient syntax), a file blob that
is not a file of the app. The run goes on. Open each skipped row with the SurveyJS team; none is copied until the source
is corrected and a `delta` or `copy --full` runs again.

### Notes worth reading

| Note                                                              | Meaning                                                                                                                                                                                                  |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `person_without_email`, `person_email_conflict`                   | A person has no profile: no email, or an email equal to another's after lower-casing. Resolve on the site first                                                                                          |
| `survey_moved_to_creator`, `survey_moved_from_memberless_project` | The survey's project is gone or has no members; it is now the creator's personal survey                                                                                                                  |
| `survey_kept_in_missing_project`                                  | No creator can take the survey: it is copied naming the missing project, visible to nobody                                                                                                               |
| `public_results_off_unreadable_setting`                           | The hidden-questions setting or the column layout could not be read; public results are off for that survey                                                                                              |
| `public_results_no_public_answer`                                 | Public results are on, yet the hidden-questions setting and the column layout together leave no answer public (that case only; it can over-report, as it cannot tell Studio's own lists); tell the owner |
| `nul_replaced`                                                    | A `\u0000` in a JSON string, or a U+0000 in a name, an email, a client id or a results layout, became U+FFFD                                                                                             |
| `definition_unreadable`, `theme_unreadable`, `view_unreadable`    | Stored text that is not a JSON object, strict or in the old reader's lenient syntax; the survey reads as an empty one                                                                                    |
| `future_change_time`                                              | A SQL table holds a change time later than the database's own clock; the mark was capped at the clock. Ask the SurveyJS team why                                                                         |
| `change_time_missing`                                             | A row has no change time, so `delta` reads it every time                                                                                                                                                 |
| `delta_new_survey`                                                | A survey that was created after the copy and was copied by `delta`                                                                                                                                       |
| `legacy_files_unlinked`                                           | `verify`: files the target holds that no copied record links any more (an image dropped, a response deleted). Kept, by decision                                                                          |
| `deep_skipped_size`                                               | `verify`: a survey above `--deep-max-responses` was compared by counts and checksums, not response by response                                                                                           |
| `reconcile_*`                                                     | What `reconcile` removed, replaced, kept or mapped again; `reconcile_missing_responses` names a survey short of responses                                                                                |
| `member_role_unknown`                                             | A member row has a role the app does not know: no member is made of it                                                                                                                                   |
| `response_id_differs`, `event_id_differs`                         | A stored row's own id field differs from the key it is stored under; the key is taken, as the old service reads it                                                                                       |
| `marker_partial_not_boolean`                                      | A completion marker's partial flag is not a Boolean; it is copied as complete                                                                                                                            |
| `sample_include_unknown`                                          | An account in the `--include` file is not a user of the source                                                                                                                                           |
| `responses_skipped`                                               | `copy`, `verify`: a survey in the `--skip-responses` file; its responses were not read nor copied ([Responses left behind](#responses-left-behind))                                                      |
| `skip_responses_unknown`                                          | `copy`, `verify`: an id in the `--skip-responses` file is not a survey of the source; it is ignored                                                                                                      |
| `reconcile_response_copied_again`                                 | A response a deletion copy names that the source holds again (posted again, same id): kept, and copied back                                                                                              |
| `reconcile_count_skipped_size`                                    | `reconcile` did not count the responses of a very large survey inside the window                                                                                                                         |
| `person_kept_unseeded`                                            | `reconcile` kept, and `verify` found, an account the migration did not create (an administrator, an account made at sign-in)                                                                             |
| `person_held_elsewhere`                                           | `verify`: a named person the copy could not write, because another account holds the email or the surveyjs.io sign-in                                                                                    |
| `person_used`                                                     | `verify`: a profile somebody has used since the copy; only what the migration owns (id, email, name, block flag, sign-in) is read                                                                        |
| `private_questions_superset`                                      | `verify`: the stored private questions keep a name that only responses deleted since used. Safe: nothing is more public                                                                                  |
| `listing_retried`                                                 | A page of a listing of the old storage came back unreadable and was asked for again (the run goes on); by operation. Many in one run: ask the SurveyJS team about the storage                            |
| `deleted_copy_undated`                                            | A deletion copy holds no deletion time: it is kept, deleted at the time the old storage stamped it                                                                                                       |

## Reading a `verify`

`verify` writes `verify: OK` or `verify: FAILED`, then `<n> differences, <m> pending`, and exits 0 or 1. With
`--no-pending` a pending item fails the run as a difference does.

- **The checks** named in the report: `marks` (no copy has taken marks yet), `full_verify` (no green full run to build
  on), `reconcile` (a `delta` after the last `reconcile`), the record checks (`surveys`, `definitions`, `themes`,
  `history`, `layouts`, `permissions`, `private_questions`, `views`, `own_files`, `legacy_files`, `legacy_file_count`,
  `people`, `projects`, `members`, `identities`, `keys`), the response checks (`response_counts`, `responses`,
  `new_responses`, `deletions`, and `skipped_responses` for [responses left behind](#responses-left-behind)), the deep ones (`deep_surveys`, `deep_history`, `deep_layouts`) and the two for what the
  copy does not take (`not_copied_api_tokens`, `not_copied_user_files`).
- **A difference** means the target does not match the source as of the high-water marks. Any difference is a no-go:
  find the cause (the ids are in the report), correct it, and run `delta` or `copy --full` and `verify` again. Never
  start the window with a known difference.
- **Pending** is not a difference. A record that changed in the source after the marks is listed under `pending` and
  left out of the comparison on both sides. The next `delta` copies it. Many pending items before the window are normal
  (the old service is live); in the window, after the freeze, there must be none: the window's `verify` runs with
  `--no-pending`, so one fails it. The marks are taken 5 minutes back of the source's clocks, so the final `delta` must
  start at least that long after the freeze; when only pending items fail the run, it prints the marks' times and this
  rule.
- **Deletions after the marks are pending too,** when the old service left a dated trace after the marks: a survey's
  deletion event (its record, and the views and files the target still holds of it), a delete-all event (the survey's
  response and marker counts), a deletion copy (the response, and its client's completion marker, which goes with it).
  The full `verify` also counts as pending what the old app deletes without a trace (a layout or permissions blob, a
  member, a project, a saved view or file, a person no longer named) when the last `reconcile` ran after the marks; that
  is why the day-before run follows a `reconcile`. Without one, those are differences. Of a project that lost a member,
  only its members and member count are pending. The incremental `verify` never takes that rule: in the window the old
  service is frozen, so such an item is a deletion `reconcile` missed. It compares the members, projects and people in
  full, and every layout, permissions record, saved view and own file the target holds against the source's listings;
  one the source lacks is a difference.
- **`reconcile`:** the incremental `verify` reports this difference when a `delta` ran after the last `reconcile`: the
  deletions since are not applied. Run `reconcile`, then `verify` again.
- **`full_verify`:** the incremental `verify` builds on the last full one that ended with no difference (pending items
  allowed). A full `verify` forgets it when it starts, so after a red full run the incremental one reports
  `full_verify` until a full run passes.
- **People:** an account the migration did not create (an administrator, an account made at sign-in) is noted, not a
  difference; so is a person the copy could not write because the target holds their email or sign-in. Of a profile
  somebody has used since the copy, only what the migration owns is compared. A profile the migration created that the
  source no longer names is a difference until `reconcile` removes it. A person only changes after the marks name (an
  account's first survey, say) is pending, as the change itself is.
- **Not copied, by decision:** `verify` flags any key revocation made in Studio, API tokens, and uploaded files that
  belong to no survey, as differences. Production has none. If one appears, someone used the target, or the source has
  a kind of data this tool does not know: stop and find out.
- **A full `verify` is exact on the rows that existed before the marks.** The incremental one does not recount every
  response (the old store cannot count rows without reading them); it compares what changed since the last full verify.
- **What only the full `verify` sees.** When the old app deletes every response of a survey, the incremental `verify`
  counts that survey's responses and markers by the audit event; when the event is missing (the app writes it last, on
  a best-effort basis), neither `reconcile` nor the incremental `verify` notices; the full `verify` counts the rows and
  does. A key changed or cleared on the site is taken by `delta` when the
  person's change time moves; one changed without a change time is not read by `delta`: `verify` compares every key
  and reports it, and `copy` (or `copy --full`) writes it again.

## Private data

- **The dump** (`--dump`) holds every record in full: answers, emails, keys' hashes. From production it is private data,
  like the old stores themselves. Give it a folder in the private location and delete it when done.
- **The report** holds ids and counts only, and goes to the private location too.
- **The log** the tool prints holds counts and ids, never content.

## `wipe`

`wipe` empties the target after the test migration, or for a restart before the cutover. It needs `--target`, and
`--confirm` with the target's name, and refuses otherwise (and it never wipes a scratch target, nor a target whose
settings name no database).

```sh
pnpm migrate:hosted wipe --target <env file> --confirm <the database name or the SQLite file name>
```

- **A target that shows use is refused:** a user who has signed in, or a sign-in other than the surveyjs.io one the
  migration writes for each person. After the cutover the target is production, and its env file names the production
  database. `--even-if-used` wipes such a target anyway; it is meant for a rehearsal target someone signed in to.

- It deletes every table's rows in one transaction, children before parents, and keeps the schema and
  `schema_migrations`. It deletes the stored bytes first, so a stop in between leaves rows that a second `wipe` finds.
- **On S3** it removes the bytes the `files` table names. Stray bytes of a copy that crashed before it wrote its row may
  remain; list the bucket if the test migration crashed.
- **On a local files folder** it empties the folder. The folder must not be shared with anything else.
- A table that `wipe` does not know is an error before anything is deleted, so a new migration cannot leave rows behind.

## Inputs still needed from the SurveyJS team

Before the real runs:

1. **The real column list of the old SQL tables.** Run `pnpm inspect:legacy-schema` against the real database, read
   only, and compare it with what the mapping expects.
2. **Read-only credentials:** a read-only SQL login; storage and file shares with read and list only.

3. **Can the site clear a user's access key?** `delta` removes the stored key of a person whose source row holds none.
   Whether that can happen is open: a key the target kept would stay valid after the cutover.

Settled (2026-11-26): the old stores set their change times themselves (the database, the storage service), not the
servers that write to them, so each store has one clock and the marks follow it; local times are read as UTC. `plan`
and `copy` print the one thing left to check, the SQL change-time defaults and the server's offset from UTC, and `copy`
refuses a default in local time on a server not on UTC.
