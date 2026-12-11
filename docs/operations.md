# Operations

For the people who run My Surveys: the SurveyJS team and the surveyjs.io site team. It covers the image and how to run
it, monitoring, read-only mode, the configuration of each deployment mode, the settings for accounts, the two commands
that erase an account's data, the webhook secret, the header policy, the rollout and rollback runbook, and the release
of the self-hosted image. Every variable, with its values and default, is in
[Development](development.md#environment-variables-server); how to run each mode on your own machine is in
[Running the app](running.md). The secrets scan and the review before the repository goes public are in
[Going public](operations/going-public.md).

Commands are for Git Bash or any POSIX shell, from the repository root, with Node.js 24. Nothing here depends on a
particular host: "the host" is the machine that runs the container, and "the reverse proxy" is whatever terminates
https in front of it.

## Deployment

My Surveys ships as a Docker image: the server, which also serves the built web app. Build it from the repository
root with `pnpm image:build` (`docker build -t surveyjs-studio-hosted:local .`). Try it locally with `pnpm prod-like:up`
([prod-like mode](development.md#prod-like-mode)). The same image serves modes 1 and 4: only its settings differ
([below](#configuration-by-deployment-mode)).

The `Dockerfile` has three targets, built from the same stages ([ADR 0028](adr/0028-the-self-hosted-image.md)):

| Target        | Build                                 | What it is                                                                     |
| ------------- | ------------------------------------- | ------------------------------------------------------------------------------ |
| `runtime`     | `docker build .` (the last stage)     | The hosted image: port 3000, no defaults; this section describes it            |
| `self-hosted` | `docker build --target self-hosted .` | The free image (mode 2b): port 8080, SQLite on `/data`, password sign-in       |
| `bridge`      | `docker build --target bridge .`      | The bridge for the old API's actions: port 3002 ([below](#running-the-bridge)) |

The self-hosted image is for self-hosting admins: [Self-hosting](self-hosting.md). It is released from `v*` tags
([below](#releasing-the-self-hosted-image)).

| Item     | Value                                                                                                                                            |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Process  | `node --import tsx src/main.ts` in `/app/server`, as the user `node` (uid 1000)                                                                  |
| Port     | `3000` (`EXPOSE 3000`); put an https proxy or load balancer in front                                                                             |
| Set      | `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=3000`, `WEB_ROOT=/app/web` (the built web app)                                                      |
| Liveness | `GET /healthz`: `200` while the process runs; the image's `HEALTHCHECK` calls it                                                                 |
| Ready    | `GET /readyz`: `200 {"status":"ok"}`, else `503` with `failing`: the failed checks by name, e.g. `sql`. It never shows an error text or a secret |

`HOST=0.0.0.0` makes the server listen on every interface of the container, which is what a container needs; outside a
container the default stays `127.0.0.1`. `WEB_ROOT` makes the server serve the web app with the web app's header
policy (see [below](#the-header-policy)); `/api`, `/__dev`, `/healthz` and `/readyz` keep the server's own routes and
headers. `/__dev` holds only the dev sign-in, and the server refuses to start with it (`IDENTITY_PROVIDER=dev`) when
`NODE_ENV=production` or `APP_EDITION=hosted`, so in production that path answers `404`.

**Timeouts and a proxy.** `REQUEST_TIMEOUT_SECONDS` (default `300`) is the time the whole request, headers and body,
may take; a slower client gets `408` and the connection closes. It also bounds a body the server reads and drops
after an early answer. On shutdown (`SIGTERM`) the server closes idle keep-alive connections at once and waits for
requests in flight, so a request that is still arriving can hold it for up to this time. A proxy or load balancer in
front must allow at least the app's body limit (`LIMIT_MAX_DOCUMENT_BYTES`, 30 MB by default, for a definition) and
this timeout; if its own limits are lower, it answers first, with its own page.

### Running the image

1. **The settings** go in an env file on the host, outside any repository, readable only by the account that starts
   the container (`chmod 600`). The variables of each mode are [below](#configuration-by-deployment-mode).
   With `docker run --env-file`, write each value **without quotes**: Docker keeps quotes and `#` as part of the value
   and does not expand `$`. (Docker Compose's `env_file` removes quotes and expands `$`; see
   [Running the app](running.md#changing-settings).) The commands of this page (`inspect:legacy-schema`,
   `smoke:legacy`, `account:*`) read their `--env-file` with Node's parser instead, which removes quotes and ends an
   unquoted value at `#`: there, quote a value that holds `#`. So give the commands a file of their own.
2. **Start one container**, with the port published to the reverse proxy only, never to the internet:

   ```sh
   docker run -d --name surveyjs-studio --restart unless-stopped \
     --env-file /etc/surveyjs-studio/app.env -p 127.0.0.1:3000:3000 surveyjs-studio-hosted:<tag>
   ```

3. **The reverse proxy** terminates https for `PUBLIC_BASE_URL`, forwards every path to port 3000, sets
   `X-Forwarded-For`, and passes the app's headers through unchanged ([the header policy](#the-header-policy)). Its
   body size limit and timeout are at least the app's (above). Compression belongs there too: the app sends none.
   `/readyz` is the one exception: it reaches the stores, so the proxy forwards it only for the monitor's addresses
   (or the monitor calls `http://127.0.0.1:3000/readyz` on the host) and answers `404` to anyone else.
4. **`TRUST_PROXY`** is the address the proxy's connections come from, as the container sees it. Without it every
   user shares the proxy's rate-limit counters (sign-in allows 30 requests a minute per address) and a saved respondent
   address is the proxy's. When the proxy runs on the same host and reaches a published port, that address is
   usually the Docker network's gateway (`docker network inspect bridge`, `Gateway`). A proxy that runs in a container
   on a user-defined network connects from that network's subnet (`docker network inspect <network>`, `Subnet`); with
   host networking (`--network host`) it is `127.0.0.1`. Check it once: the `incoming request` log lines must show
   clients' addresses (truncated, such as `203.0.113.0`) in `remoteAddress`, not the proxy's.

**One instance.** The rate-limit counters live in the process, so a second instance counts alone; sessions are sealed
cookies and need no shared store. One instance is enough for mode 1.1.

**Changing a setting or the image: re-create the container.** A container keeps the environment it was created
with: `docker restart` does **not** read the env file again. After any change to the env file, and to run another
image tag, remove the container and run it again with the same command:

```sh
docker stop --time 60 surveyjs-studio   # SIGTERM: requests in flight may finish; SIGKILL after 60 s
docker rm surveyjs-studio
docker run -d --name surveyjs-studio --restart unless-stopped \
  --env-file /etc/surveyjs-studio/app.env -p 127.0.0.1:3000:3000 surveyjs-studio-hosted:<tag>
```

Then check the `starting` log line (`docker logs surveyjs-studio`; [Logs](#logs)): it shows the settings the process
really runs with. (`docker rm -f` would kill it at once, cutting requests in flight.) The app has no database
migrations: the stores keep the legacy formats, so any earlier image runs on the same data, and rolling back the app
is re-creating the container with the previous tag.

**Where the images come from.** Every push to `master` or `production` whose CI passes publishes the image CI tested as
`ghcr.io/surveyjs/surveyjs-studio-hosted:<commit sha>` (the full 40-character commit id; [Development › CI](development.md#ci)).
`production` is today's studio.surveyjs.io until the cutover: fixes only, each merged into `master` too. There is no `latest` tag: a deployment names the commit it runs. The package is private, and stays private when the repository goes public;
pulling it needs a GitHub token with `read:packages`. The name without `-hosted`, `surveyjs-studio` (on ghcr.io, and
later Docker Hub), is the self-hosted image, a public package ([below](#releasing-the-self-hosted-image)).

**A server for it.** [Setting up a Hetzner server](operations/hetzner-server-setup.md) walks through the server and its
firewall; then `deploy/hetzner/setup.sh` installs Docker and Caddy for https and starts the app, and
`deploy/hetzner/update.sh <tag>` deploys later tags, with a rollback when the new one is not healthy.

**No settings in the image.** `.dockerignore` keeps every `.env`, `*.env`, key and certificate file out of the build
(`pnpm check:deps` checks those lines), and the server package ships only `src` (without tests) and `fixtures`
(`files` in `server/package.json`). Before pushing an image, check that this prints nothing:
`docker run --rm --entrypoint sh surveyjs-studio-hosted:<tag> -c 'find /app -name "*.env*"'`.

## Running the bridge

The bridge ([ADR 0035](adr/0035-legacy-api-bridge.md), [ADR 0039](adr/0039-bridge-public-actions.md)) is a separate
service, with an image target of its own. It answers the old API's public actions through Studio's public API and
forwards every other path to the old service ([what it answers](api/legacy-compat.md)). It holds no store and no store
credentials, so it needs no volume and no secret.

```sh
docker build --target bridge -t surveyjs-studio-bridge:local .
docker run -d --name bridge -p 3002:3002 \
  -e BRIDGE_STUDIO_URL=<Studio's API base URL, with /api/v1> \
  -e BRIDGE_LEGACY_URL=<the old service's base URL, https> \
  -e BRIDGE_TRUST_PROXY=<the reverse proxy's address> \
  surveyjs-studio-bridge:local
```

| Item     | Value                                                                                                                                                          |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Process  | `node --import tsx src/main.ts` in `/app/bridge`, as the user `node`                                                                                           |
| Port     | `3002` (`BRIDGE_PORT`); the image listens on all addresses (`BRIDGE_HOST=0.0.0.0`). Put an https proxy in front of it                                          |
| Settings | The `BRIDGE_*` variables in [the settings table](api/legacy-compat.md#settings). Two are required                                                              |
| Logs     | JSON lines on standard output, level `info`, one `"msg":"request"` line per request ([below](#the-callers-of-each-action))                                     |
| Metrics  | With `BRIDGE_METRICS_PORT` set, `GET /metrics` on that port only ([Metrics](#metrics)); the image sets `BRIDGE_METRICS_HOST=0.0.0.0`                           |
| Health   | None: the image has no `HEALTHCHECK`, because an address the bridge answered itself would differ from the old host. A probe can use a forwarded path (`GET /`) |

- **Studio must be the hosted edition** (`APP_EDITION=hosted`). Only it routes the operations the bridge calls; any
  other edition answers them `404`, so every action would answer as for an unknown survey or file.
- **Studio's `TRUST_PROXY` must list the bridge.** The bridge sends the caller's address in `X-Forwarded-For`, and Studio
  uses it only from a trusted peer. Set Studio's `TRUST_PROXY` to the bridge's address, as the Studio container sees it
  (see [Running the image](#running-the-image), step 4), or Studio's IP capture and per-address rate limits see the
  bridge for every respondent.
- **`BRIDGE_TRUST_PROXY` must list the reverse proxy in front of the bridge,** so the bridge knows the real caller. The
  proxy's `X-Forwarded-For` is passed on unvalidated: list only a proxy that overwrites or appends the header.
- **`BRIDGE_LEGACY_URL` should be an `https:` URL.** The forwarded requests carry the callers' headers.
- **Studio's public limits apply to the bridge's calls.** Studio's `PUBLIC_RATE_LIMIT` (60 a minute per address and
  operation by default), `PUBLIC_FILE_RATE_LIMIT` for the legacy files and `PUBLIC_SUMMARY_RATE_LIMIT` (10 by default)
  for `getResult` count each respondent separately only through the address above. A very large public result set is
  read one Studio page at a time, so it streams slowly.
- **A proxy or CDN in front of the bridge needs a read-idle timeout above 120 seconds.** While Studio limits a large
  `getSurveyPublicResults` stream, the bridge waits up to 120 seconds between pages and sends nothing meanwhile; a
  shorter response or idle timeout cuts the stream.
- **A change of settings or image: re-create the container,** as for Studio.
- **Check it** with a request that needs no data: `curl -i <bridge>/public/Survey/getSurvey` answers `400` from the bridge
  itself (no survey ID), and a path the bridge does not own, for example `curl -i <bridge>/`, shows the old service's answer.
  To try it against a local Studio without Docker, follow [the Step 5 demo](demo/hosted-05.md).
- **Taking over `api.surveyjs.io`** with the bridge has its own runbook:
  [Taking over `api.surveyjs.io`](operations/legacy-api-takeover.md).

### The callers of each action

Metrics cannot say who still calls an action (a label per key would let any caller create series at will), so the
bridge writes one log line per request, once its answer is done or the caller has left:

```json
{
  "level": 30,
  "time": 1795448061744,
  "pid": 7,
  "hostname": "bridge",
  "reqId": "req-8",
  "action": "getActive",
  "method": "GET",
  "status": "200",
  "ms": 5.7,
  "key": "c81dae3a7718687e",
  "msg": "request"
}
```

`action`, `method` and `status` are the metric's labels; `ms` is the duration; `cache` (`hit`, `miss`, `stale`, `none`)
is there for a `getSurvey` read; `key` is the first 16 hex digits of the SHA-256 of the caller's key, lower-cased first
unless it is an `sjs_` token (Studio's `hashCredential`), and is left out when there is no key; `path`, without its
query, is there for a forwarded request. The line never holds the key, the query or the caller's address.

`bridge-callers`, a command in the bridge image, reads such a log on standard input, line by line (any other line is
skipped), and writes a CSV with one row per UTC day, key prefix and action:

```text
day,key,action,count,first,last
2026-11-22,,getSurvey,4,2026-11-22T15:34:14.741Z,2026-11-22T15:34:21.744Z
2026-11-22,c81dae3a7718687e,getActive,1,2026-11-22T15:34:14.931Z,2026-11-22T15:34:14.931Z
```

For one day of the container's log (`docker logs` writes the lines to standard output; the command reads them as a
stream, so a long log is never held in memory):

```sh
docker logs --since 2026-11-22T00:00:00Z --until 2026-11-23T00:00:00Z bridge 2>/dev/null \
  | docker exec -i bridge bridge-callers > callers-2026-11-22.csv
```

The hourly job on the hosted server runs this over the last full hour and appends the rows to that day's file, so a
day has up to 24 rows per key and action (sum them); lines of a container replaced mid-hour, and hours the server was
down, are not counted. Keep the files until the bridge is retired. To find a key's owner, hash the owner's key the same way (until the
migration, the site's keys; afterwards `legacy_access_keys` holds the same hash).

## Releasing the self-hosted image

A release is a git tag `vX.Y.Z` on a `master` commit whose CI passed (`vX.Y.Z-rc.1` and the like for a pre-release):

```sh
git tag v1.2.3 <commit> && git push origin v1.2.3
```

The push starts `.github/workflows/release.yml`:

1. **`tags`**: the image tags (`scripts/release-tags`): `v1.2.3`, `v1.2`, and `latest` when the tagged commit is on
   `master` (a patch tagged on another branch moves `v1.2` but not `latest`); a pre-release gets only its own tag. Any
   other `v*` tag fails the run here. It also finds the previous release: the highest earlier release that has an image
   in `RELEASE_IMAGE`. A release with no image there is skipped; any other registry error fails the run, so an outage
   cannot skip the upgrade check.
2. **`checks`**: `.github/workflows/self-hosted-image.yml`, as in CI: the amd64 image, the image checks (with the upgrade
   from the previous release, pulled from `RELEASE_IMAGE`) and the e2e suites on the image.
3. **`build`**: builds linux/amd64 and linux/arm64 with an SBOM and provenance, and pushes them to `RELEASE_IMAGE` by
   digest, with no tag. The digest is in the run's summary.
4. **`verify`**: on that digest, the arm64 image must answer `/healthz` within 90 s under QEMU, and the amd64 image must
   pass a vulnerability scan (Grype: no critical vulnerability that has a fix). The scan report and the SBOM are the
   run's artifacts. This job has `packages: read` only, because the scanner is a third-party action.
5. **`tag`**: only after `verify` passed, puts every tag on the verified digest and checks that each one names it.

**Where it goes.** `RELEASE_IMAGE` (the workflow's `env`) is `ghcr.io/surveyjs/surveyjs-studio`, a public package
from `v0.1.0`: anyone pulls it without signing in. It is the image's home for now. Docker Hub
(`surveyjs/surveyjs-studio`) comes later; then `RELEASE_IMAGE` names Docker Hub and the tags are mirrored to ghcr.io
([ADR 0028](adr/0028-the-self-hosted-image.md)).

**The licence key.** The repository secret `SURVEYJS_IMAGE_LICENSE_KEY` becomes the image's
`SURVEYJS_IMAGE_LICENSE_KEY`. The build reads it from the environment by name; it is never on a command line. The
secret is set, so release images ship the key. Without the secret (a fork, or a local build) the image has no key, and
the SurveyJS components show their licence notice.

**A bad release.** If the smoke run or the scan fails, no tag moves: `latest` and `vX.Y` still name the previous
release, and nobody can pull the new version by its tag. The pushed digest stays in the package as an untagged
version; delete it on GitHub (open the package, find the untagged version with the digest from the run's summary)
or leave it. Fix the problem and release a new patch version; never push a tag `vX.Y.Z` twice.

If `tag` fails part way (a registry error), some tags may already name the new digest. Run the job again: tagging the
same digest is safe to repeat.

A release whose `checks` or `verify` job fails leaves a git tag without an image tag. The next release skips it: its
`tags` job takes the highest earlier release that `docker buildx imagetools inspect` finds in `RELEASE_IMAGE`, and the
upgrade check is skipped when none is found.

A release that was published and then turns out bad is deleted by hand: on GitHub, open the package, find the version
that carries the tags, and delete it. `latest` and `vX.Y` then name nothing until the next release; to point them back,
run `docker buildx imagetools create --tag <RELEASE_IMAGE>:latest <RELEASE_IMAGE>:<previous tag>` (the same for `vX.Y`).

## The sandbox (studio.demos.surveyjs.io)

The sandbox (mode 2a, [ADR 0030](adr/0030-the-sandbox-mock-in-the-browser.md)) is a static site on the shared
SurveyJS demos server, at `https://studio.demos.surveyjs.io`
([ADR 0031](adr/0031-publishing-the-sandbox.md)). It keeps no data on the server: visitors' data stays in their
browsers.

### How a release reaches it

1. A `v*` tag, or a manual run, starts the **Publish sandbox** workflow (`.github/workflows/sandbox.yml`).
2. `test` builds the sandbox, serves it with the repo's nginx configuration (`pnpm sandbox:serve`) and runs the
   `@sandbox` suites against it (`pnpm e2e:sandbox:url`) on Chromium.
3. `publish` adds a commit to the **pointer branch** `sandbox`. Its only file, `COMMIT`, holds the tested commit's sha.
   The branch is not a copy of the source (the workflow's token may not push commits that change workflow files), so
   its log is a history of deploys. When the branch already names the commit and the live site already serves it,
   `publish` pushes nothing. A push would start a rebuild of the same commit, and `smoke`, which passes its wait at
   once, would test the site while it is being replaced. To rebuild the live commit anyway, run
   `make up-surveyjs-studio-sandbox` on the demos server.
4. The push reaches the demos server's webhook. whd runs `make up-surveyjs-studio-sandbox`, which reads `COMMIT`,
   fetches that commit with the read-only token and builds the site from source with nginx.
5. `smoke` waits until the live `/version.json` names the commit (up to 30 minutes), then runs the same suites against
   the live URL. It runs after the deploy, so it reports a bad site; it does not stop one. Roll back (below) when it
   fails.

### One-time setup (product owner)

Do this once. Never put a token or key in the repository.

1. **A read-only token, only while the repository is private.** On GitHub create a fine-grained personal access token
   for `surveyjs/surveyjs-studio` only, with **Contents: read**. On the demos server put it in `env/.env` as
   `STUDIO_GITHUB_TOKEN`. The build reads the private repository with it. Fine-grained tokens expire: set a reminder to
   renew it. An expired token shows as a `smoke` job that times out with the old commit still live. Once the
   repository is public you do not need a token (step 5).
2. **The licence key.** `SURVEYJS_LICENSE_KEY` must be in the same `env/.env` (other demos already use it). It must
   cover `studio.demos.surveyjs.io`. Without it the build still works and the sandbox shows the licence notice.
3. **The webhook.** In the surveyjs-studio repository, Settings › Webhooks › Add webhook: payload URL
   `https://webhook.demos.surveyjs.io`, content type `application/json`, secret the demos server's
   `GITHUB_WEBHOOK_SECRET`, and only the **push** event. whd acts on pushes to `sandbox` and ignores other branches.
4. **The demos-infrastructure change.** Merge or push the branch `feat/surveyjs-studio-sandbox` (the folder
   `projects/surveyjs-studio-sandbox/`, the whd mapping and the Makefile targets) and update the demos server. Then
   run `make up-surveyjs-studio-sandbox` once, or let the first publish trigger it.
5. **Once the repository is public (after Step 11).** The token is not needed any more. In
   `projects/surveyjs-studio-sandbox` of demos-infrastructure, remove the `secrets` blocks from the demo's
   `docker-compose.yml` (the one under the service and the top-level one), and remove `STUDIO_GITHUB_TOKEN` from
   `env/.env`. Then run `make up-surveyjs-studio-sandbox` once. Do not leave the token empty: BuildKit then sends an
   empty credential and GitHub answers `401 Unauthorized`, even for a public repository. Revoke the token on GitHub
   afterwards.

### Publishing

In GitHub: **Actions › Publish sandbox › Run workflow**, with `ref` set to a branch, tag or commit (the default is
`master`). Or push a `v*` tag. One run publishes at a time, and a newer waiting run replaces an older waiting one (GitHub concurrency keeps one
pending run), so after pushing two tags close together check the Actions list. When it ends green, `https://studio.demos.surveyjs.io/version.json`
names the commit.

### Rolling back

Run the same workflow with an older `ref` (a tag or a commit). It tests that ref, and adds a pointer commit that names
it, and the server rebuilds. The older ref must already have the scripts the workflow runs: `build:sandbox`,
`sandbox:serve` and `e2e:sandbox:url`.

### What is live

```sh
curl -s https://studio.demos.surveyjs.io/version.json
# {"commit":"<sha>","dataVersion":1,"base":"/"}
```

`commit` is the source commit the build came from, `dataVersion` is the seed's `version`, and `base` is the path the
build is for. An older build has no `base`: it is for `/`.

### Hosting under a sub-path

The demo is at the root of its subdomain. Another host can put a build under a sub-path, such as
`https://example.com/studio/`:

1. Build for it: `SANDBOX_BASE=/studio/ pnpm build:sandbox`. The base is fixed at build time: a build for `/studio/`
   works only there, and a build for `/` only at the root.
2. Serve `web/dist-sandbox/` at `/studio/`. Answer any other path below it with `/studio/index.html` (the app's
   pages are client-side routes), and send a missing file under `/studio/assets/` as a real 404.
3. Send the same headers and cache rules as `deploy/sandbox/` ([ADR 0031](adr/0031-publishing-the-sandbox.md) D4,
   D5), with each path under `/studio/`. In particular `frame-ancestors *` goes on `/studio/s/*` only. The repo's
   nginx file is for the root and does not do this for you.
4. Check: `curl -s https://example.com/studio/version.json` shows `"base":"/studio/"`.

One sandbox per origin: the data (localStorage) and the session cookie belong to the origin, so two sandboxes under
two paths of one origin would share them.

### Changing `sandbox.config.json` without a rebuild

On the demos server edit `projects/surveyjs-studio-sandbox/config/sandbox.config.json` (`maxUploadKb`,
`storageLimitKb`, `seedBudgetKb`). The folder is mounted read-only into the container as `/srv/sandbox-config/`, and
nginx serves that file in place of the build's one. The next page load reads the new values: no rebuild and no
restart. It is sent `no-store`. Deleting the file goes back to the build's own file. The file is tracked in
demos-infrastructure, so an edit on the server is a local change in that checkout: commit it to
demos-infrastructure (or stash it before a `git pull`).

### The headers

The sandbox's nginx sends the same policy as the server, from `deploy/sandbox/` (see [The header
policy](#the-header-policy)). The router in front of it uses only `compress@file`, not `security-headers@file`, which
would replace the CSP. Check as in that section, for example:

```sh
curl -sI https://studio.demos.surveyjs.io/ | grep -i content-security-policy        # frame-ancestors 'none'
curl -sI https://studio.demos.surveyjs.io/s/x | grep -i content-security-policy     # frame-ancestors *
curl -sI https://studio.demos.surveyjs.io/version.json | grep -i cache-control       # no-cache
```

### Bumping the data version

When a release changes the seed's content or the stored document's format, raise `version` in
`server/fixtures/sandbox.json` and run `pnpm sandbox:seed` (see [Development](development.md#the-sandbox-step-9)).
Returning visitors then see **This demo has been updated** and **Reset to continue**, instead of data the new code may
not read. A visitor with another tab open on the old release sees the banner **The demo was updated in another tab. Reload this page.** with a **Reload** button.

## Monitoring

### Health and readiness

`/healthz` answers `200` while the process runs. The image's `HEALTHCHECK` calls it every 30 s, but it only marks
the container `unhealthy`: Docker does not restart it (`--restart unless-stopped` acts only when the process exits).
The host's monitoring, or an orchestrator, must alert on an `unhealthy` container and re-create it. `/readyz` checks
what the app needs, in parallel, each with a 5 s limit, and names the checks that failed. Calls that arrive together
share one run of the checks, and its answer, ready or not, is reused for 5 s: the stores see at most one check every
5 s, however often `/readyz` is called.

| Check             | When                                    | What it does                                                                                                 |
| ----------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `sql`             | `STORAGE_PROVIDER=azure-legacy`         | `SELECT 1` on the site database (also the `surveyjs-sql` users)                                              |
| `surveys-storage` | `STORAGE_PROVIDER=azure-legacy`         | Reads the surveys account's properties and lists one table                                                   |
| `results-storage` | `STORAGE_PROVIDER=azure-legacy`         | The same on the results account                                                                              |
| `memory`          | `STORAGE_PROVIDER=memory`               | Always ready                                                                                                 |
| `database`        | `STORAGE_PROVIDER=sqlite` or `postgres` | `select 1` on the database, waiting at most 3 s                                                              |
| `files`           | `STORAGE_PROVIDER=sqlite` or `postgres` | `FILE_STORE=local`: the folder can be written; `s3`: `HeadBucket` on the bucket (a missing one is not ready) |

```text
200 {"status":"ok"}
503 {"status":"unavailable","failing":["sql"]}
```

The answer never holds an error text, a host name or a key. The sign-in server (`auth.surveyjs.io`) is not checked on
purpose: when it is down, signing in fails and everything else keeps working. Alert when `/readyz` is not `200` for
more than a minute, and look at the logs for the reason. A check that starts failing logs one `warn` line,
`"msg":"readiness check failing"`, with `check` (its name) and `reason`: `timeout`; the driver's or storage SDK's
code (such as `ELOGIN`, `ESOCKET` or `AuthorizationFailure`), with any SQL error number or HTTP status; the user
API's `status 500` or `network error`; or just `error`. It is never the error's text, a host or a key. When the check
passes again, one `"msg":"readiness check ok again"` line follows; a check that keeps failing logs nothing more.

### Logs

The server writes one JSON object per line (pino) to standard output; the container's log driver collects them.
`LOG_LEVEL` (default `info`) is the only setting.

- **The start-up line** has `"msg":"starting"` and says what this process runs with: `edition`, `shell`,
  `storageProvider`, `fileStore` (`local`, `s3` or `none`), `historyMaxEntries` (`null` keeps every entry), `userDirectory`, `identityProvider`, `accountNotices`, `readOnly`, `webApp` (whether `WEB_ROOT`
  is set), `publicBaseUrl` and `nodeEnv`. Check it after every start: in rollout step 1 it must say
  `"readOnly":true`.
- **Request lines.** Fastify writes `incoming request` and `request completed` (with the status and the time) for
  each request. Both carry `reqId`, and an API call also carries its `operationId` (for example `saveSurveyDefinition`).
  An incoming `x-request-id` of up to 128 characters is used as `reqId`, so a proxy's id links the two logs; every
  answer returns it in `x-request-id`.
- **Errors** are logged with `level` 50 and the error. The storage provider wraps a driver's error without its text,
  so a failing store never brings its server name, account or password into a log line (tests check this with a
  canary secret).
- **Never in a log line:** a connection string, a password, an account key, a secret, a session cookie, the sign-in
  callback's `code` and `state`, a respondent's `clientId` or answers. Client addresses are truncated.

Worth an alert: `/readyz` failing, a run of `5xx` answers (`"statusCode":5..` on `request completed`), and a container
that restarts.

### Metrics

Studio and the bridge serve Prometheus metrics ([ADR 0041](adr/0041-taking-over-the-legacy-api-host.md)), **only on a
second listener of their own, never on the main port**. The listener answers `GET /metrics` and nothing else (any
other path or method is an empty `404`) and needs no token: whoever reaches the port reaches nothing but counts, so
publish it to nobody but the Prometheus server. A request for `/metrics` on Studio's main port answers `404`, or the web app's page when `WEB_ROOT` is set (both
images set it); on the bridge's it is forwarded to the old service like any other path the bridge does not own.

| Setting                            | Default     | Meaning                                                                        |
| ---------------------------------- | ----------- | ------------------------------------------------------------------------------ |
| `METRICS_PORT` (Studio)            | unset       | Unset: no metrics listener. Set (1 to 65,535, not `PORT`): the listener's port |
| `METRICS_HOST` (Studio)            | `127.0.0.1` | The listener's address. The hosted and self-hosted images set `0.0.0.0`        |
| `BRIDGE_METRICS_PORT` (the bridge) | unset       | The same for the bridge; not `BRIDGE_PORT`                                     |
| `BRIDGE_METRICS_HOST` (the bridge) | `127.0.0.1` | The same; the bridge image sets `0.0.0.0`                                      |

The `starting` log line says `"metrics":"off"` or the listener's address. Inside a container, `0.0.0.0` is needed for
a Prometheus on the same Docker network; do not publish the port on the host (no Compose file in this repository
does). Each process owns its metrics, so two replicas are two scrape targets.

**No label holds a key, an id, a path, an e-mail or an address;** every label's values come from a bounded set, so no
caller can create new series. The duration histograms have the buckets 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1,
2.5, 5, 10 and 30 seconds and no `status` label.

Studio (prefix `surveyjs_studio_`):

| Metric                                                      | Labels                          | What it counts                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `surveyjs_studio_http_requests_total` (counter)             | `operation`, `method`, `status` | Every request, once its answer is done or the caller has left. `operation` is the contract's `operationId` (for example `saveSurveyDefinition`), `web` for the web app's pages and assets, `system` for the server's own paths (`/healthz`, `/readyz`, sign-in), `unmatched` for anything else. `status` is the answer's status, or `none` when no answer was started |
| `surveyjs_studio_http_request_duration_seconds` (histogram) | `operation`, `method`           | The same requests' duration                                                                                                                                                                                                                                                                                                                                           |
| `surveyjs_studio_store_call_duration_seconds` (histogram)   | `store`, `method`, `outcome`    | Every call into the storage provider: `store` is the provider interface (`surveys`, `users`, `accounts`, `invitations`, `projects`, `files`, `results`, `views`, `credentials`, `notices`), `method` its method, `outcome` `ok` or `error`. Timed only while `METRICS_PORT` is set                                                                                    |
| `surveyjs_studio_process_*`, `surveyjs_studio_nodejs_*`     | (the library's)                 | The Node process: CPU, memory, event-loop lag, garbage collection, active handles                                                                                                                                                                                                                                                                                     |

The bridge (prefix `surveyjs_bridge_`):

| Metric                                                     | Labels                       | What it counts                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `surveyjs_bridge_requests_total` (counter)                 | `action`, `method`, `status` | Every request, once its answer is done or the caller has left. `action` is the old action's name in the mapping table (for example `getSurvey`), `forwarded` for every path forwarded to the old service, `preflight` for a CORS preflight the bridge answers itself. `status` as in Studio, `none` included |
| `surveyjs_bridge_request_duration_seconds` (histogram)     | `action`, `method`           | The same requests' duration, the streaming of the answer included                                                                                                                                                                                                                                            |
| `surveyjs_bridge_studio_calls_total` (counter)             | `operation`, `status`        | Every call to Studio. `operation` is the method and the contract's path template, for example `GET /public/surveys/{surveyId}/definition`. `status` is Studio's status, or `timeout`, `network` (no answer) or `aborted` (the caller left first)                                                             |
| `surveyjs_bridge_studio_call_duration_seconds` (histogram) | `operation`                  | The same calls' duration, until Studio's answer's headers                                                                                                                                                                                                                                                    |
| `surveyjs_bridge_survey_cache_total` (counter)             | `result`                     | `getSurvey` definition reads: `hit` (Studio answered `304`), `miss` (`200`), `stale` (the cached copy served on Studio's `429`), `none` (not cached and refused)                                                                                                                                             |
| `surveyjs_bridge_forward_failures_total` (counter)         | `reason`                     | Forwarded requests the old service did not answer completely: `timeout`, `network`, `aborted`                                                                                                                                                                                                                |
| `surveyjs_bridge_uploads_in_progress` (gauge)              | none                         | `upload` requests being read or answered; at 8 the next one is refused with an empty `503`                                                                                                                                                                                                                   |
| `surveyjs_bridge_process_*`, `surveyjs_bridge_nodejs_*`    | (the library's)              | The Node process                                                                                                                                                                                                                                                                                             |

A Prometheus scrape configuration needs only the target, for example `app:9464` on the Compose network
([`deploy/compose/prometheus.yml`](../deploy/compose/prometheus.yml)). The self-hosted Compose examples have a
`monitoring` profile that starts one ([Self-hosting › Metrics](self-hosting.md#metrics)). The queries used while the
bridge takes over `api.surveyjs.io` are in [its runbook](operations/legacy-api-takeover.md#4-watch).

## Read-only mode

`READ_ONLY=true` makes the app read-only: every operation that writes answers `503` with the Problem code `read-only`
("My Surveys is read-only at the moment. Changes cannot be saved."). Browsing, the results, the history, sign-in and
sign-out keep working. The web app shows that sentence in a banner on every page, and the editor opens read-only.
Change the setting and [re-create the container](#running-the-image) to switch.

- **Sign-in with Google, GitHub, Facebook or surveyjs.io** works only for an identity already linked to an active
  account. A sign-in that would link an identity, create an account or activate an invited one answers `503`
  `read-only`.
- **Refused:** every operation that is not a `GET`, except `logout` and `passwordLogin`. Today that is the survey,
  project and member writes, the definition and theme saves, the uploads, Delete Results, the saved layouts, the
  respondent's submit and file upload, and the account-deleted webhook. A write operation added later is refused too
  until someone decides otherwise ([the API reference](api/README.md)).
- **The commands** refuse their writing form too: `account:erase --yes`, `account:reconcile --apply`,
  `account:make-admin` and `smoke:legacy` exit 2 with `Refused: READ_ONLY=true …`. Their dry runs and the read-only
  inspectors work.
- **Use it** for rollout step 1 ([the runbook](#rollout-and-rollback-runbook)), and whenever the stores must not
  change, for example during maintenance on the site's database.
- **In mode 1.2 the account-deleted webhook is refused too** (`503`). The site should retry it later
  ([the integration](integrations/surveyjs-user-api.md#answers) asks for retries); `account:reconcile` catches an
  account whose retries ran out.

## Configuration by deployment mode

The deployment modes are described in [idea.md §3.0](../idea.md#30-deployment-modes-2026-10-19). One image serves them
all; this section lists the settings of each. In the tables, **required** means the server refuses to start without
it and names the variable; **set** means the default is wrong for the mode; **secret** values never go into a
repository, a ticket or a chat.

### Mode 1.1: hosted, side by side with the old section

The app at `https://studio.surveyjs.io` on the surveyjs.io SQL database and Azure storage accounts, with
surveyjs.io sign-in, while the old My Surveys section still runs.

| Variable                                   | Value                                                                                                                                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_BASE_URL`                          | Required: the https origin the browser uses, without a path                                                                                                                                                                     |
| `SESSION_SECRET`                           | Required: at least 32 random characters; **secret**                                                                                                                                                                             |
| `APP_EDITION`                              | Set: `hosted` (the default is `self-hosted`)                                                                                                                                                                                    |
| `STORAGE_PROVIDER`                         | Set: `azure-legacy` (the default is `memory`)                                                                                                                                                                                   |
| `LEGACY_SQL_CONNECTION_STRING`             | Required: the site SQL database; **secret**                                                                                                                                                                                     |
| `LEGACY_SURVEYS_STORAGE_CONNECTION_STRING` | Required: the surveys storage account; **secret**                                                                                                                                                                               |
| `LEGACY_RESULTS_STORAGE_CONNECTION_STRING` | Required: the results storage account; **secret**                                                                                                                                                                               |
| `IDENTITY_PROVIDER`                        | `surveyjs-oidc`, the default (`dev` is refused when `NODE_ENV=production`)                                                                                                                                                      |
| `OIDC_ISSUER_URL`                          | Required: `https://auth.surveyjs.io`                                                                                                                                                                                            |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`     | Required: the client registered there; the secret is **secret**                                                                                                                                                                 |
| `ACCOUNT_NOTICES`                          | Set: `surveyjs-licenses` (the default is `none`)                                                                                                                                                                                |
| `USER_DIRECTORY`                           | Leave unset: the default `surveyjs-sql` reads the site's `Users` table                                                                                                                                                          |
| `TRUST_PROXY`                              | Set: the reverse proxy's address ([above](#running-the-image))                                                                                                                                                                  |
| `READ_ONLY`                                | `true` in rollout step 1, then unset or `false` (the default)                                                                                                                                                                   |
| `LEGACY_KEY_REVOKE`                        | `false` (the default) until `api.surveyjs.io` has been switched to the bridge for a day, then `true` ([the runbook](operations/legacy-api-takeover.md#6-the-days-after), [API tokens](api/api-tokens.md#the-legacy-access-key)) |
| `METRICS_PORT`                             | Set (for example `9464`) for checks on the server; the port is never published ([Metrics](#metrics))                                                                                                                            |
| `SURVEYJS_LICENSE_KEY`                     | Set: the SurveyJS licence key; without it the licence banner shows                                                                                                                                                              |
| `NODE_ENV`, `HOST`, `PORT`, `WEB_ROOT`     | Set by the image; leave them                                                                                                                                                                                                    |

The other variables keep their defaults: the limits, the rate limits, `REQUEST_TIMEOUT_SECONDS`, `LOG_LEVEL`,
`OIDC_DISCOVERY` and `OIDC_SCOPES` (which fit `auth.surveyjs.io`), `API_DOCS` (off in production: the reference is
in the repository), and `APP_SHELL` (`surveyjs-site`, the surveyjs.io look); the branding settings (`BRAND_*`,
`TERMS_URL`, `PRIVACY_URL`, `BRANDING`) belong to the `self-hosted` shell and change nothing there. They are still
checked: a wrong value, or `BRANDING=off` without a licence key of your own, stops the start-up. The accounts settings
are [below](#configuring-accounts). Register `<PUBLIC_BASE_URL>/api/v1/auth/callback` as the client's redirect URI and
`<PUBLIC_BASE_URL>/` as its address after sign-out.

An env file for mode 1.1, with placeholders:

```text
PUBLIC_BASE_URL=https://studio.surveyjs.io
SESSION_SECRET=<at least 32 random characters>
APP_EDITION=hosted
STORAGE_PROVIDER=azure-legacy
LEGACY_SQL_CONNECTION_STRING=<the site database>
LEGACY_SURVEYS_STORAGE_CONNECTION_STRING=<the surveys storage account>
LEGACY_RESULTS_STORAGE_CONNECTION_STRING=<the results storage account>
OIDC_ISSUER_URL=https://auth.surveyjs.io
OIDC_CLIENT_ID=<the client id>
OIDC_CLIENT_SECRET=<the client secret>
ACCOUNT_NOTICES=surveyjs-licenses
SURVEYJS_LICENSE_KEY=<the SurveyJS licence key>
TRUST_PROXY=<the proxy's address>
READ_ONLY=true
LEGACY_KEY_REVOKE=false
```

Make a session secret with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`.
Changing it signs everyone out.

**Credentials for the stores.** Use connection strings with an **account key** or an **account SAS** (Blob and Table
services; service, container and object resource types; read, add, create, write, update, delete and list). The app
creates tables and containers on demand (a survey's `post{postId}` and `SurveyCompletion{id}` tables, its own
`my-surveys-files` and `my-surveys-views` containers), which a container-scoped SAS cannot do, and readiness reads
account properties. An account SAS expires: renew it, and re-create the container, before then. The SQL login needs
read and write on the site's tables. Least privilege (Entra ID roles for the app, containers and tables created ahead)
is later hardening, not done yet. The read-only inspectors can use narrower credentials
([Development › Inspector](development.md#inspector)).

### Mode 1.2: hosted, replacing the old section

The same as 1.1, after the site has removed My Surveys (rollout step 4). The app adds one setting:

| Variable                 | Value                                                               |
| ------------------------ | ------------------------------------------------------------------- |
| `ACCOUNT_WEBHOOK_SECRET` | Set: the site signs the account-deleted webhook with it; **secret** |

How to make it and share it: [the webhook secret](#the-webhook-secret).

Modes 1.1 and 1.2 keep `USER_DIRECTORY=surveyjs-sql`. The surveyjs.io user API was never built, and the client for it
was removed in hosted Step 2 ([ADR 0022](adr/0022-users-from-sign-in.md)); after the cutover users come from sign-in
([hosted sign-in](#hosted-sign-in), [ADR 0043](adr/0043-hosted-users-on-the-local-directory.md)).

### Mode 1.3: the new server (PostgreSQL and S3)

After the cutover the hosted app runs on the new server with its data in PostgreSQL and its files in an S3-compatible
bucket ([ADR 0033](adr/0033-hosted-target-stores.md#readiness-hosted-step-8-2026-11-25)). The settings are listed, with
today's, in the deployment's example environment file; `docker/prod-like.sql.env` keeps
the same values for the local check. The ones that matter here:

| Variable                           | Value                                                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_EDITION`                      | `hosted`                                                                                                                                    |
| `STORAGE_PROVIDER`, `DATABASE_URL` | `postgres` and the connection string; **secret**                                                                                            |
| `FILE_STORE`, `S3_*`               | `s3` and the bucket's settings                                                                                                              |
| `USER_DIRECTORY`, `AUTH_METHODS`   | `local` and `surveyjs` ([hosted sign-in](#hosted-sign-in)); `password` is refused with the hosted edition                                   |
| `HISTORY_MAX_ENTRIES`              | `20`                                                                                                                                        |
| `LEGACY_KEY_REVOKE`                | `false` at the switch, `true` a day after it (as in mode 1.2); a legacy key now lives in `legacy_access_keys`, and its owner can replace it |

`pnpm prod-like-sql:up` runs the production image with this profile on PostgreSQL and S3 in Docker (and
`pnpm prod-like-sql:down` removes it); the `prod-like-sql` CI job does the same. Check `/readyz` on port 8081.

The data reaches it with [the migration tool](operations/hosted-migration.md), and the switch window follows
[Hosted cutover](operations/hosted-cutover.md), which also gives the rule for rolling back a deploy once the database has
migrations. [The cutover runbook](operations/hosted-cutover-runbook.md) holds the whole sequence, from the
announcements to the end of the checking month.

#### Purging the deleted-response copies

The migration copies the old service's deleted-response archive into `deleted_responses`. Studio never reads it. Run the
purge **30 days after the cutover**, when nobody can ask for a deleted response back:

```sh
surveyjs-studio purge-deleted-responses --before 2026-12-31            # a dry run: counts the rows, deletes nothing
surveyjs-studio purge-deleted-responses --before 2026-12-31 --apply    # deletes the rows strictly before the date
```

In the production image run it with `docker compose exec app surveyjs-studio purge-deleted-responses …` (the image has no
pnpm); in the repository it is `pnpm purge:deleted-responses …`.

It works on the SQL providers only and reads the database settings of the server (`--env-file <file>` names a file).
`READ_ONLY=true` refuses only `--apply`. There is no background job.

#### Measuring scale

Two commands check that a database of the production's size meets the targets of
[ADR 0033](adr/0033-hosted-target-stores.md#readiness-hosted-step-8-2026-11-25):

```sh
pnpm scale:generate --surveys <n> --responses <n> --largest <n>   # builds a synthetic data set
pnpm scale:check --base https://studio.example.test --token sjs_… --survey <largest survey id>
```

`scale:generate` writes straight into a migrated database named by `DATABASE_URL` or `SQLITE_PATH` and **refuses a
database that already holds data**: run it on a scratch database. The sizes are parameters (take them from the private measurement of the real data); the data is the same for the
same `--seed`, and none of it comes from production. `scale:check` times the survey list, the first page of the results,
the export (first byte and total) and a save, over `--runs` requests (20 by default), and exits 1 when a target is
missed. Both print counts and times only, never a name or an id. Keep the figures of a run on the real server out of the
repository ([plan-hosted rule 6](../plan-hosted.md)); the ADR gets them rounded.

#### Restoring once

Rehearsed on the new server on 2026-12-11, during the test migration, in place. All three parts passed:

1. **The database:** the latest backup and the WAL archive restored over the running database, which was kept aside
   until the check passed. A survey made after the last backup came back, and the counts matched.
2. **A file:** a file deleted from the files bucket brought back from its nightly copy in the backup bucket.
3. **A lost server:** the server deleted, a new one built with the same playbooks and address, and the database and
   the files restored from the backups before Studio started.

A point-in-time restore (to a moment before a mistake) and a file from the files bucket's old versions are possible
by hand. The commands and the places are in the private deployment notes; this repository keeps the outline and the
result. A browser keeps a file it has loaded for an hour (`Cache-Control`), so check a restored file with a request of
its own.

### Mode 4: development

The local configurations, for development, tests and demos. None of them touches real data except the two runs on
production data, which are for the product owner only. [Running the app](running.md) has the commands.

| Configuration          | Storage and users                                                                                                                                                                                                              | Sign-in                                         | Settings file                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Memory demo            | `memory`, `MEMORY_SEED=legacy-fixtures`                                                                                                                                                                                        | `IDENTITY_PROVIDER=dev`, the "Sign in as…" page | `server/demo.env`                                                                         |
| Azurite demo           | `azure-legacy` on Azurite and SQL Server in Docker                                                                                                                                                                             | `surveyjs-oidc` against the mock OIDC server    | `docker/azurite.env`, `server/demo-azurite.env`                                           |
| SQLite, PostgreSQL, S3 | `sqlite` (a file under `server/.data/`) or `postgres` (in Docker) for everything, users in memory by default or in the database with `USER_DIRECTORY=local`; files under `server/.data/files`, or in RustFS with `pnpm dev:s3` | `IDENTITY_PROVIDER=dev`                         | `server/demo.env` with `server/demo-sqlite.env`, `docker/postgres.env` or `docker/s3.env` |
| Prod-like              | The image in the mode 1 configuration, on Azurite                                                                                                                                                                              | `surveyjs-oidc` against the mock OIDC server    | `docker/prod-like.env`                                                                    |
| On production data     | `azure-legacy` on the real stores                                                                                                                                                                                              | `surveyjs-oidc` against a local sign-in server  | `server/.env` (never committed)                                                           |

The dev sign-in is refused at start-up when `NODE_ENV=production` or `APP_EDITION=hosted`, so it cannot reach a
hosted deployment by mistake.

### Modes 2b and 3: the self-hosted track

The free Docker image (2b) and custom development (3) are built by the self-hosted track
([spec](../spec-self-hosted.md), [plan](../plan-self-hosted.md)). Step 12 defined their account settings; the
track's Step 4 built `USER_DIRECTORY=local` with `AUTH_METHODS=password`, and its Step 8 added `google`, `github`,
`facebook` and `surveyjs` as sign-in methods for it ([Signing in with Google and others](customizing/sign-in.md)):

| Variable         | Mode 2b       | Mode 3                                                           |
| ---------------- | ------------- | ---------------------------------------------------------------- |
| `USER_DIRECTORY` | `local`       | `local`                                                          |
| `AUTH_METHODS`   | `password`    | `password` and any of `surveyjs`, `google`, `github`, `facebook` |
| `APP_EDITION`    | `self-hosted` | `self-hosted`                                                    |

The track adds the SQL storage providers, the "Powered by SurveyJS" shell and the settings they need. Its Step 1 added
`STORAGE_PROVIDER=sqlite|postgres` with `SQLITE_PATH` and `DATABASE_URL` ([Development](development.md#sqlite-and-postgresql-modes)),
and its Step 4 the local accounts, so with `NODE_ENV=production` they run with `USER_DIRECTORY=local` (and are
refused with `memory`, which would lose the users). The image is the `self-hosted` target
([Self-hosting](self-hosting.md)). Mode 1.3 (the
hosted data off Azure) is the hosted-migration track's ([plan](../plan-hosted.md)); its users come from sign-in
([ADR 0022](adr/0022-users-from-sign-in.md)).

## Configuring accounts

Users come from a **user directory**. Which one is a setting, and some combinations cannot work: the server then
refuses to start and names the variable ([ADR 0018](adr/0018-accounts-by-deployment-mode.md)).

| Variable                        | Values                                                                                    | Meaning                                                                                                                                                                                                                                              |
| ------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `USER_DIRECTORY`                | `memory`, `surveyjs-sql`, `local`                                                         | Where users come from. Default `memory` with `STORAGE_PROVIDER=memory`, `sqlite` or `postgres`, else `surveyjs-sql`. `local`: the instance's own accounts ([below](#local-accounts))                                                                 |
| `ADMIN_EMAIL`                   | An email                                                                                  | `local` only: the first admin ([below](#local-accounts)). With `password` in `AUTH_METHODS` it comes with `ADMIN_PASSWORD`, or neither is set; without it, required                                                                                  |
| `ADMIN_PASSWORD`                | A password; **secret**                                                                    | `local` with `password` in `AUTH_METHODS` only, with `ADMIN_EMAIL`: the first admin's password, changed at the first sign-in                                                                                                                         |
| `ACCOUNT_NOTICES`               | `none`, `license-expired`, `license-expires-soon`, `surveyjs-licenses`, `sign-in-licence` | The notices of `getCurrentUser`. `surveyjs-licenses` reads real licences and needs `surveyjs-sql`. `sign-in-licence` shows the licence date the site sent at the last sign-in and needs `local`                                                      |
| `GOOGLE_CLIENT_ID`, `_SECRET`   | Strings; the secret is **secret**                                                         | Google's OAuth2 client (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`). Required when `AUTH_METHODS` lists `google`. Never logged                                                                                                                       |
| `GITHUB_CLIENT_ID`, `_SECRET`   | Strings; the secret is **secret**                                                         | GitHub's OAuth2 client (`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`). Required when `AUTH_METHODS` lists `github`. Never logged                                                                                                                       |
| `FACEBOOK_CLIENT_ID`, `_SECRET` | Strings; the secret is **secret**                                                         | Facebook's OAuth2 client (`FACEBOOK_CLIENT_ID`, `FACEBOOK_CLIENT_SECRET`). Required when `AUTH_METHODS` lists `facebook`. Never logged                                                                                                               |
| `SIGN_UP_DOMAINS`               | Comma-separated domains                                                                   | `local` only: an email on one of these domains may create an account by signing in. Default none                                                                                                                                                     |
| `OPEN_SIGN_UP`                  | `on`, `off`                                                                               | `local` only: `on` lets anyone with a verified email create an account through an OAuth2 method. Default `off`                                                                                                                                       |
| `HISTORY_MAX_ENTRIES`           | A positive integer                                                                        | Keep each survey's newest N history entries; a save deletes the older ones. Unset (the default): keep every entry. The new server sets `20` ([ADR 0036](adr/0036-history-snapshots-above-a-size-limit.md)). Not with `STORAGE_PROVIDER=azure-legacy` |
| `OAUTH_STUB_URL`                | An http(s) URL                                                                            | Development and tests: points Google, GitHub and Facebook at a stub. Refused in production                                                                                                                                                           |
| `ACCOUNT_WEBHOOK_SECRET`        | `whsec_` and base64 of at least 24 bytes; **secret**                                      | Signs the account-deleted webhook. Unset: the webhook answers `404` (`503 read-only` while `READ_ONLY=true`); [the secret](#the-webhook-secret)                                                                                                      |

**The rules, all reported together at start-up:**

- `USER_DIRECTORY=memory` needs `STORAGE_PROVIDER=memory`, `sqlite` or `postgres`; `surveyjs-sql` needs `STORAGE_PROVIDER=azure-legacy`. These
  apply to an explicit value only: the default always fits.
- `AUTH_METHODS` may list `surveyjs`, `password`, `google`, `github` and `facebook`. `password` needs
  `USER_DIRECTORY=local`; so do `google`, `github` and `facebook`, and each also needs its `<METHOD>_CLIENT_ID` and
  `<METHOD>_CLIENT_SECRET`. The `OIDC_*` settings are required only when the list has `surveyjs`. `oidc` is no longer
  a value.
- `USER_DIRECTORY=local` needs `STORAGE_PROVIDER=memory`, `sqlite` or `postgres`.
- `SIGN_UP_DOMAINS` (comma-separated domains, no `@`, no wildcard) and `OPEN_SIGN_UP=on` need `USER_DIRECTORY=local`;
  `OPEN_SIGN_UP=on` also needs `surveyjs`, `google`, `github` or `facebook` in `AUTH_METHODS`.
- `OAUTH_STUB_URL` is for development and tests: refused with `NODE_ENV=production`; http only on `localhost`,
  `127.0.0.1` or `[::1]`.
- `ADMIN_EMAIL` and `ADMIN_PASSWORD` come together, only with `local`; the password must pass the password rules (the
  message names the rule, never the value). Without `password` in `AUTH_METHODS`, `ADMIN_EMAIL` is required and
  `ADMIN_PASSWORD` is refused: the first admin signs in with an OAuth2 method ([below](#local-accounts)). The dev
  sign-in (`IDENTITY_PROVIDER=dev`) needs no `ADMIN_EMAIL`.
- With `NODE_ENV=production`, `sqlite` and `postgres` need `USER_DIRECTORY=local`.
- `ACCOUNT_NOTICES=surveyjs-licenses` needs `USER_DIRECTORY=surveyjs-sql`.
- `ACCOUNT_NOTICES=sign-in-licence` needs `USER_DIRECTORY=local`.
- `HISTORY_MAX_ENTRIES` must be a positive integer, and it is refused with `STORAGE_PROVIDER=azure-legacy` (today's
  server keeps the legacy history as it is).
- `APP_EDITION=hosted` refuses `password` in `AUTH_METHODS`: with passwords on, an admin's reset link would remove a
  person's surveyjs.io sign-in ([ADR 0043](adr/0043-hosted-users-on-the-local-directory.md)).

**The usual settings in mode 1** (the hosted app for surveyjs.io users):

```text
# Now (1.1): read the site's users from its SQL database
STORAGE_PROVIDER=azure-legacy        # with the three LEGACY_* connection strings
ACCOUNT_NOTICES=surveyjs-licenses    # USER_DIRECTORY defaults to surveyjs-sql
ACCOUNT_WEBHOOK_SECRET=whsec_…       # secret; the same one the site signs with
```

### Branding (self-hosted)

A self-hosted instance runs the `self-hosted` shell (`APP_SHELL=self-hosted`) with its own name, logo, accent colour and
Terms and Privacy links, and "Powered by SurveyJS" in the footer. `BRANDING=off` removes that mark and needs your own
`SURVEYJS_LICENSE_KEY`. The Embed tab and the API docs are shown only in the `surveyjs-site` shell. Every setting, and
what the licence key does, is in [Branding and the licence key](customizing/branding.md).

### Local accounts

`USER_DIRECTORY=local` (self-hosted) keeps the instance's own accounts: on `sqlite` and `postgres` in the `users` table,
backed up with the database. With `AUTH_METHODS=password` users sign in with an email and a password on the app's own
`/sign-in` page, and no `OIDC_*` setting is needed ([ADR 0026](adr/0026-revoking-stateless-sessions-with-an-epoch.md)).
Add `google`, `github`, `facebook` or `surveyjs` to `AUTH_METHODS` for a button each. All of them use one redirect
address, `<PUBLIC_BASE_URL>/api/v1/auth/callback`; who may join is set by invitations, `SIGN_UP_DOMAINS` and
`OPEN_SIGN_UP` ([ADR 0029](adr/0029-linking-identities-by-verified-email.md)).

```text
STORAGE_PROVIDER=postgres              # or sqlite
DATABASE_URL=postgres://…              # secret
USER_DIRECTORY=local
AUTH_METHODS=password
SESSION_SECRET=…                       # secret; required with NODE_ENV=production
ADMIN_EMAIL=you@example.com            # optional: the first admin
ADMIN_PASSWORD=…                       # secret; must be changed at the first sign-in
```

**The first admin.** With passwords, at start-up, while no active admin has a password:

- with `ADMIN_EMAIL` and `ADMIN_PASSWORD`, the server creates that admin, who must change the password at the first
  sign-in. Remove `ADMIN_PASSWORD` from the settings afterwards: it is used only while there is no admin. An
  `ADMIN_EMAIL` that already has an account creates nothing (a warning says so);
- without them, the server logs at `warn` a one-time link, "This instance has no admin yet. Open this one-time link to
  create the first one: `PUBLIC_BASE_URL/set-password?setup=…`". **The link is a secret**: whoever opens it first
  becomes the admin, so keep the log private until it is used. It works once; a restart writes a new one while there is
  still no admin.

Without `password` in `AUTH_METHODS` (say `AUTH_METHODS=google`), `ADMIN_EMAIL` is required and no link is ever
logged. While no account is an active admin, the server creates that admin, active and without a password. Their first
sign-in with any enabled method, using that email verified, links to the account. An `ADMIN_EMAIL` that already has an
account creates nothing (a warning says so). See
[Instances without passwords](customizing/sign-in.md#instances-without-passwords).

`READ_ONLY=true` creates no admin and logs no link.

On the hosted edition (surveyjs.io sign-in) no admin is created: the account whose email is `ADMIN_EMAIL` becomes
admin at its sign-in while the instance has never had an admin. After that, name an admin with
[`pnpm account:make-admin`](#pnpm-accountmake-admin).

### Hosted sign-in

The server that replaces the old section after the cutover runs the hosted edition on the local directory
([ADR 0043](adr/0043-hosted-users-on-the-local-directory.md)):

```text
APP_EDITION=hosted
USER_DIRECTORY=local
AUTH_METHODS=surveyjs
OPEN_SIGN_UP=on
ACCOUNT_NOTICES=sign-in-licence         # or none
ACCOUNT_WEBHOOK_SECRET=whsec_…          # secret; the site signs the account-deleted webhook with it
```

with the `STORAGE_PROVIDER` and `OIDC_*` settings of that server. Today's server keeps `USER_DIRECTORY=surveyjs-sql`.
The rules below apply to a surveyjs.io sign-in on the hosted edition:

- **The account id is the surveyjs.io id** (the `sub` claim, lower-cased). A `sub` that is not a GUID is refused.
- **Every sign-in refreshes the account:** the email (only when the site says it is verified, and not when another
  account holds it: the old email stays and a warning is logged), the name, the site's `blocked` flag and the licence
  date.
- **Blocked and disabled are separate.** A person the site blocks is refused with "Account blocked" (reason `blocked`
  on the refused page), until the site unblocks them and they sign in again. An admin's **Disable** on the Users page is
  its own switch; neither clears the other. A blocked first sign-in creates no account.
- **An email held by another surveyjs.io id is refused** (reason `identity-conflict`; to an API client, `409`
  `email-taken`, "Email in use"). It happens when someone deleted their surveyjs.io account and registered again: they
  can sign in once the webhook has erased the old account. An account an admin created (no surveyjs.io identity yet) is
  linked by its verified email as usual, and an account whose id is the sub but has lost its identity is linked again.
- **`ACCOUNT_NOTICES=sign-in-licence`** shows the renewal notices from the `license_expires_at` claim stored at the
  last sign-in. A renewal reaches Studio at the next sign-in, at most one session
  (`SESSION_MAX_AGE_SECONDS`) later. It needs `USER_DIRECTORY=local`.
- **`ADMIN_EMAIL` creates no account,** and makes the matching account admin at its sign-in only while the instance has
  never had an admin.
- **Deleted accounts arrive by the webhook** ([the secret](#the-webhook-secret)). `pnpm account:reconcile` refuses on
  hosted: a person who has not signed in since the migration is unknown, not deleted.
- **Deleting a user in Studio** does not close the surveyjs.io account: with `OPEN_SIGN_UP=on` that person gets a new,
  empty account at the next sign-in.

**Sessions.** A password change ends all of the user's other sessions: at once on the same server, within a minute
on another one. The failed sign-ins of an email are counted in the server's memory: from the fifth failure in a row
the email waits 60 s, doubling to an hour (`429 account-locked`); a restart forgets the counts. The per-address limit
`SIGN_IN_RATE_LIMIT` applies too, so set `TRUST_PROXY` behind a reverse proxy.

**Users.** Instance admins manage the accounts on the **Users** page (`/admin/users`, the account menu): create a
user and send them the one-time link yourself (there is no email; a link works once, for 7 days), reset a password
(a new link; the old password and sessions end), disable and enable, make other instance admins, and delete a user
with their data. The last active instance admin cannot be demoted, disabled or deleted. Instance admins also manage
every project. See [Managing users](user-guide/managing-users.md) and the
[API guide](api/admin-users.md).

**Keep a second instance admin.** Only an instance admin can reset a password, so an only admin who forgets theirs
has no way back in the app. The first-admin settings do not help then: they apply only while no active admin has a
password.

## Erasing an account's data

Two commands erase the data of an account, and the webhook does the same when surveyjs.io calls it
([the API](api/README.md#step-12-the-account-deleted-webhook)). What is erased: the user's **personal surveys** (archived
ones too) with their results, files, history and layouts; and the user's **place in every project**. A project whose
last admin leaves passes to its next member (by display name), who becomes an admin; a project with no other member is
deleted with its surveys. **What stays**: the user's saved layouts on surveys they do not own, history entries that
name them, `creatorId` on project surveys, and the legacy `postdelete` copies
([ADR 0018, Open](adr/0018-accounts-by-deployment-mode.md#open)).

Both commands need a **persistent store** (`STORAGE_PROVIDER=azure-legacy`): a memory store lives inside the server
process, so they refuse it and say so. They read the same settings as the server, including `USER_DIRECTORY`, but skip the sign-in settings. Put the settings in the shell, or in a
file given with `--env-file` (variables already set win). **Keep that file outside the repository** and never commit it.

### `pnpm account:erase`

```sh
pnpm account:erase --user <id or email> [--yes] [--env-file <path>]
```

- Without `--yes` it is a **dry run**: it prints the account, the personal surveys it would delete, and for each
  project what happens (`leaves the project`, `<id> becomes an admin`, or `the project is deleted with its N
surveys`), and how many editor uploads of no survey it would delete (hosted), and writes nothing. The **final decision for each project is made at erase time** and can differ from the
  plan, because the preview works from the visible members and the store decides again under its lock.
- With `--yes` it erases and prints `Erased <id>: <s> surveys deleted, <l> projects left, <d> projects deleted, <p>
admins promoted, <u> uploads deleted.`
- An **email** is looked up in the user directory; an unknown email exits 1. An **id** is erased even when the
  directory does not know it. **If the directory lookup fails** (it only supplies the name for the plan), the command
  exits **1 and erases nothing**; run it again when the directory is back.
- Erasing twice is harmless: the second run finds nothing.
- With `READ_ONLY=true` it refuses `--yes` (`Refused: READ_ONLY=true`, exit 2) before it opens the stores; the dry
  run still works.
- Exit codes: `0` success (or a dry run), `1` the user is not found or a store or directory error, `2` a usage error, an
  unreadable env file, no persistent store or `--yes` with `READ_ONLY=true`.

### Reconciling accounts

```sh
pnpm account:reconcile [--apply] [--max <n>] [--env-file <path>]
```

This is the safety net for a webhook that never arrived. It collects every id that owns a personal survey or holds a
project membership, asks the user directory which of them it **positively does not know**, and lists them. **Run it
without `--apply` first.** With `--apply` it erases each listed id as `account:erase` does, **unless there are more than
`--max`** (default 10): then it erases nothing, prints `Refused: …` and exits 1. If the directory fails, the run stops
with nothing erased and exits 1; a failure is never read as "unknown".
On the hosted edition with `USER_DIRECTORY=local` it refuses before it opens any store (`account:reconcile is not
available with hosted sign-in: deleted accounts arrive by the webhook`, exit 1): the local directory only knows people
who signed in, so "unknown" there is not "deleted".

- **The list can hold more than people.** It names owner ids the directory does not know. When surveys still point at
  a project whose row is gone (a "dangling project id"), that id is listed too, and `--apply` would delete those
  surveys, which nobody could open. The dry run shows them and `--max` covers them: look before you apply.
- **An erased id is not listed again.** Erasure deletes every row the list is built from, also legacy rows the app
  cannot show (a membership with no role, a survey without a post id, a membership of a project whose row is gone), so
  an id that was erased once does not come back on every run and does not count against `--max`. If an id is listed
  after an `--apply` run, something new was written for it (for example by a browser session that was still open);
  the next run erases that too.
- **The first run on 1.1 will find users the legacy site already deleted.** The old site removes the user and the
  personal surveys but leaves memberships, so their ids still appear. Review that first list; apply it once by hand
  with a `--max` that fits it; only then schedule the command.
- With `READ_ONLY=true` it refuses `--apply` (`Refused: READ_ONLY=true`, exit 2) before it opens the stores; the
  dry run still works.
- Exit codes: `0` success (or a dry run, or nothing to erase), `1` refused or a store or directory error, `2` a
  usage error, an unreadable env file, no persistent store or `--apply` with `READ_ONLY=true`.
- **`listPersonalOwnerIds` reads the whole `Surveys` table** (an index on `userid` exists). Measure the run time of
  the first dry run on production before scheduling it (rollout step 4).

**Scheduling it.** It is a command for the operator's scheduler, not a timer inside the server: several instances
would race. A daily run is enough. Give the job the same settings as the server (the `LEGACY_*` connection strings, and
and `USER_DIRECTORY`), through its environment or an env file kept outside the
repository with restricted permissions. For example, a cron job that first only reports, and that you change to
`--apply --max 10` after you have reviewed the first list:

```text
0 3 * * *  cd /srv/surveyjs-studio && node --import tsx server/src/cli/account-reconcile.ts -- --env-file /etc/surveyjs-studio/accounts.env >> /var/log/surveyjs-studio/reconcile.log 2>&1
```

Alert on a non-zero exit: it means a refusal (more candidates than `--max`, which is worth a look), or a store or
directory failure.

## Naming an instance admin

### `pnpm account:make-admin`

```sh
pnpm account:make-admin --email <address> [--env-file <path>]
```

It makes an existing account of the `local` directory an **active instance admin**, and prints its user id only. Use
it when the instance has no active admin. On the hosted edition, `ADMIN_EMAIL` is made admin at its sign-in only while
the instance has **never had an admin**: when the last instance admin deletes their surveyjs.io account, the
account-deleted webhook keeps that account as a **deleted placeholder** (no name or email, disabled, still an admin)
and logs a warning, so a stranger who registers the freed address on surveyjs.io gets no admin rights
([ADR 0043](adr/0043-hosted-users-on-the-local-directory.md)). The new admin signs in first, so their account exists;
then run this command with their email. The server also warns at start-up while only disabled admins exist.

- It needs `USER_DIRECTORY=local` and a persistent store (`STORAGE_PROVIDER=postgres` or `sqlite`), with the server's
  settings in the shell or an `--env-file`.
- It refuses an email no account has, and a deleted account's placeholder (an `@invalid` address): exit 1.
- A disabled account becomes active when it can sign in (a linked sign-in or a password); one that cannot becomes an
  invited admin, and the output says so.
- With `READ_ONLY=true` it refuses (`Refused: READ_ONLY=true. Nothing was changed.`, exit 2) before it opens the
  stores.
- Exit codes: `0` success, `1` no such account, a placeholder, or a store error, `2` a usage error, an unreadable env
  file, no persistent store or `READ_ONLY=true`.

## The webhook secret

The account-deleted webhook is signed with a secret of the form `whsec_` and the base64 of at least 24 random bytes
([Standard Webhooks](https://www.standardwebhooks.com/)). The server has it in `ACCOUNT_WEBHOOK_SECRET`; surveyjs.io
keeps the same value. A server without it answers the webhook with `404` (`503 read-only` while `READ_ONLY=true`,
which refuses every call before the signature is checked). A malformed value stops the server at start-up, without
printing it. The site calls `POST <PUBLIC_BASE_URL>/api/v1/webhooks/account-deleted`
([the integration](integrations/surveyjs-user-api.md#the-account-deleted-webhook)).

**Generate one:**

```sh
node -e "console.log('whsec_' + require('node:crypto').randomBytes(32).toString('base64'))"
```

Give it to the site through a secure channel and set it in the server's environment, never in a file of the
repository. The demo secret in `server/demo.env` is a local test value; **never use it anywhere else**.

**Rotate it by dual signing.** The server holds one secret, so the site bridges the change:

1. The site starts signing each message with both the old and the new secret, sending both signatures in
   `webhook-signature` (`v1,<old> v1,<new>`). The server accepts either while it still has the old secret.
2. Set the new secret in `ACCOUNT_WEBHOOK_SECRET` and [re-create the container](#running-the-image). The new
   signature now matches.
3. The site stops signing with the old secret.

## The header policy

The server sends the security headers of every answer itself, so the reverse proxy only passes them through. Two
policies apply, chosen by the path ([ADR 0021](adr/0021-production-image-and-web-serving.md),
[ADR 0019](adr/0019-run-page-isolation-and-security-headers.md)):

| Path                                                | What answers                                           | `Content-Security-Policy`                             |
| --------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------- |
| `/api`, `/api/*`, `/__dev/*`, `/healthz`, `/readyz` | The server's routes; an unknown one is a `404` Problem | `default-src 'none'; frame-ancestors 'none'`          |
| `/api/docs` (only with `API_DOCS=true`)             | The API reference                                      | `frame-ancestors 'none'` (it needs its inline script) |
| `/s/*`                                              | The web app: the run page                              | The web app's policy with `frame-ancestors *`         |
| Anything else                                       | The web app: a file, or `index.html`                   | The web app's policy with `frame-ancestors 'none'`    |

The dev sign-in page and the file downloads under `/api` set policies of their own. Every answer also has:

```text
Referrer-Policy: strict-origin-when-cross-origin
X-Content-Type-Options: nosniff
Strict-Transport-Security: max-age=31536000      (only when PUBLIC_BASE_URL is https)
```

**The web app's policy** (from `server/src/web/security-headers.ts`):

```text
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; font-src 'self' data:; connect-src 'self' https:; worker-src 'self' blob:; frame-src https:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'
```

- **`frame-ancestors` per route.** `'none'` everywhere, except `/s/*` (the run page), which is `*`: a hosted survey is
  embedded as a frame of its run address. Everything else in the policy is the same.
- **Scripts only from the app.** There is no `unsafe-inline` and no `unsafe-eval` in `script-src`, and no host is
  allowed. Do not add one. `https:` is allowed for images, media, data and frames because surveys use them.
- **Status and caching.** A client route (`/`, `/projects`, `/surveys/<id>/edit|history|results`, `/s/<id>`,
  `/results/<id>`) answers `index.html` with `200`; any other path gets the same page with `404` and the app's "Page
  not found", so an old address such as `/published?id=…` stays a real `404`. `/assets/*` (hashed names) are cached
  for a year (`immutable`); `index.html` is `no-cache`.

**The reverse proxy** must not replace or drop these headers, and must not add its own `Content-Security-Policy` or an
`X-Frame-Options` (which would stop embedded run pages). It may add compression. If it sets `x-request-id`, it must
overwrite one a client sent, so a caller cannot choose the id that appears in the logs.

**Another static host.** If the web app is ever served apart from the server (a CDN for `web/dist`), that host must
send the same values per path and route the server paths above to the server; otherwise the run page loses its
protection against a script in a survey. `vite preview` (and `pnpm demo:preview`, and the end-to-end tests) send them
from the same module; the Vite dev server (`pnpm demo`) sends none. The sandbox's own nginx (`deploy/sandbox/`) sends the same policy: see [the sandbox](#the-sandbox-studiodemossurveyjsio).

**Check it** after each deployment:

```sh
curl -sI https://<host>/ | grep -i content-security-policy                 # web policy, frame-ancestors 'none'
curl -sI https://<host>/s/<a survey id> | grep -i content-security-policy  # web policy, frame-ancestors *
curl -sI https://<host>/api/v1/config | grep -i content-security-policy    # default-src 'none'
curl -s -o /dev/null -w '%{http_code}\n' https://<host>/no-such-page          # 404
```

## Rollout and rollback runbook

For the SurveyJS team and the surveyjs.io site team. It takes My Surveys from the old section of surveyjs.io to
`https://studio.surveyjs.io` in four steps, then lists the rollback of each step and the handover to the
hosted-migration track ([plan.md › After Phase 1](../plan.md#after-phase-1)). Phase 1 moves no data: the app reads and writes the existing stores in
their formats, and the old section and `api.surveyjs.io` keep working on the same data. Go to the next step only when
the current one has run without problems for as long as the team wants.

### What each step needs

| Input                                                                      | From                   | Step |
| -------------------------------------------------------------------------- | ---------------------- | ---- |
| The host, its outbound address, DNS for `studio.surveyjs.io`, https        | The hosting step       | 1    |
| The client registration at `auth.surveyjs.io` (id and secret)              | Site team              | 1    |
| Network rules for the host on the SQL server and both storage accounts     | Whoever runs Azure     | 1    |
| The store connection strings (account key or account SAS)                  | Whoever runs Azure     | 1    |
| The SurveyJS licence key, at the latest for step 2                         | SurveyJS team          | 1    |
| A test account used for nothing else, and its `api.surveyjs.io` access key | Product owner          | 1    |
| The header's account item and the 1,000-responses banner (ADR 0020)        | Product owner          | 2    |
| The run page's "Disclaimer of liability" (ADR 0020, ADR 0014 S13)          | Product owner          | 3    |
| The redirects and the new links on the site                                | Site team              | 3    |
| The webhook secret, and the site's call on account deletion                | Operator and site team | 4    |

There is no staging copy of the data: the compatibility smoke test runs on production with the dedicated test account
(product owner's decision, 2026-10-21), and touches only that account's data.

### Step 1: internal use on production data, read-only first

1. **Register the app at `auth.surveyjs.io`** (site team): a confidential client with the redirect URI
   `https://studio.surveyjs.io/api/v1/auth/callback` and the address after sign-out
   `https://studio.surveyjs.io/`. Hand the client id and secret to the operator through a secure channel.
2. **Open the network** (Azure): add the host's outbound address to the Azure SQL server's firewall rules and to the
   network rules of the surveys and the results storage accounts. Keep the address of the machine that runs the
   commands below allowed too, or run them from the host.
3. **Write the env file on the host**: the [mode 1.1 settings](#mode-11-hosted-side-by-side-with-the-old-section) with
   `READ_ONLY=true`, `TRUST_PROXY` and `SURVEYJS_LICENSE_KEY`. `chmod 600`; outside any repository. Without the
   licence key the editor and the results pages show the SurveyJS libraries' missing-licence banner: acceptable for
   the team, not for step 2.
4. **Check the schema** from a checkout of this repository, with an env file holding at least
   `LEGACY_SQL_CONNECTION_STRING`. A read-only login is enough, but SQL Server hides the metadata of objects a login
   has no permission on: with `SELECT` alone the triggers and the column default may not show, and the check would
   print `none` for them either way. Give that login `VIEW DEFINITION` on `Surveys`, or use the app's login:

   ```sh
   pnpm inspect:legacy-schema --env-file <path>
   ```

   On 2026-10-22 production printed `Surveys.theme: varchar(max) COLLATE SQL_Latin1_General_CP1_CI_AS`,
   `Surveys triggers: none`, `Surveys.ispublished: tinyint, nullable yes, default none` and most surveys
   with an empty `ispublished`. If the theme column or the triggers differ, stop: the theme save's compare-and-set
   needs a look ([ADR 0012](adr/0012-editor-content-and-history.md)).

5. **Start the container** ([Running the image](#running-the-image)) and check:
   - `GET /healthz` is `200` and `GET /readyz` is `{"status":"ok"}` (on the host, or from the monitor's address);
   - the `starting` log line says `"readOnly":true`, `"webApp":true`, `"storageProvider":"azure-legacy"`,
     `"userDirectory":"surveyjs-sql"` and the right `publicBaseUrl`;
   - the headers, with the `curl` commands of [the header policy](#the-header-policy);
   - `TRUST_PROXY`: after a request from your browser, an `incoming request` log line shows your own address,
     truncated, in `remoteAddress`, not the proxy's ([Running the image](#running-the-image)).
6. **Browse read-only.** Team members sign in with their surveyjs.io accounts and open the list, the projects, the
   editor, the results and the history of their own surveys. Every page shows the read-only banner, and a save is
   refused with it. Nothing is written.
7. **Run the smoke test while the app is still read-only.** The script writes through the app's code in its own
   process, with its own env file, so the container's `READ_ONLY` does not matter to it; a `FAIL` then stops the
   rollout before anyone writes through the app ([Legacy smoke test](operations/smoke-test.md)):

   ```sh
   pnpm smoke:legacy --account <test account email> --yes --env-file <path>
   ```

   Its env file has write credentials and `SMOKE_ACCESS_KEY`, and **not** `READ_ONLY=true`: a copy of the container's
   file from this step makes it refuse (exit 2). Every row must be `pass` (and `manual` for the project delete). A
   `FAIL` stops the rollout until it is understood.

8. **Switch to read-write**: set `READ_ONLY=false` (or remove the line), [re-create the container](#running-the-image)
   and check that the `starting` line says `"readOnly":false`. Then walk the smoke test's
   [manual checklist](operations/smoke-test.md#manual-checklist-on-surveyjsio) on surveyjs.io: it needs surveys made in
   the app.
9. **Internal use.** The team works in the app on real surveys for a while, side by side with the old section.

Nothing in the app limits sign-in to the team: anyone with a surveyjs.io account who finds the address can use it, on
their own surveys, as in the old section. If that matters during this step, limit access at the reverse proxy (an
address allow-list, for example).

**What the team will see that differs from the old section** (expected, not failures):

- **The published flag.** Most production surveys have an empty `ispublished` (never switched on the old site).
  The app reads an empty flag as published, as the old run page does, and lists those surveys with **Run** and
  **Unpublish**; the old list shows **Publish** for them. Nothing rewrites the stored flags
  ([ADR 0014](adr/0014-run-page-and-response-collection.md), S1). New and cloned surveys keep an empty flag on both
  sides.
- **History saved before the site's fix was deployed.** The old site's history writer was fixed in surveyjs.io commit
  `3389d6cd49` ("Fix empty survey editing history page", 2026-10-20); since its deployment both sides write and
  list `surveyjsonhistory/{surveyId}/{pointId}`. Points the old code wrote before that are lost to both sides: a new
  survey's points went to the container's root as `{pointId}` and belong to no survey, and an older survey's later
  saves rewrote its first point instead of adding one. Nothing migrates them
  ([legacy data layout, 3.4](architecture/legacy-data-layout.md#34-survey-history-blob-container-surveyjsonhistory)).

### Step 2: an opt-in beta link from the old section

**Before:** the product owner has answered the header's account item and the 1,000-responses banner
([ADR 0020 › To confirm](adr/0020-visual-parity-baselines.md#to-confirm)): real users see both from this step on.

1. The site team adds a link from the old My Surveys page to `https://studio.surveyjs.io/` (for example "Try the
   new My Surveys"). Both sections keep working on the same data; a user can go back at any time.
2. Watch `/readyz`, the `5xx` answers and the errors in the logs; a support report can be matched to the logs by the
   time, and by `x-request-id` if the user can send it.

### Step 3: the redirects, the app becomes the default

**Before:** the product owner has decided the run page's "Disclaimer of liability"
([ADR 0020](adr/0020-visual-parity-baselines.md#to-confirm), [ADR 0014](adr/0014-run-page-and-response-collection.md)
S13): after this step respondents no longer see the old run page.

1. The site team switches on the redirects of [the redirect map](operations/surveyjs-redirects.md) and checks them as
   it describes.
2. The site's "My Surveys" and "All-in-One Demo" links point to the app.
3. The old pages still exist; only the redirects lead users away from them.

### Step 4: the site removes My Surveys, the webhook goes on

This step makes it mode 1.2.

1. **The webhook secret** (operator): generate it ([the webhook secret](#the-webhook-secret)), set
   `ACCOUNT_WEBHOOK_SECRET` in the env file, [re-create the container](#running-the-image), and give the same value to
   the site team through a secure channel. Check that it took effect: an unsigned call must answer `401` (it was
   `404` without the secret; `503` means the app is still read-only):

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d '{}' \
     https://studio.surveyjs.io/api/v1/webhooks/account-deleted
   ```

2. **The site** removes the My Surveys section and **Settings → Manage MySurveys** (D13), and calls the
   [account-deleted webhook](integrations/surveyjs-user-api.md#the-account-deleted-webhook) instead of deleting My
   Surveys data itself. Keep what the redirect map lists under
   [What else changes on the site](operations/surveyjs-redirects.md#what-else-changes-on-the-site): the free creator
   pages share old views, and `api.surveyjs.io` still uses the shared storage code.
3. **Reconcile once by hand** (operator): run `pnpm account:reconcile` without `--apply`, review the list (the old site
   left the memberships of users it deleted), measure how long it takes, apply it once with a `--max` that fits, then
   schedule it daily ([Reconciling accounts](#reconciling-accounts)).

### Step 5: rollback

| After step | To roll back                                                                                  | Who       |
| ---------- | --------------------------------------------------------------------------------------------- | --------- |
| 1          | Stop and remove the container. Nothing on the site changed                                    | Operator  |
| 2          | Remove the beta link                                                                          | Site team |
| 3          | Remove the redirects and point the site's links back to the old section                       | Site team |
| 4          | Redeploy the previous site release: the old pages exist only there. Then remove the redirects | Site team |
| Any        | Re-create the container with the previous tag: no migrations, it runs on the same data        | Operator  |

What users wrote in the app stays valid after any rollback: the app writes the legacy formats, which the old section
and `api.surveyjs.io` read. After rolling back step 4 the old site deletes My Surveys data itself again when an account
is deleted; the webhook can stay configured, and `account:reconcile` catches what either side misses.

### Step 6: handover to the hosted-migration track (mode 1.3)

The hosted-migration track ([plan](../plan-hosted.md)) starts from this state. Check each item when the track begins:

- [ ] **The data is still on the legacy stores**: the site's SQL database (`Surveys`, `Users`, `Organizations`,
      `OrganizationUsers`), the surveys storage account (definitions, history, the `surveys` event table, the app's
      `my-surveys-files` and `my-surveys-views`) and the results storage account (`post{postId}`,
      `SurveyCompletion{id}`, `postdelete{postId}`), as the [legacy data layout](architecture/legacy-data-layout.md)
      describes.
- [ ] **`api.surveyjs.io` still serves legacy clients** on the same data (D1). `pnpm smoke:legacy` protects it until
      1.3 replaces it with the compatibility layer (D18).
- [ ] **The running configuration**: the image tag and its commit, the env file's variable names (not values), and
      who holds each secret (the session secret, the OIDC client, the connection strings, the webhook secret).
- [ ] **The user directory** in use (`surveyjs-sql` or `local`).
- [ ] **The scheduled jobs**: `account:reconcile`, its schedule and its alert.
- [ ] **The redirects** and where they live on the site; 1.3 keeps them.
- [ ] **Open items carried over**: least-privilege store credentials (above); the race between creating or moving a
      survey and deleting its project on Azure ([ADR 0010](adr/0010-writing-to-the-legacy-stores.md)); the empty
      published flags left as they are, and a setting for the initial state of new surveys
      ([ADR 0014, Open](adr/0014-run-page-and-response-collection.md#open)); the history points lost before the site's
      fix (step 1); a cookie-less run-page origin and CORS ([ADR 0019, Open](adr/0019-run-page-isolation-and-security-headers.md#open)).
