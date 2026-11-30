import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import prisma from '../lib/prisma';
import { authenticate, AuthRequest } from '../middleware/auth';

const router = Router();

// Normalizes and maps touchpoints, alternate spellings, and branch codes to the corresponding Branch record
function findBranchMatch(
  input: string | null | undefined,
  branches: Array<{ id: string; name: string; branchCode: string | null }>
) {
  if (!input) return null;
  const s = input.trim().toLowerCase();

  // 1. Direct touchpoint and spelling mappings to standardized branch target
  let target = s;

  if (
    s.includes('thrissur') ||
    s.includes('trichur') ||
    s.includes('nadathara') ||
    s.includes('kunnamkulam') ||
    s.includes('ti01a')
  ) {
    target = 'trichur';
  } else if (
    s.includes('kalamasser') ||
    s.includes('kalamaser') ||
    s.includes('co01b')
  ) {
    target = 'kalamassery';
  } else if (
    s.includes('nettoor') ||
    s.includes('co01a') ||
    s.includes('ernakulam') ||
    s.includes('cochin') ||
    s.includes('kochi')
  ) {
    target = 'nettoor';
  } else if (
    s.includes('enchakkal') ||
    s.includes('enjakkal') ||
    s.includes('tr01c')
  ) {
    target = 'enchakkal';
  } else if (
    s.includes('kazhakoottam') ||
    s.includes('kazhakkottam') ||
    s.includes('trivandrum') ||
    s.includes('tr01a') ||
    s.includes('royal')
  ) {
    target = 'kazhakoottam';
  } else if (
    s.includes('kottayam') ||
    s.includes('pala') ||
    s.includes('kt01a') ||
    s.includes('kt01b')
  ) {
    target = 'kottayam';
  } else if (s.includes('kollam') || s.includes('kl01a')) {
    target = 'kollam';
  } else if (s.includes('irinjalakuda') || s.includes('ir01a')) {
    target = 'irinjalakuda';
  } else if (s.includes('muvattupuzha') || s.includes('mv01a')) {
    target = 'muvattupuzha';
  } else if (s.includes('pathanamthitta') || s.includes('ph01a')) {
    target = 'pathanamthitta';
  } else if (s.includes('thiruvalla') || s.includes('tl01a')) {
    target = 'thiruvalla';
  } else if (s.includes('kayamkulam') || s.includes('ky01a')) {
    target = 'kayamkulam';
  }

  // 2. Try matching target directly against branch name or code
  let matched = branches.find((b) => {
    const bName = b.name.toLowerCase();
    const bCode = (b.branchCode || '').toLowerCase();
    return (
      bName.includes(target) ||
      target.includes(bName) ||
      (bCode && target.includes(bCode))
    );
  });

  // 3. Fallback: If Enchakkal has no standalone Branch record, map to Kazhakoottam / Trivandrum
  if (!matched && (target === 'enchakkal' || s.includes('enchakkal') || s.includes('enjakkal'))) {
    matched = branches.find(
      (b) =>
        b.name.toLowerCase().includes('kazhakoottam') ||
        (b.branchCode || '').toLowerCase() === 'tr01a'
    );
  }

  // 4. Fallback: Fuzzy normalization for 'ss' and 'rr'
  if (!matched) {
    const normInput = s.replace(/ss/g, 's').replace(/rr/g, 'r');
    matched = branches.find((b) => {
      const bName = b.name.toLowerCase();
      const bCode = (b.branchCode || '').toLowerCase();
      const normBName = bName.replace(/ss/g, 's').replace(/rr/g, 'r');
      return (
        bName.includes(s) ||
        s.includes(bName) ||
        normBName.includes(normInput) ||
        normInput.includes(normBName) ||
        (bCode && s.includes(bCode))
      );
    });
  }

  return matched || null;
}

let tableChecked = false;
async function ensureTable() {
  if (tableChecked) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "sales_referrals" (
        id TEXT PRIMARY KEY,
        customer_name TEXT NOT NULL,
        customer_phone TEXT NOT NULL,
        interested_model TEXT,
        referring_employee_id TEXT,
        referring_employee_name TEXT,
        referring_employee_phone TEXT,
        referring_employee_dept TEXT,
        referring_employee_branch TEXT,
        branch_id TEXT,
        branch_name TEXT,
        sales_manager_id TEXT,
        sales_manager_name TEXT,
        status TEXT NOT NULL DEFAULT 'PENDING',
        notes TEXT,
        submitted_at TIMESTAMPTZ DEFAULT NOW(),
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Retroactive backfill for unassigned referrals
    await backfillUnassignedReferrals();

    tableChecked = true;
  } catch (err) {
    console.error('[Webhooks] Failed to ensure sales_referrals table:', err);
    throw err;
  }
}

// Safely updates any existing referrals that have branch_id IS NULL
async function backfillUnassignedReferrals() {
  try {
    const unassigned: any[] = await prisma.$queryRawUnsafe(
      `SELECT id, referring_employee_branch FROM "sales_referrals" WHERE branch_id IS NULL`
    );
    if (!unassigned || unassigned.length === 0) return;

    const branches = await prisma.branch.findMany({
      select: { id: true, name: true, branchCode: true },
    });
    if (!branches.length) return;

    const salesManagers = await prisma.user.findMany({
      where: { role: 'SALES_MANAGER', isActive: true },
      select: { id: true, fullName: true, branchId: true },
    });

    for (const row of unassigned) {
      if (!row.referring_employee_branch) continue;
      const matched = findBranchMatch(row.referring_employee_branch, branches);
      if (matched) {
        const sm = salesManagers.find((u) => u.branchId === matched.id);
        await prisma.$executeRawUnsafe(
          `UPDATE "sales_referrals" 
           SET branch_id = $1, branch_name = $2, sales_manager_id = $3, sales_manager_name = $4 
           WHERE id = $5`,
          matched.id,
          matched.name,
          sm?.id || null,
          sm?.fullName || null,
          row.id
        );
      }
    }
  } catch (err) {
    console.warn('[Webhooks] Backfill warning (non-fatal):', err);
  }
}

