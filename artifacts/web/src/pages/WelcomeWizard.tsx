import { useState } from "react";
import { useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import type { User } from "../lib/types";
import {
  Button,
  ButtonLoading,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Select,
} from "../components/ui";
import { api, setSession } from "../lib/api";
import {
  buildCanonicalCsv,
  parseCsv,
  suggestMapping,
  type ParsedCsv,
} from "../lib/csv";

type Step =
  | "choice"
  | "admin"
  | "bank"
  | "import"
  | "done"
  | "restore"
  | "restored";

interface Account {
  id: string;
  name: string;
  accountType: string;
  last4?: string | null;
}

interface ImportResultRow {
  row: number;
  firstName: string;
  lastName: string;
  ok: boolean;
  error?: string;
}

const SCOUT_FIELDS = ["firstName", "lastName", "bsaNumber", "rank", "age"];
const LEADER_FIELDS = ["firstName", "lastName", "position"];
const FIELD_LABELS: Record<string, string> = {
  firstName: "First name",
  lastName: "Last name",
  bsaNumber: "BSA number",
  rank: "Rank",
  age: "Age",
  position: "Position",
};

/**
 * Authed request using the token the wizard holds locally (the global session
 * is only written on the final step, so the app shell must not take over yet).
 */
async function localReq<T>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) message = data.error;
    } catch {
      // keep fallback message
    }
    throw new Error(message);
  }
  const text = await res.text().catch(() => "");
  return text ? (JSON.parse(text) as T) : (null as T);
}

