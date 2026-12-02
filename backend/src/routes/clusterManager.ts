import { Router, Response } from 'express';
import prisma from '../lib/prisma';
import { authenticate, requireClusterManager, AuthRequest } from '../middleware/auth';
import { BRANCH_GROUPS } from '../lib/branchGroups';

const router = Router();
router.use(authenticate, requireClusterManager);

// ── Cluster branch code mapping ───────────────────────────────────────────────
const CLUSTER_BRANCHES: Record<number, string[]> = {
  1: ['CO01A', 'CO01B', 'KY01A'],
  2: ['TR01A', 'TR01C', 'KL01A'],
  3: ['IR01A', 'TI01A', 'MV01A'],
  4: ['KT01A', 'PH01A', 'TL01A', 'KT01B'],
};

const TRACKED_IN_HOUSE_STATUSES = ['Login Pending', 'Logged Approval Pending', 'Logged Document Pending', 'Approved', 'Disbursed'];

async function getClusterBranchIds(clusterNumber: number): Promise<string[]> {
  const codes = CLUSTER_BRANCHES[clusterNumber] ?? [];
  if (!codes.length) return [];
  const branches = await prisma.branch.findMany({
    where: { branchCode: { in: codes } },
    select: { id: true },
  });
  return branches.map((b) => b.id);
}

// ── Current Business Status + Finance Overview + Branch Performance — MTD ────
// Mirrors the same three CEO dashboard sections (ceo.ts finance-summary and
// branch-performance), scoped to just this cluster manager's branches.
router.get('/dashboard-overview', async (req: AuthRequest, res: Response) => {
  const clusterNumber = req.user!.clusterNumber;
  if (!clusterNumber) { res.status(403).json({ error: 'No cluster assigned' }); return; }

  const codes = CLUSTER_BRANCHES[clusterNumber] ?? [];
  const emptyResponse = {
    totalBlockings: 0, fullPaymentCollected: 0,
    finance: { outHouse: 0, cash: 0, untouched: 0, others: 0, loginPendingNoFp: 0, loggedApprovalPendingNoFp: 0, loggedDocsPendingNoFp: 0, approvedNoFp: 0, disbursedNoFp: 0 },
    branchPerf: [] as unknown[],
  };
  if (!codes.length) { res.json(emptyResponse); return; }

  // Only the BRANCH_GROUPS entries that overlap this cluster's branch codes.
  const clusterGroups = BRANCH_GROUPS.filter((g) => g.codes.some((c) => codes.includes(c)));
  const allCodes = clusterGroups.flatMap((g) => g.codes);
  const groupBranchCodes = clusterGroups.map((g) => g.branchCode);

  const [mtdRows, blockings] = await Promise.all([
    prisma.branchMtdTally.findMany({ where: { branchCode: { in: groupBranchCodes } } }),
    prisma.blockingRequest.findMany({
      where: { blockType: 'HARD', status: 'ACTIVE', branch: { branchCode: { in: allCodes } } },
      select: {
        paymentStatus: true,
        branch: { select: { branchCode: true } },
        financeRecord: { select: { purchaseMode: true, financeStatus: true } },
      },
    }),
  ]);

  const totalBlockings = blockings.length;
  const fullPaymentCollected = blockings.filter((b) => b.paymentStatus === 'Full Payment Received').length;
  const noFp = blockings.filter((b) => b.paymentStatus !== 'Full Payment Received');

  const outHouse = noFp.filter((b) => b.financeRecord?.purchaseMode === 'Out House').length;
  const cash = noFp.filter((b) => b.financeRecord?.purchaseMode === 'Cash').length;
  const untouchedNoRecord = noFp.filter((b) => !b.financeRecord).length;
  const untouchedInHouseUntracked = noFp.filter((b) =>
    b.financeRecord?.purchaseMode === 'In House' &&
    (!b.financeRecord.financeStatus || !TRACKED_IN_HOUSE_STATUSES.includes(b.financeRecord.financeStatus))
  ).length;
  const others = noFp.filter((b) =>
    b.financeRecord && !['In House', 'Out House', 'Cash'].includes(b.financeRecord.purchaseMode ?? '')
  ).length;
  const inHouseNoFp = (status: string) => noFp.filter((b) =>
    b.financeRecord?.purchaseMode === 'In House' && b.financeRecord.financeStatus === status
  ).length;

  // Branch Performance — MTD, grouped exactly like the CEO table (Pala folded into Kottayam, etc.)
  const byBranchCode = new Map<string, { blockings: number; fullPayment: number }>();
  for (const b of blockings) {
    const code = b.branch.branchCode ?? '';
    const e = byBranchCode.get(code) ?? { blockings: 0, fullPayment: 0 };
    if (b.paymentStatus === 'Full Payment Received') e.fullPayment++; else e.blockings++;
    byBranchCode.set(code, e);
  }
  const mtdByCode = new Map(mtdRows.map((r) => [r.branchCode, r]));

  const branchPerf = clusterGroups.map((g) => {
    const target = mtdByCode.get(g.branchCode)?.target ?? 0;
    const mtdTally = mtdByCode.get(g.branchCode)?.mtdTally ?? 0;
    const agg = g.codes.reduce(
      (acc, c) => {
        const e = byBranchCode.get(c);
        if (e) { acc.blockings += e.blockings; acc.fullPayment += e.fullPayment; }
        return acc;
      },
      { blockings: 0, fullPayment: 0 }
    );
    const vis = mtdTally + agg.fullPayment + agg.blockings;
    const pct = target > 0 ? Math.round((vis / target) * 100) : 0;
    const gap = vis - target;
    return { display: g.display, target, mtdTally, fullPayment: agg.fullPayment, blockings: agg.blockings, vis, pct, gap };
  }).sort((a, b) => a.pct - b.pct);

  res.json({
    totalBlockings,
    fullPaymentCollected,
    finance: {
      outHouse, cash, untouched: untouchedNoRecord + untouchedInHouseUntracked, others,
      loginPendingNoFp: inHouseNoFp('Login Pending'),
      loggedApprovalPendingNoFp: inHouseNoFp('Logged Approval Pending'),
      loggedDocsPendingNoFp: inHouseNoFp('Logged Document Pending'),
      approvedNoFp: inHouseNoFp('Approved'),
      disbursedNoFp: inHouseNoFp('Disbursed'),
    },
    branchPerf,
  });
});

