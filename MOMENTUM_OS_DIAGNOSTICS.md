# Momentum OS Diagnostics & Testing Guide

## Overview

This guide helps you verify that Momentum OS is working correctly and collecting data as expected.

## 🔍 Diagnostic Tools Created

### 1. Public Health Check Endpoint (No Auth Required)

**Endpoint:** `GET /api/momentum/health`

**Access:** Public (no authentication required)

**What it checks:**
- ✅ Prisma client recognition of Momentum models
- ✅ Database table existence
- ✅ Basic system health

**Usage:**
```bash
# In browser or curl (no token needed)
GET http://localhost:3001/api/momentum/health
```

**Response Example:**
```json
{
  "timestamp": "2026-01-27T19:45:00.000Z",
  "status": "ok",
  "summary": "Momentum OS system is healthy",
  "checks": {
    "prismaClient": {
      "momentumSignal": true,
      "momentumBadge": true,
      "status": "ok"
    },
    "databaseTables": {
      "status": "ok",
      "momentumSignalTable": { "exists": true, "recordCount": 45 },
      "momentumBadgeTable": { "exists": true, "recordCount": 3 }
    }
  },
  "errors": [],
  "recommendations": []
}
```

### 2. Diagnostic API Endpoint (Requires Auth)

**Endpoint:** `GET /api/momentum/diagnostic`

**Access:** Requires authentication (any user can access their own diagnostic)

**How to get a token:**
1. Login via `POST /api/auth/login` with your credentials
2. Copy the `token` from the response
3. Include it in the request: `Authorization: Bearer <your-token>`

**What it checks:**
- ✅ Prisma client recognition of Momentum models
- ✅ Database table existence
- ✅ User's signal data (count, types, recent activity)
- ✅ User's badges
- ✅ Organization-wide stats (if admin)
- ✅ Provides recommendations for fixing issues

**Usage:**
```bash
# Option 1: Using curl
curl -H "Authorization: Bearer YOUR_TOKEN" http://localhost:3001/api/momentum/diagnostic

# Option 2: In browser DevTools (after logging in)
# The frontend automatically includes the token from localStorage

# Option 3: In Postman
# Add header: Authorization: Bearer <your-token>
```

**Getting your token:**
```bash
# Login first to get token
curl -X POST http://localhost:3001/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"your@email.com","password":"yourpassword"}'

# Response will include a "token" field - use that in the Authorization header
```

**Response Example:**
```json
{
  "timestamp": "2026-01-27T19:45:00.000Z",
  "userId": "user-123",
  "status": "ok",
  "summary": "Momentum OS is working correctly",
  "checks": {
    "prismaClient": {
      "momentumSignal": true,
      "momentumBadge": true,
      "status": "ok"
    },
    "databaseTables": {
      "status": "ok",
      "momentumSignalTable": { "exists": true, "recordCount": 45 },
      "momentumBadgeTable": { "exists": true, "recordCount": 3 }
    }
  },
  "data": {
    "userSignals": {
      "total": 45,
      "signalsByType": {
        "task_created": 12,
        "comment_added": 8,
        "fast_ack": 5
      },
      "recentSignals": [...]
    },
    "userBadges": {
      "total": 3,
      "badges": [...]
    }
  },
  "errors": [],
  "recommendations": []
}
```

### 3. Test Script for Signal Recording

**File:** `Backend/test-momentum-signals.js`

**What it does:**
- Checks Prisma client recognition
- Verifies database tables exist
- Tests recording a signal
- Verifies the signal was saved
- Shows existing signals and badges
- Cleans up test data

**Usage:**
```bash
cd Backend
node test-momentum-signals.js [userId]
```

**Example:**
```bash
# Test with specific user
node test-momentum-signals.js 1ccdaf58-f165-4a9d-9134-271e9bbec705

# Test with first available user
node test-momentum-signals.js
```

**Expected Output:**
```
🔍 Momentum OS Signal Recording Test
============================================================

1️⃣ Checking Prisma client recognition...
   momentumSignal: ✅ Found
   momentumBadge: ✅ Found

2️⃣ Checking database tables...
   momentum_signals table: ✅ Exists (45 records)
   momentum_badges table: ✅ Exists (3 records)

3️⃣ Finding test user...
   ✅ Using user: John Doe (john@example.com)

4️⃣ Checking existing signals...
   Total signals for user: 45
   Recent signals:
     1. task_created (2026-01-27T19:30:00.000Z)
     2. comment_added (2026-01-27T19:25:00.000Z)

5️⃣ Testing signal recording...
   ✅ Signal recorded successfully!

6️⃣ Verifying signal was recorded...
   ✅ Signal verification successful!

7️⃣ Cleaning up test signal...
   ✅ Test signal deleted

8️⃣ Testing badge system...
   Total badges: 3
   Badges:
     1. Clarity Crafter (clarity_crafter) - 2026-01-20T10:00:00.000Z

✅ All tests passed! Momentum OS is working correctly.
```

### 4. Prisma Model Check Script

**File:** `Backend/check-prisma-models.js`

**What it does:**
- Quickly checks if Prisma client recognizes Momentum models
- Verifies database tables are accessible

**Usage:**
```bash
cd Backend
node check-prisma-models.js
```

### 5. Enhanced Error Logging

**What was improved:**
- ✅ More detailed error messages in `momentumService.ts`
- ✅ Error codes and context included in logs
- ✅ Development mode stack traces
- ✅ Warnings for missing tables with fix instructions

**Where to check logs:**
- Backend console output
- Look for `[Momentum]` prefixed messages

## 🚨 Common Issues & Fixes

