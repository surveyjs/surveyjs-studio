# ADR 0042: One switch to the new server, after a test migration

Status: Accepted (2026-11-24, the product owner's sequence). Changes [ADR 0041](0041-taking-over-the-legacy-api-host.md)
points 1, 2 and 7: there is no early switch of `api.surveyjs.io`. Keeps the rest of ADR 0041 (metrics, the caller log,
the replay, `smoke`, the upload deadline, the legacy-file cap). Changed 2026-11-27: the window's script, its
integrity checks, the resource list and the rollback of deploys (hosted Step 10); see the end.

## Context

ADR 0041 moved `api.surveyjs.io` to the bridge weeks before the cutover, with the bridge on the new server calling
today's Studio. The product owner chose another order (2026-11-24): build the new server, test it on a part of the real
data, and switch both host names once, after the final migration has been checked. Three facts shape it:

- **Today's Studio must stay fixable.** It runs `master` as of #39 on the legacy stores, and a fix may be needed before
  the cutover. Hosted Steps 3–7 change what it would do on production (site access keys accepted as bearer
  credentials, partial saves folded in the results, slower result pages on very large surveys), and none of it is
  needed there if the bridge never calls it.
- **The old service also serves the site's demos and housekeeping** on `api.surveyjs.io`
  ([ADR 0034](0034-legacy-api-scope.md) C6). Pausing them during the window is not acceptable.
- **There is no staging copy** of the data ([ADR 0041](0041-taking-over-the-legacy-api-host.md)), so the rehearsal
  cannot run on one.

## Decision

### 1. Two lines of code

- **`production`** is today's server: created from `master` at `15e30d8`, fixes only. CI publishes the hosted image
  for its commits, Actions › Deploy takes them, and each fix is merged into `master` too. The branch is deleted with
  today's server.
- **`master`** is the new server. Hosted Steps 1–7 merge into it, and every later step builds on it.

### 2. The new server

One server runs Studio, the bridge, PostgreSQL and Prometheus; files go to the provider's S3-compatible object
storage in the same location, and the database's backups to object storage in another location
([ADR 0033](0033-hosted-target-stores.md)). The bridge calls the Studio on the same server from the start; there is no
stage in which it calls today's Studio, so `setup.sh --trusted-proxies` is not needed for this track (the option stays;
it is harmless). The server has **test host names** for Studio and the API, which reach the same apps before and after
the switch. Its set-up stays private (plan-hosted rule 6).

### 3. The site's paths get their own host

The site team builds and deploys **`demoapi.surveyjs.io`** for the site's demos and housekeeping, before the test
migration. The bridge forwards the paths it does not own to that host (`BRIDGE_LEGACY_URL`), so pages that still call
them on `api.surveyjs.io` keep working after the switch, and the old service serves nothing that must stay up through
the window. Which paths move is in the private legacy documentation.

### 4. The test migration

- **About 10 % of the data, as whole accounts:** an account's surveys, results, history, files, projects and members
  move together, so nothing points at data that was not copied. The sample includes the test account and a few large
  surveys. The largest survey is included, or its load is covered by Step 8's scale check.
- **Checked through the test host names:** the compatibility, conformance and Phase 1 user-story suites;
  `pnpm legacy:replay` limited to the sample's surveys and keys and run right after a `delta`, so stale data does not
  read as a difference; `smoke` with the test account's key; a load test (k6) at the rates the usage measurement found,
  with targets from Step 8's scale ADR. Reports stay private (rule 6).
- **Then the target is wiped.** Test writes never reach the final data.

### 5. The final migration and the switch

1. **Announce** one to two weeks before (spec-hosted › Cutover).
2. **Pre-copy everything** while the old side runs, then `verify`. Run `delta` daily up to the window: it keeps the
   window's delta small and measures how long it takes.
3. **Lower the time-to-live** of both DNS records at least two days before.
4. **The window:**
   - the SurveyJS team stops the old service (its site paths already live on `demoapi.surveyjs.io`);
   - today's Studio turns on `READ_ONLY=true`: its banner on the list and the run page, and the read-only editor, exist
     since plan.md Step 14, so `production` needs no new code for the window;
   - `delta`, `reconcile`, `verify`, then the integrity checks through the test host names;
   - **go:** `studio.surveyjs.io` and `api.surveyjs.io` point at the new server; the certificates are issued over HTTP
     at the switch, at a quiet hour, as ADR 0041 point 2 describes for one host;
   - **no-go:** start the old service and turn `READ_ONLY` off. The legacy stores were only read; nothing is lost.
5. **After the switch** problems are fixed on the new server; there is no reverse sync (spec-hosted › Cutover).
   `LEGACY_KEY_REVOKE` is turned on once the switch has held for a day, as ADR 0041 planned.

