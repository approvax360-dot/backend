import { PrismaClient } from '@prisma/client';

const p = new PrismaClient({ log: ['error'] });

async function main() {
  const total = await p.task.count();
  const explicitNull = await p.task.count({ where: { organizationId: null } });
  const notNull = await p.task.count({ where: { NOT: { organizationId: null } } });
  const unset = await p.task.count({ where: { organizationId: { isSet: false } } });
  const setTrue = await p.task.count({ where: { organizationId: { isSet: true } } });
  const needsBackfill = await p.task.count({
    where: { OR: [{ organizationId: null }, { organizationId: { isSet: false } }] },
  });
  console.log(JSON.stringify({ total, explicitNull, notNull, unset, setTrue, needsBackfill }, null, 2));
}

main()
  .finally(() => p.$disconnect());