export default function WelcomeWizard() {
  const [step, setStep] = useState<Step>("choice");

  const [token, setToken] = useState<string | null>(null);
  const [setupUser, setSetupUser] = useState<User | null>(null);

  // Step: admin
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [adminError, setAdminError] = useState("");
  const [adminBusy, setAdminBusy] = useState(false);

  // Step: bank
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [acctName, setAcctName] = useState("");
  const [acctType, setAcctType] = useState("checking");
  const [acctLast4, setAcctLast4] = useState("");
  const [acctOpen, setAcctOpen] = useState("");
  const [acctError, setAcctError] = useState("");
  const [acctBusy, setAcctBusy] = useState(false);

  // Step: import
  const [target, setTarget] = useState<"scouts" | "leaders">("scouts");
  const [parsed, setParsed] = useState<ParsedCsv | null>(null);
  const [mapping, setMapping] = useState<(string | null)[]>([]);
  const [fileName, setFileName] = useState("");
  const [importResults, setImportResults] = useState<ImportResultRow[] | null>(null);
  const [importError, setImportError] = useState("");
  const [importBusy, setImportBusy] = useState(false);

  // Step: restore
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [restoreError, setRestoreError] = useState("");

  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const [importFileKey, setImportFileKey] = useState(0);
  const [restoreFileKey, setRestoreFileKey] = useState(0);

  const fields = target === "scouts" ? SCOUT_FIELDS : LEADER_FIELDS;
  const createStepIndex =
    step === "admin" ? 0 : step === "bank" ? 1 : step === "import" ? 2 : -1;

  // ---- handlers -------------------------------------------------------------

  async function submitAdmin() {
    if (password !== confirm) {
      setAdminError("Passwords do not match.");
      return;
    }
    setAdminBusy(true);
    setAdminError("");
    try {
      const { token: t, user: u } = await api.setupAdmin({
        username: username.trim(),
        password,
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
      });
      setToken(t);
      setSetupUser(u);
      setStep("bank");
    } catch (err) {
      setAdminError((err as Error).message);
    } finally {
      setAdminBusy(false);
    }
  }

  async function submitBank() {
    if (!acctName.trim()) {
      setAcctError("Give the account a name.");
      return;
    }
    setAcctBusy(true);
    setAcctError("");
    try {
      const acct = await localReq<Account>(token!, "POST", "/bank-accounts", {
        name: acctName.trim(),
        accountType: acctType,
        ...(acctLast4.trim() ? { last4: acctLast4.trim() } : {}),
        ...(acctOpen.trim() ? { openingBalance: Number(acctOpen) } : {}),
      });
      setAccounts((prev) => [...prev, acct]);
      setAcctName("");
      setAcctLast4("");
      setAcctOpen("");
      setAcctType("checking");
    } catch (err) {
      setAcctError((err as Error).message);
    } finally {
      setAcctBusy(false);
    }
  }

  function onImportFilePicked(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const p = parseCsv(String(reader.result ?? ""));
      if (p.headers.length === 0 || p.rows.length === 0) {
        setImportError("That file has no data rows below the header.");
        return;
      }
      setParsed(p);
      setMapping(suggestMapping(p.headers, fields));
      setFileName(file.name);
      setImportResults(null);
      setImportError("");
    };
    reader.readAsText(file);
  }

  function onTargetChange(next: string) {
    const t = next as "scouts" | "leaders";
    setTarget(t);
    const f = t === "scouts" ? SCOUT_FIELDS : LEADER_FIELDS;
    if (parsed) {
      setMapping(suggestMapping(parsed.headers, f));
      setImportResults(null);
    }
  }

  async function submitImport() {
    if (!parsed || !token) return;
    if (!mapping.includes("firstName") || !mapping.includes("lastName")) {
      setImportError("Map at least the first and last name columns.");
      return;
    }
    const csv = buildCanonicalCsv(parsed, mapping, fields);
    setImportBusy(true);
    setImportError("");
    try {
      const res = await localReq<{ results: ImportResultRow[] }>(
        token,
        "POST",
        `/import/${target}`,
        { csv },
      );
      setImportResults(res.results);
    } catch (err) {
      setImportError((err as Error).message);
    } finally {
      setImportBusy(false);
    }
  }

  function resetImportFile() {
    setParsed(null);
    setMapping([]);
    setFileName("");
    setImportResults(null);
    setImportError("");
    setImportFileKey((k) => k + 1);
  }

  async function submitRestore(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setRestoreBusy(true);
    setRestoreError("");
    try {
      await api.setupRestore(file);
      setStep("restored");
    } catch (err) {
      setRestoreError((err as Error).message);
      setRestoreFileKey((k) => k + 1);
    } finally {
      setRestoreBusy(false);
    }
  }

  function continueToLogin() {
    void queryClient.invalidateQueries({ queryKey: ["setup-status"] });
    navigate("/login");
  }

  function openApp() {
    if (token && setupUser) setSession(token, setupUser);
    navigate("/");
  }

  // ---- render helpers -------------------------------------------------------

  function renderStepIndicator() {
    if (createStepIndex < 0) return null;
    const labels = ["Account", "Bank account", "Import"];
    return (
      <ol className="flex items-center gap-2 text-xs text-ink-soft">
        {labels.map((label, i) => (
          <li key={label} className="flex items-center gap-2">
            {i > 0 && <span className="h-px w-6 bg-line" />}
            <span
              className={
                i <= createStepIndex
                  ? "font-semibold text-pine"
                  : "text-muted"
              }
            >
              {i + 1}. {label}
            </span>
          </li>
        ))}
      </ol>
    );
  }

  function renderError(message: string) {
    if (!message) return null;
    return (
      <p className="rounded-lg border border-ember/40 bg-ember/10 px-3 py-2 text-sm text-ember">
        {message}
      </p>
    );
  }

  // ---- steps ----------------------------------------------------------------

  function renderChoice() {
    return (
      <div className="flex flex-col gap-4">
        <Card>
          <CardHeader>
            <CardTitle>Start fresh</CardTitle>
            <CardDescription>
              Create your admin account, add the troop's first bank account,
              and optionally import an existing roster.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button onClick={() => setStep("admin")}>Set up a new ledger</Button>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Restore from backup</CardTitle>
            <CardDescription>
              Already have a Trailhead Ledger backup? Restore it and sign in
              with the credentials it contains.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button variant="outline" onClick={() => setStep("restore")}>
              Restore a backup
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  function renderAdmin() {
    return (
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submitAdmin();
        }}
      >
        {renderError(adminError)}
        <Input
          label="Username"
          placeholder="admin"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          autoComplete="username"
          required
        />
        <Input
          label="Display name (optional)"
          placeholder="Troop Admin"
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
        />
        <Input
          label="Password"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="new-password"
          required
        />
        <Input
          label="Confirm password"
          type="password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          autoComplete="new-password"
          required
        />
        <ButtonLoading type="submit" disabled={adminBusy}>
          Continue
        </ButtonLoading>
      </form>
    );
  }

  function renderBank() {
    return (
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submitBank();
        }}
      >
        {renderError(acctError)}
        <Input
          label="Account name"
          placeholder="Troop checking"
          value={acctName}
          onChange={(e) => setAcctName(e.target.value)}
        />
        <div className="grid grid-cols-2 gap-4">
          <Select
            label="Type"
            value={acctType}
            onChange={(e) => setAcctType(e.target.value)}
            options={[
              { value: "checking", label: "Checking" },
              { value: "savings", label: "Savings" },
            ]}
          />
          <Input
            label="Last 4 (optional)"
            placeholder="1234"
            value={acctLast4}
            onChange={(e) => setAcctLast4(e.target.value)}
          />
        </div>
        <Input
          label="Opening balance (optional)"
          type="number"
          step="0.01"
          min="0"
          prefix="$"
          placeholder="0.00"
          value={acctOpen}
          onChange={(e) => setAcctOpen(e.target.value)}
        />
        <div className="flex items-center gap-3">
          <ButtonLoading type="submit" variant={accounts.length === 0 ? "primary" : "secondary"} disabled={acctBusy}>
            {accounts.length === 0 ? "Add account" : "Add another account"}
          </ButtonLoading>
          {accounts.length > 0 && (
            <Button type="button" onClick={() => setStep("import")}>
              Continue
            </Button>
          )}
        </div>
        {accounts.length > 0 && (
          <ul className="flex flex-col gap-1 text-sm text-ink-soft">
            {accounts.map((a) => (
              <li key={a.id} className="rounded-lg border border-line bg-canvas px-3 py-2">
                <span className="font-medium text-ink">{a.name}</span>{" "}
                · {a.accountType}
                {a.last4 ? ` ····${a.last4}` : ""}
              </li>
            ))}
          </ul>
        )}
      </form>
    );
  }

  function renderImport() {
    return (
      <div className="flex flex-col gap-4">
        <p className="text-sm text-muted">
          Optional — import an existing scout or leader roster from CSV. You
          can also skip this and add members by hand later.
        </p>
        <Select
          label="Import into"
          value={target}
          onChange={(e) => onTargetChange(e.target.value)}
          options={[
            { value: "scouts", label: "Scouts" },
            { value: "leaders", label: "Leaders" },
          ]}
        />
        <input
          key={`import-file-${importFileKey}`}
          type="file"
          accept=".csv,text/csv"
          aria-label="Choose a CSV file"
          className="h-9 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink file:mr-3 file:cursor-pointer file:rounded-md file:border-0 file:bg-pine-soft file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-pine"
          onChange={onImportFilePicked}
        />
        {importError && <div className="w-full">{renderError(importError)}</div>}
        {fileName && !importResults && (
          <p className="text-sm text-ink-soft">
            <span className="font-medium text-ink">{fileName}</span> —{" "}
            {parsed?.rows.length ?? 0} rows detected. Map each column:
          </p>
        )}
        {parsed && !importResults && (
          <div className="flex flex-col gap-2">
            {parsed.headers.map((header, i) => (
              <div key={i} className="flex items-center gap-3">
                <span className="w-40 shrink-0 truncate text-sm text-ink-soft">
                  {header}
                </span>
                <Select
                  className="flex-1"
                  value={mapping[i] ?? ""}
                  onChange={(e) =>
                    setMapping((prev) => {
                      const next = [...prev];
                      next[i] = e.target.value || null;
                      return next;
                    })
                  }
                  placeholder="— ignore —"
                  options={fields.map((f) => ({
                    value: f,
                    label: FIELD_LABELS[f] ?? f,
                  }))}
                />
              </div>
            ))}
          </div>
        )}
        {parsed && !importResults && (
          <div className="flex items-center gap-3">
            <ButtonLoading onClick={() => void submitImport()} disabled={importBusy}>
              Import
            </ButtonLoading>
            <Button variant="ghost" onClick={resetImportFile}>
              Choose a different file
            </Button>
          </div>
        )}
        {importResults && (
          <>
            <ul className="flex max-h-56 flex-col gap-1 overflow-auto text-sm">
              {importResults.map((r) => (
                <li
                  key={r.row}
                  className={
                    r.ok
                      ? "rounded-lg border border-line bg-canvas px-3 py-2 text-ink"
                      : "rounded-lg border border-ember/40 bg-ember/10 px-3 py-2 text-ember"
                  }
                >
                  {r.ok
                    ? `${r.firstName} ${r.lastName}`
                    : `Row ${r.row}: ${r.firstName || "(missing name)"} — ${r.error}`}
                </li>
              ))}
            </ul>
            <div className="flex items-center gap-3">
              <Button variant="secondary" onClick={resetImportFile}>
                Import another file
              </Button>
              <Button onClick={() => setStep("done")}>Finish</Button>
            </div>
          </>
        )}
        {!parsed && !importResults && (
          <Button variant="outline" onClick={() => setStep("done")}>
            Skip for now
          </Button>
        )}
      </div>
    );
  }

  function renderDone() {
    return (
      <div className="flex flex-col gap-4 text-center">
        <h3 className="font-display text-2xl font-semibold text-ink">
          You're all set
        </h3>
        <p className="text-sm text-muted">
          Your admin account is ready and the troop has{" "}
          {accounts.length === 1 ? "its first bank account" : `${accounts.length} bank accounts`}.
          {importResults
            ? " Roster imported."
            : " You can import a roster anytime from your CSV files — or add members by hand."}
        </p>
        <Button onClick={openApp} size="lg" className="mx-auto">
          Open Trailhead Ledger
        </Button>
      </div>
    );
  }

  function renderRestore() {
    return (
      <div className="flex flex-col gap-4">
        {renderError(restoreError)}
        <p className="text-sm text-muted">
          Choose the backup zip exported from Trailhead Ledger (see backup &
          restore). Restoring replaces everything in this fresh database with
          the data in the backup — including the admin account, so you'll sign
          in with the backup's credentials afterwards.
        </p>
        <input
          key={`restore-file-${restoreFileKey}`}
          type="file"
          accept=".zip,application/zip"
          aria-label="Choose a backup zip file"
          className="h-9 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink file:mr-3 file:cursor-pointer file:rounded-md file:border-0 file:bg-pine-soft file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-pine"
          onChange={(e) => void submitRestore(e)}
        />
      </div>
    );
  }

  function renderRestored() {
    return (
      <div className="flex flex-col gap-4 text-center">
        <h3 className="font-display text-2xl font-semibold text-ink">
          Restore complete
        </h3>
        <p className="text-sm text-muted">
          Your data is back. Sign in with the username and password that were
          in the backup.
        </p>
        <Button onClick={continueToLogin} size="lg" className="mx-auto">
          Continue to sign in
        </Button>
      </div>
    );
  }

  // ---- root -----------------------------------------------------------------

  return (
    <div className="flex min-h-screen items-center justify-center bg-canvas px-4 py-10">
      <div className="w-full max-w-xl">
        <div className="mb-6 flex flex-col items-center gap-1 text-center">
          <span className="font-display text-2xl font-semibold text-pine">
            Trailhead Ledger
          </span>
          <span className="text-sm text-muted">
            Welcome — let's set up your troop's ledger.
          </span>
        </div>
        <Card>
          <CardHeader>
            <CardTitle>
              {step === "choice" && "How would you like to start?"}
              {step === "admin" && "Create the admin account"}
              {step === "bank" && "Add a bank account"}
              {step === "import" && "Import a roster (optional)"}
              {step === "done" && "Setup complete"}
              {step === "restore" && "Restore from backup"}
              {step === "restored" && "All done"}
            </CardTitle>
            {step === "bank" && (
              <CardDescription>
                Transactions are recorded against a bank account, so at least
                one is required before you finish.
              </CardDescription>
            )}
          </CardHeader>
          <CardContent>
            <div className="flex flex-col gap-4">
              {renderStepIndicator()}
              {step === "choice" && renderChoice()}
              {step === "admin" && renderAdmin()}
              {step === "bank" && renderBank()}
              {step === "import" && renderImport()}
              {step === "done" && renderDone()}
              {step === "restore" && renderRestore()}
              {step === "restored" && renderRestored()}
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
