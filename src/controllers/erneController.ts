import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { processConversationalInput } from '../services/erneService';
import { createTaskFromERNESlots } from '../services/erneTaskService';
import { sessionStorage } from '../utils/taskSlotMemory';
import { textToSpeech, isTTSAvailable } from '../services/elevenLabsService';
import prisma from '../database';

/**
 * Parse user input (single-shot)
 * POST /api/erne/parse
 */
export const parseInput = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { input, selectedProjectId, selectedFolderId } = req.body;
    const userId = req.user?.userId || req.user?.id;
    const organizationId = req.user?.organizationId;

    if (!input || typeof input !== 'string') return void res.status(400).json({ error: 'Input is required' });
    if (!userId || !organizationId) return void res.status(401).json({ error: 'Authentication required' });

    const result = await processConversationalInput(
      input,
      userId,
      organizationId,
      null,
      selectedProjectId || null,
      selectedFolderId || null
    );

    res.json({
      slots: result.slots,
      summary: result.summary,
      question: result.question,
      canProceed: result.canProceed,
      checklistSuggestions: result.checklistSuggestions || [],
    });
  } catch (error: any) {
    console.error('ERNE parse error:', error);
    res.status(500).json({
      error: 'Failed to parse input',
      message: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
};

/**
 * Create task from slots (single-shot)
 * POST /api/erne/create
 */
export const createTaskFromSlots = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { slots } = req.body;
    const userId = req.user?.userId || req.user?.id;
    const organizationId = req.user?.organizationId;

    if (!slots || !slots.title) return void res.status(400).json({ error: 'Title is required' });
    if (!userId || !organizationId) return void res.status(401).json({ error: 'Authentication required' });

    const erneSlots = {
      title: slots.title || '',
      description: slots.description || '',
      assigneeId: slots.assigneeId || undefined,
      dueDate: slots.dueDate || undefined,
      projectId: slots.projectId || undefined,
      folderId: slots.folderId || undefined,
      approvalType: slots.approvalType || '360',
      priority: slots.priority || 'medium',
      departmentId: slots.departmentId || undefined,
      amount: slots.amount || undefined,
      checklistItems: slots.checklistItems || [],
    };

    const io = req.app.get('io');
    const result = await createTaskFromERNESlots(erneSlots, userId, organizationId, io);

    res.status(201).json({
      success: true,
      id: result.task.id,
      task: result.task,
      checklistItems: result.checklistItems,
      message: 'Task created successfully via ERNE',
    });
  } catch (error: any) {
    console.error('ERNE create task error:', error);
    res.status(500).json({
      error: 'Failed to create task',
      message: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
};

/**
 * Process conversational input (multi-turn)
 * POST /api/erne/process-conversational
 */
export const processConversational = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    console.log(`[ERNE Process] Route hit - Method: ${req.method}, Path: ${req.path}, OriginalUrl: ${req.originalUrl}`);
    const { userInput, sessionId, projectId, folderId } = req.body;
    const userId = req.user?.userId || req.user?.id;
    const organizationId = req.user?.organizationId;

    if (!userInput || typeof userInput !== 'string') {
      console.log('[ERNE Process] Validation failed: userInput missing or invalid');
      return void res.status(400).json({ error: 'userInput is required' });
    }
    if (!userId || !organizationId) {
      console.log('[ERNE Process] Validation failed: Authentication required');
      return void res.status(401).json({ error: 'Authentication required' });
    }

    console.log(`[ERNE Process] Request - sessionId: ${sessionId || 'NEW'}, userInput length: ${userInput.length}`);
    const result = await processConversationalInput(
      userInput,
      userId,
      organizationId,
      sessionId || null,
      projectId || null,
      folderId || null
    );

    console.log(`[ERNE Process] Response - sessionId: ${result.sessionId}, canProceed: ${result.canProceed}`);
    res.json({
      sessionId: result.sessionId,
      slots: result.slots,
      summary: result.summary,
      question: result.question,
      canProceed: result.canProceed,
      checklistSuggestions: result.checklistSuggestions || [],
      conversationHistory: result.conversationHistory || [],
      dueDateAdjustment: result.dueDateAdjustment,
      aiError: result.aiError || null,
      errors: result.errors || [],
      warnings: result.warnings || [],
    });
  } catch (error: any) {
    console.error('[ERNE Conversational] Processing error:', error);
    res.status(500).json({
      error: 'Failed to process conversational input',
      message: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
};

/**
 * Confirm and create task from conversation
 * POST /api/erne/confirm-conversational
 */
export const confirmConversational = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { sessionId, checklistItems } = req.body;
    const userId = req.user?.userId || req.user?.id;
    const organizationId = req.user?.organizationId;

    if (!sessionId) return void res.status(400).json({ error: 'sessionId is required' });
    if (!userId || !organizationId) return void res.status(401).json({ error: 'Authentication required' });

    console.log(`[ERNE Confirm] Looking for session: ${sessionId}`);
    const slotMemory = sessionStorage.get(sessionId);
    if (!slotMemory) {
      console.error(`[ERNE Confirm] Session not found: ${sessionId}`);
      console.log(`[ERNE Confirm] Session exists check:`, sessionStorage.exists(sessionId));
      return void res.status(404).json({ error: 'Session not found or expired' });
    }
    console.log(`[ERNE Confirm] Session found: ${sessionId}`);

    if (!slotMemory.isReady()) {
      const missing = slotMemory.getMissingCritical();
      return void res.status(400).json({
        error: 'Cannot create task: missing required fields',
        missingFields: missing,
      });
    }

    const slots = slotMemory.getState();

    if (!slots.title.value || !slots.assigneeId.value || !slots.dueDate.value) {
      return void res.status(400).json({
        error: 'Missing required fields: title, assigneeId, and dueDate are required',
      });
    }

    // Validate assigneeId exists
    const assignee = await prisma.user.findFirst({
      where: {
        id: slots.assigneeId.value,
        organizationId: organizationId,
      },
    });
    if (!assignee) {
      return void res.status(400).json({
        error: 'Invalid assignee',
        message: `User ${slots.assigneeId.value} not found in your organization`,
      });
    }

    // Resolve project/department IDs from names when IDs are missing.
    // This ensures task detail cards can show linked project/department instead of "—".
    let resolvedProjectId = slots.projectId.value || null;
    let resolvedDepartmentId = slots.departmentId.value || null;

    if (!resolvedProjectId && slots.projectName.value) {
      const projectName = String(slots.projectName.value).trim();
      const project = await prisma.project.findFirst({
        where: {
          organizationId,
          OR: [
            { name: { contains: projectName, mode: 'insensitive' } },
            { name: { contains: projectName.split(' ')[0], mode: 'insensitive' } },
          ],
        },
        select: { id: true, name: true },
      });
      if (project) {
        resolvedProjectId = project.id;
        console.log(`[ERNE Confirm] Resolved projectName "${projectName}" -> ${project.id} (${project.name})`);
      } else {
        console.log(`[ERNE Confirm] Could not resolve projectName "${projectName}" to projectId`);
      }
    }

    if (!resolvedDepartmentId && slots.departmentName?.value) {
      const departmentName = String(slots.departmentName.value).trim();
      const department = await prisma.department.findFirst({
        where: {
          organizationId,
          isDiscontinued: false,
          OR: [
            { name: { contains: departmentName, mode: 'insensitive' } },
            { name: { contains: departmentName.split(' ')[0], mode: 'insensitive' } },
          ],
        },
        select: { id: true, name: true },
      });
      if (department) {
        resolvedDepartmentId = department.id;
        console.log(`[ERNE Confirm] Resolved departmentName "${departmentName}" -> ${department.id} (${department.name})`);
      } else {
        console.log(`[ERNE Confirm] Could not resolve departmentName "${departmentName}" to departmentId`);
      }
    }

    // Fallback: infer department from assignee if still missing
    if (!resolvedDepartmentId && assignee.departmentId) {
      resolvedDepartmentId = assignee.departmentId;
      console.log(`[ERNE Confirm] Fallback department from assignee -> ${resolvedDepartmentId}`);
    }

    // Normalize checklist payload from request first
    const requestedChecklist = Array.isArray(checklistItems)
      ? checklistItems
          .map((item: any) => ({
            title: typeof item?.title === 'string' ? item.title.trim() : '',
            assigneeId: item?.assigneeId || undefined,
          }))
          .filter((item: any) => item.title.length > 0)
      : [];

    // Fallback to checklist stored in conversational slot memory if request payload is empty
    const slotChecklist = Array.isArray(slots.checklistItems?.value)
      ? slots.checklistItems.value
          .map((item: any) => ({
            title: typeof item?.title === 'string' ? item.title.trim() : '',
            assigneeId: item?.assigneeId || undefined,
          }))
          .filter((item: any) => item.title.length > 0)
      : [];

    const finalChecklistItems = requestedChecklist.length > 0 ? requestedChecklist : slotChecklist;

    const erneSlots = {
      title: slots.title.value || '',
      description: slots.description.value || '',
      assigneeId: slots.assigneeId.value!, // Already validated above
      dueDate: slots.dueDate.value!, // Already validated above
      projectId: resolvedProjectId || undefined,
      folderId: slots.folderId.value || undefined,
      approvalType: slots.approvalType.value || '360',
      priority: slots.priority.value || 'medium',
      departmentId: resolvedDepartmentId || undefined,
      amount: slots.amount.value || undefined,
      checklistItems: finalChecklistItems,
    };

    console.log('[ERNE Confirm] Final linked IDs for create:', {
      projectName: slots.projectName.value || null,
      projectId: erneSlots.projectId || null,
      departmentName: slots.departmentName?.value || null,
      departmentId: erneSlots.departmentId || null,
      assigneeId: erneSlots.assigneeId,
    });

    // Ensure description is never null/empty
    if (!erneSlots.description || erneSlots.description.trim().length === 0) {
      erneSlots.description = `Task: ${erneSlots.title}`;
    }

    const io = req.app.get('io');
    const result = await createTaskFromERNESlots(erneSlots, userId, organizationId, io);

    // Clean up session after successful creation
    sessionStorage.delete(sessionId);
    console.log(`[ERNE] Session ${sessionId} deleted after task creation`);

    res.status(201).json({
      success: true,
      id: result.task.id,
      task: result.task,
      checklistItems: result.checklistItems,
      message: 'Task created successfully via ERNE',
    });
  } catch (error: any) {
    console.error('[ERNE Conversational] Confirmation error:', error);
    console.error('[ERNE Conversational] Error stack:', error.stack);
    console.error('[ERNE Conversational] Error details:', {
      message: error.message,
      code: error.code,
      name: error.name,
    });
    res.status(500).json({
      error: 'Failed to create task from conversation',
      message: process.env.NODE_ENV === 'development' ? error.message : undefined,
      details: process.env.NODE_ENV === 'development' ? {
        code: error.code,
        name: error.name,
      } : undefined,
    });
  }
};

/**
 * Text-to-speech for ERNE responses
 * POST /api/erne/tts
 */
export const tts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isTTSAvailable()) {
      res.status(503).json({ error: 'TTS service not configured' });
      return;
    }

    const { text } = req.body;
    if (!text || typeof text !== 'string' || text.trim().length === 0) {
      res.status(400).json({ error: 'text is required' });
      return;
    }

    // Limit text length to prevent abuse
    if (text.length > 1000) {
      res.status(400).json({ error: 'Text too long (max 1000 chars)' });
      return;
    }

    const audioBuffer = await textToSpeech(text.trim());

    res.set({
      'Content-Type': 'audio/mpeg',
      'Content-Length': String(audioBuffer.length),
      'Cache-Control': 'public, max-age=3600',
    });
    res.send(audioBuffer);
  } catch (error: any) {
    console.error('[ERNE TTS] Error:', error.message);
    res.status(500).json({ error: 'TTS generation failed' });
  }
};
