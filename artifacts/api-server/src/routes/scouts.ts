import { Router } from "express";
import { z } from "zod";
import {
  db,
  scoutsTable,
  leadersTable,
  transactionsTable,
  eventParticipantsTable,
  duesTable,
} from "@scout-expense-tracker/db";
import { eq, count, sql, and } from "drizzle-orm";
import { requireAuth } from "../middlewares/auth";
import { getScoutBalance, listLedger } from "../lib/queries";

const router = Router();

const scoutSchema = z.object({
  firstName: z.string().trim().min(1, "First name is required").max(128),
  lastName: z.string().trim().max(128).optional().or(z.literal("").transform(() => undefined)),
  bsaNumber: z
    .string()
    .trim()
    .regex(/^\d{4,9}$/, "BSA number is 4-9 digits")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  rank: z.string().trim().max(64).optional().or(z.literal("").transform(() => undefined)),
  age: z.number().int().min(0).max(120).optional().or(z.literal(0).transform(() => undefined)),
  // Per-scout default dues rate (cents). null/omitted = cycle rate.
  duesAmountOverrideCents: z.number().int().min(0).nullable().optional(),
  isActive: z.boolean().default(true),
});

const updateScoutSchema = scoutSchema.partial();

/** Derive the legacy combined `name` from first + last (kept in the DB for compat). */
function combinedName(firstName?: string, lastName?: string): string | undefined {
  if (firstName === undefined) return undefined;
  return `${firstName} ${lastName ?? ""}`.replace(/\s+/g, " ").trim();
}

// GET / — all scouts with computed balances.
router.get("/", requireAuth, async (_req, res) => {
  const scouts = await db.select().from(scoutsTable).orderBy(scoutsTable.name);
  const balances = await Promise.all(scouts.map((s) => getScoutBalance(s.id)));
  res.json(scouts.map((s, i) => ({ ...s, balanceCents: balances[i] })));
});

// POST / — create scout.
router.post("/", requireAuth, async (req, res) => {
  const parsed = scoutSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid scout", issues: parsed.error.flatten() });
    return;
  }

  if (parsed.data.bsaNumber) {
    const [dup] = await db
      .select({ id: scoutsTable.id })
      .from(scoutsTable)
      .where(eq(scoutsTable.bsaNumber, parsed.data.bsaNumber))
      .limit(1);
    if (dup) {
      res.status(409).json({ error: "A scout with that BSA number already exists" });
      return;
    }
  }

  const [scout] = await db
    .insert(scoutsTable)
    .values({ ...parsed.data, name: combinedName(parsed.data.firstName, parsed.data.lastName) ?? "" })
    .returning();
  res.status(201).json(scout);
});

// GET /:id — scout detail + balance + dues breakdown.
router.get("/:id", requireAuth, async (req, res) => {
  const [scout] = await db
    .select()
    .from(scoutsTable)
    .where(eq(scoutsTable.id, String(req.params.id)))
    .limit(1);
  if (!scout) {
    res.status(404).json({ error: "Scout not found" });
    return;
  }
  const balanceCents = await getScoutBalance(scout.id);

  // Dues breakdown — dues table is the source of truth for what's owed.
  const [assessedRow] = await db
    .select({
      total: sql<number>`coalesce(sum(${duesTable.amountCents}), 0)`,
    })
    .from(duesTable)
    .where(eq(duesTable.memberId, scout.id));

  const [paidRow] = await db
    .select({
      total: sql<number>`coalesce(sum(amount_cents), 0)`,
    })
    .from(transactionsTable)
    .where(
      and(
        eq(transactionsTable.type, "dues_payment"),
        eq(transactionsTable.scoutId, scout.id),
      ),
    );

  const assessedCents = Number(assessedRow?.total ?? 0);
  const paidCents = Number(paidRow?.total ?? 0);
  const remainingCents = Math.max(0, assessedCents - paidCents);
  res.json({
    ...scout,
    balanceCents,
    duesBreakdown: {
      assessedCents,
      paidCents,
      remainingCents,
    },
  });
});

// GET /:id/ledger — chronological ledger for the scout.
router.get("/:id/ledger", requireAuth, async (req, res) => {
  const [scout] = await db
    .select({ id: scoutsTable.id })
    .from(scoutsTable)
    .where(eq(scoutsTable.id, String(req.params.id)))
    .limit(1);
  if (!scout) {
    res.status(404).json({ error: "Scout not found" });
    return;
  }
  const balanceCents = await getScoutBalance(scout.id);
  const entries = await listLedger({ scoutId: scout.id, order: 'desc' });
  res.json({ balanceCents, entries });
});