// POST /webhooks/sales-referral — Public Webhook from WhatsApp Bot
router.post('/sales-referral', async (req: Request, res: Response) => {
  try {
    await ensureTable();

    const {
      customer_name,
      customer_phone,
      interested_model,
      referring_employee_id,
      referring_employee_name,
      referring_employee_phone,
      referring_employee_dept,
      referring_employee_branch,
      // Optional customer branch fields if sent by the bot
      customer_branch,
      preferred_branch,
      target_branch,
      customer_location,
      submitted_at,
    } = req.body;

    console.log('[Webhooks] Received NICE Sales Referral:', req.body);

    if (!customer_name || !customer_phone) {
      res.status(400).json({ ok: false, error: 'customer_name and customer_phone are required' });
      return;
    }

    // Determine branch candidate: customer preferred branch if present, otherwise employee branch
    const branchCandidate =
      customer_branch ||
      preferred_branch ||
      target_branch ||
      customer_location ||
      referring_employee_branch;

    // Try to auto-match branch and Sales Manager
    let matchedBranchId: string | null = null;
    let matchedBranchName: string | null = null;
    let matchedSmId: string | null = null;
    let matchedSmName: string | null = null;

    if (branchCandidate) {
      try {
        const branches = await prisma.branch.findMany({ select: { id: true, name: true, branchCode: true } });
        const matched = findBranchMatch(branchCandidate, branches);

        if (matched) {
          matchedBranchId = matched.id;
          matchedBranchName = matched.name;

          const sm = await prisma.user.findFirst({
            where: { branchId: matched.id, role: 'SALES_MANAGER', isActive: true },
            select: { id: true, fullName: true },
          });
          if (sm) {
            matchedSmId = sm.id;
            matchedSmName = sm.fullName;
          }
        }
      } catch (e) {
        console.warn('[Webhooks] Branch/SM lookup warning:', e);
      }
    }

    const id = crypto.randomUUID();
    const subTime = submitted_at ? new Date(submitted_at) : new Date();

    await prisma.$executeRawUnsafe(
      `INSERT INTO "sales_referrals" (
        id,
        customer_name,
        customer_phone,
        interested_model,
        referring_employee_id,
        referring_employee_name,
        referring_employee_phone,
        referring_employee_dept,
        referring_employee_branch,
        branch_id,
        branch_name,
        sales_manager_id,
        sales_manager_name,
        status,
        submitted_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'PENDING', $14)`,
      id,
      String(customer_name || ''),
      String(customer_phone || ''),
      String(interested_model || ''),
      String(referring_employee_id || ''),
      String(referring_employee_name || ''),
      referring_employee_phone ? String(referring_employee_phone) : null,
      referring_employee_dept ? String(referring_employee_dept) : null,
      referring_employee_branch ? String(referring_employee_branch) : null,
      matchedBranchId,
      matchedBranchName,
      matchedSmId,
      matchedSmName,
      subTime
    );

    res.status(200).json({ ok: true, id, message: 'Sales referral received successfully' });
  } catch (err) {
    console.error('[Webhooks] Error saving sales referral:', err);
    res.status(500).json({ ok: false, error: 'Internal server error', detail: String(err) });
  }
});

// GET /webhooks/sales-referrals — Authenticated query for Sales Manager dashboard
router.get('/sales-referrals', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    await ensureTable();
    const { role, branchId, userId } = req.user!;

    let rows: any[];
    if ((role === 'SALES_MANAGER' || role === 'TEAM_LEADER') && branchId) {
      // Strictly scoped to the Sales Manager's branch or direct assignment
      rows = await prisma.$queryRawUnsafe(
        `SELECT * FROM "sales_referrals" 
         WHERE branch_id = $1 OR sales_manager_id = $2
         ORDER BY submitted_at DESC LIMIT 100`,
        branchId,
        userId
      );
    } else {
      // Admin / CEO / Global view sees everything
      rows = await prisma.$queryRawUnsafe(
        `SELECT * FROM "sales_referrals" ORDER BY submitted_at DESC LIMIT 200`
      );
    }

    res.json(rows);
  } catch (err) {
    console.error('[Webhooks] Error fetching sales referrals:', err);
    res.status(500).json({ error: 'Failed to fetch referrals' });
  }
});

// PATCH /webhooks/sales-referrals/:id — Update status / notes
router.patch('/sales-referrals/:id', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    await ensureTable();
    const { id } = req.params;
    const { status, notes } = req.body;

    if (status) {
      await prisma.$executeRawUnsafe(
        `UPDATE "sales_referrals" SET status = $1, notes = COALESCE($2, notes) WHERE id = $3`,
        status,
        notes !== undefined ? notes : null,
        id
      );
    } else if (notes !== undefined) {
      await prisma.$executeRawUnsafe(
        `UPDATE "sales_referrals" SET notes = $1 WHERE id = $2`,
        notes,
        id
      );
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('[Webhooks] Error updating sales referral:', err);
    res.status(500).json({ error: 'Failed to update referral' });
  }
});

export default router;
