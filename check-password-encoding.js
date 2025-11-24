// Helper script to check if password needs URL encoding
require('dotenv').config();

if (!process.env.DATABASE_URL) {
  console.log('❌ DATABASE_URL not found in .env file');
  process.exit(1);
}

// Extract password from connection string
const urlMatch = process.env.DATABASE_URL.match(/mongodb\+srv:\/\/([^:]+):([^@]+)@/);

if (!urlMatch) {
  console.log('❌ Could not parse DATABASE_URL');
  process.exit(1);
}

const username = urlMatch[1];
const password = urlMatch[2];

console.log('\n🔍 Password Analysis\n');
console.log('Username:', username);
console.log('Password length:', password.length);
console.log('Password (first 3 chars):', password.substring(0, 3) + '...');

// Check for special characters that need encoding
const specialChars = ['@', '#', '%', '&', '+', '=', '?', '/', ':', ';'];
const foundChars = specialChars.filter(char => password.includes(char));

if (foundChars.length > 0) {
  console.log('\n⚠️  WARNING: Password contains special characters that may need URL encoding:');
  foundChars.forEach(char => {
    const encoded = encodeURIComponent(char);
    console.log(`   "${char}" should be encoded as "${encoded}"`);
  });
  console.log('\n💡 If authentication is failing, try URL encoding these characters in your password.');
  console.log('   Example: If password is "pass@word", use "pass%40word" in the connection string.');
} else {
  console.log('\n✅ Password does not contain special characters that require encoding.');
}

console.log('\n📝 To URL encode your entire password, use:');
console.log('   encodeURIComponent("your-password")');
console.log('\n   Or manually replace:');
console.log('   @ → %40');
console.log('   # → %23');
console.log('   % → %25');
console.log('   & → %26');
console.log('   + → %2B');
console.log('   = → %3D');

