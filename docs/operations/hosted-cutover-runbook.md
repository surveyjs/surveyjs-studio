# The hosted cutover: the runbook

The whole cutover of studio.surveyjs.io and `api.surveyjs.io` to the new server, from the announcement to the end of
the checking month. It follows the order of [ADR 0042](../adr/0042-one-switch-to-the-new-server.md) and links to the
pages that hold the detail:

- [Hosted migration](hosted-migration.md): the migration tool, its run order and how to read a `verify`;
- [Hosted cutover](hosted-cutover.md): `pnpm cutover`, the guided script for the window;
- [Taking over `api.surveyjs.io`](legacy-api-takeover.md): the replay, `smoke`, the switch of the API name and the
  Prometheus queries to watch.

Timings here are rounded on purpose. The measured ones, the reports and the cutover record stay in the private location
(plan-hosted rule 6). The private set-up notes of the new server hold every command that names it.

## Roles

| Role              | Who                             | Does                                                                                                                                          |
| ----------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **Operator**      | one named person                | Runs the migration commands and `pnpm cutover`, keeps the record, proposes go or no-go                                                        |
| **SurveyJS team** | a named decision maker          | Signs off this runbook and the date; sends the announcements; stops the old service; turns on `READ_ONLY` on today's Studio; decides go/no-go |
| **DNS owner**     | from the SurveyJS team          | Lowers the time-to-live of both records; switches them at go                                                                                  |
| **Site team**     | from the SurveyJS team          | Runs `demoapi.surveyjs.io`; updates the privacy statement; the [handover](#handover-to-the-site-team) tasks                                   |
| **Watcher**       | the operator or a second person | Watches the first hour and the first day ([Watch](#watch))                                                                                    |

To decide: the names for each role, and who can be reached during the window and the first day.

## Go/no-go criteria

**Before the window** (the date is confirmed only when all hold):

1. **The test migration passed** (plan-hosted Step 11): `verify` green on the sample; `pnpm legacy:replay` on the
   sample with no unexplained difference; `pnpm legacy:replay smoke` passes; the load test within its thresholds; a
   restore of the new server from its backups worked; the test data wiped.
2. **The full copy is current:** the pre-copy finished, the daily `delta` and `reconcile` ran, and a `verify --full`
   after them passed ([the run order](hosted-migration.md#the-run-order)).
3. **The window fits:** the last daily runs put the window's `delta`, `reconcile` and `verify` well under the agreed
   limit of **12 hours** (agreed 2026-12-10; [Timing the window](hosted-migration.md#timing-the-window)).
4. **Everything [Hosted cutover › Before the window](hosted-cutover.md#before-the-window) lists is ready:** no pending
   database migration, `demoapi.surveyjs.io` up and forwarded to, the test account with its migrated key and a Personal
   API token, the settings file, both time-to-lives lowered.
5. **The announcements went out** and the privacy statement update is ready to publish. The owner of the survey whose
   responses are not migrated (plan-hosted, open points) has been told.

**In the window:** go only when `pnpm cutover` reaches step 6 with every step green: the freeze holds, the final
`delta` and `reconcile` ran, `verify --no-pending` has no difference, and the integrity checks passed. Anything else is
no-go ([No-go and fixing forward](#no-go-and-fixing-forward)).

To decide: whether a window that runs past 12 hours is a no-go by itself, or the decision maker's call at that point.

## Timeline

`T` is the window's day. The steps after the date is set follow one another; the durations are orders of magnitude
from the test migration.

| When                   | What                                                                                                                                                 | Who                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Before the date        | The test migration and its checks pass; the SurveyJS team signs off this runbook and sets `T`                                                        | operator, SurveyJS team   |
| `T` − 14 to 7 days     | [Announcements](#announcements) to users and integrators                                                                                             | SurveyJS team             |
| by `T` − 7 days        | The new server resized to production size (one-way: the disk cannot shrink); the test data `wipe`d                                                   | operator                  |
| from then              | The pre-copy: `copy` of everything while the old service runs, one to two days, with the surveys whose responses stay behind; then a `verify --full` | operator                  |
| daily until `T` − 1    | `delta`, then `reconcile`, a few hours each; their times are the window's estimate                                                                   | operator                  |
| `T` − 2 days at latest | The time-to-live of both DNS records lowered                                                                                                         | DNS owner                 |
| `T` − 1                | That day's `delta` and `reconcile`, then `verify --full` (most of a day); read the report; the checks of the day before                              | operator                  |
| `T`, start             | [The window](#the-window): the freeze, then `pnpm cutover`                                                                                           | SurveyJS team, operator   |
| `T`, after go          | A full database backup, then both DNS records switched; the privacy statement published                                                              | operator, DNS owner, site |
| `T`, first hour        | [Watch](#watch) closely                                                                                                                              | watcher                   |
| `T` + 1 day            | `LEGACY_KEY_REVOKE` on; the time-to-lives back up                                                                                                    | operator, DNS owner       |
| `T` + 30 days          | [The purge](#the-purge-of-deleted-responses) of `deleted_responses`                                                                                  | operator                  |
| `T` + one month        | [The end of the checking month](#the-checking-month): today's Studio server and the `production` branch removed                                      | operator, SurveyJS team   |

To decide: the date `T`, the time the window starts, and the weekday. The window can take most of a working day, and
the switch should fall at a quiet hour ([Taking over › The switch](legacy-api-takeover.md#3-the-switch)): start early
enough that the switch is not late at night for whoever must watch the first hour.

## Announcements

Sent one to two weeks before `T` by the SurveyJS team. Both say the data moves to another provider; the privacy
statement is updated in the same release ([ADR 0033](../adr/0033-hosted-target-stores.md)).

To decide: the channels (email to every account, a banner on the site, a blog post), and the exact start time and
the longest length to announce. Announce the window at its limit, not its estimate.

### To users of studio.surveyjs.io and My Surveys

> **Subject: SurveyJS Studio moves to new servers on `<date>`**
>
> On `<date>`, from `<start time UTC>`, for up to `<hours>` hours, we move SurveyJS Studio and your surveys to new
> servers with another hosting provider.
>
> During that time:
>
> - you can open Studio and see your surveys and results, but you cannot change them;
> - your surveys do not accept new responses: respondents see a "temporarily unavailable" page, and surveys that load
>   through `api.surveyjs.io` do not load;
> - nothing is lost: every survey, response, file and project member moves as it is.
>
> After the move, sign in as before. Your survey links and embedded surveys keep working without changes.
>
> We have updated our privacy statement to name the new provider: `<link>`.

### To integrators of `api.surveyjs.io`

> **Subject: `api.surveyjs.io` moves to new servers on `<date>`: copy your access key**
>
> On `<date>`, from `<start time UTC>`, for up to `<hours>` hours, `api.surveyjs.io` does not answer while we move it
> and your data to new servers with another hosting provider. Calls that load surveys, post responses or read results
> fail during that time; please plan for it (for example, do not schedule jobs then).
>
> After the move:
>
> - the same URLs keep working; your access key keeps working, with the same rights;
> - **your access key can no longer be viewed.** Copy it from your account page on surveyjs.io before `<date>` if you
>   do not have it stored. You will be able to revoke it in SurveyJS Studio, and make new API tokens there;
> - new integrations should use Studio's API with an API token: `<link to the API docs>`.
>
> We have updated our privacy statement to name the new provider: `<link>`.

To decide: what `api.surveyjs.io` answers while the old service is stopped (connection errors, or a maintenance answer
from the web front), and whether the integrator mail goes to every account that has an access key or only to the
keys seen in the request logs.

## The window

Follow [Hosted cutover](hosted-cutover.md) step by step. In short:

1. **The freeze, by people:** the SurveyJS team stops the old service, and today's Studio turns on `READ_ONLY=true`
   (its banner on the list and the run page, the read-only editor; no new code). The site's own demos and housekeeping
   keep running on `demoapi.surveyjs.io`.
2. **`pnpm cutover`** checks the freeze, waits the marks' margin, runs the final `delta`, `reconcile` and
   `verify --no-pending`, then the integrity checks on the test host names, and asks for go or no-go. Each step is in
   the private record; `--resume` continues a stopped run.
3. **Go:**
   - a full database backup on the new server, before anyone writes to it;
   - the DNS owner switches `studio.surveyjs.io` and `api.surveyjs.io` to the new server, at a quiet hour; the
     certificates are issued over HTTP at the switch;
   - the checks of [Taking over › The switch](legacy-api-takeover.md#3-the-switch) for the API name, and the
     [checks after the switch](#checks-after-the-switch) for both;
   - the privacy statement is published;
   - no `migrate-hosted` command runs against the live database again: stop any schedule of the daily runs
     ([Hosted cutover › After go](hosted-cutover.md#after-go)).

To decide: who confirms each manual step to the operator in the window (a shared channel), and whether the integrity
checks are followed by a short look at the test host names by a person from the SurveyJS team before go.

## No-go and fixing forward

- **Before the switch, no-go is always possible** and loses nothing: start the old service, turn `READ_ONLY` off on
  today's Studio. The legacy stores were only read. The new database keeps what the window wrote; the daily runs go on
  and a new window is set ([Hosted cutover › No-go from any step](hosted-cutover.md#no-go-from-any-step)).
- **After the switch, problems are fixed on the new server.** There is no reverse sync: what users write on the new
  server exists only there. The old service stays stopped and today's Studio read-only through the checking month.
  A deploy on the new server rolls back by the rule in
  [Hosted cutover › Rolling back a deploy](hosted-cutover.md#rolling-back-a-deploy-on-the-new-server).

To decide: whether there is any case in which the SurveyJS team would point the records back after the switch, and
what it would accept to lose (everything written on the new server since). This runbook assumes there is none.

## Checks after the switch

Once both names resolve to the new server from outside:

1. **The API name:** the `curl` check and the Form Library v1 page of
   [Taking over › The switch](legacy-api-takeover.md#3-the-switch); a site path the bridge forwards to
   `demoapi.surveyjs.io`.
2. **Studio:** sign in through the site with a real account; the survey list, a survey's results, an export, a
   change saved and seen in its history; a public run page takes a response.
3. **Access keys:** a call with the test account's migrated key through `api.surveyjs.io`.
4. **The site:** its links to Studio and My Surveys pages reach the new server.

To decide: a short list of real customers' surveys (with their owners' consent, or public ones) to open after the
switch.

## Watch

Prometheus on the new server, through an SSH tunnel (the private set-up notes), with the queries of
[Taking over › Watch](legacy-api-takeover.md#4-watch): closely in the first hour, then a few times on the first day.
Also watch the new server's disk, memory and database connections, and the error logs of Studio and the bridge.

To decide: who watches the first day, and the threshold at which they call the operator.

## The day after

- **`LEGACY_KEY_REVOKE=true`** once the switch has held for a day, so a key revoked in Studio stops at the bridge
  ([Taking over › The days after](legacy-api-takeover.md#6-the-days-after)).
- **The time-to-live** of both records goes back up.
- **The remaining callers** of the old API are logged hourly from then on ([the caller log](../operations.md#the-callers-of-each-action)).

## The purge of deleted responses

30 days after `T`, when nobody can ask for a deleted response back, empty the archive the migration copied
([Purging the deleted-response copies](../operations.md#purging-the-deleted-response-copies)): a dry run, then
`--apply`, with `--before` the day of the purge.

To decide: the purge date, written here once `T` is set.

## The checking month

One month after `T` ([ADR 0042](../adr/0042-one-switch-to-the-new-server.md) point 6):

- the old service is not started again;
- today's Studio server is removed, and with it the `production` branch;
- the legacy stores stay untouched until the SurveyJS team removes them, from the private resource list
  ([Hosted cutover › The legacy resource list](hosted-cutover.md#the-legacy-resource-list));
- hosted Step 12 (removing the legacy code from this repository) starts.

## Handover to the site team

- **In the cutover release:** remove the access key from the manage account page (after the cutover only its hash
  exists; [ADR 0037](../adr/0037-access-keys-and-api-tokens.md)); publish the updated privacy statement.
- **After the cutover:** remove the My Surveys code from surveyjs.io and the My Surveys controllers of the old API
  code; remove the legacy resources from the private resource list when the team chooses.

To decide: the release that carries the account-page change, and whether the My Surveys pages redirect to Studio or
are removed.
