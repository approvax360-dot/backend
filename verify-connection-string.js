// Verify the connection string format and help fix it
require('dotenv').config();

if (!process.env.DATABASE_URL) {
  console.log('❌ DATABASE_URL not found in .env file');
  process.exit(1);
}

const dbUrl = process.env.DATABASE_URL;
console.log('\n🔍 Connection String Analysis\n');

// Extract components
const urlMatch = dbUrl.match(/mongodb\+srv:\/\/([^:]+):([^@]+)@([^/]+)\/([^?]+)/);

if (!urlMatch) {
  console.log('❌ Invalid connection string format');
  console.log('Expected format: mongodb+srv://username:password@cluster.mongodb.net/database');
  process.exit(1);
}

const username = urlMatch[1];
const password = urlMatch[2];
const cluster = urlMatch[3];
const database = urlMatch[4];

console.log('Username:', username);
console.log('Password length:', password.length, 'characters');
console.log('Password (masked):', password.substring(0, 2) + '*'.repeat(Math.max(0, password.length - 4)) + password.substring(password.length - 2));
console.log('Cluster:', cluster);
console.log('Database:', database);

console.log('\n📝 Your password should be 10 characters, but the connection string shows', password.length, 'characters.');
console.log('\n💡 This means either:');
console.log('   1. The password in .env is incorrect (has extra characters)');
console.log('   2. The password was URL encoded (which adds extra characters)');
console.log('   3. There are spaces or hidden characters');

console.log('\n🔧 To fix this:');
console.log('   1. Open backend/.env file');
console.log('   2. Find the DATABASE_URL line');
console.log('   3. Make sure the password is exactly 10 characters (no encoding, no extra chars)');
console.log('   4. The format should be:');
console.log('      DATABASE_URL=mongodb+srv://aniketkurkute96_db_user:YOUR_10_CHAR_PASSWORD@cluster0.vrhhq25.mongodb.net/taskflow?retryWrites=true&w=majority');
console.log('\n   5. Replace YOUR_10_CHAR_PASSWORD with your actual 10-character password');

// Check if password might be URL encoded
const decodedPassword = decodeURIComponent(password);
if (decodedPassword !== password) {
  console.log('\n⚠️  WARNING: Password appears to be URL encoded!');
  console.log('   Encoded length:', password.length);
  console.log('   Decoded length:', decodedPassword.length);
  console.log('   Decoded password (masked):', decodedPassword.substring(0, 2) + '*'.repeat(Math.max(0, decodedPassword.length - 4)) + decodedPassword.substring(decodedPassword.length - 2));
  console.log('\n   If your actual password is 10 characters, use the DECODED version in your .env file');
}

