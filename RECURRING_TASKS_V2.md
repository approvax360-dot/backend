# Recurring Tasks System V2 - Clean Implementation

## Overview

This is a fresh, simplified implementation of the recurring tasks system. The old system has been completely reset, and this new version provides a clean foundation.

## Key Principles

1. **Parent Task = Template**
   - Has `recurrenceType` (daily, weekly, monthly, yearly)
   - Has `recurrenceRule` (JSON string with configuration)
   - Has `nextRecurrenceDate` (when to create next instance)
   - Has `parentTaskId = null`

2. **Child Tasks = Instances**
   - Have `parentTaskId` pointing to parent
   - Inherit most fields from parent (title, description, assignee, etc.)
   - Have their own dates (startDate, dueDate)
   - Have `recurrenceType = null` (only parent has recurrence)

3. **Simple State Management**
   - **Active**: `recurrenceType` is not null
   - **Stopped**: `recurrenceType` is null
   - No soft-delete complexity - just clear `recurrenceType` to stop

## Architecture

### Files

- `backend/src/services/recurringTaskServiceV2.ts` - New clean service
- `backend/src/controllers/taskController.ts` - Updated to use V2 service
- `backend/scripts/verify-recurring-cleanup.ts` - Verification script

### Key Functions

#### `processRecurringTasks()`
Main function called by cron job. Finds all parent tasks with `nextRecurrenceDate <= today` and creates new instances.

#### `createRecurringTaskInstance(parentTask)`
Creates a new task instance from a parent task, inheriting most fields and setting new dates.

#### `calculateNextRecurrenceDate(currentDate, recurrenceType, rule, organizationId)`
Calculates when the next instance should be created based on recurrence type and rule.

#### `stopRecurringTask(taskId, userId)`
Stops a recurring task by clearing all recurrence fields.

## Usage

### 1. Force Stop All Existing Recurring Tasks

First, clean up the old system:

```bash
POST /api/tasks/recurring/force-stop-all
Authorization: Bearer <admin-token>
```

This will:
- Clear all `recurrenceType`, `recurrenceRule`, `nextRecurrenceDate`
- Clear all `parentTaskId` from child tasks
- Set `recurrenceActive = false`

### 2. Verify Cleanup

Run the verification script:

```bash
cd backend
npx ts-node scripts/verify-recurring-cleanup.ts
```

This will show you if any recurring task data still exists.

### 3. Create a New Recurring Task

When creating a task, set:
- `recurrenceType`: 'daily' | 'weekly' | 'monthly' | 'yearly'
- `recurrenceRule`: JSON string with configuration
- `nextRecurrenceDate`: Calculated automatically

Example recurrence rule:
```json
{
  "interval": 1,
  "weekdays": ["MO", "WE", "FR"],
  "ends": "never",
  "durationDays": 3
}
```

### 4. Process Recurring Tasks (Cron Job)

Set up a cron job to call `processRecurringTasks()` daily:

```typescript
import { processRecurringTasks } from './services/recurringTaskServiceV2';

// Run daily at midnight
cron.schedule('0 0 * * *', async () => {
  await processRecurringTasks();
});
```

### 5. Stop a Recurring Task

```typescript
import { stopRecurringTask } from './services/recurringTaskServiceV2';

await stopRecurringTask(taskId, userId);
```

## Recurrence Rule Format

```typescript
interface RecurrenceRule {
  interval?: number;        // Every N days/weeks/months (default: 1)
  weekdays?: string[];     // ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] for weekly
  monthlyDay?: number;      // Day of month (1-31) for monthly
  ends?: 'never' | 'on_date' | 'after';
  endDate?: string;        // ISO date string (if ends === 'on_date')
  occurrences?: number;     // Number of occurrences (if ends === 'after')
  durationDays?: number;   // Task completion duration in days
}
```

## Migration from Old System

1. Run force-stop-all endpoint to clean up
2. Verify cleanup with verification script
3. Update your code to use `recurringTaskServiceV2` instead of `recurringTaskService`
4. Test creating new recurring tasks
5. Set up cron job for processing

## Benefits of V2

1. **Simpler**: No soft-delete complexity
2. **Clearer**: Parent = template, Child = instance
3. **Easier to debug**: Clear state (active = has recurrenceType, stopped = null)
4. **Better organized**: All logic in one service file
5. **Type-safe**: Proper TypeScript interfaces

## Next Steps

1. ✅ Force stop all existing recurring tasks
2. ✅ Verify cleanup
3. ⏳ Update task creation to use V2
4. ⏳ Update task controllers to use V2
5. ⏳ Set up cron job
6. ⏳ Test end-to-end