### Issue 1: "Momentum tables not available"

**Symptoms:**
- Diagnostic shows `prismaClient.status: "error"`
- Test script fails at step 1

**Fix:**
```bash
cd Backend
npx prisma generate
npx prisma db push
```

### Issue 2: "Tables do not exist in database"

**Symptoms:**
- Diagnostic shows `databaseTables.status: "error"`
- Error code: `P2021`

**Fix:**
```bash
cd Backend
npx prisma db push
```

### Issue 3: "No signals recorded yet"

**Symptoms:**
- Diagnostic shows `userSignals.total: 0`
- But you've created tasks

**Possible causes:**
1. Signals are being recorded but for different user
2. Signal recording is failing silently (check backend logs)
3. Tasks were created before Momentum OS was set up

**Check:**
- Look for `[Momentum] Failed to record signal` in backend logs
- Verify you're checking the correct user ID
- Create a new task and check if signal appears

### Issue 4: "Badges not being awarded"

**Symptoms:**
- Signals exist but no badges

**How badges work:**
- Badges are evaluated when `buildMomentumSummary()` is called
- This happens when user visits dashboard and calls `/api/momentum/me`
- Badges require specific signal counts:
  - **Clarity Crafter**: 10+ tasks created, 80%+ with clear descriptions
  - **Momentum Starter**: 15+ signals in last 14 days
  - **Signal Sender**: 5+ comments added
  - **Flow Catalyst**: 3+ tasks forwarded
  - **Time Steward**: 2+ due date approvals

**Fix:**
- Visit the user dashboard to trigger badge evaluation
- Or manually call `/api/momentum/me` endpoint

## 📊 Signal Types Being Recorded

Momentum OS records these signals:

1. **TASK_CREATED** - When a task is created
2. **CLEAR_CREATION** - When task has description ≥40 chars
3. **TASK_COMPLETED** - When task is completed
4. **COMMENT_ADDED** - When a comment is added
5. **FAST_ACK** - When task status changed to in_progress within 24 hours
6. **TASK_FORWARDED** - When task is forwarded
7. **TASK_RESUBMITTED** - When task is resubmitted
8. **DUE_DATE_REQUESTED** - When due date change is requested
9. **DUE_DATE_APPROVED** - When due date change is approved

## 🔧 Verification Steps

### Step 1: Check Prisma Client
```bash
cd Backend
node check-prisma-models.js
```

Expected: Both models should be ✅ Found

### Step 2: Run Full Test
```bash
cd Backend
node test-momentum-signals.js
```

Expected: All 8 steps should pass

### Step 3: Check Public Health Endpoint
```bash
# No authentication needed
curl http://localhost:3001/api/momentum/health

# Or in browser:
http://localhost:3001/api/momentum/health
```

Expected: `status: "ok"` with basic system info

### Step 4: Check Diagnostic Endpoint (Requires Auth)
```bash
# First, get your token by logging in
curl -X POST http://localhost:3001/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"your@email.com","password":"yourpassword"}'

# Then use the token
curl -H "Authorization: Bearer YOUR_TOKEN" \
  http://localhost:3001/api/momentum/diagnostic

# Or in browser (after logging in):
http://localhost:5173/my-performance
```

Expected: `status: "ok"` with detailed user data

### Step 4: Create Test Task
1. Create a new task with a description (≥40 chars)
2. Check diagnostic endpoint again
3. Verify new signals appear

## 📝 Next Steps

If diagnostics show issues:

1. **If Prisma models not found:**
   ```bash
   cd Backend
   npx prisma generate
   ```

2. **If tables don't exist:**
   ```bash
   cd Backend
   npx prisma db push
   ```

3. **If signals not recording:**
   - Check backend logs for `[Momentum]` errors
   - Verify user ID is correct
   - Check database connection

4. **If badges not appearing:**
   - Visit user dashboard to trigger evaluation
   - Check if user meets badge criteria
   - Verify badge evaluation is running (check logs)

## 🎯 Success Criteria

Momentum OS is working correctly if:

✅ Diagnostic endpoint returns `status: "ok"`  
✅ Test script passes all 8 steps  
✅ Signals are being recorded (check after creating tasks)  
✅ Badges are being awarded (when criteria met)  
✅ No errors in backend logs with `[Momentum]` prefix  

---

## 🔄 Backfilling Signals for Existing Tasks

If you have existing tasks that were created before Momentum OS was fully set up, you can backfill signals for them:

### Backfill Script

**File:** `Backend/backfill-momentum-signals.js`

**Usage:**
```bash
cd Backend

# Dry run (see what would be recorded without making changes)
node backfill-momentum-signals.js --dry-run

# Actually record signals
node backfill-momentum-signals.js

# Backfill only tasks created after a specific date
node backfill-momentum-signals.js --since-date 2026-01-15
```

**What it does:**
- Finds all tasks created since a date (default: Jan 1, 2026)
- Records `TASK_CREATED` signals for each task
- Records `CLEAR_CREATION` signals for tasks with descriptions ≥40 chars
- Records `TASK_COMPLETED` signals for completed tasks
- Records `FAST_ACK` signals for tasks started within 24 hours
- Records `COMMENT_ADDED` signals for all comments
- Skips signals that already exist (prevents duplicates)

**Example Output:**
```
📊 Backfill Summary:
   TASK_CREATED signals: 632
   CLEAR_CREATION signals: 473
   TASK_COMPLETED signals: 0
   FAST_ACK signals: 332
   COMMENT_ADDED signals: 625
```

---

**Need help?** Check the diagnostic endpoint first - it provides specific recommendations for your setup.
