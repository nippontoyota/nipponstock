import prisma from './prisma';

// Vehicle.visibility values — each vehicle belongs to exactly one cluster.
export const VISIBILITY_VALUES = ['COK', 'TVM', 'TCR', 'KTM'] as const;
export type Visibility = (typeof VISIBILITY_VALUES)[number];

// Each branch belongs to one cluster. Sales Managers / Team Leaders only see and block
// vehicles whose visibility matches their own branch's cluster.
export const BRANCH_VISIBILITY: Record<string, Visibility> = {
  CO01A: 'COK', CO01B: 'COK', KY01A: 'COK',
  IR01A: 'TCR', MV01A: 'TCR', TI01A: 'TCR',
  KL01A: 'TVM', TR01A: 'TVM', TR01C: 'TVM',
  KT01A: 'KTM', KT01B: 'KTM', PH01A: 'KTM', TL01A: 'KTM',
};

// Temporary switch: false = everyone sees and blocks all stock. Set to true to restore cluster-wise visibility.
const CLUSTER_VISIBILITY_ENABLED: boolean = false;

/**
 * Prisma `where` fragment restricting vehicles to the user's cluster.
 * Sales Officers carry the cluster on the user (clusterNumber 1-4); SM/TL derive it from their branch.
 *  - {}                         → role is not cluster-restricted
 *  - { visibility: 'COK' }      → SM/TL of a COK branch
 *  - { visibility: '__NONE__' } → SM/TL with no branch / an unmapped branch: matches nothing
 */
export async function visibilityFilter(
  role: string,
  branchId: string | null | undefined,
  clusterNumber?: number | null,
): Promise<{ visibility?: string }> {
  if (!CLUSTER_VISIBILITY_ENABLED) return {};
  // Cluster 1/2/3/4 = COK/TVM/TCR/KTM (the order of VISIBILITY_VALUES)
  if (role === 'SO') return { visibility: VISIBILITY_VALUES[(clusterNumber ?? 0) - 1] ?? '__NONE__' };
  if (role !== 'SALES_MANAGER' && role !== 'TEAM_LEADER') return {};
  if (!branchId) return { visibility: '__NONE__' };
  const branch = await prisma.branch.findUnique({ where: { id: branchId }, select: { branchCode: true } });
  const v = branch?.branchCode ? BRANCH_VISIBILITY[branch.branchCode] : undefined;
  return { visibility: v ?? '__NONE__' };
}
