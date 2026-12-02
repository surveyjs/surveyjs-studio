# The hosted service and the private images

For the SurveyJS team. The hosted service (mode 1, `studio.surveyjs.io`) and the two private images it uses. The
README covers the public parts: the self-hosted image, the sandbox, custom development and local development. This page
holds what the README said about the hosted service and the private packages. The README does not link here.

## The hosted service (modes 1.1 to 1.3)

SurveyJS Studio is the survey application of [surveyjs.io](https://surveyjs.io), known until now as its My Surveys
section. It will run at `studio.surveyjs.io` and replace the old section.

`studio.surveyjs.io` runs on the current surveyjs.io databases and Azure storage, with surveyjs.io sign-in. It replaces
the old My Surveys section. **State:** Phase 1 is built and passed the compatibility smoke test on production on
2026-10-23; hosting and the rollout are next ([plan.md](../../plan.md#progress)). The server scripts for that are in
[`deploy/hetzner/`](../../deploy/hetzner/) ([Setting up a Hetzner server](hetzner-server-setup.md)). Mode 1.3, on its
own data, is [planned](../../plan-hosted.md). **Start:** [Running in production](#running-in-production) and
[Operations](../operations.md). What the app does is in the [user guide](../user-guide/README.md).

**Naming.** The hosting address is `studio.surveyjs.io`. The app's Azure containers keep their names
(`my-surveys-files`, `my-surveys-views`), because they hold data.

## Running in production

The hosted image serves modes 1 and 4; its settings choose the mode. Build it with `pnpm image:build`, try it with
`pnpm prod-like:up`, and run it behind an https reverse proxy. [Operations](../operations.md) has the details.

| Mode | Settings                                                                                                               | Ready                    |
| ---- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| 1.1  | `APP_EDITION=hosted`, `STORAGE_PROVIDER=azure-legacy` with the three `LEGACY_*` strings, sign-in at `auth.surveyjs.io` | Yes: from rollout step 1 |
| 1.2  | As 1.1, plus `ACCOUNT_WEBHOOK_SECRET`                                                                                  | Yes: from rollout step 4 |
| 1.3  | The hosted-migration track                                                                                             | Not yet                  |

- [Deployment](../operations.md#deployment).
- [The rollout and rollback runbook](../operations.md#rollout-and-rollback-runbook), for the SurveyJS team and the
  surveyjs.io site team.
- [Updating studio.surveyjs.io](hetzner-server-setup.md#6-update-roll-back-status): deploying a published image tag,
  the status and the rollback.

## The private images on ghcr.io

Two private packages hold the images of the hosted service. GitHub shows the repository's README on each package page;
each image's own description comes from its `org.opencontainers.image.*` labels in the
[`Dockerfile`](../../Dockerfile).

| Package                                   | Dockerfile target                | Pushed by                                                                                                              | Tags                                                        |
| ----------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `ghcr.io/surveyjs/surveyjs-studio-hosted` | `runtime` (the hosted image)     | CI (`ci.yml`, job `publish`) after every green `master` or `production` run: linux/amd64, the image the CI jobs tested | The full commit id; `production`, moved by Actions › Deploy |
| `ghcr.io/surveyjs/surveyjs-studio-bridge` | `bridge` (the legacy-API bridge) | CI (`ci.yml`, job `publish`) after every green `master` run: linux/amd64, the image the CI jobs tested                 | The full commit id                                          |

- **`surveyjs-studio-hosted`** is what studio.surveyjs.io runs: its server deploys `:production` within a minute or
  two, and rolls back when the new container is unhealthy. Deploy with Actions › Deploy and the commit id of a green
  `production` commit, the branch for today's server until the cutover ([Deployment](../operations.md#deployment),
  [Updating studio.surveyjs.io](hetzner-server-setup.md#6-update-roll-back-status)).
- **`surveyjs-studio-bridge`** is the bridge in front of the legacy API host; its operators deploy it by commit id.
- Pulling either needs `docker login ghcr.io` with a GitHub token that has `read:packages` and access to the package.
- Both images carry the repository's `LICENSE` and the dependency notice `/app/THIRD_PARTY_NOTICES.md` (the bridge's
  holds the server's and the web app's, a superset of its own).

## Documents

- Phase 1, modes 1.1, 1.2 and 4: [spec](../../spec.md) and [plan](../../plan.md).
- Hosted migration, mode 1.3: [spec](../../spec-hosted.md) and [plan](../../plan-hosted.md).
- [Legacy data layout](../architecture/legacy-data-layout.md): how surveyjs.io stores My Surveys data today.
- [Operations](../operations.md): the account-deleted webhook secret and the rollout and rollback runbook.
- The [hosted demo scripts](../demo/) next to the other steps' demos.
- For users: [moving from the old My Surveys](../user-guide/moving-from-the-old-my-surveys.md).
- For the surveyjs.io team: the [sign-in claims and the account-deleted webhook](../integrations/surveyjs-user-api.md)
  and the [redirect map for old My Surveys addresses](surveyjs-redirects.md).
