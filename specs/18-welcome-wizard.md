---
description: First-run welcome wizard — setup status, admin creation, backup restore, bank account bootstrap, and column-mapping CSV import; shown only while no users exist.
status: proposed
---

# 18 — Welcome Wizard (First-Run Setup)

A fresh installation has no users, so **no one can log in**. The welcome
wizard is the only way in: it is shown whenever the `users` table is empty,
and walks the user through either **creating the first admin, a bank
account, and (optionally) importing a roster**, or **restoring from a
backup** (`13-backup-restore.md`).

Once at least one user exists the wizard disappears and the login page takes
over. There is **no boot-time admin seed**: the first admin is always created
by a human through this flow (or arrives inside a restored backup).

Code: `artifacts/api-server/src/routes/setup.ts` (setup endpoints),
`artifacts/api-server/src/routes/backup.ts` (shared restore core),
`artifacts/web/src/pages/WelcomeWizard.tsx`,
`artifacts/web/src/lib/csv.ts`, gate in `artifacts/web/src/App.tsx`.

## Trigger (setup status)

`setupRequired` ⇔ `COUNT(users) = 0`.

- Fresh install → `true` → wizard shown (login is impossible anyway).
- Admin created via the wizard, or a backup containing users restored →
  `false` → normal login.
- Data present but zero users (degenerate) → `true` → the wizard is the only
  way back in.

## Endpoints

| Method & path | Auth | Behavior |
|---|---|---|
| `GET /api/setup/status` | public | `{ setupRequired: boolean }`. |
| `POST /api/setup/admin` | public | Body `{ username, password, displayName? }`. Creates the first admin (role `admin`). Enforces the username rule and password policy of `01-authentication.md` (400 on violation, 409 on duplicate username). Returns `{ token, user }` — a 7-day JWT exactly like login, so the wizard is authenticated immediately. **409** if any user already exists. |
| `POST /api/setup/restore` | public | Multipart `file` (backup zip, ≤ 25 MB). Runs the **same restore core** as `POST /api/backup/import` (`13-backup-restore.md`): validates all 11 table JSON files up front, then deletes + re-inserts in FK order inside one transaction, preserving original UUIDs. 400 on missing/corrupt zip. **409** if any user already exists. |

Security posture: all three endpoints are public, but each is a no-op 409
once setup is complete. Only `restore` is destructive, and it is reachable
only while the database is effectively fresh (login is impossible, so no
legitimate session could be disrupted).

## Flow

```
New installation detected (setupRequired = true)
├─ Create new
│   1. Admin account — username, display name (optional), password + confirm
│   2. Bank account — one REQUIRED (name, type, optional last 4, optional
│      opening balance) with an "add another" prompt for extra accounts
│   3. Import roster (optional) — scouts or leaders CSV with column mapping
│   4. Done — "You're all set" → dashboard
└─ Restore from backup
    1. Upload backup zip → restore
    2. Done — continue to sign in with the credentials from the backup
```

- Step 2 reuses `POST /api/bank-accounts` (authed with the token from step
  1). The "always at least one active bank account so transactions can be
  recorded" guarantee is a wizard-flow rule (Continue is disabled until one
  account exists), not a DB constraint.
- Step 3 reuses `POST /api/import/scouts | /leaders` (`12-csv-import.md`):
  the client parses the CSV, the user maps each file column to an accepted
  field (or ignores it), the client re-serializes the rows under the
  canonical headers (`firstName`, `lastName`, `bsaNumber`, `rank`, `age` for
  scouts; `firstName`, `lastName`, `position` for leaders) and posts the CSV
  text. Per-row results (ok / error with row number) are displayed; the step
  is skippable and may be repeated for both scouts and leaders.

## Frontend behavior

- `App.tsx`: while unauthenticated, queries `GET /api/setup/status`; when
  `setupRequired` is `true` it renders `<WelcomeWizard/>` instead of
  redirecting to `/login`.
- The wizard is a centered card on the signature contour background with a
  step indicator, built from the standard UI primitives.
- After the admin step the wizard stores the returned token via the shared
  session helper (same as `LoginPage`), so steps 2–3 are ordinary
  authenticated requests.
- The restore branch ends on the existing `/login` page (credentials come
  from the backup).

## Invariants

- The wizard is never shown — and the setup endpoints 409 — once any user
  exists.
- The first admin has role `admin`; the password policy is enforced
  (400 on a weak password).
- Restore is atomic: a bad backup leaves the database exactly as it was
  (same guarantee as `13-backup-restore.md`).
- Import never deletes members (inherited from `12-csv-import.md`).
- No DB schema change; no boot-time seeding of any kind.

## Configuration

| Property | Default | Notes |
|---|---|---|
| `setupRequired` | `COUNT(users) = 0` | sole trigger; no env flag |
| admin username | — | `^[a-zA-Z0-9._-]{3,64}$`, unique (per `01-authentication.md`) |
| admin password | — | 8–128 chars, letter + number (per `01-authentication.md`) |
| `displayName` | `Troop Admin` | optional |
| restore upload cap | 25 MB | same as `13-backup-restore.md` |

## Testing

- Fresh DB: `GET /api/setup/status` → `{ setupRequired: true }`.
- `POST /api/setup/admin` → 201 + `{ token, user }`; `POST /auth/login` with
  the same credentials works.
- `POST /api/setup/admin` once any user exists → 409; weak password → 400;
  bad username → 400.
- `POST /api/setup/restore` with a valid backup zip (fresh DB) → data
  restored, `setupRequired` → `false`; corrupt zip → 400 and nothing
  changed; once a user exists → 409.
- Wizard (browser), create-new path: admin → at least one bank account →
  optional import → dashboard; "Continue" on the bank step is disabled until
  one account exists.
- Wizard (browser), restore path: upload → success → login page.
- Import step: column mapping produces a successful import; unmapped columns
  are ignored; per-row errors are shown; skipping leaves the app fully
  usable.

## Acceptance Criteria

- [ ] A brand-new install is reachable only through the wizard; after
      completion the app (or login page, for the restore path) is reachable
      and the wizard no longer renders.
- [ ] The first admin is created exactly once (setup endpoint 409s
      afterwards) with the password policy enforced, and the returned token
      authenticates immediately.
- [ ] The create-new path cannot finish without at least one bank account.
- [ ] The restore path restores a valid backup atomically and lands on the
      login page.
- [ ] Column-mapped CSV import of scouts or leaders works from the wizard,
      is skippable, and matches `12-csv-import.md` semantics.
- [ ] All setup endpoints 409 once any user exists.

## Open Questions

None.
