import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

type Scope = 'none' | 'own' | 'all';
type Capability = { resourceType: 'task' | 'subtask'; action: string; scope: Scope };

const CRUD_ACTIONS = ['view', 'create', 'edit', 'delete'] as const;

const profileCapabilities: Record<string, Capability[]> = {
  admin: ['task', 'subtask'].flatMap((resourceType) =>
    CRUD_ACTIONS.map((action) => ({ resourceType, action, scope: 'all' as const })),
  ) as Capability[],
  hod: [
    { resourceType: 'task', action: 'view', scope: 'all' },
    { resourceType: 'task', action: 'create', scope: 'own' },
    { resourceType: 'task', action: 'edit', scope: 'own' },
    { resourceType: 'task', action: 'delete', scope: 'none' },
    { resourceType: 'subtask', action: 'view', scope: 'all' },
    { resourceType: 'subtask', action: 'create', scope: 'own' },
    { resourceType: 'subtask', action: 'edit', scope: 'own' },
    { resourceType: 'subtask', action: 'delete', scope: 'own' },
  ],
  creator: [
    { resourceType: 'task', action: 'view', scope: 'own' },
    { resourceType: 'task', action: 'create', scope: 'own' },
    { resourceType: 'task', action: 'edit', scope: 'own' },
    { resourceType: 'task', action: 'delete', scope: 'none' },
    { resourceType: 'subtask', action: 'view', scope: 'own' },
    { resourceType: 'subtask', action: 'create', scope: 'own' },
    { resourceType: 'subtask', action: 'edit', scope: 'own' },
    { resourceType: 'subtask', action: 'delete', scope: 'own' },
  ],
  assignee: [
    { resourceType: 'task', action: 'view', scope: 'own' },
    { resourceType: 'task', action: 'create', scope: 'none' },
    { resourceType: 'task', action: 'edit', scope: 'none' },
    { resourceType: 'task', action: 'delete', scope: 'none' },
    { resourceType: 'subtask', action: 'view', scope: 'own' },
    { resourceType: 'subtask', action: 'create', scope: 'own' },
    { resourceType: 'subtask', action: 'edit', scope: 'own' },
    { resourceType: 'subtask', action: 'delete', scope: 'none' },
  ],
  viewer: [
    { resourceType: 'task', action: 'view', scope: 'own' },
    { resourceType: 'task', action: 'create', scope: 'none' },
    { resourceType: 'task', action: 'edit', scope: 'none' },
    { resourceType: 'task', action: 'delete', scope: 'none' },
    { resourceType: 'subtask', action: 'view', scope: 'own' },
    { resourceType: 'subtask', action: 'create', scope: 'none' },
    { resourceType: 'subtask', action: 'edit', scope: 'none' },
    { resourceType: 'subtask', action: 'delete', scope: 'none' },
  ],
};

const profileNameForRole = (role: string): string => {
  if (role === 'admin') return 'Administrator';
  if (role === 'hod') return 'Department Head';
  if (role === 'creator') return 'Creator';
  if (role === 'assignee') return 'Assignee';
  return 'Viewer';
};

const capabilitySetForRole = (role: string): Capability[] =>
  profileCapabilities[role] ?? profileCapabilities.viewer;

async function main(): Promise<void> {
  const organizations = await prisma.organization.findMany({
    select: { id: true, name: true },
  });

  let profileCount = 0;
  let membershipCount = 0;

  for (const organization of organizations) {
    const roles = ['admin', 'hod', 'creator', 'assignee', 'viewer'];
    const profiles = new Map<string, string>();

    for (const role of roles) {
      const profile = await prisma.accessProfile.upsert({
        where: {
          organizationId_name: {
            organizationId: organization.id,
            name: profileNameForRole(role),
          },
        },
        create: {
          organizationId: organization.id,
          name: profileNameForRole(role),
          description: `System compatibility profile for the legacy ${role} role.`,
          legacyRole: role,
          isSystem: true,
        },
        update: {
          legacyRole: role,
          isSystem: true,
          active: true,
        },
      });
      profiles.set(role, profile.id);
      profileCount += 1;

      for (const capability of capabilitySetForRole(role)) {
        await prisma.accessProfileCapability.upsert({
          where: {
            profileId_resourceType_action: {
              profileId: profile.id,
              resourceType: capability.resourceType,
              action: capability.action,
            },
          },
          create: { profileId: profile.id, ...capability },
          update: { scope: capability.scope },
        });
      }
    }

    const users = await prisma.user.findMany({
      where: {
        organizationId: organization.id,
        active: true,
        departmentId: { not: null },
      },
      select: { id: true, role: true, departmentId: true },
    });

    for (const user of users) {
      if (!user.departmentId) continue;
      const mappedRole = profiles.has(user.role) ? user.role : 'viewer';
      const accessProfileId = profiles.get(mappedRole)!;

      await prisma.departmentMembership.upsert({
        where: {
          userId_departmentId: {
            userId: user.id,
            departmentId: user.departmentId,
          },
        },
        create: {
          organizationId: organization.id,
          userId: user.id,
          departmentId: user.departmentId,
          accessProfileId,
          isPrimary: true,
          grantedById: user.id,
        },
        update: {
          organizationId: organization.id,
          accessProfileId,
          isPrimary: true,
        },
      });
      membershipCount += 1;
    }

    console.log(
      `[access-rights] ${organization.name}: ${roles.length} profiles, ${users.length} active department users`,
    );
  }

  console.log(
    `[access-rights] bootstrap complete: ${profileCount} profile passes, ${membershipCount} membership passes`,
  );
}

main()
  .catch((error) => {
    console.error('[access-rights] bootstrap failed', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
