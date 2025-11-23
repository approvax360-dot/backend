import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

// Simple authentication - passwords stored as plaintext

// Helper function to create or update user (MongoDB compatible)
// Uses upsert to avoid duplicates
async function createOrUpdateUser(email: string, userData: {
  name: string;
  password: string;
  role: string;
  departmentId?: string;
  active?: boolean;
}) {
  try {
    // Use upsert to create or update without deleting
    const user = await prisma.user.upsert({
      where: { email },
      update: {
        name: userData.name,
        password: userData.password,
        role: userData.role,
        departmentId: userData.departmentId,
        active: userData.active !== undefined ? userData.active : true,
      },
      create: {
        email,
        name: userData.name,
        password: userData.password,
        role: userData.role,
        departmentId: userData.departmentId,
        active: userData.active !== undefined ? userData.active : true,
      },
    });
    
    if (!user || !user.id) {
      throw new Error(`Failed to upsert user ${email}: returned null`);
    }
    
    return user;
  } catch (error: any) {
    console.error(`Error creating/updating user ${email}:`, error);
    throw error;
  }
}

async function main() {
  console.log('🌱 Starting database seed (soft seed - preserves existing data)...');

  // SOFT SEED: Only clear seed-specific data, preserve user tasks and documents
  // Only clear seed data (templates, flags, document types) that can be safely recreated
  console.log('🧹 Clearing only seed-specific data (preserving user tasks and documents)...');
  
  // Clear only seed-specific data, NOT user tasks or documents
  await prisma.approvalTemplateStage.deleteMany({
    where: {
      template: {
        // Only delete templates that match seed template names
        name: { in: ['Vendor Bill Approval', 'General Expense Approval'] },
      },
    },
  });
  await prisma.approvalTemplate.deleteMany({
    where: {
      name: { in: ['Vendor Bill Approval', 'General Expense Approval'] },
    },
  });
  
  // Clear document templates and types (these are seed data)
  await prisma.documentTemplate.deleteMany();
  await prisma.documentType.deleteMany();
  
  // Clear flags and recreate them (seed data)
  await prisma.flag.deleteMany();
  
  // DO NOT delete: tasks, users, departments, documents, comments, etc.
  // These are user data and should be preserved
  console.log('✅ Seed-specific data cleared (user data preserved)');

  // Create Departments (find or create to avoid duplicates)
  console.log('Creating/updating departments...');
  let operationsDept = await prisma.department.findFirst({
    where: { name: 'Operations' },
  });
  if (!operationsDept) {
    operationsDept = await prisma.department.create({
      data: { name: 'Operations' },
    });
  }

  let accountsDept = await prisma.department.findFirst({
    where: { name: 'Accounts' },
  });
  if (!accountsDept) {
    accountsDept = await prisma.department.create({
      data: { name: 'Accounts' },
    });
  }

  let financeDept = await prisma.department.findFirst({
    where: { name: 'Finance' },
  });
  if (!financeDept) {
    financeDept = await prisma.department.create({
      data: { name: 'Finance' },
    });
  }

  // Create Flags
  console.log('Creating flags...');
  // MongoDB doesn't support skipDuplicates in createMany, so we use upsert instead
  const flagData = [
    { name: 'HIGH', color: '#ef4444', order: 1 }, // Red
    { name: 'BLOCKED', color: '#dc2626', order: 2 }, // Dark red
    { name: 'CLIENT_WAIT', color: '#f59e0b', order: 3 }, // Amber
    { name: 'INTERNAL_WAIT', color: '#3b82f6', order: 4 }, // Blue
  ];
  
  for (const flag of flagData) {
    await prisma.flag.upsert({
      where: { name: flag.name },
      update: flag,
      create: flag,
    });
  }
  console.log('✅ Flags created');

  // Create Users
  console.log('Creating users...');
  const admin = await createOrUpdateUser('admin@example.com', {
    name: 'Admin User',
    password: 'password',
    role: 'admin',
    active: true,
  });
  
  if (!admin || !admin.id) {
    throw new Error('Failed to create admin user');
  }
  console.log(`✅ Admin user created: ${admin.email} (${admin.id})`);

  const creator = await createOrUpdateUser('creator@example.com', {
    name: 'Task Creator',
    password: 'password',
    role: 'creator',
    departmentId: operationsDept.id,
    active: true,
  });

  const hod = await createOrUpdateUser('hod@example.com', {
    name: 'Head of Department',
    password: 'password',
    role: 'hod',
    departmentId: accountsDept.id,
    active: true,
  });

  const cfo = await createOrUpdateUser('cfo@example.com', {
    name: 'Chief Financial Officer',
    password: 'password',
    role: 'cfo',
    departmentId: financeDept.id,
    active: true,
  });

  const assignee = await createOrUpdateUser('assignee@example.com', {
    name: 'Task Assignee',
    password: 'password',
    role: 'assignee',
    departmentId: operationsDept.id,
    active: true,
  });

  // Additional test users
  const assignee2 = await createOrUpdateUser('john@example.com', {
    name: 'John Doe',
    password: 'password',
    role: 'assignee',
    departmentId: accountsDept.id,
    active: true,
  });

  const assignee3 = await createOrUpdateUser('jane@example.com', {
    name: 'Jane Smith',
    password: 'password',
    role: 'assignee',
    departmentId: financeDept.id,
    active: true,
  });

  const director = await createOrUpdateUser('director@example.com', {
    name: 'Director',
    password: 'password',
    role: 'director',
    active: true,
  });

  // Local development user
  const aniket = await createOrUpdateUser('AniketK@example.com', {
    name: 'Aniket',
    password: '121212',
    role: 'admin',
    active: true,
  });

  // Additional user: anm
  const anm = await createOrUpdateUser('anm@example.com', {
    name: 'ANM',
    password: 'password',
    role: 'assignee',
    active: true,
  });

  console.log('✅ Created all test users');

  // Create Approval Templates (find or create to avoid duplicates)
  console.log('Creating/updating approval templates...');

  // Template 1: Vendor Bill Approval for Accounts (amount >= 100000)
  let vendorBillTemplate = await prisma.approvalTemplate.findFirst({
    where: { name: 'Vendor Bill Approval' },
    include: { stages: true },
  });
  
  if (vendorBillTemplate) {
    // Delete existing stages and recreate
    await prisma.approvalTemplateStage.deleteMany({
      where: { templateId: vendorBillTemplate.id },
    });
    // Update template
    await prisma.approvalTemplate.update({
      where: { id: vendorBillTemplate.id },
      data: {
        conditionJson: JSON.stringify({
          department: 'Accounts',
          amount_min: 100000,
        }),
        isActive: true,
        stages: {
          create: [
            {
              levelOrder: 1,
              approverType: 'dynamic_role',
              approverValue: 'HOD',
              conditionJson: '{}',
            },
            {
              levelOrder: 2,
              approverType: 'dynamic_role',
              approverValue: 'CFO',
              conditionJson: '{}',
            },
          ],
        },
      },
    });
    // Re-fetch to get stages
    vendorBillTemplate = await prisma.approvalTemplate.findUniqueOrThrow({
      where: { id: vendorBillTemplate.id },
      include: { stages: true },
    });
  } else {
    vendorBillTemplate = await prisma.approvalTemplate.create({
      data: {
        name: 'Vendor Bill Approval',
        conditionJson: JSON.stringify({
          department: 'Accounts',
          amount_min: 100000,
        }),
        isActive: true,
        stages: {
          create: [
            {
              levelOrder: 1,
              approverType: 'dynamic_role',
              approverValue: 'HOD',
              conditionJson: '{}',
            },
            {
              levelOrder: 2,
              approverType: 'dynamic_role',
              approverValue: 'CFO',
              conditionJson: '{}',
            },
          ],
        },
      },
      include: { stages: true },
    });
  }

  // Template 2: General Expense Approval (amount >= 50000)
  let expenseTemplate = await prisma.approvalTemplate.findFirst({
    where: { name: 'General Expense Approval' },
    include: { stages: true },
  });
  
  if (expenseTemplate) {
    // Delete existing stages and recreate
    await prisma.approvalTemplateStage.deleteMany({
      where: { templateId: expenseTemplate.id },
    });
    // Update template
    await prisma.approvalTemplate.update({
      where: { id: expenseTemplate.id },
      data: {
        conditionJson: JSON.stringify({
          amount_min: 50000,
        }),
        isActive: true,
        stages: {
          create: [
            {
              levelOrder: 1,
              approverType: 'dynamic_role',
              approverValue: 'HOD',
              conditionJson: '{}',
            },
          ],
        },
      },
    });
    // Re-fetch to get stages
    expenseTemplate = await prisma.approvalTemplate.findUniqueOrThrow({
      where: { id: expenseTemplate.id },
      include: { stages: true },
    });
  } else {
    expenseTemplate = await prisma.approvalTemplate.create({
      data: {
        name: 'General Expense Approval',
        conditionJson: JSON.stringify({
          amount_min: 50000,
        }),
        isActive: true,
        stages: {
          create: [
            {
              levelOrder: 1,
              approverType: 'dynamic_role',
              approverValue: 'HOD',
              conditionJson: '{}',
            },
          ],
        },
      },
      include: { stages: true },
    });
  }

  console.log('✅ Created approval templates');

  // Create Sample Tasks (only if no tasks exist - to preserve user data)
  const existingTaskCount = await prisma.task.count();
  if (existingTaskCount === 0) {
    console.log('Creating sample tasks (no existing tasks found)...');
    const sampleTask1 = await prisma.task.create({
      data: {
        title: 'Review Q4 Marketing Campaign',
        description: 'Review and approve the Q4 marketing campaign proposal and budget allocation.',
        creatorId: creator.id,
        assigneeId: assignee.id,
        departmentId: operationsDept.id,
        approvalType: '360',
        status: 'open',
        startDate: new Date(),
        dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days from now
      },
    });

    const sampleTask2 = await prisma.task.create({
      data: {
        title: 'Update Project Documentation',
        description: 'Update all project documentation with latest changes and milestones.',
        creatorId: admin.id,
        assigneeId: assignee2.id,
        departmentId: accountsDept.id,
        approvalType: '360',
        status: 'in_progress',
        startDate: new Date(),
        dueDate: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000), // 14 days from now
      },
    });

    if (!vendorBillTemplate) {
      throw new Error('Vendor Bill Approval template is required but was not created');
    }
    
    const sampleTask3 = await prisma.task.create({
      data: {
        title: 'Prepare Monthly Financial Report',
        description: 'Compile and prepare the monthly financial report for board review.',
        creatorId: cfo.id,
        assigneeId: assignee3.id,
        departmentId: financeDept.id,
        approvalType: 'predefined',
        approvalTemplateId: vendorBillTemplate.id,
        status: 'pending_approval',
        startDate: new Date(),
        dueDate: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000), // 5 days from now
        amount: 150000,
      },
    });

    console.log('✅ Created sample tasks');
  } else {
    console.log(`⏭️  Skipping sample tasks (${existingTaskCount} existing tasks found - preserving user data)`);
  }

  // Create Document Types
  console.log('Creating document types...');
  const momType = await prisma.documentType.create({
    data: {
      name: 'MOM',
      displayName: 'Minutes of Meeting',
      description: 'Meeting minutes and action items',
      icon: '📄',
      color: '#3B82F6',
      isActive: true,
    },
  });

  // Create default MOM template
  // Verify admin exists before using it
  if (!admin || !admin.id) {
    throw new Error('Admin user is required but was not created. Cannot create MOM template.');
  }
  
  const momTemplate = await prisma.documentTemplate.create({
    data: {
      documentTypeId: momType.id,
      name: 'Standard MOM',
      description: 'Standard Minutes of Meeting template',
      isDefault: true,
      isActive: true,
      createdById: admin.id,
      templateJson: JSON.stringify({
        sections: [
          {
            id: 'meeting_info',
            type: 'form',
            title: 'Meeting Information',
            fields: [
              { key: 'meetingDate', type: 'date', required: true, label: 'Meeting Date' },
              { key: 'meetingTime', type: 'time', required: false, label: 'Meeting Time' },
              { key: 'meetingLocation', type: 'text', required: false, label: 'Location' },
              { key: 'meetingDuration', type: 'text', required: false, label: 'Duration' },
            ],
          },
          {
            id: 'participants',
            type: 'participants',
            title: 'Participants',
            required: true,
          },
          {
            id: 'summary',
            type: 'rich_text',
            title: 'Executive Summary',
            placeholder: 'Brief overview of the meeting...',
            required: false,
            maxLength: 2000,
          },
          {
            id: 'agenda_items',
            type: 'agenda',
            title: 'Agenda Items',
            required: true,
            allowActionItems: true,
          },
          {
            id: 'notes',
            type: 'rich_text',
            title: 'Additional Notes',
            placeholder: 'Any additional observations or context...',
            required: false,
          },
          {
            id: 'conclusion',
            type: 'rich_text',
            title: 'Conclusion',
            placeholder: 'Meeting conclusion and next steps...',
            required: false,
          },
        ],
        workflow: {
          approvalRequired: true,
          approvers: 'attendees',
          autoCreateTasks: true,
        },
      }),
    },
  });

  // Update document type with default template
  await prisma.documentType.update({
    where: { id: momType.id },
    data: { templateId: momTemplate.id },
  });

  console.log('✅ Seed completed successfully!');
  console.log('\n📋 Test Users Created (all passwords: "password"):');
  console.log('  👤 Admin:');
  console.log('     - admin@example.com (Admin User)');
  console.log('  👤 Creators:');
  console.log('     - creator@example.com (Task Creator)');
  console.log('  👤 Approvers:');
  console.log('     - hod@example.com (Head of Department)');
  console.log('  👤 Assignees:');
  console.log('     - assignee@example.com (Task Assignee)');
  console.log('     - john@example.com (John Doe)');
  console.log('     - AniketK@example.com (Aniket - password: 121212)');
  console.log('\n📋 Seeded Templates:');
  if (vendorBillTemplate) {
    console.log(`  - ${vendorBillTemplate.name} (Accounts, amount >= 100000)`);
  }
  if (expenseTemplate) {
    console.log(`  - ${expenseTemplate.name} (amount >= 50000)`);
  }
  console.log('\n✨ All users have password: "password"');
}

// Export main function so it can be called from API endpoint
export { main };

// Only run if called directly (not when imported)
if (require.main === module) {
main()
  .catch((e) => {
    console.error('❌ Seed failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
}
