# Demo: hosted Step 10, the cutover kit

This page lets you check hosted Step 10 without reading code. It takes about an hour, most of it waiting for builds and
for the freeze margin. Commands are for Git Bash (or any POSIX shell), from the repository root; answers are shown with
`jq`.

What Step 10 delivers: **one guided script for the switch window, with a go or no-go backed by evidence.**
`pnpm cutover` (in the hosted image, `surveyjs-studio cutover`) walks through six steps: preflight, freeze, `delta` and
`reconcile`, `verify`, the integrity checks, then go or no-go. Each step is confirmed, and its evidence goes to a private
record; `--resume` continues a stopped run. Around it: `migrate-hosted status` and a run lock for the migration tool, a
rule for rolling back a deploy once the database has migrations (`surveyjs-studio status --can-start`), and a private
list of the legacy resources to remove. The operator's page is [Hosted cutover](../operations/hosted-cutover.md); the
decisions are in [ADR 0042](../adr/0042-one-switch-to-the-new-server.md#changed-2026-11-27) and
[ADR 0024](../adr/0024-kysely-and-plain-sql-migrations.md#changed-2026-11-27-older-versions-run-on-additive-migrations).

This demo plays the window on your machine: the local replica stands in for the old stores, a Studio on the replica set
read-only for today's Studio, a SQLite copy with a second Studio and the bridge for the new server, and a closed port for
the stopped old service. The real window, on the new server with the SurveyJS team, is not part of it.

## Before you start

You need the tools of [the hosted Step 9 demo](hosted-09.md#before-you-start), Docker, `jq`, and free ports **3000**
(today's Studio, on the replica), **3001** (the new Studio, on the copy), **3002** (the bridge) and **3003** (a stand-in
for `demoapi.surveyjs.io`). Nothing may listen on **3009**: that is the stopped old service. Check them (nothing is
printed when they are free):

```sh
netstat -ano | grep LISTEN | grep -E ':(3000|3001|3002|3003|3009) '
```

Start a fresh replica, and take out the key revocation that Studio wrote into its token table, as in
[the Step 9 demo](hosted-09.md#before-you-start) (the copy does not take Studio's own rows, and `verify` reports any it
finds):

```sh
pnpm demo:azurite:down; pnpm demo:azurite:up
pnpm --filter @surveyjs-studio/server exec node --env-file=../docker/azurite.env --import tsx --input-type=module -e '
const { localTableClient } = await import("./src/legacy/local-clients.ts");
const { API_TOKENS_TABLE } = await import("./src/providers/azure-legacy/writes.ts");
const variable = "LEGACY_SURVEYS_STORAGE_CONNECTION_STRING";
const tokens = localTableClient(process.env[variable], API_TOKENS_TABLE, variable);
for await (const row of tokens.listEntities()) await tokens.deleteEntity(row.partitionKey, row.rowKey);'
```

**Wait five minutes after `pnpm demo:azurite:up`** before the copy below: the migration's marks are taken five minutes
back of the source's clocks, and the window's `verify --no-pending` fails on anything newer.

Make a folder, a target settings file, a copy and a full `verify`. On Git Bash, `pwd -W` gives the `C:/…` form of a
path, which Node.js and Docker read; the cutover's server paths take forward slashes and no spaces, so pick a home
folder without spaces (or set `DEMO` to another folder):

```sh
DEMO="$(cd ~ && (pwd -W 2>/dev/null || pwd))/hosted-10-demo"; mkdir -p "$DEMO/web"
REPO="$(pwd -W 2>/dev/null || pwd)"
cat > "$DEMO/target.env" <<EOF
STORAGE_PROVIDER=sqlite
SQLITE_PATH=$DEMO/target.db
FILE_STORE=local
FILES_PATH=$DEMO/files
EOF
pnpm migrate:hosted copy --source docker/azurite.env --target "$DEMO/target.env"
pnpm migrate:hosted verify --full --source docker/azurite.env --target "$DEMO/target.env"; echo "exit $?"
```

- **Check:** `copy: done`, then `verify --full: OK, 0 differences, 0 pending` and `exit 0`. The window's preflight
  refuses a target without a passed full `verify` after its copy.

Two more things the operator prepares on the new server before the window. A **Personal API token** of the test account
(here Olivia, the owner of the replica's surveys): on the new server it is made on the API tokens page; here it is
written straight into the copy. And a page for the run page check (the built web app plays this part on the server):

```sh
TOKEN="sjs_$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
node -e '
const { DatabaseSync } = require("node:sqlite");
const { createHash, randomUUID } = require("node:crypto");
const [file, token] = process.argv.slice(1);
new DatabaseSync(file)
  .prepare("insert into api_tokens (id, creator_id, project_id, name, token_hash, last_four, created_at) values (?, ?, null, ?, ?, ?, ?)")
  .run(randomUUID(), "11111111-0000-4000-8000-a00000000001", "Cutover checks",
    createHash("sha256").update(token).digest("hex"), token.slice(-4), new Date().toISOString());' "$DEMO/target.db" "$TOKEN"
echo '<!doctype html><title>Studio</title>' > "$DEMO/web/index.html"
```

## 1. Every step green, then go (checklist 1)

Keep the shell you prepared in: it is shell 5, the operator's, and holds `DEMO`, `REPO` and `TOKEN`. Start the
stand-ins, each in a new shell (in shell 2, set `DEMO` again with the first line above).

Shell 1, **today's Studio**, on the replica, read-only. In the real window `READ_ONLY` is turned on at step 2; here it
is on from the start:

```sh
READ_ONLY=true pnpm --filter @surveyjs-studio/server dev:demo:azurite
```

Shell 2, **the new Studio**, on the copy (as in the Step 9 demo, with the page above as its web app):

```sh
STORAGE_PROVIDER=sqlite SQLITE_PATH="$DEMO/target.db" FILE_STORE=local FILES_PATH="$DEMO/files" USER_DIRECTORY=local \
  IDENTITY_PROVIDER=dev WEB_ROOT="$DEMO/web" PUBLIC_BASE_URL=http://127.0.0.1:3001 HOST=127.0.0.1 PORT=3001 \
  pnpm --filter @surveyjs-studio/server exec node --import tsx src/main.ts
```

Shell 3, **the stand-in for `demoapi.surveyjs.io`**: it answers the path the bridge forwards.

```sh
node -e 'require("node:http").createServer((req, res) => { res.writeHead(req.url === "/forwarded/check" ? 200 : 404); res.end(); }).listen(3003, "127.0.0.1")'
```

Shell 4, **the bridge**, in front of the new Studio, forwarding what it does not own to the stand-in:

```sh
BRIDGE_STUDIO_URL=http://127.0.0.1:3001/api/v1 BRIDGE_LEGACY_URL=http://127.0.0.1:3003 pnpm dev:bridge
```

Shell 5, **the operator**. Check the stand-ins, then write the settings file. `CUTOVER_REMOTE` is empty, so the
migration commands run here; on the real window it is the `ssh` prefix to the new server.

```sh
curl -s http://127.0.0.1:3000/api/v1/config | jq .readOnly
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3002/forwarded/check
cat > "$DEMO/cutover.env" <<EOF
CUTOVER_STUDIO_URL=http://127.0.0.1:3001
CUTOVER_BRIDGE_URL=http://127.0.0.1:3002
CUTOVER_FORWARDED_PATH=/forwarded/check
CUTOVER_TODAY_STUDIO_URL=http://127.0.0.1:3000
CUTOVER_OLD_SERVICE_URL=http://127.0.0.1:3009/
CUTOVER_REMOTE=
CUTOVER_SOURCE_ENV=$REPO/docker/azurite.env
CUTOVER_TARGET_ENV=$DEMO/target.env
CUTOVER_API_TOKEN=$TOKEN
CUTOVER_ACCESS_KEY=access-key-1
CUTOVER_PUBLIC_SURVEY_ID=22222222-0000-4000-8000-a00000000001
EOF
```

- **Check:** `true` and `200`. The public survey is Olivia's "Customer feedback", published with public results.

Run the window. Every command it runs reads the new database from the target file only (`STORAGE_PROVIDER` or
`DATABASE_URL` in your shell play no part):

```sh
pnpm cutover --settings "$DEMO/cutover.env" --record "$DEMO/window-1.jsonl"; echo "exit $?"
```

Type `y` at each step, and `go` at the end.

- **Check, step 1:** three checks `health:studio`, `health:bridge` and `health:forwarded` with `ok`, then
  `database: can start true, pending migrations: none`, `copy finished: …`, `last green verify --full: …`, the marks,
  the last `delta`, `reconcile` and `verify`, and `Step preflight: passed.`
- **Check, step 2:** `freeze:read-only | ok | today's Studio /config readOnly is true`,
  `freeze:old-service-stopped | ok | the old service does not answer (…)`, `Freeze confirmed at …`, then a countdown of
  five minutes before the next prompt.
- **Check, steps 3 and 4:** the command lines (`$ surveyjs-studio migrate-hosted delta …`), their output with ` |`
  in front, `delta: exit 0`, `reconcile: exit 0`, then `verify: OK, 0 differences, 0 pending` and `verify: exit 0`.
- **Check, step 5:** ten `integrity:` checks, all `ok`: the token lists the surveys and reads the public survey's
  results; a test survey is created, gets a definition and a response, its results show the response, and it is
  deleted; the bridge answers with the access key; the run page and the public results answer.
- **Check, step 6:** `Before the decision: checking the freeze again.` and both `freeze:` checks `ok`, the evidence of
  each step ending with `- freeze checked again before the decision: held`, `Type go or no-go:`, then after `go`:
  `Go. Next, by hand: take a full database backup on the new server, then switch both host names (studio and api) to it.`
  and `exit 0`.

Read the record and look for the secrets in it:

```sh
jq -c '{kind, step, outcome, decision}' "$DEMO/window-1.jsonl"
grep -c -e "$TOKEN" -e access-key-1 "$DEMO/window-1.jsonl"
pnpm migrate:hosted status --target "$DEMO/target.env"
```

- **Check:** a `start`, five `step` entries with `"outcome":"passed"`, a `freeze` between the second and the third, and
  a `decision` of `go`; `0` (the token and the key appear nowhere, not even URL-encoded);
  `Schema: up to date, this version can start on it`, `Running: nothing` and the last `delta`, `reconcile` and
  `verify` with `exit 0`.

A run is over once it has a decision, and a record stays outside the repository:

```sh
pnpm cutover --settings "$DEMO/cutover.env" --record "$DEMO/window-1.jsonl" --resume; echo "exit $?"
pnpm cutover --settings "$DEMO/cutover.env" --record record.jsonl; echo "exit $?"
```

- **Check:** `Refused: --resume: that run is closed (a decision was recorded)` and `exit 2`, then
  `Refused: the record path is inside the repository; keep the record outside it` and `exit 2`.

Nothing in the window writes to the old stores: the old service is only asked whether it answers, and the migration tool
reads its source only. `server/src/cutover/cutover.azurite.test.ts` runs this same window and compares every row, table
entity and blob of the replica before and after it.

## 2. A difference: no-go at verify (checklist 2)

Start a second attempt with a new record. When step 3 has passed and the script asks about step 4, **before you type
`y`**, rename a survey in the copy from another shell (with `DEMO` set). It stands in for a copy that does not match the
source:

```sh
pnpm cutover --settings "$DEMO/cutover.env" --record "$DEMO/window-2.jsonl"; echo "exit $?"
```

```sh
node -e '
const { DatabaseSync } = require("node:sqlite");
new DatabaseSync(process.argv[1]).prepare("update surveys set name = ? where id = ?")
  .run("renamed in the target", "22222222-0000-4000-8000-a00000000001");' "$DEMO/target.db"
```

Then type `y` at step 4, and `no-go` when it asks.

- **Check:** step 1 passes again (the integrity checks of the first attempt do not disturb it), the freeze and its
  margin again, `delta: exit 0`, `reconcile: exit 0`; then `verify: FAILED, 1 differences, 0 pending`,
  `verify: exit 1`, `Step verify: failed.`, `The step failed. Type retry or no-go:`, and after `no-go`:
  `No-go. Next, by hand: start the old service, then turn READ_ONLY off on today's Studio. The legacy stores were only read: there is nothing to undo in them.`
  and `exit 1`.

```sh
jq -c '{kind, step, outcome, decision, atStep}' "$DEMO/window-2.jsonl"
```

- **Check:** the `verify` step `failed`, then a `decision` of `no-go` with `"atStep":"verify"`. The replica was only
  read, as in section 1.

Stop shells 2, 3 and 4 with Ctrl+C (shell 1 too, unless you go on to the cleanup).

## 3. The fallback: inside the hosted image (checklist 3)

If running from the operator's machine is awkward, the same script runs on the server, in the hosted image. Build it,
and the bridge's image:

```sh
pnpm image:build
docker build --target bridge -t surveyjs-studio-bridge:local .
```

Start the image on the copy, as the new server runs it (the hosted edition, the copy's folder mounted at `/migration`),
and the bridge in the same network namespace, so both are on `127.0.0.1` for the script. The bridge forwards what it
does not own to Studio here, so `/healthz` stands in for the forwarded path. On Git Bash, `MSYS_NO_PATHCONV=1` passes
the paths to Docker as written:

```sh
export MSYS_NO_PATHCONV=1
cat > "$DEMO/app.env" <<'EOF'
APP_EDITION=hosted
PUBLIC_BASE_URL=http://localhost:3000
SESSION_SECRET=hosted-10-demo-local-only-session-secret
STORAGE_PROVIDER=sqlite
SQLITE_PATH=/migration/target.db
FILE_STORE=local
FILES_PATH=/migration/files
USER_DIRECTORY=local
AUTH_METHODS=surveyjs
ADMIN_EMAIL=owner@example.com
OIDC_ISSUER_URL=http://127.0.0.1:18080/surveyjs
OIDC_CLIENT_ID=my-surveys-local
OIDC_CLIENT_SECRET=mock-oidc-local-secret
EOF
grep -E '^(STORAGE_PROVIDER|SQLITE_PATH|FILE_STORE|FILES_PATH)=' "$DEMO/app.env" > "$DEMO/target-image.env"
sed -e 's|^CUTOVER_STUDIO_URL=.*|CUTOVER_STUDIO_URL=http://127.0.0.1:3000|' \
  -e 's|^CUTOVER_FORWARDED_PATH=.*|CUTOVER_FORWARDED_PATH=/healthz|' \
  -e 's|^CUTOVER_SOURCE_ENV=.*|CUTOVER_SOURCE_ENV=/migration/source.env|' \
  -e 's|^CUTOVER_TARGET_ENV=.*|CUTOVER_TARGET_ENV=/migration/target-image.env|' \
  "$DEMO/cutover.env" > "$DEMO/cutover-image.env"
docker run -d --name hosted10-app -v "$DEMO:/migration" --env-file "$DEMO/app.env" surveyjs-studio-hosted:local
docker run -d --name hosted10-bridge --network container:hosted10-app -e BRIDGE_HOST=127.0.0.1 \
  -e BRIDGE_STUDIO_URL=http://127.0.0.1:3000/api/v1 -e BRIDGE_LEGACY_URL=http://127.0.0.1:3000 surveyjs-studio-bridge:local
```

Wait until `docker inspect -f '{{.State.Health.Status}}' hosted10-app` says `healthy` (about half a minute). On Linux,
the folder must be writable by the image's user (uid 1000): `chmod -R a+rwX "$DEMO"` first. Then run the script in the
container, with `CUTOVER_REMOTE` empty, so its server commands run in the same container. The answers, `y` at step 1
and `no-go` at step 2, are piped in (on the server you type them, in a `tmux` session):

```sh
printf 'y\nno-go\n' | docker exec -i hosted10-app surveyjs-studio cutover --settings /migration/cutover-image.env \
  --record /migration/window-image.jsonl; echo "exit $?"
```

- **Check:** the same preflight as in section 1, from inside the image: `health:studio`, `health:bridge` and
  `health:forwarded` with `ok`, `database: can start true, pending migrations: none`, the copy and the last runs, and
  `Step preflight: passed.` After `no-go`, the no-go message and `exit 1`. The record in `/migration` (your `$DEMO`)
  is outside the image's repository folder, `/app`.

The rollback rule's question, asked of this image:

```sh
docker exec hosted10-app surveyjs-studio status --can-start; echo "exit $?"
```

- **Check:** `Can start: the database is up to date.` and `exit 0`. A deploy on the new server asks the
  previous image the same question before going back to it; exit 1 means restore the backup instead
  ([Hosted cutover](../operations/hosted-cutover.md#rolling-back-a-deploy-on-the-new-server)).

## On the new server (with the operator)

Before the window, with the SurveyJS team:

1. The settings file with the test host names, the `ssh` prefix, the test account's token, key and public survey, and
   one `pnpm cutover` up to step 1 against the new server (then `no-go`: nothing was stopped).
2. The private list of legacy resources: `pnpm inspect:legacy --resources --out <private folder>/legacy-resources.md`
   with the read-only source settings, read once against the real accounts.
3. The window itself, following [Hosted cutover](../operations/hosted-cutover.md), with the record kept in the private
   location.

## Clean up

```sh
docker rm -f hosted10-bridge hosted10-app
```

Stop shell 1 with Ctrl+C, then `pnpm demo:azurite:down` (deletes the replica's data) and `rm -r "$DEMO"`. To keep the
replica instead, `pnpm legacy:load` puts the token row back.