// ── MTD KPI Summary ────────────────────────────────────────────────────────────
router.get('/summary', async (req: AuthRequest, res: Response) => {
  const clusterNumber = req.user!.clusterNumber;
  if (!clusterNumber) { res.status(403).json({ error: 'No cluster assigned' }); return; }

  const branchIds = await getClusterBranchIds(clusterNumber);
  if (!branchIds.length) { res.json({ mtdBlocked: 0, mtdCash: 0, mtdFinance: 0, mtdReleased: 0 }); return; }

  const now = new Date();
  const mtdStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const [mtdBlocked, mtdCash, mtdFinance, mtdReleased] = await Promise.all([
    prisma.blockingRequest.count({
      where: { branchId: { in: branchIds }, blockType: 'HARD', status: 'ACTIVE', hardBlockAt: { gte: mtdStart } },
    }),
    prisma.blockingRequest.count({
      where: { branchId: { in: branchIds }, blockType: 'HARD', status: 'ACTIVE', hardBlockAt: { gte: mtdStart }, paymentMode: 'CASH' },
    }),
    prisma.blockingRequest.count({
      where: { branchId: { in: branchIds }, blockType: 'HARD', status: 'ACTIVE', hardBlockAt: { gte: mtdStart }, paymentMode: 'FINANCE' },
    }),
    prisma.blockingRequest.count({
      where: { branchId: { in: branchIds }, blockType: 'HARD', status: 'EXPIRED', hardBlockAt: { gte: mtdStart } },
    }),
  ]);

  res.json({ mtdBlocked, mtdCash, mtdFinance, mtdReleased });
});

