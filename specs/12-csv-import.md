---
description: CSV import of scout and leader rosters with per-row validation and upsert-by-name.
status: active
---

# 12 — CSV Import (Roster)

Bulk-load scouts and leaders from CSV. The import **upserts by full name**:
an existing member is updated, a new one is created. BSA numbers are
validated and must not collide with another member.

Code: `artifacts/api-server/src/routes/import.ts` (CSV parse helper inlined),
`artifacts/web/src/pages/WelcomeWizard.tsx` + `artifacts/web/src/lib/csv.ts`
(client-side parse + column mapping, see `18-welcome-wizard.md`).

## Endpoints (auth required)

| Method & path | Behavior |
|---|---|
| `POST /api/import/scouts` | JSON body `{ csv: string }` — raw CSV text, header row required. Returns `{ results: {row, firstName, lastName, ok, error?}[] }` where `row` is the physical line number in the file (header = line 1) and every data row appears exactly once. |
| `POST /api/import/leaders` | Same contract for leaders. |

## Column mapping

| Field | Accepted headers (exact, trimmed) |
|---|---|
| `firstName` | `firstName`, `First Name`, `first_name` |
| `lastName` | `lastName`, `Last Name`, `last_name` |
| `bsaNumber` | `bsaNumber`, `BSA Number`, `bsa_number` |
| `rank` | `rank`, `Rank` |
| `age` | `age`, `Age` |
| `isActive` | `isActive`, `Is Active`, `is_active` (anything not `false` → active) |
| `position` (leaders) | `position`, `Position` |

- `firstName` is **required** on every data row (missing → row error).
- `bsaNumber`, when present, must be 4–9 digits; a collision with an
  existing scout is a row error (does not stop the import).
- Rows that fail appear in `results[]` with `ok: false` + `error`; valid
  rows in the same file are still imported (no all-or-nothing).
- Existing member match = exact `firstName + " " + lastName` (trimmed).

## UI

The import is exposed in the welcome wizard's optional import step
(`18-welcome-wizard.md`): pick a CSV file, map each file column to an
accepted field (or ignore it), import, and review per-row results. The
client re-serializes the mapped rows under the canonical headers above and
posts the plain CSV text, so this endpoint's contract is unchanged. There is
no Settings-screen import form.

## Invariants

- Import never deletes members.
- Legacy `name` column is kept in sync (`firstName + " " + lastName`).
- BSA uniqueness is preserved (collisions are row errors, not overwrites).

## Configuration

| Property | Default | Notes |
|---|---|---|
| `bsaNumber` pattern | `^\d{4,9}$` | same as `03-scouts.md` |
| match key | trimmed `firstName + " " + lastName` | upsert key |

## Testing

- Header-only file → 0 imported, no errors.
- Mixed file (valid + missing-firstName + bad-BSA) → valid rows imported,
  others reported with row numbers.
- Re-import of an existing member updates fields (no duplicate row).
- BSA collision with a different scout → row error, both rows intact.
- Leaders import honors `position`; ignores `rank`/`age`.
- Non-CSV body → 400.

## Acceptance Criteria

- [ ] Both endpoints accept CSV with the documented header aliases.
- [ ] Valid rows import even when other rows fail; failures are reported
      per-row.
- [ ] Upsert-by-name never duplicates or deletes members.
- [ ] BSA uniqueness is enforced as a row error, not a silent overwrite.

## Open Questions

None. (The import UI ships as the welcome wizard's optional import step —
see the UI section above and `18-welcome-wizard.md`.)
