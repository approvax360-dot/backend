# Individual Subtask Review System - Implementation Complete

## Overview
Implemented a comprehensive individual subtask review system where task owners can approve or request changes on each subtask independently before submitting the main task for approval.

## Database Schema Changes

### Subtask Model (prisma/schema.prisma)
Added review fields:
- `reviewStatus`: String - "not_submitted", "pending_review", "approved", "revision_needed"
- `reviewedBy`: String - User ID who reviewed
- `reviewedByUser`: User relation - Reviewer details  
- `reviewedAt`: DateTime - When reviewed
- `reviewComments`: String - Feedback from reviewer
- `revisionCount`: Int - Number of times sent back for changes
- `submittedForReviewAt`: DateTime - When submitted for review
- `reviewHistory`: Json[] - Timeline of review events

### User Model
Added relation:
- `reviewedSubtasks`: Subtask[] - Subtasks reviewed by this user

## API Endpoints

### Subtask Review Endpoints (Backend/src/controllers/subtaskReviewController.ts)

1. **POST `/api/subtasks/:id/submit-for-review`**
   - Submits completed subtask for task owner's review
   - Auto-called when subtask marked as completed (if parent requires approval)
   - Sets status to `pending_review`

2. **POST `/api/subtasks/:id/approve`**
   - Task owner approves a subtask
   - Body: `{ comments?: string }`
   - Sets status to `approved`
   - Notifies subtask assignee

3. **POST `/api/subtasks/:id/request-changes`**
   - Task owner requests changes on a subtask
   - Body: `{ comments: string }` (required)
   - Sets status to `revision_needed`
   - Resets subtask to `in_progress`
   - Increments `revisionCount`
   - Notifies subtask assignee with feedback

4. **GET `/api/subtasks/pending-review`**
   - Returns all subtasks pending review for current user's tasks

### Updated Task Endpoints

**POST `/api/tasks/:id/complete`** (Backend/src/controllers/taskController.ts)
- Now checks if ALL subtasks are individually approved
- Rejects if any subtask is:
  - `pending_review` (needs owner approval)
  - `revision_needed` (needs assignee to fix and resubmit)
  - `not_submitted` (needs to be completed)

## Workflow

```
┌─────────────────────────────────────────────────────────────┐
│ 1. Subtask Creation & Assignment                            │
│    Task Owner (B) → Creates subtasks → Assigns to (C,D,E)  │
└─────────────────────────────────────────────────────────────┘
                           ↓
┌─────────────────────────────────────────────────────────────┐
│ 2. Subtask Completion                                        │
│    Assignee completes subtask                               │
│    → Status: completed                                       │
│    → If parent requires approval:                           │
│       reviewStatus: "pending_review" (auto)                 │
│    → Notification sent to task owner                        │
└─────────────────────────────────────────────────────────────┘
                           ↓
┌─────────────────────────────────────────────────────────────┐
│ 3. Task Owner Review (Individual per subtask)              │
│                                                             │
│    Option A: Approve                                        │
│    → POST /subtasks/:id/approve                            │
│    → reviewStatus: "approved"                              │
│    → Assignee notified                                     │
│                                                             │
│    Option B: Request Changes                                │
│    → POST /subtasks/:id/request-changes                    │
│    → reviewStatus: "revision_needed"                       │
│    → Subtask status: "in_progress"                         │
│    → Assignee gets feedback                                │
└─────────────────────────────────────────────────────────────┘
                           ↓
┌─────────────────────────────────────────────────────────────┐
│ 4. Rework (if changes requested)                            │
│    Assignee makes corrections                               │
│    → Completes again                                        │
│    → Auto-submits for review again                          │
│    → reviewStatus: "pending_review"                        │
│    → revisionCount incremented                             │
└─────────────────────────────────────────────────────────────┘
                           ↓
┌─────────────────────────────────────────────────────────────┐
│ 5. Main Task Submission                                     │
│    When ALL subtasks are "approved":                        │
│    → POST /tasks/:id/complete                              │
│    → Main task submits for approval                         │
│                                                             │
│    If any subtask NOT approved:                            │
│    → Error with details of unapproved subtasks             │
└─────────────────────────────────────────────────────────────┘
```

## Key Features

1. **Individual Accountability**
   - Each subtask approved/rejected separately
   - Clear audit trail per subtask

2. **Quality Control**
   - Can approve some, reject others
   - Specific feedback per subtask

3. **Rework Support**
   - Send individual subtasks back for revision
   - Track revision count
   - Full review history

4. **Progress Visibility**
   - See X/Y subtasks approved
   - Filter by review status

5. **Notifications**
   - Assignee notified when approved
   - Assignee notified with feedback when rejected
   - Task owner notified when subtask submitted

## Review Status States

- `not_submitted`: Subtask not yet completed or doesn't need review
- `pending_review`: Completed, waiting for task owner to approve/reject
- `approved`: Task owner approved the work
- `revision_needed`: Task owner requested changes

## Auto-Submission Logic

When a subtask is marked as `completed`:
1. Check if parent task has approval type (not 'none')
2. If yes: Automatically set `reviewStatus` to `pending_review`
3. Record in `reviewHistory` as 'auto_submitted'
4. Set `submittedForReviewAt` timestamp

## Frontend Integration Points

### Required UI Components (To Be Implemented)

1. **Subtask Card Enhancement**
   - Show review status badge
   - "Approve" and "Request Changes" buttons for task owner
   - Review history timeline
   - Feedback display

2. **Task Detail Page**
   - Subtasks review dashboard
   - Progress: "X/Y subtasks approved"
   - Filter by review status
   - Bulk actions (future)

3. **Notifications**
   - Real-time alerts for review actions
   - Email notifications (optional)

## Migration Notes

1. **No data migration needed** - New fields have defaults:
   - `reviewStatus`: "not_submitted"
   - `revisionCount`: 0
   - `reviewHistory`: []

2. **Backward Compatibility**
   - Existing subtasks work normally
   - Review only applies if parent task requires approval

3. **Old Review Endpoint**
   - `POST /tasks/:id/review-subtasks` still exists
   - Now returns summary instead of marking all reviewed
   - Use individual endpoints for actual review

## Testing

### Test Scenario 1: Happy Path
1. Create task with 360° approval
2. Create 3 subtasks, assign to different users
3. Complete all 3 subtasks → Auto-submit for review
4. Task owner approves all 3
5. Task owner completes task → Success

### Test Scenario 2: Revision Flow
1. Create task with specific approval
2. Create 2 subtasks
3. Complete both → Auto-submit for review
4. Task owner approves subtask 1
5. Task owner requests changes on subtask 2 with comments
6. Assignee of subtask 2 makes changes, completes again
7. Task owner approves subtask 2 (revision 1)
8. Task owner completes task → Success

### Test Scenario 3: Blocked Submission
1. Create task with approval
2. Create 2 subtasks
3. Complete subtask 1 → pending review
4. Try to complete main task → Error: "1 subtask pending review"
5. Approve subtask 1
6. Subtask 2 still not completed
7. Try to complete main task → Error: "1 subtask not completed"

## Next Steps (Frontend)

1. Update subtask components to show review status
2. Add approve/reject buttons for task owners
3. Add review status filters
4. Update task status display to show "pending review" state
5. Add notifications UI
6. Add review history timeline

## Commands to Apply Changes

```bash
# Stop backend
pm2 stop approvax360-backend  # or Ctrl+C if running in terminal

# Generate Prisma client
npx prisma generate

# Push schema to database
npx prisma db push --accept-data-loss

# Rebuild
npm run build

# Restart
pm2 restart approvax360-backend
# OR
npm run dev
```
