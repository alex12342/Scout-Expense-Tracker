import { Router, Request } from "express";
import { z } from "zod";
import { eq, and, inArray, sql, count, lt, desc, not } from "drizzle-orm";
import {
  db,
  duesCyclesTable,
  duesTable,
  scoutsTable,
  leadersTable,
  duesTransactionsTable,
  transactionsTable,
} from "@scout-expense-tracker/db";
import { requireAuth } from "../middlewares/auth";

const router = Router();

// ── Helpers ──────────────────────────────────────────────────────────────

async function logDuesTransaction(
  duesId: string,
  action: string,
  userId: string | undefined,
  amountCents: number,
  isPaid: boolean,
  isWaived: boolean,
  note: string | undefined,
  transactionId: string | undefined,
): Promise<void> {
  await db
    .insert(duesTransactionsTable)
    .values({
      duesId,
      action,
      userId: userId ?? null,
      amountCents,
      isPaid,
      isWaived,
      note: note ?? null,
      transactionId: transactionId ?? null,
    });
}

// Audit-trail actions that represent actual payments against a dues entry.
const DUES_PAYMENT_ACTIONS = ["payment", "payment_recorded", "partial_payment", "payment_reversed"];

// Total already paid toward a dues entry (from the payment audit trail).
async function paidToDateCents(duesId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${duesTransactionsTable.amountCents}), 0)` })
    .from(duesTransactionsTable)
    .where(
      and(
        eq(duesTransactionsTable.duesId, duesId),
        inArray(duesTransactionsTable.action, DUES_PAYMENT_ACTIONS),
      ),
    );
  return Number(row?.total ?? 0);
}

type DuesPaymentStateRow = {
  id: string;
  amountCents: number;
  isPaid: boolean;
  isWaived: boolean;
  dueDate: string | null;
};

type DuesPaymentState = {
  isPaid: boolean;
  amountPaidCents: number;
  remainingCents: number;
  status: "unpaid" | "partial" | "paid" | "overdue" | "waived";
};

// Attach paid-to-date, remaining, effective isPaid, and status to dues rows.
// An entry whose partial payments sum to the full amount counts as paid
// even if the isPaid flag was never flipped.
async function withDuesPaymentState<T extends DuesPaymentStateRow>(
  entries: T[],
): Promise<Array<T & DuesPaymentState>> {
  const entryIds = entries.map((e) => e.id);
  const paidSums = entryIds.length
    ? await db
        .select({
          duesId: duesTransactionsTable.duesId,
          total: sql<number>`coalesce(sum(${duesTransactionsTable.amountCents}), 0)`,
        })
        .from(duesTransactionsTable)
        .where(
          and(
            inArray(duesTransactionsTable.duesId, entryIds),
            inArray(duesTransactionsTable.action, DUES_PAYMENT_ACTIONS),
          ),
        )
        .groupBy(duesTransactionsTable.duesId)
    : [];
  const paidMap = new Map(paidSums.map((r) => [r.duesId, Number(r.total)]));
  const today = new Date();
  return entries.map((e) => {
    // Paid-to-date comes from the payment audit trail. Entries whose isPaid
    // flag was set directly (toggle / bulk mark-paid write no payment row)
    // count as fully paid — matching the summary report so a row never shows
    // status "paid" while still displaying an outstanding balance.
    const trailCents = Math.min(e.amountCents, paidMap.get(e.id) ?? 0);
    const amountPaidCents = e.isPaid ? e.amountCents : trailCents;
    const remainingCents = Math.max(0, e.amountCents - amountPaidCents);
    const isPaid = e.isPaid || (e.amountCents > 0 && trailCents >= e.amountCents);
    let status: DuesPaymentState["status"];
    if (e.isWaived) status = "waived";
    else if (isPaid) status = "paid";
    else if (amountPaidCents > 0 && remainingCents > 0) status = "partial";
    else if (e.dueDate && new Date(e.dueDate) < today) status = "overdue";
    else status = "unpaid";
    return { ...e, isPaid, amountPaidCents, remainingCents, status };
  });
}

// ── Ledger reconciliation invariant ────────────────────────────────────────
// For every dues entry, the net of its member-ledger rows must equal:
//     waived ? 0 : -(amountCents - min(paidToDate, amountCents))
// where paidToDate is the audit-trail sum (DUES_PAYMENT_ACTIONS). Every route
// that changes an entry's amount / paid / waived state — or deletes it — calls
// one of the helpers below so the invariant always holds. Member balances and
// dashboard totals are ledger-derived, which keeps them exact by construction.

function duesNetCents(amountCents: number, paidToDate: number, isWaived: boolean): number {
  if (isWaived) return 0;
  return -Math.max(0, amountCents - Math.min(paidToDate, amountCents));
}

type DuesMemberFields = { memberType: "scout" | "leader"; memberId: string | null };

async function getCycleInfo(cycleId: string): Promise<{ label: string; bankAccountId: string | null }> {
  const [cycle] = await db
    .select({ label: duesCyclesTable.label, bankAccountId: duesCyclesTable.bankAccountId })
    .from(duesCyclesTable)
    .where(eq(duesCyclesTable.id, cycleId))
    .limit(1);
  return { label: cycle?.label ?? "Dues", bankAccountId: cycle?.bankAccountId ?? null };
}

async function insertDuesTx(
  dues: DuesMemberFields,
  type: "dues_payment" | "dues_assessed" | "dues_waiver" | "dues_removed",
  amountCents: number,
  description: string,
  bankAccountId?: string | null,
): Promise<void> {
  await db.insert(transactionsTable).values({
    type,
    scoutId: dues.memberType === "scout" ? dues.memberId : null,
    leaderId: dues.memberType === "leader" ? dues.memberId : null,
    bankAccountId: bankAccountId ?? null,
    amountCents,
    description,
  });
}

// Marking an entry paid = acknowledging receipt of the remaining balance.
// Record it as a payment so ledger AND audit trail both reflect the money in.
async function reconcileMarkPaid(
  dues: DuesMemberFields & { id: string; amountCents: number; isWaived: boolean },
  cycleLabel: string,
  bankAccountId: string | null,
  userId: string | undefined,
): Promise<void> {
  if (dues.isWaived) return; // waived entries carry no debt to settle
  const paid = await paidToDateCents(dues.id);
  const remaining = Math.max(0, dues.amountCents - Math.min(paid, dues.amountCents));
  if (remaining <= 0) return;
  await insertDuesTx(dues, "dues_payment", remaining, `${cycleLabel} Dues`, bankAccountId);
  await logDuesTransaction(dues.id, "payment_recorded", userId, remaining, true, dues.isWaived, "Marked paid", undefined);
}

// Unmarking a payment reverses every recorded payment on the entry (negative
// payment_reversed audit rows net paidToDate back to zero).
async function reconcileUnmarkPaid(
  dues: DuesMemberFields & { id: string; isWaived: boolean },
  cycleLabel: string,
  userId: string | undefined,
): Promise<void> {
  if (dues.isWaived) return; // waived entries have no live payments to reverse
  const paid = await paidToDateCents(dues.id);
  if (paid <= 0) return;
  await insertDuesTx(dues, "dues_payment", -paid, `${cycleLabel} Dues — payment reversed`);
  await logDuesTransaction(dues.id, "payment_reversed", userId, -paid, false, dues.isWaived, "Marked unpaid", undefined);
}

// An amount change re-assesses the difference (clamped by what's already paid).
// Callers pass both states as unwaived; waived entries are handled by the
// caller skipping this call or by applyWaiverLedgerFlip afterwards.
async function reconcileAmountChange(
  before: { amountCents: number },
  after: DuesMemberFields & { id: string; amountCents: number },
  cycleLabel: string,
): Promise<void> {
  const paid = await paidToDateCents(after.id);
  const delta = duesNetCents(after.amountCents, paid, false) - duesNetCents(before.amountCents, paid, false);
  if (delta === 0) return;
  await insertDuesTx(
    after,
    "dues_assessed",
    delta,
    `${cycleLabel} Dues — amount adjusted to ${(after.amountCents / 100).toFixed(2)}`,
  );
}

// Deleting an entry (or a whole cycle's entries) must leave no ghost debt.
async function reconcileDelete(
  dues: DuesMemberFields & { id: string; amountCents: number; isWaived: boolean },
  cycleLabel: string,
): Promise<void> {
  const paid = await paidToDateCents(dues.id);
  const net = duesNetCents(dues.amountCents, paid, dues.isWaived);
  if (net === 0) return;
  await insertDuesTx(dues, "dues_removed", -net, `${cycleLabel} Dues — entry removed`);
}

// Reconcile the member ledger when a dues entry's waiver state flips.
// Waiving reverses the unpaid remainder (positive = cancels debt); unwaiving
// re-assesses it (negative). Caller must only invoke this on an actual flip,
// and pass the POST-update dues row. paidToDate comes from the audit trail so
// partially-paid entries reverse/reinstate only their remaining balance.
async function applyWaiverLedgerFlip(
  dues: { id: string; memberType: "scout" | "leader"; memberId: string | null; amountCents: number },
  cycleLabel: string,
  waived: boolean,
): Promise<void> {
  const paidToDate = await paidToDateCents(dues.id);
  const remaining = Math.max(0, dues.amountCents - paidToDate);
  if (remaining <= 0) return;
  const memberId = dues.memberId;
  await db.insert(transactionsTable).values({
    type: waived ? "dues_waiver" : "dues_assessed",
    scoutId: dues.memberType === "scout" ? memberId : null,
    leaderId: dues.memberType === "leader" ? memberId : null,
    amountCents: waived ? remaining : -remaining,
    description: waived ? `${cycleLabel} Dues — waived` : `${cycleLabel} Dues (reinstated)`,
  });
}

// ── Cycles ───────────────────────────────────────────────────────────────

router.get("/cycles", requireAuth, async (_req, res) => {
  const cycles = await db
    .select({
      id: duesCyclesTable.id,
      label: duesCyclesTable.label,
      scoutAmountCents: duesCyclesTable.scoutAmountCents,
      leaderAmountCents: duesCyclesTable.leaderAmountCents,
      isCurrent: duesCyclesTable.isCurrent,
      bankAccountId: duesCyclesTable.bankAccountId,
      createdAt: duesCyclesTable.createdAt,
    })
    .from(duesCyclesTable)
    .orderBy(duesCyclesTable.createdAt);
  res.json(cycles);
});

router.post("/cycles", requireAuth, async (req, res) => {
  const body = z
    .object({
      label: z.string().trim().min(1).max(64),
      scoutAmountCents: z.number().int().min(0),
      leaderAmountCents: z.number().int().min(0),
      bankAccountId: z.string().uuid().nullable().optional(),
      isCurrent: z.boolean().optional(),
    })
    .safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Invalid cycle data" });
    return;
  }

  const isCurrent = body.data.isCurrent ?? true;

  let cycle: typeof duesCyclesTable.$inferSelect;
  if (isCurrent) {
    // Unmark all cycles first
    await db
      .update(duesCyclesTable)
      .set({ isCurrent: false });
    [cycle] = await db
      .insert(duesCyclesTable)
      .values({
        label: body.data.label,
        scoutAmountCents: body.data.scoutAmountCents,
        leaderAmountCents: body.data.leaderAmountCents,
        bankAccountId: body.data.bankAccountId ?? null,
        isCurrent: true,
      })
      .returning();
  } else {
    [cycle] = await db
      .insert(duesCyclesTable)
      .values({
        label: body.data.label,
        scoutAmountCents: body.data.scoutAmountCents,
        leaderAmountCents: body.data.leaderAmountCents,
        bankAccountId: body.data.bankAccountId ?? null,
        isCurrent: false,
      })
      .returning();
  }
  res.status(201).json(cycle);
});

router.patch("/cycles/:id", requireAuth, async (req, res) => {
  const body = z
    .object({
      label: z.string().trim().min(1).max(64).optional(),
      scoutAmountCents: z.number().int().min(0).optional(),
      leaderAmountCents: z.number().int().min(0).optional(),
      isCurrent: z.boolean().optional(),
      bankAccountId: z.string().uuid().nullable().optional(),
    })
    .safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Invalid patch data" });
    return;
  }

  if (body.data.isCurrent === true) {
    // Unmark all cycles first, then set this one
    await db
      .update(duesCyclesTable)
      .set({ isCurrent: false });
    await db
      .update(duesCyclesTable)
      .set({ isCurrent: true })
      .where(sql`${duesCyclesTable.id} = ${String(req.params.id)}`);
  } else if (body.data.isCurrent === false) {
    // Find another cycle to become current
    const [next] = await db
      .select()
      .from(duesCyclesTable)
      .where(sql`${duesCyclesTable.isCurrent} = false`)
      .orderBy(desc(duesCyclesTable.createdAt))
      .limit(1);
    if (next) {
      await db
        .update(duesCyclesTable)
        .set({ isCurrent: true })
        .where(eq(duesCyclesTable.id, next.id));
    }
  }

  const [cycle] = await db
    .update(duesCyclesTable)
    .set({
      label: body.data.label,
      scoutAmountCents: body.data.scoutAmountCents,
      leaderAmountCents: body.data.leaderAmountCents,
      isCurrent: body.data.isCurrent,
      bankAccountId: body.data.bankAccountId ?? null,
    })
    .where(eq(duesCyclesTable.id, String(req.params.id)))
    .returning();
  if (!cycle) {
    res.status(404).json({ error: "Cycle not found" });
    return;
  }
  res.json(cycle);
});

router.delete("/cycles/:id", requireAuth, async (req, res) => {
  const [cycle] = await db
    .select()
    .from(duesCyclesTable)
    .where(eq(duesCyclesTable.id, String(req.params.id)))
    .limit(1);
  if (!cycle) {
    res.status(404).json({ error: "Cycle not found" });
    return;
  }

  if (cycle.isCurrent) {
    // Set another cycle as current before deleting
    const [next] = await db
      .select()
      .from(duesCyclesTable)
      .where(sql`${duesCyclesTable.isCurrent} = false`)
      .orderBy(desc(duesCyclesTable.createdAt))
      .limit(1);
    if (next) {
      await db
        .update(duesCyclesTable)
        .set({ isCurrent: true })
        .where(eq(duesCyclesTable.id, next.id));
    }
  }

  // Reverse every entry's outstanding ledger debt BEFORE the cascade delete
  // removes the entries and their audit trails.
  const entries = await db.select().from(duesTable).where(eq(duesTable.cycleId, cycle.id));
  for (const e of entries) {
    await reconcileDelete(e, cycle.label);
  }

  await db.delete(duesCyclesTable).where(eq(duesCyclesTable.id, cycle.id));
  res.json({ ok: true });
});

// ── Dues entries ─────────────────────────────────────────────────────────

router.get("/cycles/:cycleId/dues", requireAuth, async (req, res) => {
  const cycleId = String(req.params.cycleId);

  const entries = await db
    .select({
      id: duesTable.id,
      cycleId: duesTable.cycleId,
      memberType: duesTable.memberType,
      memberId: duesTable.memberId,
      amountCents: duesTable.amountCents,
      isPaid: duesTable.isPaid,
      isWaived: duesTable.isWaived,
      paidAt: duesTable.paidAt,
      dueDate: duesTable.dueDate,
      notes: duesTable.notes,
      createdAt: duesTable.createdAt,
      updatedAt: duesTable.updatedAt,
      memberName: sql<string>`
        case
          when ${duesTable.memberType} = 'scout' then (select ${scoutsTable.firstName} || ' ' || ${scoutsTable.lastName} from ${scoutsTable} where ${scoutsTable.id} = ${duesTable.memberId})
          when ${duesTable.memberType} = 'leader' then (select ${leadersTable.firstName} || ' ' || ${leadersTable.lastName} from ${leadersTable} where ${leadersTable.id} = ${duesTable.memberId})
          else 'Troop'
        end`,
    })
    .from(duesTable)
    .where(eq(duesTable.cycleId, cycleId));

  res.json(await withDuesPaymentState(entries));
});

router.post("/cycles/:cycleId/dues", requireAuth, async (req, res) => {
  const body = z
    .object({
      cycleId: z.string().uuid(),
      memberType: z.enum(["scout", "leader"]),
      memberId: z.string().uuid().nullable(),
      amountCents: z.number().int().min(0).optional(),
      dueDate: z.string().optional(),
      notes: z.string().trim().max(512).optional().or(z.literal("").transform(() => undefined)),
    })
    .safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Invalid dues data" });
    return;
  }

  const cycleId = String(req.params.cycleId);

  const [cycle] = await db
    .select({
      id: duesCyclesTable.id,
      scoutAmountCents: duesCyclesTable.scoutAmountCents,
      leaderAmountCents: duesCyclesTable.leaderAmountCents,
    })
    .from(duesCyclesTable)
    .where(eq(duesCyclesTable.id, cycleId))
    .limit(1);
  if (!cycle) {
    res.status(404).json({ error: "Cycle not found" });
    return;
  }

  // One entry per (cycle, memberType, member).
  if (body.data.memberId) {
    const [dup] = await db
      .select({ id: duesTable.id })
      .from(duesTable)
      .where(
        and(
          eq(duesTable.cycleId, cycleId),
          eq(duesTable.memberType, body.data.memberType),
          eq(duesTable.memberId, body.data.memberId),
        ),
      )
      .limit(1);
    if (dup) {
      res.status(409).json({ error: "This member already has an entry in the cycle" });
      return;
    }
  }

  // Default amount: the member's override if set, else the cycle rate.
  let overrideCents: number | null = null;
  if (body.data.memberId) {
    const rows =
      body.data.memberType === "scout"
        ? await db
            .select({ o: scoutsTable.duesAmountOverrideCents })
            .from(scoutsTable)
            .where(eq(scoutsTable.id, body.data.memberId))
            .limit(1)
        : await db
            .select({ o: leadersTable.duesAmountOverrideCents })
            .from(leadersTable)
            .where(eq(leadersTable.id, body.data.memberId))
            .limit(1);
    overrideCents = rows[0]?.o ?? null;
  }
  const cycleRate = body.data.memberType === "scout" ? cycle.scoutAmountCents : cycle.leaderAmountCents;
  const amountCents = body.data.amountCents ?? overrideCents ?? cycleRate;
  const dueDate = body.data.dueDate ? new Date(body.data.dueDate).toISOString().slice(0, 10) : null;

  const [entry] = await db
    .insert(duesTable)
    .values({
      cycleId,
      memberType: body.data.memberType,
      memberId: body.data.memberId,
      amountCents,
      dueDate,
      notes: body.data.notes,
    })
    .returning();

  await logDuesTransaction(
    entry.id,
    "created",
    (req as Request & { user?: { id: string } }).user?.id,
    amountCents,
    false,
    false,
    undefined,
    undefined,
  );

  res.status(201).json(entry);
});

// ── Bulk actions (MUST come before /dues/:id) ────────────────────────────

router.post("/bulk-toggle", requireAuth, async (req, res) => {
  const body = z
    .object({ ids: z.array(z.string().uuid()) })
    .safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Invalid ids" });
    return;
  }

  const ids = body.data.ids.map((id) => id);
  const beforeRows = await db.select().from(duesTable).where(inArray(duesTable.id, ids));
  const beforeMap = new Map(beforeRows.map((b) => [b.id, b]));

  const updated = await db
    .update(duesTable)
    .set({
      isPaid: sql`NOT ${duesTable.isPaid}`,
      paidAt: sql`case when ${duesTable.isPaid} = false then now() else null end`,
      updatedAt: new Date(),
    })
    .where(inArray(duesTable.id, ids))
    .returning();

  const userId = (req as Request & { user?: { id: string } }).user?.id;
  for (const d of updated) {
    await logDuesTransaction(
      d.id,
      d.isPaid ? "bulk_paid" : "bulk_unpaid",
      userId,
      d.amountCents,
      d.isPaid,
      d.isWaived,
      undefined,
      undefined,
    );

    const before = beforeMap.get(d.id);
    if (before && before.isPaid !== d.isPaid) {
      const { label, bankAccountId } = await getCycleInfo(d.cycleId);
      if (d.isPaid) {
        await reconcileMarkPaid(d, label, bankAccountId, userId);
      } else {
        await reconcileUnmarkPaid(d, label, userId);
      }
    }
  }

  res.json(updated);
});

router.post("/bulk-mark-paid", requireAuth, async (req, res) => {
  const body = z
    .object({ ids: z.array(z.string().uuid()) })
    .safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Invalid ids" });
    return;
  }

  const ids = body.data.ids.map((id) => id);
  const beforeRows = await db.select().from(duesTable).where(inArray(duesTable.id, ids));
  const beforeMap = new Map(beforeRows.map((b) => [b.id, b]));

  const updated = await db
    .update(duesTable)
    .set({
      isPaid: true,
      paidAt: new Date(),
      updatedAt: new Date(),
    })
    .where(inArray(duesTable.id, ids))
    .returning();

  const userId = (req as Request & { user?: { id: string } }).user?.id;

  for (const d of updated) {
    await logDuesTransaction(
      d.id,
      "bulk_marked_paid",
      userId,
      d.amountCents,
      d.isPaid,
      d.isWaived,
      undefined,
      undefined,
    );

    // Only entries that actually flipped unpaid -> paid need ledger money in.
    if (beforeMap.get(d.id)?.isPaid === false && d.isPaid) {
      const { label, bankAccountId } = await getCycleInfo(d.cycleId);
      await reconcileMarkPaid(d, label, bankAccountId, userId);
    }
  }

  res.json(updated);
});

// ── Individual dues actions ──────────────────────────────────────────────

// Record a payment for a specific dues entry.
router.post("/:id/record-payment", requireAuth, async (req, res) => {
  const duesId = String(req.params.id);
  const body = z
    .object({
      amountCents: z.number().int().min(0),
      bankAccountId: z.string().uuid(),
    })
    .safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Invalid payment data" });
    return;
  }

  const [dues] = await db
    .select({
      id: duesTable.id,
      isPaid: duesTable.isPaid,
      paidAt: duesTable.paidAt,
      memberType: duesTable.memberType,
      memberId: duesTable.memberId,
      amountCents: duesTable.amountCents,
      cycleId: duesTable.cycleId,
    })
    .from(duesTable)
    .where(eq(duesTable.id, duesId))
    .limit(1);
  if (!dues) {
    res.status(404).json({ error: "Dues entry not found" });
    return;
  }
  const paidToDate = await paidToDateCents(dues.id);
  const remainingCents = Math.max(0, dues.amountCents - paidToDate);
  if (dues.isPaid || remainingCents <= 0) {
    res.status(400).json({ error: "Dues already fully paid" });
    return;
  }

  const paymentCents = Math.min(body.data.amountCents, remainingCents);
  const isFullyPaid = paidToDate + paymentCents >= dues.amountCents;

  // Create dues_payment transaction (positive = reduces debt).
  const [tx] = await db
    .insert(transactionsTable)
    .values({
      type: "dues_payment",
      scoutId: dues.memberType === "scout" ? dues.memberId : null,
      leaderId: dues.memberType === "leader" ? dues.memberId : null,
      bankAccountId: body.data.bankAccountId,
      amountCents: paymentCents,
      description: `${dues.memberType} dues payment`,
    })
    .returning();

  // Only mark as paid if fully covered.
  const [updated] = await db
    .update(duesTable)
    .set({
      isPaid: isFullyPaid,
      paidAt: isFullyPaid ? new Date() : dues.paidAt,
      updatedAt: new Date(),
    })
    .where(eq(duesTable.id, duesId))
    .returning();

  await logDuesTransaction(
    dues.id,
    isFullyPaid ? "payment_recorded" : "partial_payment",
    (req as Request & { user?: { id: string } }).user?.id,
    paymentCents,
    isFullyPaid,
    false,
    undefined,
    tx?.id ?? undefined,
  );

  res.json(updated);
});

// Apply a deposit to all outstanding dues for a member (oldest first).
router.post("/apply-deposit", requireAuth, async (req, res) => {
  const body = z
    .object({
      memberType: z.enum(["scout", "leader"]),
      memberId: z.string().uuid(),
      amountCents: z.number().int().min(0),
      bankAccountId: z.string().uuid(),
    })
    .safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Invalid deposit data" });
    return;
  }

  const remaining = body.data.amountCents;
  const applied: { duesId: string; amountCents: number; fullyPaid: boolean }[] = [];
  let balance = remaining;

  // Get all unpaid dues for this member, oldest first.
  const unpaid = await db
    .select({
      id: duesTable.id,
      amountCents: duesTable.amountCents,
      isPaid: duesTable.isPaid,
      isWaived: duesTable.isWaived,
      paidAt: duesTable.paidAt,
      memberType: duesTable.memberType,
      memberId: duesTable.memberId,
      cycleId: duesTable.cycleId,
    })
    .from(duesTable)
    .where(
      and(
        eq(duesTable.memberType, body.data.memberType),
        eq(duesTable.memberId, body.data.memberId),
        eq(duesTable.isPaid, false),
        eq(duesTable.isWaived, false),
      ),
    )
    .orderBy(duesTable.createdAt);

  for (const entry of unpaid) {
    if (balance <= 0) break;
    const paidToDate = await paidToDateCents(entry.id);
    const remaining = Math.max(0, entry.amountCents - paidToDate);
    if (remaining <= 0) continue;
    const applyAmount = Math.min(remaining, balance);
    applied.push({
      duesId: entry.id,
      amountCents: applyAmount,
      fullyPaid: paidToDate + applyAmount >= entry.amountCents,
    });
    balance -= applyAmount;
  }

  // Ledger transaction + dues update + audit trail per applied entry.
  for (const a of applied) {
    const entry = unpaid.find((e) => e.id === a.duesId);
    if (!entry) continue;
    const [tx] = await db
      .insert(transactionsTable)
      .values({
        type: "dues_payment",
        scoutId: body.data.memberType === "scout" ? body.data.memberId : null,
        leaderId: body.data.memberType === "leader" ? body.data.memberId : null,
        bankAccountId: body.data.bankAccountId,
        amountCents: a.amountCents,
        description: "Deposit applied to dues",
      })
      .returning();
    await db
      .update(duesTable)
      .set({
        isPaid: a.fullyPaid,
        paidAt: a.fullyPaid ? new Date() : entry.paidAt,
        updatedAt: new Date(),
      })
      .where(eq(duesTable.id, a.duesId));
    await logDuesTransaction(
      entry.id,
      a.fullyPaid ? "payment_recorded" : "partial_payment",
      (req as Request & { user?: { id: string } }).user?.id,
      a.amountCents,
      a.fullyPaid,
      entry.isWaived,
      "Deposit applied",
      tx?.id,
    );
  }

  // Create scout_deposit transaction only for remaining balance after applying to dues.
  if (balance > 0) {
    await db.insert(transactionsTable).values({
      type: "scout_deposit",
      scoutId: body.data.memberType === "scout" ? body.data.memberId : null,
      leaderId: body.data.memberType === "leader" ? body.data.memberId : null,
      bankAccountId: body.data.bankAccountId,
      amountCents: balance,
      description: "Deposit",
    });
  }

  res.json({
    applied: applied.map((a) => ({ duesId: a.duesId, amountCents: a.amountCents })),
    remaining: balance,
    totalApplied: body.data.amountCents - balance,
  });
});

router.patch("/:id/waive", requireAuth, async (req, res) => {
  const body = z
    .object({
      waived: z.boolean(),
      note: z.string().trim().max(512).optional().or(z.literal("").transform(() => undefined)),
    })
    .safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Invalid waive request" });
    return;
  }

  // Idempotency guard: only act on an actual waiver flip so repeated calls
  // can't stack duplicate ledger reversals.
  const [existing] = await db
    .select()
    .from(duesTable)
    .where(eq(duesTable.id, String(req.params.id)))
    .limit(1);
  if (!existing) {
    res.status(404).json({ error: "Dues entry not found" });
    return;
  }
  if (existing.isWaived === body.data.waived) {
    res.json(existing);
    return;
  }

  const [dues] = await db
    .update(duesTable)
    .set({ isWaived: body.data.waived, updatedAt: new Date() })
    .where(eq(duesTable.id, String(req.params.id)))
    .returning();
  if (!dues) {
    res.status(404).json({ error: "Dues entry not found" });
    return;
  }

  // Keep the member ledger in sync with the waiver (see applyWaiverLedgerFlip).
  const [cycle] = await db
    .select({ label: duesCyclesTable.label })
    .from(duesCyclesTable)
    .where(eq(duesCyclesTable.id, dues.cycleId))
    .limit(1);
  await applyWaiverLedgerFlip(dues, cycle?.label ?? "Dues", dues.isWaived);

  await logDuesTransaction(
    dues.id,
    body.data.waived ? "waived" : "unwaived",
    (req as Request & { user?: { id: string } }).user?.id,
    dues.amountCents,
    dues.isPaid,
    dues.isWaived,
    body.data.note,
    undefined,
  );

  res.json(dues);
});

router.patch("/:id/toggle", requireAuth, async (req, res) => {
  const [before] = await db
    .select()
    .from(duesTable)
    .where(eq(duesTable.id, String(req.params.id)))
    .limit(1);

  const [dues] = await db
    .update(duesTable)
    .set({
      isPaid: sql`NOT ${duesTable.isPaid}`,
      paidAt: sql`case when ${duesTable.isPaid} = false then now() else null end`,
      updatedAt: new Date(),
    })
    .where(eq(duesTable.id, String(req.params.id)))
    .returning();
  if (!dues) {
    res.status(404).json({ error: "Dues entry not found" });
    return;
  }

  const userId = (req as Request & { user?: { id: string } }).user?.id;
  const action = dues.isPaid ? "marked_paid" : "marked_unpaid";
  await logDuesTransaction(
    dues.id,
    action,
    userId,
    dues.amountCents,
    dues.isPaid,
    dues.isWaived,
    undefined,
    undefined,
  );

  // Keep the member ledger in sync with the paid flag (and fix the audit
  // trail: a mark-paid must record the remaining balance as a payment).
  if (before && before.isPaid !== dues.isPaid) {
    const { label, bankAccountId } = await getCycleInfo(dues.cycleId);
    if (dues.isPaid) {
      await reconcileMarkPaid(dues, label, bankAccountId, userId);
    } else {
      await reconcileUnmarkPaid(dues, label, userId);
    }
  }

  res.json(dues);
});

router.patch("/:id", requireAuth, async (req, res) => {
  const body = z
    .object({
      amountCents: z.number().int().min(0).optional(),
      isPaid: z.boolean().optional(),
      isWaived: z.boolean().optional(),
      dueDate: z.string().optional(),
      notes: z.string().trim().max(512).optional().or(z.literal("").transform(() => undefined)),
    })
    .safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Invalid dues data" });
    return;
  }

  // Pre-fetch so we can detect an actual waiver flip (the generic edit route
  // may also toggle isWaived) and keep the member ledger in sync.
  const [before] = await db
    .select()
    .from(duesTable)
    .where(eq(duesTable.id, String(req.params.id)))
    .limit(1);

  const [dues] = await db
    .update(duesTable)
    .set({
      amountCents: body.data.amountCents,
      isPaid: body.data.isPaid,
      isWaived: body.data.isWaived,
      dueDate: body.data.dueDate ? new Date(body.data.dueDate).toISOString().slice(0, 10) : null,
      notes: body.data.notes,
      updatedAt: new Date(),
    })
    .where(eq(duesTable.id, String(req.params.id)))
    .returning();
  if (!dues) {
    res.status(404).json({ error: "Dues entry not found" });
    return;
  }

  // Keep the member ledger in sync with every state this route can change,
  // in dependency order: amount delta first (uses pre-mutation payments),
  // then paid transitions (which re-read the audit trail), waiver last.
  if (before) {
    const { label, bankAccountId } = await getCycleInfo(dues.cycleId);

    // Amount delta first, computed against unwaived targets; if this same
    // request also flips the waiver, applyWaiverLedgerFlip then reverses the
    // (already correct) remaining balance down to zero. Entries waived on BOTH
    // sides sit at net 0 and need nothing.
    if (before.amountCents !== dues.amountCents && !before.isWaived) {
      await reconcileAmountChange(
        { amountCents: before.amountCents },
        { id: dues.id, memberType: dues.memberType, memberId: dues.memberId, amountCents: dues.amountCents },
        label,
      );
    }

    if (!before.isPaid && dues.isPaid) {
      await reconcileMarkPaid(dues, label, bankAccountId, (req as Request & { user?: { id: string } }).user?.id);
    } else if (before.isPaid && !dues.isPaid) {
      await reconcileUnmarkPaid(dues, label, (req as Request & { user?: { id: string } }).user?.id);
    }

    if (before.isWaived !== dues.isWaived) {
      await applyWaiverLedgerFlip(dues, label, dues.isWaived);
    }
  }

  res.json(dues);
});

router.delete("/:id", requireAuth, async (req, res) => {
  const [dues] = await db
    .select()
    .from(duesTable)
    .where(eq(duesTable.id, String(req.params.id)))
    .limit(1);
  if (!dues) {
    res.status(404).json({ error: "Dues entry not found" });
    return;
  }
  // Reverse any outstanding ledger debt BEFORE deleting — the audit trail
  // cascades away with the row, so reconciliation must happen first.
  const { label } = await getCycleInfo(dues.cycleId);
  await reconcileDelete(dues, label);
  await db.delete(duesTable).where(eq(duesTable.id, dues.id));
  res.json({ ok: true });
});

// ── Add members to a cycle (retroactive) ─────────────────────────────────

router.post("/cycles/:cycleId/add-members", requireAuth, async (req, res) => {
  const cycleId = String(req.params.cycleId);

  const body = z
    .object({
      members: z.array(
        z.object({
          memberType: z.enum(["scout", "leader"]),
          memberId: z.string().uuid(),
        }),
      ),
    })
    .safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Invalid members data" });
    return;
  }

  // Fetch cycle to get rates.
  const [cycle] = await db
    .select({
      scoutAmountCents: duesCyclesTable.scoutAmountCents,
      leaderAmountCents: duesCyclesTable.leaderAmountCents,
      label: duesCyclesTable.label,
    })
    .from(duesCyclesTable)
    .where(eq(duesCyclesTable.id, cycleId))
    .limit(1);
  if (!cycle) {
    res.status(404).json({ error: "Cycle not found" });
    return;
  }

  // Insert only members not already in the cycle.
  const existing = await db
    .select({ memberId: duesTable.memberId, memberType: duesTable.memberType })
    .from(duesTable)
    .where(eq(duesTable.cycleId, cycleId));

  const existingSet = new Set(existing.map((e) => `${e.memberType}:${e.memberId}`));

  const toInsert = body.data.members.filter(
    (m) => !existingSet.has(`${m.memberType}:${m.memberId}`),
  );

  if (toInsert.length === 0) {
    res.json({ added: 0, message: "All members already in cycle" });
    return;
  }

  // Per-member default rate: override if set, else the cycle rate (same rule as generate).
  const scoutIds = [...new Set(toInsert.filter((m) => m.memberType === "scout").map((m) => m.memberId))];
  const leaderIds = [...new Set(toInsert.filter((m) => m.memberType === "leader").map((m) => m.memberId))];
  const [scoutRows, leaderRows] = await Promise.all([
    scoutIds.length
      ? db
          .select({ id: scoutsTable.id, o: scoutsTable.duesAmountOverrideCents })
          .from(scoutsTable)
          .where(inArray(scoutsTable.id, scoutIds))
      : Promise.resolve([] as Array<{ id: string; o: number | null }>),
    leaderIds.length
      ? db
          .select({ id: leadersTable.id, o: leadersTable.duesAmountOverrideCents })
          .from(leadersTable)
          .where(inArray(leadersTable.id, leaderIds))
      : Promise.resolve([] as Array<{ id: string; o: number | null }>),
  ]);
  const overrideMap = new Map<string, number | null>();
  for (const r of scoutRows) overrideMap.set(r.id, r.o);
  for (const r of leaderRows) overrideMap.set(r.id, r.o);

  const entries = toInsert.map((m) => ({
    cycleId,
    memberType: m.memberType,
    memberId: m.memberId,
    amountCents:
      overrideMap.get(m.memberId) ??
      (m.memberType === "scout" ? cycle.scoutAmountCents : cycle.leaderAmountCents),
  }));

  const inserted = await db.insert(duesTable).values(entries).returning();

  // Create dues_assessed ledger transactions for each added member.
  for (const d of inserted) {
    await db.insert(transactionsTable).values({
      type: "dues_assessed" as const,
      scoutId: d.memberType === "scout" ? d.memberId : null,
      leaderId: d.memberType === "leader" ? d.memberId : null,
      amountCents: -d.amountCents,
      description: `${cycle.label} Dues`,
    });
    await logDuesTransaction(
      d.id,
      "added_to_cycle",
      (req as Request & { user?: { id: string } }).user?.id,
      d.amountCents,
      false,
      false,
      "Added to cycle retroactively",
      undefined,
    );
  }

  res.status(201).json({ added: inserted.length });
});

// ── Auto-generate dues entries for a cycle ───────────────────────────────

router.post("/cycles/:cycleId/generate", requireAuth, async (req, res) => {
  const cycleId = String(req.params.cycleId);

  // Verify cycle exists.
  const [cycle] = await db
    .select({
      scoutAmountCents: duesCyclesTable.scoutAmountCents,
      leaderAmountCents: duesCyclesTable.leaderAmountCents,
      label: duesCyclesTable.label,
    })
    .from(duesCyclesTable)
    .where(eq(duesCyclesTable.id, cycleId))
    .limit(1);
  if (!cycle) {
    res.status(404).json({ error: "Cycle not found" });
    return;
  }

  // Guard: refuse to regenerate a cycle whose entries have real payments.
  // Deleting would cascade-delete the payment audit trail and orphan the
  // dues_payment ledger rows (double-counting on re-generate).
  const [paymentRow] = await db
    .select({ n: count() })
    .from(duesTransactionsTable)
    .innerJoin(duesTable, eq(duesTransactionsTable.duesId, duesTable.id))
    .where(
      and(
        eq(duesTable.cycleId, cycleId),
        inArray(duesTransactionsTable.action, DUES_PAYMENT_ACTIONS),
      ),
    );
  if (paymentRow && paymentRow.n > 0) {
    res.status(409).json({
      error: "This cycle has recorded dues payments. Remove them before regenerating.",
    });
    return;
  }

  // Remove existing entries for this cycle.
  await db.delete(duesTable).where(eq(duesTable.cycleId, cycleId));

  // Collect active scouts.
  const scouts = await db
    .select({
      id: scoutsTable.id,
      duesAmountOverrideCents: scoutsTable.duesAmountOverrideCents,
    })
    .from(scoutsTable)
    .where(eq(scoutsTable.isActive, true));

  // Collect active leaders.
  const leaders = await db
    .select({
      id: leadersTable.id,
      duesAmountOverrideCents: leadersTable.duesAmountOverrideCents,
    })
    .from(leadersTable)
    .where(eq(leadersTable.isActive, true));

  const entries = [
    ...scouts.map((s) => ({
      cycleId,
      memberType: "scout" as const,
      memberId: s.id,
      amountCents: s.duesAmountOverrideCents ?? cycle.scoutAmountCents,
    })),
    ...leaders.map((l) => ({
      cycleId,
      memberType: "leader" as const,
      memberId: l.id,
      amountCents: l.duesAmountOverrideCents ?? cycle.leaderAmountCents,
    })),
  ];

  const inserted = await db.insert(duesTable).values(entries).returning();

  // Create dues_assessed transactions for each member.
  for (const d of inserted) {
    await db.insert(transactionsTable).values({
      type: "dues_assessed" as const,
      scoutId: d.memberType === "scout" ? d.memberId : null,
      leaderId: d.memberType === "leader" ? d.memberId : null,
      amountCents: -d.amountCents,
      description: `${cycle.label} Dues`,
    });
    await logDuesTransaction(
      d.id,
      "generated",
      undefined,
      d.amountCents,
      false,
      false,
      "Auto-generated for cycle",
      undefined,
    );
  }

  res.status(201).json(inserted);
});

// ── Dues payment history / audit trail ───────────────────────────────────

router.get("/:duesId/history", requireAuth, async (req, res) => {
  const history = await db
    .select({
      id: duesTransactionsTable.id,
      action: duesTransactionsTable.action,
      userId: duesTransactionsTable.userId,
      amountCents: duesTransactionsTable.amountCents,
      isPaid: duesTransactionsTable.isPaid,
      isWaived: duesTransactionsTable.isWaived,
      note: duesTransactionsTable.note,
      transactionId: duesTransactionsTable.transactionId,
      createdAt: duesTransactionsTable.createdAt,
    })
    .from(duesTransactionsTable)
    .where(eq(duesTransactionsTable.duesId, String(req.params.duesId)))
    .orderBy(duesTransactionsTable.createdAt);
  res.json(history);
});

router.get("/:duesId/transactions", requireAuth, async (req, res) => {
  const transactions = await db
    .select({
      id: duesTransactionsTable.id,
      action: duesTransactionsTable.action,
      userId: duesTransactionsTable.userId,
      amountCents: duesTransactionsTable.amountCents,
      isPaid: duesTransactionsTable.isPaid,
      isWaived: duesTransactionsTable.isWaived,
      note: duesTransactionsTable.note,
      transactionId: duesTransactionsTable.transactionId,
      createdAt: duesTransactionsTable.createdAt,
    })
    .from(duesTransactionsTable)
    .where(eq(duesTransactionsTable.duesId, String(req.params.duesId)))
    .orderBy(duesTransactionsTable.createdAt);
  res.json(transactions);
});

// ── Dues breakdown per member for a cycle ────────────────────────────────

router.get("/cycles/:cycleId/breakdown", requireAuth, async (req, res) => {
  const cycleId = String(req.params.cycleId);

  const [cycle] = await db
    .select({ label: duesCyclesTable.label })
    .from(duesCyclesTable)
    .where(eq(duesCyclesTable.id, cycleId))
    .limit(1);

  if (!cycle) {
    res.status(404).json({ error: "Cycle not found" });
    return;
  }

  // Fetch base dues entries.
  const entries = await db
    .select({
      id: duesTable.id,
      memberType: duesTable.memberType,
      memberId: duesTable.memberId,
      amountCents: duesTable.amountCents,
      isPaid: duesTable.isPaid,
      isWaived: duesTable.isWaived,
      paidAt: duesTable.paidAt,
      dueDate: duesTable.dueDate,
    })
    .from(duesTable)
    .where(eq(duesTable.cycleId, cycleId))
    .orderBy(duesTable.memberType, duesTable.memberId);

  // Batch member names (avoids per-entry queries).
  const scoutIds = [
    ...new Set(entries.filter((e) => e.memberType === "scout" && e.memberId).map((e) => e.memberId as string)),
  ];
  const leaderIds = [
    ...new Set(entries.filter((e) => e.memberType === "leader" && e.memberId).map((e) => e.memberId as string)),
  ];
  const [scoutNames, leaderNames] = await Promise.all([
    scoutIds.length
      ? db
          .select({ id: scoutsTable.id, name: sql<string>`first_name || ' ' || last_name` })
          .from(scoutsTable)
          .where(inArray(scoutsTable.id, scoutIds))
      : Promise.resolve([] as Array<{ id: string; name: string }>),
    leaderIds.length
      ? db
          .select({ id: leadersTable.id, name: sql<string>`first_name || ' ' || last_name` })
          .from(leadersTable)
          .where(inArray(leadersTable.id, leaderIds))
      : Promise.resolve([] as Array<{ id: string; name: string }>),
  ]);
  const scoutNameMap = new Map(scoutNames.map((s) => [s.id, s.name]));
  const leaderNameMap = new Map(leaderNames.map((l) => [l.id, l.name]));

  // Paid-to-date, remaining, effective isPaid, and status from the audit trail.
  const results = (await withDuesPaymentState(entries)).map((entry) => {
    const memberName = entry.memberId
      ? entry.memberType === "scout"
        ? scoutNameMap.get(entry.memberId) || "—"
        : leaderNameMap.get(entry.memberId) || "—"
      : "—";
    return {
      id: entry.id,
      memberType: entry.memberType,
      memberId: entry.memberId,
      amountCents: entry.amountCents,
      isPaid: entry.isPaid,
      isWaived: entry.isWaived,
      paidAt: entry.paidAt,
      dueDate: entry.dueDate,
      status: entry.status,
      amountPaidCents: entry.amountPaidCents,
      remainingCents: entry.remainingCents,
      memberName,
    };
  });

  res.json(results);
});

// ── Dues summary report ──────────────────────────────────────────────────

router.get("/reports/summary", requireAuth, async (req, res) => {
  const cycleId = req.query.cycleId as string | undefined;
  const conditions = cycleId && cycleId !== "" ? and(eq(duesTable.cycleId, cycleId)) : undefined;

  // Paid counts the actual amount received (partial payments included),
  // capped at the assessed amount. Waived entries count as fully waived and
  // contribute nothing to paid/outstanding.
  const paidSub = sql<number>`(select sum(dt.amount_cents) from dues_transactions dt where dt.dues_id = ${duesTable.id} and dt.action in ('payment','payment_recorded','partial_payment'))`;
  const summary = await db
    .select({
      totalAmountCents: sql<number>`COALESCE(SUM(${duesTable.amountCents}), 0)`,
      paidAmountCents: sql<number>`COALESCE(SUM(CASE WHEN ${duesTable.isWaived} THEN 0 WHEN ${duesTable.isPaid} THEN ${duesTable.amountCents} ELSE LEAST(${duesTable.amountCents}, coalesce(${paidSub}, 0)) END), 0)`,
      waivedAmountCents: sql<number>`COALESCE(SUM(CASE WHEN ${duesTable.isWaived} THEN ${duesTable.amountCents} ELSE 0 END), 0)`,
      scoutTotalCents: sql<number>`COALESCE(SUM(CASE WHEN ${duesTable.memberType} = 'scout' THEN ${duesTable.amountCents} ELSE 0 END), 0)`,
      scoutPaidCents: sql<number>`COALESCE(SUM(CASE WHEN ${duesTable.memberType} = 'scout' THEN CASE WHEN ${duesTable.isWaived} THEN 0 WHEN ${duesTable.isPaid} THEN ${duesTable.amountCents} ELSE LEAST(${duesTable.amountCents}, coalesce(${paidSub}, 0)) END ELSE 0 END), 0)`,
      leaderTotalCents: sql<number>`COALESCE(SUM(CASE WHEN ${duesTable.memberType} = 'leader' THEN ${duesTable.amountCents} ELSE 0 END), 0)`,
      leaderPaidCents: sql<number>`COALESCE(SUM(CASE WHEN ${duesTable.memberType} = 'leader' THEN CASE WHEN ${duesTable.isWaived} THEN 0 WHEN ${duesTable.isPaid} THEN ${duesTable.amountCents} ELSE LEAST(${duesTable.amountCents}, coalesce(${paidSub}, 0)) END ELSE 0 END), 0)`,
      memberCount: sql<number>`COUNT(*)`,
      paidCount: sql<number>`COUNT(CASE WHEN ${duesTable.isPaid} OR (${duesTable.isWaived} = false AND ${duesTable.amountCents} > 0 AND coalesce(${paidSub}, 0) >= ${duesTable.amountCents}) THEN 1 END)`,
    })
    .from(duesTable)
    .where(conditions)
    .limit(1);

  const row = summary[0] || {};
  res.json({
    summary: {
      totalAmountCents: Number(row.totalAmountCents ?? 0),
      paidAmountCents: Number(row.paidAmountCents ?? 0),
      waivedAmountCents: Number(row.waivedAmountCents ?? 0),
      scoutTotalCents: Number(row.scoutTotalCents ?? 0),
      scoutPaidCents: Number(row.scoutPaidCents ?? 0),
      leaderTotalCents: Number(row.leaderTotalCents ?? 0),
      leaderPaidCents: Number(row.leaderPaidCents ?? 0),
      memberCount: Number(row.memberCount ?? 0),
      paidCount: Number(row.paidCount ?? 0),
    },
    breakdowns: [],
    totalRows: Number(row.memberCount ?? 0),
  });
});

export default router;
