/**
 * Script to cleanup duplicate recurring task instances created today
 * Usage: node scripts/cleanup-duplicates.js <admin-email> <admin-password>
 */

const axios = require('axios');

const API_BASE_URL = process.env.API_URL || 'http://localhost:3001/api';

async function cleanupDuplicates() {
  try {
    const email = process.argv[2] || 'admin@example.com';
    const password = process.argv[3] || 'password';

    console.log('🔐 Logging in as admin...');
    
    // Step 1: Login to get token
    const loginResponse = await axios.post(`${API_BASE_URL}/auth/login`, {
      email,
      password,
    });

    const token = loginResponse.data.token;
    if (!token) {
      console.error('❌ Login failed. Please check your credentials.');
      process.exit(1);
    }

    console.log('✅ Login successful\n');

    // Step 2: Call cleanup endpoint
    console.log('🧹 Starting cleanup of duplicate instances...');
    
    const cleanupResponse = await axios.post(
      `${API_BASE_URL}/tasks/cleanup-duplicate-instances`,
      {},
      {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      }
    );

    const result = cleanupResponse.data;
    
    console.log('\n📊 Cleanup Results:');
    console.log(`   ✅ Success: ${result.success}`);
    console.log(`   🗑️  Deleted: ${result.deleted} duplicate instance(s)`);
    console.log(`   ✅ Kept: ${result.kept} instance(s)`);
    console.log(`   📦 Total Found: ${result.totalFound}`);
    console.log(`   📋 Groups Processed: ${result.groupsProcessed}`);
    
    if (result.details && result.details.length > 0) {
      console.log('\n📝 Details:');
      result.details.forEach((detail, index) => {
        console.log(`   ${index + 1}. Parent: ${detail.parentTaskId}`);
        console.log(`      Start Date: ${detail.startDate}`);
        console.log(`      Kept: ${detail.kept}`);
        console.log(`      Deleted: ${detail.deleted.join(', ')}`);
      });
    }
    
    console.log(`\n✅ ${result.message}`);
    
  } catch (error) {
    console.error('\n❌ Error:', error.response?.data || error.message);
    if (error.response?.status === 403) {
      console.error('   Access denied. Make sure you are logged in as admin.');
    }
    process.exit(1);
  }
}

// Run the cleanup
cleanupDuplicates();
