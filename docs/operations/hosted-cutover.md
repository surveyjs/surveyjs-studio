# Hosted cutover: the window script

`pnpm cutover` is the guided script for the switch window: one person follows it from the freeze to a go or no-go,
and every check it makes is kept in a private record. The order of the whole cutover is in
[ADR 0042](../adr/0042-one-switch-to-the-new-server.md); the migration tool the script drives is in
[Hosted migration](hosted-migration.md). The last section is the rollback rule for deploys on the new server, which
applies after the switch too.

The script never writes to the old stores. It reads them through the migration tool, checks the old service only by
asking whether it answers, and writes only to the new server's database (the final `delta` and `reconcile`, and a test
survey it deletes again).

## Who runs it and where

- **The operator runs it on their own machine,** from a checkout of this repository (Node.js 24, `pnpm install`):
  `pnpm cutover --settings <file> --record <file>`. Windows works: the script starts no shell.
- **The HTTP checks go from that machine** to the new server's test host names, the way users will reach them.
- **The migration commands run on the new server,** through the command prefix in `CUTOVER_REMOTE`. For each one the
  script starts `<prefix> surveyjs-studio <command> <arguments>`, shows its output as it comes, and reads its exit code
  and summary. The data and the database and old-store credentials never leave the server.
- **The settings file and the record stay on the operator's machine.**