// ── Branch × Stock Status pivot ───────────────────────────────────────────────
router.get('/branch-stock', async (req: AuthRequest, res: Response) => {
  const clusterNumber = req.user!.clusterNumber;
  if (!clusterNumber) { res.status(403).json({ error: 'No cluster assigned' }); return; }

  const codes = CLUSTER_BRANCHES[clusterNumber] ?? [];
  const branches = await prisma.branch.findMany({
    where: { branchCode: { in: codes } },
    select: { id: true, name: true, branchCode: true },
  });
  const branchIds = branches.map((b) => b.id);

  if (!branchIds.length) { res.json([]); return; }

  const blockings = await prisma.blockingRequest.findMany({
    where: { branchId: { in: branchIds }, blockType: 'HARD', status: 'ACTIVE' },
    select: {
      branchId: true,
      vehicle: { select: { stockStatus: true } },
    },
  });

  const branchMap = new Map(branches.map((b) => [b.id, b.name]));
  const map = new Map<string, number>();

  for (const b of blockings) {
    const branch = branchMap.get(b.branchId) ?? b.branchId;
    const stock = b.vehicle.stockStatus ?? 'Unknown';
    const key = `${branch}\x01${stock}`;
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  const rows: { branch: string; stockStatus: string; count: number }[] = [];
  for (const [key, count] of map) {
    const sep = key.indexOf('\x01');
    rows.push({ branch: key.slice(0, sep), stockStatus: key.slice(sep + 1), count });
  }

  res.json(rows);
});

// ── Branch × Payment Status pivot ────────────────────────────────────────────
router.get('/branch-payment', async (req: AuthRequest, res: Response) => {
  const clusterNumber = req.user!.clusterNumber;
  if (!clusterNumber) { res.status(403).json({ error: 'No cluster assigned' }); return; }

  const codes = CLUSTER_BRANCHES[clusterNumber] ?? [];
  const branches = await prisma.branch.findMany({
    where: { branchCode: { in: codes } },
    select: { id: true, name: true },
  });
  const branchIds = branches.map((b) => b.id);

  if (!branchIds.length) { res.json([]); return; }

  const blockings = await prisma.blockingRequest.findMany({
    where: { branchId: { in: branchIds }, blockType: 'HARD', status: 'ACTIVE' },
    select: { branchId: true, paymentStatus: true },
  });

  const branchMap = new Map(branches.map((b) => [b.id, b.name]));
  const map = new Map<string, number>();

  for (const b of blockings) {
    const branch = branchMap.get(b.branchId) ?? b.branchId;
    const status = b.paymentStatus ?? 'Not Updated';
    const key = `${branch}\x01${status}`;
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  const rows: { branch: string; paymentStatus: string; count: number }[] = [];
  for (const [key, count] of map) {
    const sep = key.indexOf('\x01');
    rows.push({ branch: key.slice(0, sep), paymentStatus: key.slice(sep + 1), count });
  }

  res.json(rows);
});

// ── Branch × Ageing pivot ─────────────────────────────────────────────────────
router.get('/branch-ageing', async (req: AuthRequest, res: Response) => {
  const clusterNumber = req.user!.clusterNumber;
  if (!clusterNumber) { res.status(403).json({ error: 'No cluster assigned' }); return; }

  const codes = CLUSTER_BRANCHES[clusterNumber] ?? [];
  const branches = await prisma.branch.findMany({
    where: { branchCode: { in: codes } },
    select: { id: true, name: true },
  });
  const branchIds = branches.map((b) => b.id);

  if (!branchIds.length) { res.json([]); return; }

  const blockings = await prisma.blockingRequest.findMany({
    where: { branchId: { in: branchIds }, blockType: 'HARD', status: 'ACTIVE' },
    select: { branchId: true, hardBlockAt: true },
  });

  const branchMap = new Map(branches.map((b) => [b.id, b.name]));
  const now = new Date();
  const map = new Map<string, number>();

  const ageBucket = (days: number): string => {
    if (days <= 7)  return '0–7 days';
    if (days <= 15) return '8–15 days';
    if (days <= 30) return '16–30 days';
    return '31+ days';
  };

  for (const b of blockings) {
    const branch = branchMap.get(b.branchId) ?? b.branchId;
    const days = b.hardBlockAt
      ? Math.floor((now.getTime() - new Date(b.hardBlockAt).getTime()) / 86_400_000)
      : 0;
    const bucket = ageBucket(days);
    const key = `${branch}\x01${bucket}`;
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  const rows: { branch: string; ageBucket: string; count: number }[] = [];
  for (const [key, count] of map) {
    const sep = key.indexOf('\x01');
    rows.push({ branch: key.slice(0, sep), ageBucket: key.slice(sep + 1), count });
  }

  res.json(rows);
});

// ── Finance KPI Summary ────────────────────────────────────────────────────────
router.get('/finance-summary', async (req: AuthRequest, res: Response) => {
  const clusterNumber = req.user!.clusterNumber;
  if (!clusterNumber) { res.status(403).json({ error: 'No cluster assigned' }); return; }

  const branchIds = await getClusterBranchIds(clusterNumber);

  const baseWhere = { blockType: 'HARD' as const, status: 'ACTIVE' as const, branchId: { in: branchIds } };
  const finWhere = { blockingRequest: baseWhere };

  const [
    totalBlockings,
    untouched,
    inHouse,
    loginPending,
    loggedApprovalPending,
    loggedDocsPending,
    approved,
    disbursed,
  ] = await Promise.all([
    prisma.blockingRequest.count({ where: baseWhere }),
    prisma.blockingRequest.count({ where: { ...baseWhere, financeRecord: null } }),
    prisma.financeRecord.count({ where: { ...finWhere, purchaseMode: 'In House' } }),
    prisma.financeRecord.count({ where: { ...finWhere, financeStatus: 'Login Pending' } }),
    prisma.financeRecord.count({ where: { ...finWhere, financeStatus: 'Logged Approval Pending' } }),
    prisma.financeRecord.count({ where: { ...finWhere, financeStatus: 'Logged Document Pending' } }),
    prisma.financeRecord.count({ where: { ...finWhere, financeStatus: 'Approved' } }),
    prisma.financeRecord.count({ where: { ...finWhere, financeStatus: 'Disbursed' } }),
  ]);

  res.json({ totalBlockings, untouched, inHouse, loginPending, loggedApprovalPending, loggedDocsPending, approved, disbursed });
});

// ── Finance Branch × Purchase Mode pivot ──────────────────────────────────────
router.get('/finance-branch-purchase', async (req: AuthRequest, res: Response) => {
  const clusterNumber = req.user!.clusterNumber;
  if (!clusterNumber) { res.status(403).json({ error: 'No cluster assigned' }); return; }

  const branchIds = await getClusterBranchIds(clusterNumber);
  if (!branchIds.length) { res.json([]); return; }

  const baseWhere = { blockType: 'HARD' as const, status: 'ACTIVE' as const, branchId: { in: branchIds } };

  const [records, blockings] = await Promise.all([
    prisma.financeRecord.findMany({
      where: { blockingRequest: baseWhere },
      select: {
        purchaseMode: true,
        blockingRequest: { select: { branch: { select: { name: true } } } },
      },
    }),
    prisma.blockingRequest.findMany({
      where: baseWhere,
      select: { id: true, branch: { select: { name: true } }, financeRecord: { select: { id: true } } },
    }),
  ]);

  const map = new Map<string, number>();

  for (const r of records) {
    const branch = r.blockingRequest.branch.name;
    const mode = r.purchaseMode ?? 'Not Set';
    const key = `${branch}\x01${mode}`;
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  for (const b of blockings) {
    if (!b.financeRecord) {
      const key = `${b.branch.name}\x01Not Updated`;
      map.set(key, (map.get(key) ?? 0) + 1);
    }
  }

  const rows: { branch: string; purchaseMode: string; count: number }[] = [];
  for (const [key, count] of map) {
    const sep = key.indexOf('\x01');
    rows.push({ branch: key.slice(0, sep), purchaseMode: key.slice(sep + 1), count });
  }

  res.json(rows);
});

// ── Full Payment Ageing (BND/CTDMS physical stock, cluster branches) ─────────
router.get('/full-payment-ageing', async (req: AuthRequest, res: Response) => {
  const clusterNumber = req.user!.clusterNumber;
  if (!clusterNumber) { res.status(403).json({ error: 'No cluster assigned' }); return; }

  const codes = CLUSTER_BRANCHES[clusterNumber] ?? [];
  const branches = await prisma.branch.findMany({
    where: { branchCode: { in: codes } },
    select: { id: true, name: true },
  });
  const branchIds = branches.map((b) => b.id);
  if (!branchIds.length) { res.json([]); return; }

  const blockings = await prisma.blockingRequest.findMany({
    where: {
      branchId: { in: branchIds },
      blockType: 'HARD',
      status: 'ACTIVE',
      paymentStatus: 'Full Payment Received',
      fullPaymentAt: { not: null },
      vehicle: { stockStatus: { in: ['BND', 'CTDMS'] } },
    },
    select: {
      fullPaymentAt: true,
      branch: { select: { name: true } },
    },
  });

  const now = new Date();
  const map = new Map<string, number>();
  for (const b of blockings) {
    const days = Math.floor((now.getTime() - new Date(b.fullPaymentAt!).getTime()) / 86_400_000);
    const bucket = days >= 8 ? '8+' : String(days);
    const key = `${b.branch.name}\x01${bucket}`;
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  const rows: { branch: string; dayBucket: string; count: number }[] = [];
  for (const [key, count] of map) {
    const sep = key.indexOf('\x01');
    rows.push({ branch: key.slice(0, sep), dayBucket: key.slice(sep + 1), count });
  }
  res.json(rows);
});

// ── Ageing Stock — Physical BND/CTDMS (model × age bucket, OPEN + BLOCKED, all stock) ─
const STOCK_AGE_BUCKETS_CM = ['<30d', '30-50d', '51-70d', '71-100d', '101-150d', '150+d'] as const;
function stockAgeBucketCM(days: number): string {
  if (days < 30)  return '<30d';
  if (days < 51)  return '30-50d';
  if (days < 71)  return '51-70d';
  if (days < 101) return '71-100d';
  if (days < 151) return '101-150d';
  return '150+d';
}

router.get('/stock-ageing', async (_req: AuthRequest, res: Response) => {
  const vehicles = await prisma.vehicle.findMany({
    where: {
      stockStatus: { in: ['BND', 'CTDMS'] },
      status: { in: ['OPEN', 'SOFT_BLOCKED', 'HARD_BLOCKED'] },
    },
    select: { model: true, assignmentDate: true, createdAt: true },
  });

  const now = new Date();
  const map = new Map<string, number>();
  for (const v of vehicles) {
    const ref = v.assignmentDate ?? v.createdAt;
    const days = Math.floor((now.getTime() - new Date(ref).getTime()) / 86_400_000);
    const bucket = stockAgeBucketCM(days);
    const key = `${v.model}\x01${bucket}`;
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  const rows: { model: string; ageBucket: string; count: number }[] = [];
  for (const [key, count] of map) {
    const sep = key.indexOf('\x01');
    rows.push({ model: key.slice(0, sep), ageBucket: key.slice(sep + 1), count });
  }
  res.json(rows);
});

// ── Active Blockings Ageing — cluster branches only (model × age bucket) ──────
router.get('/blocking-stock-ageing', async (req: AuthRequest, res: Response) => {
  const clusterNumber = req.user!.clusterNumber;
  if (!clusterNumber) { res.status(403).json({ error: 'No cluster assigned' }); return; }

  const branchIds = await getClusterBranchIds(clusterNumber);
  if (!branchIds.length) { res.json([]); return; }

  const blockings = await prisma.blockingRequest.findMany({
    where: {
      branchId: { in: branchIds },
      blockType: 'HARD',
      status: 'ACTIVE',
      vehicle: { stockStatus: { in: ['BND', 'CTDMS'] } },
    },
    select: {
      vehicle: { select: { model: true, assignmentDate: true, createdAt: true } },
    },
  });

  const now = new Date();
  const map = new Map<string, number>();
  for (const b of blockings) {
    const ref = b.vehicle.assignmentDate ?? b.vehicle.createdAt;
    const days = Math.floor((now.getTime() - new Date(ref).getTime()) / 86_400_000);
    const bucket = stockAgeBucketCM(days);
    const key = `${b.vehicle.model}\x01${bucket}`;
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  const rows: { model: string; ageBucket: string; count: number }[] = [];
  for (const [key, count] of map) {
    const sep = key.indexOf('\x01');
    rows.push({ model: key.slice(0, sep), ageBucket: key.slice(sep + 1), count });
  }
  res.json(rows);
});

// ── Raw blocking data (all cluster branches) ──────────────────────────────────
router.get('/all-blockings', async (req: AuthRequest, res: Response) => {
  const clusterNumber = req.user!.clusterNumber;
  if (!clusterNumber) { res.status(403).json({ error: 'No cluster assigned' }); return; }

  const branchIds = await getClusterBranchIds(clusterNumber);
  if (!branchIds.length) { res.json([]); return; }

  const blockings = await prisma.blockingRequest.findMany({
    where: { branchId: { in: branchIds }, blockType: 'HARD', status: 'ACTIVE' },
    orderBy: { hardBlockAt: 'desc' },
    include: {
      vehicle: { select: { model: true, suffix: true, colour: true, chassisYear: true, chassisNumber: true, stockStatus: true, stockyardLocation: true } },
      branch: { select: { name: true, branchCode: true } },
      user: { select: { fullName: true } },
      financeRecord: true,
    },
  });

  res.json(blockings);
});

// ── Cluster stock (vehicles whose Visibility = this cluster) ─────────────────
// Cluster 1/2/3/4 = COK/TVM/TCR/KTM. "Stock" = every vehicle in the cluster that is not delivered
// (open + blocked). Physical = CTDMS + BND, MDDP shown separately.
const CLUSTER_VISIBILITY: Record<number, string> = { 1: 'COK', 2: 'TVM', 3: 'TCR', 4: 'KTM' };

router.get('/stock-overview', async (req: AuthRequest, res: Response) => {
  const clusterNumber = req.user!.clusterNumber;
  if (!clusterNumber) { res.status(403).json({ error: 'No cluster assigned' }); return; }

  const visibility = CLUSTER_VISIBILITY[clusterNumber];
  const branchIds = await getClusterBranchIds(clusterNumber);

  const [vehicles, blockings] = await Promise.all([
    visibility
      ? prisma.vehicle.findMany({ where: { visibility, status: { not: 'DELIVERED' } }, select: { model: true, status: true, stockStatus: true } })
      : Promise.resolve([]),
    branchIds.length
      ? prisma.blockingRequest.findMany({
          where: { branchId: { in: branchIds }, blockType: 'HARD', status: 'ACTIVE' },
          select: { vehicle: { select: { model: true, stockStatus: true } } },
        })
      : Promise.resolve([]),
  ]);

  type Row = { model: string; ctdms: number; bnd: number; mddp: number; total: number };
  const bump = (m: Map<string, Row>, model: string, stockStatus: string | null) => {
    const r = m.get(model) ?? { model, ctdms: 0, bnd: 0, mddp: 0, total: 0 };
    if (stockStatus === 'CTDMS') r.ctdms++;
    else if (stockStatus === 'BND') r.bnd++;
    else if (stockStatus === 'MDDP') r.mddp++;
    r.total++;
    m.set(model, r);
  };

  const open = new Map<string, Row>();
  const blocked = new Map<string, Row>();
  let physical = 0, mddp = 0;
  for (const v of vehicles) {
    if (v.stockStatus === 'CTDMS' || v.stockStatus === 'BND') physical++;
    else if (v.stockStatus === 'MDDP') mddp++;
    if (v.status === 'OPEN') bump(open, v.model, v.stockStatus);
  }
  for (const b of blockings) bump(blocked, b.vehicle.model, b.vehicle.stockStatus);

  const sorted = (m: Map<string, Row>) => [...m.values()].sort((a, b) => b.total - a.total || a.model.localeCompare(b.model));
  res.json({
    visibility: visibility ?? null,
    kpi: { physical, mddp, total: vehicles.length },
    openByModel: sorted(open),
    blockingsByModel: sorted(blocked),
  });
});

// Full cluster stock list — used as the "Stock" sheet in the blockings Excel download
router.get('/cluster-stock', async (req: AuthRequest, res: Response) => {
  const clusterNumber = req.user!.clusterNumber;
  if (!clusterNumber) { res.status(403).json({ error: 'No cluster assigned' }); return; }
  const visibility = CLUSTER_VISIBILITY[clusterNumber];
  if (!visibility) { res.json([]); return; }

  const vehicles = await prisma.vehicle.findMany({
    where: { visibility, status: { not: 'DELIVERED' } },
    orderBy: [{ model: 'asc' }, { suffix: 'asc' }, { colour: 'asc' }],
    select: {
      chassisNumber: true, chassisYear: true, model: true, suffix: true, colour: true,
      stockStatus: true, status: true, stockyardLocation: true, stockyardLiveLocation: true, dateOfArrival: true,
      blockings: { where: { status: 'ACTIVE' }, take: 1, select: { branch: { select: { name: true } }, user: { select: { fullName: true } }, customerName: true } },
    },
  });
  res.json(vehicles);
});

// ── Finance Branch × Finance Status pivot ─────────────────────────────────────
router.get('/finance-branch-status', async (req: AuthRequest, res: Response) => {
  const clusterNumber = req.user!.clusterNumber;
  if (!clusterNumber) { res.status(403).json({ error: 'No cluster assigned' }); return; }

  const branchIds = await getClusterBranchIds(clusterNumber);
  if (!branchIds.length) { res.json([]); return; }

  const records = await prisma.financeRecord.findMany({
    where: { blockingRequest: { blockType: 'HARD', status: 'ACTIVE', branchId: { in: branchIds } }, purchaseMode: 'In House' },
    select: {
      financeStatus: true,
      blockingRequest: { select: { branch: { select: { name: true } } } },
    },
  });

  const map = new Map<string, number>();
  for (const r of records) {
    if (!r.financeStatus) continue;
    const branch = r.blockingRequest.branch.name;
    const key = `${branch}\x01${r.financeStatus}`;
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  const rows: { branch: string; financeStatus: string; count: number }[] = [];
  for (const [key, count] of map) {
    const sep = key.indexOf('\x01');
    rows.push({ branch: key.slice(0, sep), financeStatus: key.slice(sep + 1), count });
  }

  res.json(rows);
});

export default router;
