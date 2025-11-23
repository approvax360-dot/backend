import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';

// Get all personal tasks for the logged-in user
export const getPersonalTasks = async (req: AuthRequest, res: Response) => {
  try {
    const tasks = await prisma.personalTask.findMany({
      where: { userId: req.user!.userId },
      orderBy: { createdAt: 'desc' },
    });
    res.json(tasks);
  } catch (error) {
    res.status(500).json({ error: 'Failed to retrieve personal tasks' });
  }
};

// Create a new personal task
export const createPersonalTask = async (req: AuthRequest, res: Response) => {
  try {
    console.log('[createPersonalTask] Request received:', {
      body: req.body,
      userId: req.user?.userId,
    });
    const { title, content, dueDate, reminderAt, category, priority } = req.body;
    if (!title) {
      console.log('[createPersonalTask] Validation failed: title is required');
      return res.status(400).json({ error: 'Title is required' });
    }
    // Helper function to normalize dates - extract date part and create at UTC midnight
    const normalizeDate = (dateValue: any): Date | null => {
      if (!dateValue) return null;
      
      if (typeof dateValue === 'string') {
        // If it's a date-only string (YYYY-MM-DD), create at UTC midnight
        if (!dateValue.includes('T')) {
          const [year, month, day] = dateValue.split('-').map(Number);
          if (year && month && day) {
            return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
          }
        } else {
          // If it's an ISO string with time, extract just the date part and create at UTC midnight
          // This prevents timezone conversion issues
          const datePart = dateValue.split('T')[0]; // Get YYYY-MM-DD part
          const [year, month, day] = datePart.split('-').map(Number);
          if (year && month && day) {
            return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
          }
        }
      }
      
      // For Date objects or other formats, extract date part
      try {
        const d = new Date(dateValue);
        if (isNaN(d.getTime())) return null;
        // Extract year, month, day from the date (in UTC to avoid timezone issues)
        const year = d.getUTCFullYear();
        const month = d.getUTCMonth();
        const day = d.getUTCDate();
        return new Date(Date.UTC(year, month, day, 0, 0, 0, 0));
      } catch {
        return null;
      }
    };

    const newTask = await prisma.personalTask.create({
      data: {
        title,
        content,
        dueDate: normalizeDate(dueDate),
        // reminderAt should preserve time, so use original date
        reminderAt: reminderAt ? new Date(reminderAt) : null,
        category: category || 'task',
        priority: priority || 'medium',
        userId: req.user!.userId,
      },
    });
    console.log('[createPersonalTask] Task created successfully:', newTask.id);
    res.status(201).json(newTask);
  } catch (error) {
    console.error('[createPersonalTask] Error:', error);
    res.status(500).json({ error: 'Failed to create personal task' });
  }
};

// Update a personal task
export const updatePersonalTask = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { title, content, dueDate, reminderAt, category, priority, completed } = req.body;

    const task = await prisma.personalTask.findUnique({ where: { id } });
    if (!task || task.userId !== req.user!.userId) {
      return res.status(404).json({ error: 'Task not found or access denied' });
    }

    // Helper function to normalize dates - extract date part and create at UTC midnight
    const normalizeDate = (dateValue: any): Date | null => {
      if (!dateValue) return null;
      
      if (typeof dateValue === 'string') {
        // If it's a date-only string (YYYY-MM-DD), create at UTC midnight
        if (!dateValue.includes('T')) {
          const [year, month, day] = dateValue.split('-').map(Number);
          if (year && month && day) {
            return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
          }
        } else {
          // If it's an ISO string with time, extract just the date part and create at UTC midnight
          // This prevents timezone conversion issues
          const datePart = dateValue.split('T')[0]; // Get YYYY-MM-DD part
          const [year, month, day] = datePart.split('-').map(Number);
          if (year && month && day) {
            return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
          }
        }
      }
      
      // For Date objects or other formats, extract date part
      try {
        const d = new Date(dateValue);
        if (isNaN(d.getTime())) return null;
        // Extract year, month, day from the date (in UTC to avoid timezone issues)
        const year = d.getUTCFullYear();
        const month = d.getUTCMonth();
        const day = d.getUTCDate();
        return new Date(Date.UTC(year, month, day, 0, 0, 0, 0));
      } catch {
        return null;
      }
    };

    const updatedTask = await prisma.personalTask.update({
      where: { id },
      data: {
        title,
        content,
        dueDate: normalizeDate(dueDate),
        // reminderAt should preserve time, so use original date
        reminderAt: reminderAt ? new Date(reminderAt) : null,
        category,
        priority,
        completed,
      },
    });
    res.json(updatedTask);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update personal task' });
  }
};

// Delete a personal task
export const deletePersonalTask = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const task = await prisma.personalTask.findUnique({ where: { id } });

    if (!task || task.userId !== req.user!.userId) {
      return res.status(404).json({ error: 'Task not found or access denied' });
    }

    await prisma.personalTask.delete({ where: { id } });
    res.status(204).send();
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete personal task' });
  }
};
