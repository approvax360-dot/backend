import prisma from '../../database';
import { AuthRequest } from '../../middleware/auth';

export const SUBMIT_ROLES = ['admin', 'hod', 'director', 'cfo'];

export function orgId(req: AuthRequest): string | null {
  return req.user?.organizationId || req.organizationId || null;
}

export function isHigherSubmitter(req: AuthRequest): boolean {
  if (req.user?.isSuperAdmin) return true;
  return !!req.user?.role && SUBMIT_ROLES.includes(req.user.role);
}

export function isHrDepartmentName(name: string): boolean {
  const n = name.trim().toLowerCase();
  return (
    n === 'hr' ||
    n === 'human resource' ||
    n === 'human resources' ||
    n === 'people' ||
    n.startsWith('hr ') ||
    n.includes('human resource') ||
    /\bhr\b/.test(n)
  );
}

export async function findHrDepartmentIds(organizationId: string): Promise<string[]> {
  const departments = await prisma.department.findMany({
    where: { organizationId, isDiscontinued: false },
    select: { id: true, name: true },
  });
  return departments.filter((d) => isHrDepartmentName(d.name)).map((d) => d.id);
}

export function isNamedHrRecipient(user: { name?: string | null; email?: string | null }): boolean {
  const name = String(user.name || '').trim();
  const username = String(user.email || '').split('@')[0].trim().toLowerCase();
  if (/\bhr\b/i.test(name) || name.toLowerCase() === 'hr') return true;
  return username === 'hr' || /^hr([._-]|$)/.test(username);
}

export async function listHrUsers(organizationId: string) {
  const hrDeptIds = await findHrDepartmentIds(organizationId);
  if (!hrDeptIds.length) {
    return prisma.user.findMany({
      where: { organizationId, active: true, OR: [{ role: 'admin' }, { isSuperAdmin: true }] },
      select: { id: true, name: true, email: true, role: true, departmentId: true },
      orderBy: { name: 'asc' },
    });
  }
  const memberships = await prisma.departmentMembership.findMany({
    where: { organizationId, departmentId: { in: hrDeptIds } },
    select: { userId: true },
  });
  const memberIds = memberships.map((m) => m.userId);
  return prisma.user.findMany({
    where: {
      organizationId,
      active: true,
      OR: [{ departmentId: { in: hrDeptIds } }, { id: { in: memberIds } }],
    },
    select: { id: true, name: true, email: true, role: true, departmentId: true },
    orderBy: { name: 'asc' },
  });
}

export async function listHrRequestRecipients(organizationId: string) {
  const users = await listHrUsers(organizationId);
  const named = users.filter((user) => isNamedHrRecipient(user));
  return (named.length ? named : users).slice(0, 2);
}

export async function isHrUser(req: AuthRequest): Promise<boolean> {
  if (req.user?.isSuperAdmin || req.user?.role === 'admin') return true;
  const organizationId = orgId(req);
  if (!organizationId || !req.user?.userId) return false;
  const hrUsers = await listHrUsers(organizationId);
  return hrUsers.some((u) => u.id === req.user!.userId);
}

export function parseIdList(raw?: string | string[] | null): string[] {
  if (Array.isArray(raw)) return [...new Set(raw.filter((id) => typeof id === 'string' && id.trim()))];
  try {
    const parsed = JSON.parse(raw || '[]');
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((id) => typeof id === 'string' && id.trim()))];
  } catch {
    return [];
  }
}

export async function logActivity(opts: {
  requisitionId: string;
  applicationId?: string | null;
  actorId?: string | null;
  type: string;
  message: string;
}) {
  await prisma.recruitmentActivity.create({
    data: {
      requisitionId: opts.requisitionId,
      applicationId: opts.applicationId || null,
      actorId: opts.actorId || null,
      type: opts.type,
      message: opts.message,
    },
  });
}
