import { PrismaClient } from '@prisma/client';

const TASK_ID = process.argv[2] || '877aa5c8-d311-4136-9bd5-b15a0cc922c4';

const prisma = new PrismaClient();

async function main() {
  const task = await prisma.task.findUnique({
    where: { id: TASK_ID },
    include: {
      parentTask: {
        select: {
          id: true,
          title: true,
          recurrenceType: true,
          recurrenceRule: true,
          nextRecurrenceDate: true,
          recurrenceActive: true,
          startDate: true,
          dueDate: true,
          createdAt: true,
          status: true,
        },
      },
      childTasks: {
        select: {
          id: true,
          title: true,
          createdAt: true,
          startDate: true,
          dueDate: true,
          status: true,
          recurrenceOccurrenceDate: true,
          parentTaskId: true,
        },
        orderBy: { createdAt: 'asc' },
      },
      activities: {
        where: {
          OR: [
            { action: 'created' },
            { action: 'recurrence_changed' },
            { fieldName: 'recurrence' },
          ],
        },
        orderBy: { createdAt: 'asc' },
        include: {
          user: { select: { id: true, name: true, email: true } },
        },
      },
      creator: { select: { id: true, name: true, email: true } },
      assignee: { select: { id: true, name: true, email: true } },
    },
  });

  if (!task) {
    console.log(`Task not found: ${TASK_ID}`);
    return;
  }

  const isChild = !!task.parentTaskId;
  const isParent = task.childTasks.length > 0 || (!!task.recurrenceType && !task.parentTaskId);

  console.log('\n=== TASK OVERVIEW ===');
  console.log(JSON.stringify({
    id: task.id,
    title: task.title,
    status: task.status,
    createdAt: task.createdAt,
    startDate: task.startDate,
    dueDate: task.dueDate,
    creator: task.creator,
    assignee: task.assignee,
    isRecurringChild: isChild,
    isRecurringParent: isParent,
    parentTaskId: task.parentTaskId,
    recurrenceOccurrenceDate: task.recurrenceOccurrenceDate ?? null,
    recurrenceType: task.recurrenceType,
    recurrenceRule: task.recurrenceRule,
    nextRecurrenceDate: task.nextRecurrenceDate,
    recurrenceActive: (task as { recurrenceActive?: boolean }).recurrenceActive,
  }, null, 2));

  if (task.parentTask) {
    console.log('\n=== PARENT (recurring template) ===');
    console.log(JSON.stringify(task.parentTask, null, 2));

    const siblings = await prisma.task.findMany({
      where: { parentTaskId: task.parentTaskId! },
      select: {
        id: true,
        title: true,
        createdAt: true,
        startDate: true,
        dueDate: true,
        status: true,
        recurrenceOccurrenceDate: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    console.log(`\n=== ALL CHILD INSTANCES (${siblings.length}) ===`);
    siblings.forEach((s, i) => {
      const marker = s.id === TASK_ID ? ' <-- THIS TASK' : '';
      console.log(
        `${i + 1}. ${s.createdAt.toISOString().slice(0, 19)} | occurrence: ${s.recurrenceOccurrenceDate?.toISOString().slice(0, 10) ?? s.startDate?.toISOString().slice(0, 10) ?? 'n/a'} | start: ${s.startDate?.toISOString().slice(0, 10) ?? 'n/a'} | due: ${s.dueDate?.toISOString().slice(0, 10) ?? 'n/a'} | ${s.status} | ${s.id}${marker}`
      );
    });
  }

  if (task.childTasks.length > 0) {
    console.log(`\n=== CHILD INSTANCES FROM THIS PARENT (${task.childTasks.length}) ===`);
    task.childTasks.forEach((s, i) => {
      const marker = s.id === TASK_ID ? ' <-- THIS TASK' : '';
      console.log(
        `${i + 1}. ${s.createdAt.toISOString().slice(0, 19)} | occurrence: ${s.recurrenceOccurrenceDate?.toISOString().slice(0, 10) ?? s.startDate?.toISOString().slice(0, 10) ?? 'n/a'} | start: ${s.startDate?.toISOString().slice(0, 10) ?? 'n/a'} | due: ${s.dueDate?.toISOString().slice(0, 10) ?? 'n/a'} | ${s.status}${marker}`
      );
    });
  }

  if (task.activities.length > 0) {
    console.log('\n=== RELEVANT ACTIVITY LOG ===');
    task.activities.forEach((a) => {
      console.log(
        `- ${a.createdAt.toISOString().slice(0, 19)} | ${a.action} | ${a.description ?? ''} | by ${a.user?.name ?? 'system'} | ${a.oldValue ?? ''} -> ${a.newValue ?? ''}`
      );
    });
  }

  // If this is a child, check parent activities for recurrence
  if (task.parentTaskId) {
    const parentActivities = await prisma.taskActivity.findMany({
      where: {
        taskId: task.parentTaskId,
        OR: [
          { action: 'created' },
          { action: 'recurrence_changed' },
          { fieldName: 'recurrence' },
        ],
      },
      orderBy: { createdAt: 'asc' },
      include: { user: { select: { name: true } } },
    });
    if (parentActivities.length > 0) {
      console.log('\n=== PARENT ACTIVITY LOG ===');
      parentActivities.forEach((a) => {
        console.log(
          `- ${a.createdAt.toISOString().slice(0, 19)} | ${a.action} | ${a.description ?? ''} | by ${a.user?.name ?? 'system'}`
        );
      });
    }
  }

  // Parse recurrence rule for human summary
  if (task.recurrenceRule || task.parentTask?.recurrenceRule) {
    const ruleStr = task.recurrenceRule || task.parentTask?.recurrenceRule;
    const type = task.recurrenceType || task.parentTask?.recurrenceType;
    try {
      const rule = ruleStr ? JSON.parse(ruleStr) : {};
      console.log('\n=== RECURRENCE SUMMARY ===');
      console.log(`Type: ${type}`);
      console.log(`Rule: ${JSON.stringify(rule, null, 2)}`);
      if (type === 'weekly' && rule.weekdays?.length) {
        console.log(`Weekdays: ${rule.weekdays.join(', ')} (${rule.weekdays.length} per week cycle)`);
      }
      if (type === 'monthly' && rule.monthlyDay) {
        console.log(`Day of month: ${rule.monthlyDay}`);
      }
    } catch {
      console.log('Could not parse recurrence rule');
    }
  }
}

main()
  .catch(console.error)
  .finally(async () => {
    await prisma.$disconnect();
  });
