/**
 * Minimal client-side CSV helpers for the welcome wizard's import step.
 * The parser mirrors the API's (artifacts/api-server/src/routes/import.ts):
 * comma-delimited, quoted fields, \r\n or \n line endings.
 */

export interface ParsedCsv {
  headers: string[];
  rows: string[][];
}

function parseLine(line: string): string[] {
  const values: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && i + 1 < line.length && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      values.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  values.push(current);
  return values;
}

export function parseCsv(text: string): ParsedCsv {
  const lines = text.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim());
  if (lines.length === 0) return { headers: [], rows: [] };
  const headers = lines[0].split(",").map((h) => h.trim());
  const rows = lines.slice(1).map(parseLine);
  return { headers, rows };
}

function escapeCell(value: string): string {
  if (/[",\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/**
 * Re-serialize parsed rows under canonical field names, using the user's
 * column mapping. `mapping[i]` is the field for file column i (null = ignore);
 * `fieldOrder` is the canonical order for the chosen target (scouts/leaders).
 */
export function buildCanonicalCsv(
  parsed: ParsedCsv,
  mapping: (string | null)[],
  fieldOrder: string[],
): string {
  const kept = fieldOrder.filter((f) => mapping.includes(f));
  if (kept.length === 0) return "";
  const header = kept.join(",");
  const lines = parsed.rows.map((row) =>
    kept
      .map((f) => escapeCell((row[mapping.indexOf(f)] ?? "").trim()))
      .join(","),
  );
  return [header, ...lines].join("\n");
}

/** Header aliases the API accepts for each canonical field (import.ts). */
const ALIASES: Record<string, string[]> = {
  firstName: ["firstName", "First Name", "first_name", "first", "first name"],
  lastName: ["lastName", "Last Name", "last_name", "last", "last name"],
  bsaNumber: ["bsaNumber", "BSA Number", "bsa_number", "bsa", "BSA #", "bsa#"],
  rank: ["rank", "Rank"],
  age: ["age", "Age"],
  position: ["position", "Position"],
};

/** Pre-select a mapping for each file column when its header is a known alias. */
export function suggestMapping(headers: string[], fields: string[]): (string | null)[] {
  return headers.map((h) => {
    const norm = h.trim().toLowerCase();
    for (const f of fields) {
      if ((ALIASES[f] ?? [f]).some((a) => a.toLowerCase() === norm)) return f;
    }
    return null;
  });
}
