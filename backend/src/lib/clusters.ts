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

/**
 * Prisma `where` fragment restricting vehicles to the user's cluster.
 *  - {}                         → role is not cluster-restricted
 *  - { visibility: 'COK' }      → SM/TL of a COK branch
 *  - { visibility: '__NONE__' } → SM/TL with no branch / an unmapped branch: matches nothing
 */
export async function visibilityFilter(role: string, branchId: string | null | undefined): Promise<{ visibility?: string }> {
  if (role !== 'SALES_MANAGER' && role !== 'TEAM_LEADER') return {};
  if (!branchId) return { visibility: '__NONE__' };
  const branch = await prisma.branch.findUnique({ where: { id: branchId }, select: { branchCode: true } });
  const v = branch?.branchCode ? BRANCH_VISIBILITY[branch.branchCode] : undefined;
  return { visibility: v ?? '__NONE__' };
}
