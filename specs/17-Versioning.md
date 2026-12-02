---
description: Release identity — how the semver version, git SHA, and build date are injected at container build time and displayed in the Settings page About card.
status: active
---

# 17 — Versioning & Release Identity

One question this spec answers: **"which build is running?"** Three identity
values — `VERSION`, `GIT_SHA`, `BUILD_DATE` — are baked into the container
image at build time, surfaced by the API, and displayed in the **About card
on the Settings page**. Versioning follows Semantic Versioning with a `v`
prefix (e.g. `v0.1.0`). `scripts/release.sh` is the only place release
versions are minted: it injects the build args and uses the same value for
the Docker Hub tags and the GitHub tag/release.

## Current state (what exists today)

- `Dockerfile` bakes `VERSION` and `GIT_SHA` (build args, default `dev`)
  into `ENV`; `docker-compose.yml` forwards `${VERSION}` / `${GIT_SHA}`.
- `GET /api/health` already reports `{ status, db, version, gitSha }`
  (`artifacts/api-server/src/routes/health.ts`, values read from
  `process.env`, default `"dev"`).
- `scripts/release.sh` passes `VERSION`, `GIT_SHA`, **and `BUILD_DATE`** as
  build args — but the Dockerfile declares no `BUILD_DATE` arg, so the value
  is currently **discarded**.
- The Settings page already has an **About card**
  (`artifacts/web/src/pages/SettingsPage.tsx`) that hardcodes
  `Trailhead Ledger v0.1.0` — it is not wired to the build.
- All four `package.json` files are `0.1.0`; they are **not** the runtime
  source of truth and are never bumped by releases.

## Identity pipeline

```
release.sh  (or `docker compose build`)
  └─> docker build --build-arg VERSION= --build-arg GIT_SHA= --build-arg BUILD_DATE=
        └─> Dockerfile: ARG → ENV  (defaults: "dev")
              └─> GET /api/health → { version, gitSha, buildDate }
                    └─> Settings page About card (react-query; no build-time injection in the SPA)
```

Design decisions:

- **One source of truth.** The SPA never hard-codes or bakes its own version
  string — it renders what the running server reports. Web and API can never
  disagree, and a local dev build needs zero special wiring.
- **`GET /api/health` is the version endpoint** (no new route): it is public
  (no auth) and already carries `version`/`gitSha`.
- **`BUILD_DATE` is adopted**: add `ARG BUILD_DATE=dev` to the Dockerfile
  (builder stage + runtime `ENV`), expose it as `buildDate` in
  `/api/health`, and render it in the About card. This closes the existing
  dead-arg gap in `release.sh`.
- **No new page or route.** The display surface is the existing About card
  on the Settings page; its design is documented in `15-web-frontend.md`.

## API surface

`GET /api/health` (public) response gains one field:

```json
{
  "status": "ok",
  "db": "up",
  "version": "v0.2.0",
  "gitSha": "943ee59",
  "buildDate": "2026-09-20T12:00:00Z"
}
```

- `version` / `gitSha` — existing, from `process.env` (default `"dev"`).
- `buildDate` — new, `process.env.BUILD_DATE ?? "dev"` (UTC ISO-8601, as
  produced by `release.sh`).
- Values are read at module load, as today.

## Web — display surface (Settings About card)

- The About card on the Settings page (exists today, hardcoded `v0.1.0`) is
  the **only UI surface** for `version`, `gitSha`, and `buildDate` — no
  sidebar footer, login page, or any other page.
- The card reads `GET /api/health` via react-query and renders the three
  values as reported (they are `dev` when unset; a subtle "development
  build" hint is acceptable).
- Card design (copy, layout, links) is specified in `15-web-frontend.md`;
  this spec fixes only **what** the card shows and **where it comes from**.

## Semver policy

- Format: `vMAJOR.MINOR.PATCH` — the leading `v` is part of the stored value
  (`VERSION=v0.2.0`, git tag `v0.2.0`, image tag `v0.2.0`), matching the
  `release.sh` prompt example.
  - **PATCH** — bug fixes, no behavior/data changes.
  - **MINOR** — new features, backward compatible.
  - **MAJOR** — breaking changes (API shape, data format, backup zip layout).
- `latest` always points at the most recent release; pin `vX.Y.Z` for
  reproducibility.
- **Decided**: `release.sh` performs **no** format validation of the
  supplied version — the `Proceed? [y/N]` prompt is the guard.
- **Decided**: the four `package.json` manifests (root, `lib/db`,
  `api-server`, `web`) stay frozen at `0.1.0`. They are never read at
  runtime (inter-package deps use `workspace:*`, nothing is published to
  npm) and are never bumped by releases.

## Configuration

| Property | Default | Set by | Notes |
|---|---|---|---|
| `VERSION` | `dev` | `release.sh` / docker build arg | semver with `v` prefix (convention) |
| `GIT_SHA` | `dev` | `release.sh` / docker build arg | `git rev-parse --short HEAD` |
| `BUILD_DATE` | `dev` | `release.sh` / docker build arg | UTC ISO-8601 (`date -u +%Y-%m-%dT%H:%M:%SZ`) |
| `DOCKERHUB_REPO` | `alex12342/scout-expense-tracker` | `release.sh` | tags `:vX.Y.Z` + `:latest` |
| `GH_REPO` | `alex12342/Scout-Expense-Tracker` | `release.sh` | tag + release |

No new runtime env vars beyond `BUILD_DATE`: the identity values ride the
existing container env and nothing is written to `/app/data`, so upgrading is
a plain `docker pull` + restart.

## Testing

No unit-test suite exists in this repo; verify per the repo workflow
(`pnpm run typecheck` → `pnpm run build` → Docker smoke test):

- `GET /api/health` returns `version`, `gitSha`, `buildDate` equal to the
  build args when set, and `"dev"` for all three when unset.
- `VERSION=v0.9.9 GIT_SHA=abcdef0 BUILD_DATE=2026-09-20T00:00:00Z docker
  compose up --build` → the Settings About card shows all three, exactly
  matching `/api/health`.
- Local dev (`dev:api` + `dev:web`, no Docker) → the About card shows the
  `dev` values and renders without console errors.
- `release.sh v0.2.0`: build args present in the image
  (`docker inspect --format '{{.Config.Env}}'`), image tags `v0.2.0` +
  `latest` pushed, git tag `v0.2.0` created.
- After any release, the four `package.json` files still read `0.1.0`.

## Acceptance Criteria

- [ ] `docker compose up` with no env → `/api/health` reports
      `version:"dev"`, `gitSha:"dev"`, `buildDate:"dev"`, and the Settings
      About card reflects the same.
- [ ] A `release.sh vX.Y.Z` release yields an image whose `/api/health`
      (and thus the About card) shows `vX.Y.Z`, the release SHA, and the
      build date; Docker Hub tags `vX.Y.Z` + `latest` and the GitHub
      tag/release all carry the same value.
- [ ] The version shown in the UI always equals the value reported by
      `/api/health` for the running server (no hardcoded copy in web source).
- [ ] The Settings page About card is the only UI surface for version/git
      SHA/build date.
- [ ] `BUILD_DATE` is consumed by the Dockerfile (no dead build arg) and
      appears in both `/api/health` and the About card.
- [ ] The `package.json` manifests remain `0.1.0` after a release.

## Open Questions

None.
