// Check if server is running
const http = require('http');

function checkServer(port, callback) {
  const req = http.get(`http://localhost:${port}/health`, (res) => {
    let data = '';
    res.on('data', chunk => data += chunk);
    res.on('end', () => {
      callback(null, { status: res.statusCode, data });
    });
  });
  
  req.on('error', (err) => {
    callback(err, null);
  });
  
  req.setTimeout(2000, () => {
    req.destroy();
    callback(new Error('Connection timeout'), null);
  });
}

console.log('🔍 Checking server status...\n');

// Check port 3001 (frontend expects this)
checkServer(3001, (err, result) => {
  if (err) {
    console.log('❌ Port 3001: Server not running');
    console.log('   Error:', err.message);
  } else {
    console.log('✅ Port 3001: Server is running!');
    console.log('   Status:', result.status);
  }
  
  // Also check port 3000 (default)
  checkServer(3000, (err, result) => {
    if (err) {
      console.log('❌ Port 3000: Server not running');
    } else {
      console.log('✅ Port 3000: Server is running!');
      console.log('   Status:', result.status);
    }
    
    console.log('\n💡 To start the server, run: npm run dev');
    console.log('   Make sure your MongoDB connection is fixed first!');
  });
});