### 6. After the cutover

A **checking period of one month**. The old service is not started again, and today's Studio server is removed at its
end. The legacy stores stay untouched until the SurveyJS team removes them (spec-hosted › Retirement). Hosted Step 12
starts after the same month.

## Why not the alternatives

| Option                                                                   | Why not                                                                                                                    |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| ADR 0041's early switch, the bridge calling today's Studio for weeks     | The product owner's choice: test the whole new server first and switch once; Steps 3–7 would have to run on today's Studio |
| Merging Steps 1–7 into `master` and deploying `master` to today's server | Changes production behaviour that nothing there needs, and any urgent fix would ship all of it                             |
| Keeping the steps unmerged until the cutover                             | Every fix and every later step stacked on seven open branches                                                              |
| Pausing the site's demos and housekeeping during the window              | Not acceptable to the site team                                                                                            |
| A rehearsal on a staging copy                                            | There is none; the sample on the new server and the daily `delta` measure what the rehearsal was for                       |

## Consequences

- **Hosted Step 2** (users from sign-in) is needed before the test migration: the new server reads no site user table.
- **Step 7's operational part** (the replay gate, the switch, what to watch) moves into the cutover runbook (Step 11);
  [the takeover runbook](../operations/legacy-api-takeover.md) is kept for its Prometheus queries and checks.
- **Step 9** gains sample selection (whole accounts) and wiping the target; the replay gains a filter for the sample.
- **Step 10** shrinks: no new maintenance states for today's server; `pnpm cutover` runs the window's checks and
  records them; rollback by image tag on a database with migrations is still settled there.
- **Step 11** is the test migration and the load test, not a rehearsal on a staging copy.
- **The SurveyJS team** builds `demoapi.surveyjs.io`, stops the old service in the window, and switches both records.

## Changed 2026-11-27

Hosted Step 10 (the cutover kit) built the window's script and settled what the Consequences left to it. The operator's
page is [Hosted cutover](../operations/hosted-cutover.md).

- **Point 5, the window, is one guided script:** `pnpm cutover` (`surveyjs-studio cutover` in the hosted image) runs
  six steps: preflight, freeze, `delta` and `reconcile`, `verify --no-pending`, the integrity checks, then go or no-go.
  Each step is confirmed by the operator and appended to a record kept outside the repository (plan-hosted rule 6);
  no-go is offered at every step, and `--resume` continues a stopped run. The operator runs it from their own machine,
  the migration commands running on the new server through a command prefix (`ssh`); the same script on the server is
  the fallback.
- **The freeze is checked, not made.** People turn on `READ_ONLY` and stop the old service; the script checks today's
  Studio's `/config` and that the old service no longer answers, records the freeze time, and starts the final `delta`
  no sooner than the marks' margin (5 minutes) after it. Go is offered only after one more freeze check.
- **The preflight refuses** a target whose copy has not finished or that has no passed `verify --full` since, so a
  window cannot be started that its own `verify` would refuse after the old service has stopped. For a command left
  running on the server after a dropped connection, the migration tool gained a run lock and `migrate-hosted status`
  ([ADR 0044](0044-the-hosted-migration-tool.md)'s guide): `--resume` waits for it, then runs the step again. As
  built, the preflight reads the new database's schema state (pending migrations, whether this version starts on it)
  through `migrate-hosted status`, from the target env file only, never the environment's database settings.
- **The integrity checks are plain HTTP** on the test host names: with the test account's API token, its surveys and
  results and a write cycle on a test survey that is deleted again; the bridge with the account's migrated access key;
  the public run page and public results. Not `smoke` and browser user-story checks, as planned: `smoke` compares the
  old service with the bridge, and the old service is stopped by then; the hosted sign-in goes through the site.
- **Go** names a full database backup on the new server before both DNS records switch. The script changes no DNS.
- **The rollback of a deploy on a database with migrations** ([Consequences](#consequences), Step 10) is settled in
  [ADR 0024, changed 2026-11-27](0024-kysely-and-plain-sql-migrations.md#changed-2026-11-27-older-versions-run-on-additive-migrations):
  a deploy goes back to the previous image when that image's `surveyjs-studio status --can-start` says it starts on the
  database, and restores the pre-deploy backup when it would refuse. The new server's deploy scripts apply it; they stay
  private (point 2).
- **The legacy resource list** (point 6) names production resources, so it is not a public page as planned:
  `pnpm inspect:legacy --resources` writes it, read-only, to a private file outside the repository, and it lives in
  the private legacy documentation. Removing the resources stays the SurveyJS team's decision.
- **The window's length** is what the daily runs measure, not a fixed target (spec-hosted › Cutover point 5).