The prefix is split at spaces, with no quoting. Typically it is an `ssh` command that ends in a one-off container of
the hosted image next to the running app, with the private folder of the env files mounted (as
[Hosted migration › Where it runs](hosted-migration.md#where-it-runs) does it), for example:

```text
CUTOVER_REMOTE=ssh operator@<the new server> docker compose -f <the compose file> run --rm --no-deps -T -v /srv/migration:/migration <the app service>
```

The exact prefix for the new server is in its private set-up notes. Three things it must do:

- **Ask nothing.** The script gives the command no input, so `ssh` must connect without a prompt (a key in the agent,
  the server's host key already known), and anything on the server that could ask for a password must not (`sudo -n`).
- **Survive being joined.** `ssh` joins its arguments into one command line that the server's shell reads. That is why
  the env-file paths in the settings take no spaces or shell characters.
- **Report its own failure as `ssh` does,** with exit code 255. The script reads exit 255 of the prefix, a command that
  was killed, and a prefix that cannot start as **no result**: the step is recorded as interrupted, never as a migration
  result, and the command may still be running on the server ([`--resume`](#stopping-and---resume)).

### The fallback: on the server

If running it remotely turns out to be awkward, the same script runs on the server: `surveyjs-studio cutover` in a
one-off container of the hosted image, inside a terminal multiplexer (`tmux`) so that a dropped connection does not stop
it, with `CUTOVER_REMOTE` empty. The migration commands then run in the same container, and the HTTP checks go from the
server to the test host names.

- Mount the private folder that holds the settings, the env files and the record, and give the paths inside the
  container. The record may not be inside the repository, which in the image is `/app`.
- Every command the script runs reads the new database from `CUTOVER_TARGET_ENV` only, the preflight's schema check
  included (`migrate-hosted status --target`): the container's own `STORAGE_PROVIDER` and `DATABASE_URL` play no part.
- The self-hosted image does not have the command: `surveyjs-studio cutover` answers
  `cutover is part of the hosted edition only.` with exit 2.

## Before the window

Check these the day before. The preflight refuses to go on without the first three and the test account's access key:

1. **The copy is current** ([the run order](hosted-migration.md#the-run-order)): the `copy` finished, the daily `delta`
   and `reconcile` ran, and a `verify --full` after them passed. The preflight refuses without a passed
   `verify --full` dated at or after the end of the copy: the window's `verify` would refuse later, after the old
   service has been stopped.
2. **The new server's database has no pending migration:** on the server,
   `surveyjs-studio migrate-hosted status --target <the target env file>` prints
   `Schema: up to date, this version can start on it`.
3. **`demoapi.surveyjs.io` is up**, and the bridge forwards to it (`BRIDGE_LEGACY_URL`).
4. **The test account is ready** on the new server: its access key was copied by the migration, it has a published
   personal survey with public results on, and it has a **Personal API token** made on the new Studio's API tokens page
   (through the test host name) after the copy. The migration copies no API tokens, and a `wipe` removes them.
5. **The time-to-live of both DNS records** was lowered at least two days before (ADR 0042).
6. **The settings file** is filled in, and the folder for the record exists in the private location.

How long the window takes is what the daily `delta`, `reconcile` and `verify` runs measure
([Timing the window](hosted-migration.md#timing-the-window)); it is not a fixed target.

## The settings

One file, given with `--settings`, in the same `NAME=value` form as an env file. The script reads the file only (never
the environment) and never prints it.

| Name                       | What it is                                                                                                                                                          | Secret |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `CUTOVER_STUDIO_URL`       | The new Studio on its test host name, the base URL (without `/api/v1`)                                                                                              |        |
| `CUTOVER_BRIDGE_URL`       | The bridge on the API's test host name, the base URL                                                                                                                |        |
| `CUTOVER_FORWARDED_PATH`   | A path the bridge does not answer itself and forwards to `demoapi.surveyjs.io`, which answers it with a 2xx (which paths move is in the private legacy docs)        |        |
| `CUTOVER_TODAY_STUDIO_URL` | Today's Studio, the base URL: the freeze step asks its `/api/v1/config`                                                                                             |        |
| `CUTOVER_OLD_SERVICE_URL`  | A URL of the old service that answers with a 2xx while it runs. It is used exactly as configured: no path is added to it                                            |        |
| `CUTOVER_REMOTE`           | The command prefix that reaches the server ([above](#who-runs-it-and-where)); empty runs the commands on this machine ([the fallback](#the-fallback-on-the-server)) |        |
| `CUTOVER_SOURCE_ENV`       | The old stores' env file for `migrate-hosted --source`, as a path on the server (inside the container)                                                              |        |
| `CUTOVER_TARGET_ENV`       | The new database's env file for `migrate-hosted --target`, as a path on the server                                                                                  |        |
| `CUTOVER_SKIP_RESPONSES`   | Optional. The copy's [`--skip-responses`](hosted-migration.md#responses-left-behind) file, as a path on the server; set it when the copy was given one              |        |
| `CUTOVER_API_TOKEN`        | The test account's Personal API token (`sjs_…`) on the new server                                                                                                   | yes    |
| `CUTOVER_ACCESS_KEY`       | The test account's access key, as the migration copied it                                                                                                           | yes    |
| `CUTOVER_PUBLIC_SURVEY_ID` | The id of the test account's published personal survey with public results on, copied by the migration                                                              |        |

- Every name but `CUTOVER_REMOTE` and `CUTOVER_SKIP_RESPONSES` is required. When the copy left some surveys' responses
  behind, `CUTOVER_SKIP_RESPONSES` must name the same file: `delta`, `reconcile` and `verify` refuse to run without
  the list the copy recorded, and the script passes it to them (never to `status`).
- The URLs must be `https:`; plain `http:` is accepted only for `localhost`, `127.0.0.1` and `[::1]`.
- The server paths use forward slashes and take only letters, digits and `_ . / : @ % + = , -`: no spaces, no
  backslashes, no shell characters.
- A missing or invalid setting is refused (exit 2) with its name, never its value.
- The token and the access key are replaced with `***` (as typed and URL-encoded) in everything the script prints or
  records, its error messages included. Keep the file in the private location, readable by you only.

## Running it

```sh
pnpm cutover --settings <private folder>/cutover.env --record <private folder>/window-1.jsonl
```

In the hosted image the command is `surveyjs-studio cutover` with the same options. `--help` prints the usage.

Each step prints what it will do and asks `Type y to run it, or no-go to stop the cutover:`. Any other answer asks again.
The step then runs, prints its evidence (checks as `name | ok | detail` or `name | FAILED | detail`, command output as
`  | <line>` as it comes) and appends it to the record. When a step fails, the script asks
`The step failed. Type retry or no-go:`. Nothing goes on without an answer: a failed or refused check is a no-go or a
retry, never a warning that is passed over.

### Step 1: preflight

Reads only. On the server, one command:
**`surveyjs-studio migrate-hosted status --target <CUTOVER_TARGET_ENV> --json`**
([`status`](hosted-migration.md#status)). It prints the new database's schema state (read from that file's database,
never the environment's), when the copy finished, the last passed `verify --full`, when the marks were taken, and the
last `delta`, `reconcile` and `verify` with their times and exit codes. Refused when:

- the schema state is missing or malformed (an image older than the script), this version would refuse to start on
  the new database, or a migration is pending (run `surveyjs-studio migrate` on the server);
- the copy has not finished, there is no passed `verify --full` at or after the copy's end, or the target has no marks;
- a migration command is running on the target.

Over HTTP:

| Check              | Request                                                                             | Passes on              |
| ------------------ | ----------------------------------------------------------------------------------- | ---------------------- |
| `health:studio`    | `GET <CUTOVER_STUDIO_URL>/healthz`                                                  | `200`                  |
| `health:bridge`    | `GET <CUTOVER_BRIDGE_URL>/private/v1/Surveys/getActive` with the access key         | `200` and a JSON array |
| `health:forwarded` | `GET <CUTOVER_BRIDGE_URL><CUTOVER_FORWARDED_PATH>`, through the bridge to `demoapi` | any `2xx`              |

The bridge has no health path of its own and forwards the paths it does not know, so it is checked with an old-API
action it answers itself.

Last, the age of the copy: when the marks (taken by the last `delta`, or by the copy) are more than 26 hours old, the
script says so and asks `Type continue to go on anyway, or no-go:`. The deltas run daily; an older one means the
window's `delta` has more to catch up on.

### Step 2: freeze

Two changes by hand first:

- turn on `READ_ONLY=true` on today's Studio ([Read-only mode](../operations.md#read-only-mode));
- the SurveyJS team stops the old service.

Then type `y`. The step checks both:

| Check                        | Request                                        | Passes on                                                                        |
| ---------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------- |
| `freeze:read-only`           | `GET <CUTOVER_TODAY_STUDIO_URL>/api/v1/config` | `200` with `readOnly: true`                                                      |
| `freeze:old-service-stopped` | `GET <CUTOVER_OLD_SERVICE_URL>`                | the connection refused, no answer within 10 seconds, or an answer other than 2xx |

When both pass, the script records the freeze time (`Freeze confirmed at …`) and counts down 5 minutes, printing the
time left every 30 seconds. The final `delta` may not start earlier: its marks are taken that margin back of the old
stores' clocks, so writes from the last minutes before the freeze would otherwise count as after the marks, and the
window's `verify` would fail on them ([the run order](hosted-migration.md#the-run-order)).

### Step 3: delta and reconcile

On the server, in this order:

```text
surveyjs-studio migrate-hosted delta --source <CUTOVER_SOURCE_ENV> --target <CUTOVER_TARGET_ENV>
surveyjs-studio migrate-hosted reconcile --source <CUTOVER_SOURCE_ENV> --target <CUTOVER_TARGET_ENV>
```

With `CUTOVER_SKIP_RESPONSES` set, both commands and step 4's `verify` also get
`--skip-responses <CUTOVER_SKIP_RESPONSES>`.

Before each, the script asks `migrate-hosted status` and waits while another migration command holds the target's run
lock, checking every 15 seconds. Both must exit 0. They write to the new database only.

From here to the end of step 4, nobody uses Studio on the new server: a saved view, an upload or a changed table layout
on a copied survey shows as a difference in the window's `verify`.

### Step 4: verify

```text
surveyjs-studio migrate-hosted verify --source <CUTOVER_SOURCE_ENV> --target <CUTOVER_TARGET_ENV> --no-pending
```

Exit 0 passes. Exit 1 fails the step, with the summary (`verify: FAILED, <n> differences, <m> pending`) as the evidence.
The script asks for no report; to see the ids behind a red result, run the same `verify` on the server with
`--report <file in the private folder>` ([Reading a `verify`](hosted-migration.md#reading-a-verify)).

### Step 5: integrity checks

Plain HTTP against the test host names, as a user, an integrator and a respondent would call them. No browser: the
hosted sign-in goes through the site.

| Check                      | What it does                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `integrity:list`           | `GET /api/v1/surveys` with the API token: `200`                                                                          |
| `integrity:results`        | `GET /api/v1/surveys/<the public survey>/results` with the token: `200`                                                  |
| `integrity:create`         | Creates a test survey, `Cutover check <time>`: `201` and its id                                                          |
| `integrity:definition`     | Saves a one-question definition to it: `204`                                                                             |
| `integrity:post`           | Posts a response through the public run API, with no credential: `201` and the response's id                             |
| `integrity:read-back`      | Reads the test survey's results: `200`, and the response is in them                                                      |
| `integrity:delete`         | Archives and deletes the test survey: `204`. It runs whenever the survey was created, also after a failure in between    |
| `integrity:bridge-key`     | `GET /private/v1/Surveys/getActive` on the bridge with the access key: `200` and a JSON array. The keys moved            |
| `integrity:public-run`     | `GET /s/<the public survey>` answers `200` with HTML, and `GET /api/v1/public/surveys/<the public survey>` answers `200` |
| `integrity:public-results` | `GET /api/v1/public/surveys/<the public survey>/results`: `200`                                                          |

When the delete fails, its detail names the test survey's id: remove it by hand. When the create fails or gets no
answer, its detail names the survey it asked for, `Cutover check <time>` with the exact time: the server may have
created it all the same, so if a survey of that name exists, remove it by hand. A deleted test survey does not disturb
a later attempt: its `delta`, `reconcile` and `verify --no-pending` still pass.

### Step 6: go or no-go

First the script checks the freeze once more, in every run (also one resumed at this step): go is never offered on a
lifted freeze. If today's Studio is no longer read-only or the old service answers, it records a failed freeze and
goes back to the freeze step, as [`--resume`](#stopping-and---resume) does. When the freeze holds, it prints each
step's evidence from the record and that last freeze check, then asks `Type go or no-go:`.

- **Go** (exit 0): it names the next steps by hand, a full database backup on the new server, then both host names
  (studio and api) switched to it. See [After go](#after-go).
- **No-go** (exit 1): see below.

## No-go from any step

`no-go` is accepted at every step's prompt, at the retry prompt and at the preflight's `continue` prompt. The script
records the decision with the step it was taken at, exits 1, and names the next steps by hand: start the old service,
then turn `READ_ONLY` off on today's Studio. The legacy stores were only read: there is nothing to undo in them. Before
step 2 nothing has been stopped: undo only what was changed.

A no-go closes the record. The next attempt starts with a new record, from the preflight. The new database keeps what
the attempt wrote (the final `delta` and `reconcile`, the deleted test survey); the daily runs and the next window go on
from there, with no `wipe`.

## After go

1. **Take a full backup of the new server's database** before anyone writes to it (the private set-up notes have the
   command).
2. **Switch both DNS records,** `studio.surveyjs.io` and `api.surveyjs.io`, to the new server; the certificates are
   issued at the switch (ADR 0042 point 5). The script changes no DNS.
3. **The old service stays stopped** and today's Studio stays read-only. Problems are fixed on the new server; there is
   no reverse sync. `LEGACY_KEY_REVOKE` is turned on once the switch has held for a day
   ([the takeover runbook](legacy-api-takeover.md#6-the-days-after)), and the checking month of ADR 0042 point 6 starts.
4. **No `migrate-hosted` command touches the database once it is live,** neither the scheduled daily `delta` and
   `reconcile` nor one by hand: stop any schedule.

## The record

`--record` names a file of JSON lines, one per event, each written and synced to disk when it happens:

| Entry      | Holds                                                                                                                                                             |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start`    | When the run began                                                                                                                                                |
| `step`     | The step (`preflight`, `freeze`, `delta-reconcile`, `verify`, `integrity`), its start and end, the outcome (`passed`, `failed` or `interrupted`) and the evidence |
| `freeze`   | The confirmed freeze time                                                                                                                                         |
| `decision` | `go` or `no-go`, when, the step it was taken at, and the evidence of the freeze check that held just before it (when one ran)                                     |

A freeze check on `--resume` that holds is part of the evidence of the step that follows it. The evidence is the step's
notes, the last 20 lines of each command's output with its exit code, and the check results.
That is counts, ids, times and exit codes, never survey content, and never the token or the key.

- **Outside the repository.** A path inside it is refused (exit 2).
- **One file per attempt.** A new run refuses a file that exists, `--resume` refuses one that does not, and a record with
  a decision is closed: `--resume` refuses it.
- **Private** ([plan-hosted rule 6](../../plan-hosted.md)). The counts and ids come from production. Keep the record in
  the private location with the migration reports; the runbook and any pull request say go or no-go and name the file
  there, not its content.

## Stopping and `--resume`

**Ctrl+C.** At a prompt, the script stops there. While a command runs, with the answers typed at a terminal, the
command runs to its end, then the step is recorded as interrupted and nothing new starts. With answers piped in, Ctrl+C
reaches the command too and stops it; over `CUTOVER_REMOTE` it may keep running on the server. A second Ctrl+C exits at
once. **A lost connection** (exit 255 of `ssh`) or a killed command gives no result: the step is recorded as
interrupted, and the command may still be running on the server. When the input ends, the script stops. In every case
it exits 1 and the record stays open.

**`--resume`** continues that run, with the same `--settings` and `--record`:

```sh
pnpm cutover --settings <private folder>/cutover.env --record <private folder>/window-1.jsonl --resume
```

- It goes on at the first step without a pass. A newer entry of a step takes back the passes of the steps after it.
- **The freeze is checked again** before `delta-reconcile`, `verify` and `integrity`. If it was lifted in between
  (today's Studio no longer read-only, or the old service answering), the script records a failed freeze and goes back
  to the freeze step: a new freeze time, a new 5-minute margin, then `delta` and `reconcile` again. A record with no
  confirmed freeze time goes back to the freeze step too. Before the decision the freeze is checked in every run
  ([step 6](#step-6-go-or-no-go)).
- **A migration command still running on the target** (its run lock is live, `migrate-hosted status` shows it) is
  waited for, checked every 15 seconds. Then the step **always runs again**, whatever that command's outcome:
  `delta`, `reconcile` and `verify` are safe to run again, and doing so costs only window time. An interrupted
  `delta-reconcile` runs both commands again. A lock not renewed for 5 minutes is stale: its run stopped, and it holds
  nothing up ([The run lock](hosted-migration.md#the-run-lock)).

| Exit code | Meaning                                                                                                                                                |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0         | Go                                                                                                                                                     |
| 1         | No-go, or stopped (interrupted, a lost connection, the input ended): continue with `--resume` unless a decision was recorded                           |
| 2         | A usage error or a refusal: a missing or invalid setting, a record inside the repository, a record that exists or is closed, `--resume` with no record |

## The legacy resource list

After the switch the old stores are no longer used. **Removing them is the SurveyJS team's decision and action**, when
it chooses (spec-hosted › Cutover); nothing in this repository removes them. The list of what to remove names
production resources, so it is private:

```sh
pnpm inspect:legacy --resources --out <private folder>/legacy-resources.md --env-file <the source env file>
```

- It reads the three `LEGACY_*` connection strings ([Hosted migration › The settings](hosted-migration.md#the-settings);
  variables already set in the environment win over `--env-file`) and lists, read-only, the tables, blob containers and
  file shares of the storage accounts they reach, and the site database's My Surveys tables, with the site's user table
  marked as staying. It writes nothing to the stores.
- It writes the list as Markdown to `--out` and prints only counts. It refuses (exit 2) an `--out` inside the
  repository or one that exists.
- The other resources of the old service (its hosting, other storage, scheduled jobs) need wider access to the other
  provider's account than the migration's credentials: the SurveyJS team adds them to the list by hand.

The list goes to the private legacy documentation.

## Rolling back a deploy on the new server

On the new server the app has database migrations, so going back to the previous image is not always possible
([ADR 0024, changed 2026-11-27](../adr/0024-kysely-and-plain-sql-migrations.md#changed-2026-11-27-older-versions-run-on-additive-migrations)):

- Every migration after 0012 is marked `-- older-versions: run` (additive: older versions still run on it) or
  `-- older-versions: refuse`. A version starts on a database a newer version migrated only when every migration it does
  not know is marked "run"; `surveyjs-studio status` shows the marks.
- Each deploy takes a backup before it changes the image ([ADR 0033](../adr/0033-hosted-target-stores.md)).
- When the new image fails its health check, the deploy runs the **previous** image's
  `surveyjs-studio status --can-start` against the database before going back:

  | Exit | Meaning                                                                                    | What the deploy does                                                                                                       |
  | ---- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
  | 0    | The previous version starts on this database (only "run" migrations are newer)             | Goes back to the previous image                                                                                            |
  | 1    | It would refuse (a newer migration is marked "refuse" or has no mark), or a database error | Does not go back: stops the app and fails with the restore steps. Restore the pre-deploy backup; the writes since are lost |
  | 2    | The previous image predates the rule (it does not know the flag), or a usage error         | Prints the error and goes back as before; if that version refuses the database at start-up, restore the pre-deploy backup  |

The new server's deploy scripts follow this rule; they are private (ADR 0042). Only images that include the rule start
on a database with an unknown "run" migration, so the first deploy after it still rolls back by restoring the backup
when that deploy applied a migration.
