# The load test of the test migration

The load test is part of the test migration (hosted Step 11, [ADR 0042](../adr/0042-one-switch-to-the-new-server.md)).
It runs after `copy --sample` and `verify --sample`, against the new server's test host names, and before `wipe`. Three
[k6](https://grafana.com/docs/k6/latest/) scripts in `load-tests/` put the load of the old API's busiest callers and of
Studio's heaviest pages on the new server:

| Script                  | What it sends                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `bridge-get-survey.js`  | The scheduled job's reads: `getSurvey` through the bridge at a steady rate, over a list of surveys, again and again |
| `bridge-post-bursts.js` | Bursts of the old API's `post` through the bridge to one test survey                                                |
| `studio.js`             | Studio's survey list, pages of the results, the export of the largest sampled survey, and saves of a definition     |

This page is written in general terms. The host names, the survey ids, the rates to use and the token are in the private
deployment notes (plan-hosted.md, rule 6); none of them go into the repository.

## Where it runs

- **From the operator's machine,** with k6 or its Docker image, against the test host names. Never in CI, and never
  against the production host names.
- **The settings come from the environment.** The scripts read them with `__ENV`; `k6 run` passes the shell's
  environment on. The id list is a file outside the repository.
- **The scripts print counts and timings only,** never a host, an id or the token. But k6's own warning for a failed
  request prints its URL, with the host and the survey id. Keep the console output private, as the replay's report.
- **Do not use `--http-debug`:** it prints every request's headers, the token included.
- **A summary file** (`--summary-export <file>`) or any `--out` goes to a folder outside the repository. Never use a
  cloud output: the results stay on the operator's machine.

## Before you start

1. **The test migration is copied and verified:** `copy --sample` and `verify --sample`
   ([Hosted migration](hosted-migration.md)).
2. **The ids.** From the private notes:
   - a file of the surveys the scheduled job reads, among the sampled ones: one survey id per line; blank lines and
     lines that start with `#` are skipped, and an id may repeat;
   - the post ID of a published test survey on the test server, made for the bursts;
   - the id of the largest sampled survey, and of a survey with 20 history entries for the saves.
3. **An API token** (`sjs_…`) of the largest survey's owner, and, if the user with the most surveys is someone else, one
   of theirs. They are made on the test server only (how is in the private notes) and go away with `wipe`.
4. **Studio's per-address limits** (below): set them for the run on the test server.

### Studio's per-address limits

Studio limits the respondent's operations per client address and minute: `PUBLIC_RATE_LIMIT` (default 60),
`PUBLIC_SUMMARY_RATE_LIMIT` (10) and `PUBLIC_FILE_RATE_LIMIT` (600). The bridge passes the caller's address on, and
with the bridge in Studio's `TRUST_PROXY` every request of the load test counts against the operator's one address
(without it, against the bridge's). `getSurvey` and `post` count against `PUBLIC_RATE_LIMIT`. The owner routes of
`studio.js` have no such limit.

- **`getSurvey`.** The default rate, 30 a minute, stays under the limit. Above it, Studio refuses the bridge's
  revalidations and the bridge serves its cached copy: the reads still succeed, and
  `surveyjs_bridge_survey_cache_total{result="stale"}` grows. That is also what happens after the switch when one
  caller reads that often. To put every read on Studio, raise `PUBLIC_RATE_LIMIT` for the run.
- **`post`.** Any burst above one a second needs the limit raised: Studio refuses the rest with `429`, and the script's
  `bridge_rate_limited` threshold fails.

Raise `PUBLIC_RATE_LIMIT` in the test server's settings file (for example to 100000) and restart Studio before the run.
Put the default back and restart again after it, before the full pre-copy.

## The scripts

### `bridge-get-survey.js`: the scheduled job

`GET /public/Survey/getSurvey?surveyId=…` at a constant rate. The ids are taken from the file in order, and again from
the start, as the job re-reads its fixed set. Reads only.

| Variable                     | Default | Meaning                                                 |
| ---------------------------- | ------- | ------------------------------------------------------- |
| `LOAD_BRIDGE_URL`            | —       | The bridge's test host, `https://…`                     |
| `LOAD_SURVEY_IDS_FILE`       | —       | The id file; with Docker, its path inside the container |
| `LOAD_GET_SURVEY_PER_MINUTE` | `30`    | The rate. Take the job's rate from the private notes    |
| `LOAD_DURATION`              | `5m`    | How long it runs (a k6 duration: `90s`, `30m`, `1h`)    |

A request passes when it answers `200` with a JSON object.

### `bridge-post-bursts.js`: bursts of `post`

`POST /public/Survey/post` with `{ "postId": …, "surveyResult": "{\"loadTest\":…}" }`, as the Form Library sends it.
Each burst ramps up to the peak, holds it and drops to nothing; the bursts rest between them.

**Every request stores a real response** in the test survey on the test target. The responses go with `wipe`; until
then they are visible in the survey's results.

| Variable                    | Default | Meaning                                       |
| --------------------------- | ------- | --------------------------------------------- |
| `LOAD_BRIDGE_URL`           | —       | The bridge's test host, `https://…`           |
| `LOAD_POST_ID`              | —       | The test survey's post ID                     |
| `LOAD_POST_PEAK_PER_SECOND` | `5`     | The peak rate (needs the limit raised, above) |
| `LOAD_POST_BURSTS`          | `3`     | How many bursts                               |
| `LOAD_POST_RAMP_SECONDS`    | `30`    | The ramp from nothing to the peak             |
| `LOAD_POST_HOLD_SECONDS`    | `30`    | How long the peak holds                       |
| `LOAD_POST_REST_SECONDS`    | `60`    | The pause between bursts                      |

A request passes when it answers `200`. The bridge answers `200` for an unknown post ID too and stores nothing: check
afterwards that the test survey's response count grew by the number of requests.

### `studio.js`: Studio's heaviest pages

The routes [`pnpm scale:check`](../operations.md#measuring-scale) times, through `/api/v1` with the token as a bearer,
run side by side:

- **the survey list** (`GET /surveys`) at a constant rate, with the list token;
- **pages of the results** of the largest survey (`GET /surveys/{id}/results`, following `nextCursor`);
- **the export** of the largest survey (`GET /surveys/{id}/results/export?format=csv`), one at a time; the body is
  dropped as it arrives. It may run on after the others stop, up to 15 minutes;
- **saves of a definition:** a read for the `ETag`, then `PUT /surveys/{id}/definition` with `If-Match`, one at a time.
  Each save adds a `loadTestAt` property to the definition and a history entry.

| Variable                  | Default             | Meaning                                                        |
| ------------------------- | ------------------- | -------------------------------------------------------------- |
| `LOAD_STUDIO_URL`         | —                   | Studio's test host, `https://…` (with its path, if it has one) |
| `LOAD_STUDIO_TOKEN`       | —                   | An API token of the largest survey's owner                     |
| `LOAD_LIST_TOKEN`         | `LOAD_STUDIO_TOKEN` | An API token of the user with the most surveys                 |
| `LOAD_SURVEY_ID`          | —                   | The largest sampled survey                                     |
| `LOAD_SAVE_SURVEY_ID`     | `LOAD_SURVEY_ID`    | A survey with 20 history entries, for the saves                |
| `LOAD_DURATION`           | `2m`                | How long the list, results and saves run                       |
| `LOAD_LIST_PER_MINUTE`    | `30`                | Survey lists a minute                                          |
| `LOAD_RESULTS_PER_MINUTE` | `6`                 | Results reads a minute                                         |
| `LOAD_RESULTS_PAGES`      | `3`                 | Pages per results read (500 responses each)                    |
| `LOAD_SAVE_PER_MINUTE`    | `12`                | Saves a minute                                                 |
| `LOAD_EXPORT_RUNS`        | `1`                 | How many exports, one after the other                          |

## Running it

With k6 installed, from the repository root. Read the token without echoing it, so it stays out of the shell's history:

```sh
read -rs LOAD_STUDIO_TOKEN && export LOAD_STUDIO_TOKEN
export LOAD_STUDIO_URL=https://<Studio's test host> LOAD_SURVEY_ID=<the largest sampled survey>
k6 run load-tests/studio.js

LOAD_BRIDGE_URL=https://<the bridge's test host> LOAD_SURVEY_IDS_FILE=<a folder outside the repository>/ids.txt \
  k6 run load-tests/bridge-get-survey.js
```

With the Docker image, the scripts and the id file's folder are mounted read-only. `-e NAME` without a value copies the
variable from the shell, so no value is on the command line:

```sh
docker run --rm -v "$PWD/load-tests:/scripts:ro" -v "<a folder outside the repository>:/data:ro" \
  -e LOAD_BRIDGE_URL -e LOAD_SURVEY_IDS_FILE=/data/ids.txt -e LOAD_GET_SURVEY_PER_MINUTE \
  grafana/k6 run /scripts/bridge-get-survey.js
```

k6 exits `99` when a threshold fails. Run the scripts one at a time, or together from two shells to see the bridge's
load and Studio's at once. Watch the bridge with the takeover runbook's
[Prometheus queries](legacy-api-takeover.md#4-watch) while they run.

## The thresholds

A script passes when all its thresholds hold. Studio's are the targets of
[ADR 0033 › Readiness](../adr/0033-hosted-target-stores.md#readiness-hosted-step-8-2026-11-25), on the 95th percentile, as
`pnpm scale:check` has them:

| Metric                     | Threshold      | Target                                                                      |
| -------------------------- | -------------- | --------------------------------------------------------------------------- |
| `studio_list_surveys`      | p(95) < 500 ms | The survey list                                                             |
| `studio_export_first_byte` | p(95) < 1 s    | The export's first rows (measured to the answer's first byte)               |
| `studio_export_total`      | p(95) < 10 min | Every row of the export fetched                                             |
| `studio_save_definition`   | p(95) < 500 ms | A save of a survey with 20 history entries                                  |
| `checks`                   | over 99 %      | The requests answer as expected (every script)                              |
| `http_req_failed`          | under 1 %      | No error status (the bridge scripts)                                        |
| `bridge_rate_limited`      | none           | No `429` (the bridge scripts; for `getSurvey`, a `429` with nothing cached) |

`studio_results_page` is printed without a threshold: the Table's target applies once results are on the server, after
the migration. A metric with no successful request prints `0` and does not fail its threshold; `checks` fails then.

## After the run

1. Put `PUBLIC_RATE_LIMIT` back and restart Studio.
2. Keep the console output and any summary file in the private location. The PR states pass or fail, and the thresholds
   that failed.
3. `wipe` the test target with the rest of the test migration: the posted responses, the saved definitions and the
   tokens go with it.