// PATCH /:id — update scout.
router.patch("/:id", requireAuth, async (req, res) => {
  const parsed = updateScoutSchema.partial().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid scout", issues: parsed.error.flatten() });
    return;
  }

  if (parsed.data.bsaNumber) {
    const [dup] = await db
      .select({ id: scoutsTable.id })
      .from(scoutsTable)
      .where(eq(scoutsTable.bsaNumber, parsed.data.bsaNumber))
      .limit(1);
    if (dup && dup.id !== String(req.params.id)) {
      res.status(409).json({ error: "BSA number already used by another scout" });
      return;
    }
  }

  const updates: Record<string, unknown> = { ...parsed.data, updatedAt: new Date() };
  if (parsed.data.firstName !== undefined || parsed.data.lastName !== undefined) {
    updates.name = combinedName(parsed.data.firstName, parsed.data.lastName) ?? "";
  }
  const [scout] = await db
    .update(scoutsTable)
    .set(updates)
    .where(eq(scoutsTable.id, String(req.params.id)))
    .returning();
  if (!scout) {
    res.status(404).json({ error: "Scout not found" });
    return;
  }
  res.json(scout);
});

// DELETE /:id — hard delete. Blocked while financial history exists;
// leaders should deactivate the scout instead.
router.delete("/:id", requireAuth, async (req, res) => {
  const [scout] = await db
    .select({ id: scoutsTable.id })
    .from(scoutsTable)
    .where(eq(scoutsTable.id, String(req.params.id)))
    .limit(1);
  if (!scout) {
    res.status(404).json({ error: "Scout not found" });
    return;
  }

  const [{ n: txCount }] = await db
    .select({ n: count() })
    .from(transactionsTable)
    .where(eq(transactionsTable.scoutId, scout.id));
  const [{ n: partCount }] = await db
    .select({ n: count() })
    .from(eventParticipantsTable)
    .where(eq(eventParticipantsTable.scoutId, scout.id));

  if (txCount > 0 || partCount > 0) {
    res.status(409).json({
      error:
        "This scout has financial history. Deactivate the scout instead of deleting.",
    });
    return;
  }

  await db.delete(scoutsTable).where(eq(scoutsTable.id, scout.id));
  res.json({ ok: true });
});

// ── POST /:id/convert-to-leader ─────────────────────────────────────────────

const convertSchema = z.object({
  position: z.enum(["assistant_leader", "tight_leader", "den_chief", "committee_chair", "treasurer", "secretary", "other"]).optional(),
});

router.post("/:id/convert-to-leader", requireAuth, async (req, res) => {
  const parsed = convertSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid input", issues: parsed.error.flatten() });
    return;
  }

  const scoutId = String(req.params.id);
  const position = parsed.data.position;

  const [scout] = await db
    .select()
    .from(scoutsTable)
    .where(eq(scoutsTable.id, scoutId))
    .limit(1);

  if (!scout) {
    res.status(404).json({ error: "Scout not found" });
    return;
  }

  if (!scout.isActive) {
    res.status(400).json({ error: "Cannot convert an inactive scout" });
    return;
  }

  const leader = await db.transaction(async (tx) => {
    const [newLeader] = await tx
      .insert(leadersTable)
      .values({
        firstName: scout.firstName,
        lastName: scout.lastName,
        name: `${scout.firstName} ${scout.lastName}`,
        position: position ?? null,
        isActive: true,
      })
      .returning();

    await tx
      .update(transactionsTable)
      .set({ scoutId: null, leaderId: newLeader.id })
      .where(and(
        eq(transactionsTable.scoutId, scoutId),
        sql`${transactionsTable.leaderId} IS NULL`,
      ));

    await tx
      .update(eventParticipantsTable)
      .set({ scoutId: null, leaderId: newLeader.id })
      .where(eq(eventParticipantsTable.scoutId, scoutId));

    await tx
      .update(scoutsTable)
      .set({ isActive: false })
      .where(eq(scoutsTable.id, scoutId));

    return newLeader;
  });

  res.status(201).json(leader);
});

export default router;
