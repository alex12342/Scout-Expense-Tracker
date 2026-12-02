import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { count } from "drizzle-orm";
import { db, usersTable } from "@scout-expense-tracker/db";
import { hashPassword, validatePasswordStrength } from "../lib/password";
import { signToken } from "../lib/jwt";
import { logger } from "../lib/logger";
import { InvalidBackupError, restoreBackupZip } from "./backup";

const router = Router();

// Same cap as the authed backup import: small files, held in memory.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

/**
 * First-run setup endpoints (see `specs/18-welcome-wizard.md`).
 *
 * `setupRequired` ⇔ the users table is empty — which also means nobody can
 * log in, so a public endpoint here is the only way forward. Every
 * state-changing route 409s once any user exists.
 */
async function setupRequired(): Promise<boolean> {
  const [row] = await db.select({ n: count() }).from(usersTable);
  return (row?.n ?? 0) === 0;
}

/** GET /status — is first-run setup still required? Public. */
router.get("/status", async (_req, res) => {
  res.json({ setupRequired: await setupRequired() });
});

/**
 * POST /admin — create the first admin account.
 * Public ONLY while the users table is empty (409 after).
 */
const setupAdminSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, "Use letters, numbers, dot, dash, underscore"),
  password: z.string().min(1).max(128),
  displayName: z.string().trim().min(1).max(128).optional(),
});

router.post("/admin", async (req, res) => {
  const parsed = setupAdminSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid setup payload", issues: parsed.error.flatten() });
    return;
  }

  const strength = validatePasswordStrength(parsed.data.password);
  if (!strength.valid) {
    res.status(400).json({ error: strength.message });
    return;
  }

  if (!(await setupRequired())) {
    res.status(409).json({ error: "Setup is complete — an account already exists" });
    return;
  }

  // Race-safe: username is unique, and setupRequired() re-checked just above;
  // a concurrent second caller hits the unique constraint → 409.
  try {
    const [user] = await db
      .insert(usersTable)
      .values({
        username: parsed.data.username,
        passwordHash: await hashPassword(parsed.data.password),
        displayName: parsed.data.displayName ?? "Troop Admin",
        role: "admin",
        isActive: true,
      })
      .returning();

    const token = signToken({
      sub: user.id,
      username: user.username,
      role: user.role,
    });

    logger.info({ username: user.username }, "First admin created via setup");

    const { passwordHash, ...safeUser } = user;
    res.status(201).json({
      token,
      user: safeUser,
    });
  } catch (err) {
    if ((err as { code?: string }).code === "23505") {
      res.status(409).json({ error: "Setup is complete — an account already exists" });
      return;
    }
    throw err;
  }
});

/**
 * POST /restore — restore a backup zip BEFORE any account exists.
 * Public ONLY while the users table is empty (409 after). Runs the same
 * restore core as `POST /api/backup/import` (see `13-backup-restore.md`).
 */
router.post("/restore", upload.single("file"), async (req, res) => {
  if (!req.file) {
    res.status(400).json({ error: "No backup file provided" });
    return;
  }

  if (!(await setupRequired())) {
    res.status(409).json({ error: "Setup is complete — an account already exists" });
    return;
  }

  try {
    const restored = await restoreBackupZip(req.file.buffer);
    logger.info("First-run restore from backup completed");
    res.json({ ok: true, restored });
  } catch (err) {
    if (err instanceof InvalidBackupError) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    res.status(500).json({ error: `Restore failed: ${(err as Error).message}` });
  }
});

export default router;
