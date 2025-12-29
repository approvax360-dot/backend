#!/bin/bash

echo "=== Verifying Recurring Tasks Fix Deployment ==="
echo ""

cd /var/www/backend

echo "1. Checking source TypeScript files..."
if grep -q "recurrenceType: { in: \['daily', 'weekly', 'monthly', 'yearly'\] }" src/controllers/taskController.ts; then
  echo "   ✅ Fix found in taskController.ts"
else
  echo "   ❌ Fix NOT found in taskController.ts"
fi

if grep -q "recurrenceType: { in: \['daily', 'weekly', 'monthly', 'yearly'\] }" src/services/recurringTaskService.ts; then
  echo "   ✅ Fix found in recurringTaskService.ts"
else
  echo "   ❌ Fix NOT found in recurringTaskService.ts"
fi

echo ""
echo "2. Checking built JavaScript files..."
if [ -f "dist/controllers/taskController.js" ]; then
  if grep -q "recurrenceType.*in.*daily" dist/controllers/taskController.js; then
    echo "   ✅ Fix found in built taskController.js"
  else
    echo "   ❌ Fix NOT found in built taskController.js - NEEDS REBUILD"
  fi
else
  echo "   ❌ dist/controllers/taskController.js not found - NEEDS BUILD"
fi

if [ -f "dist/services/recurringTaskService.js" ]; then
  if grep -q "recurrenceType.*in.*daily" dist/services/recurringTaskService.js; then
    echo "   ✅ Fix found in built recurringTaskService.js"
  else
    echo "   ❌ Fix NOT found in built recurringTaskService.js - NEEDS REBUILD"
  fi
else
  echo "   ❌ dist/services/recurringTaskService.js not found - NEEDS BUILD"
fi

echo ""
echo "3. Testing query directly with Prisma..."
node test-recurring-fix.js

echo ""
echo "4. Checking PM2 process..."
pm2 show approvax360-backend | grep -E "script path|exec cwd|status"


































