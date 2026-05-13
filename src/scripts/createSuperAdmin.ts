import { PrismaClient } from '@prisma/client';
import { hashPassword } from '../utils/password';

const prisma = new PrismaClient();

async function createSuperAdmin() {
  // Get arguments: email, password, name (all optional with defaults)
  const email = process.argv[2] || 'superadmin@eagleeye360.com';
  const password = process.argv[3] || 'superadmin123';
  const name = process.argv[4] || 'Super Admin';

  if (password.length < 8) {
    console.error('❌ Password must be at least 8 characters long');
    process.exit(1);
  }

  console.log('🚀 Creating Super Admin...');
  console.log(`   Email: ${email}`);
  console.log(`   Name: ${name}`);
  console.log('');

  try {
    // Check if super admin already exists
    const existing = await prisma.user.findFirst({
      where: { isSuperAdmin: true },
    });

    if (existing) {
      console.log(`⚠️  Super admin already exists: ${existing.email}`);
      console.log(`   You can log in with: ${existing.email}`);
      console.log(`   To create another super admin, use a different email.`);
      return;
    }

    // Check if user with this email already exists
    const existingUser = await prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      console.log(`⚠️  User with email ${email} already exists.`);
      console.log(`   Promoting existing user to Super Admin...`);
      
      // Get or create default organization
      let org = await prisma.organization.findFirst({
        where: { slug: 'eagleeye-test-account' },
      });

      if (!org) {
        org = await prisma.organization.create({
          data: {
            name: 'EagleEye Test Account',
            slug: 'eagleeye-test-account',
            plan: 'enterprise',
            status: 'active',
            maxUsers: -1,
            maxProjects: -1,
            maxStorageGB: 1000,
          },
        });
        console.log('✅ Created default organization');
      }

      // Promote existing user to super admin
      const superAdmin = await prisma.user.update({
        where: { email },
        data: {
          isSuperAdmin: true,
          role: 'admin',
          organizationId: org.id,
        },
      });

      console.log('✅ User promoted to Super Admin successfully!');
      console.log(`   Email: ${superAdmin.email}`);
      console.log(`   Name: ${superAdmin.name}`);
      console.log(`   Organization: ${org.name}`);
      console.log('\n🚀 You can now log in with these credentials');
      return;
    }

    // Get or create default organization
    let org = await prisma.organization.findFirst({
      where: { slug: 'eagleeye-test-account' },
    });

    if (!org) {
      console.log('📦 Creating default organization...');
      org = await prisma.organization.create({
        data: {
          name: 'EagleEye Test Account',
          slug: 'eagleeye-test-account',
          plan: 'enterprise',
          status: 'active',
          maxUsers: -1,
          maxProjects: -1,
          maxStorageGB: 1000,
        },
      });
      console.log(`✅ Created default organization: ${org.name}`);
    } else {
      console.log(`✅ Using existing organization: ${org.name}`);
    }

    console.log('👤 Creating super admin user...');
    const passwordHash = await hashPassword(password);
    const superAdmin = await prisma.user.create({
      data: {
        name,
        email,
        password: passwordHash,
        role: 'admin',
        isSuperAdmin: true,
        organizationId: org.id,
        active: true,
      },
    });

    console.log('\n✅ Super Admin created successfully!');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('📧 Login Credentials:');
    console.log(`   Email: ${superAdmin.email}`);
    console.log(`   Password: ${password}`);
    console.log(`   Name: ${superAdmin.name}`);
    console.log(`   Organization: ${org.name}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('\n🚀 Next Steps:');
    console.log('   1. Log in with the credentials above');
    console.log('   2. Navigate to /super-admin in the app');
    console.log('   3. Or click "Super Admin" in the user menu');
    console.log('\n⚠️  Security Note:');
    console.log('   - Change the password after first login');
    console.log('   - Keep these credentials secure');
    console.log('   - Super Admin has full system access');
  } catch (error: any) {
    console.error('❌ Failed to create super admin:', error);
    if (error.code === 'P2002') {
      console.error('   Error: Email already exists. Use a different email or promote existing user.');
    }
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

// Run the script
createSuperAdmin()
  .then(() => {
    console.log('\n✨ Script completed successfully');
    process.exit(0);
  })
  .catch((error) => {
    console.error('\n💥 Script failed:', error);
    process.exit(1);
  });

