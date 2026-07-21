import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { logSubtaskActivity, updateParentTaskStatus } from '../utils/subtaskHelpers';

// ============================================
// SUBMIT SUBTASK FOR REVIEW
// ============================================
export const submitSubtaskForReview = async (req: AuthRequest, res: Response) => {
  try {
    const { id: subtaskId } = req.params;
    const userId = req.user!.userId;

    // Fetch subtask with parent task
    // Exclude submittedForReviewAt (stored as string, causes Prisma error)
    const subtask = await prisma.subtask.findUnique({
      where: { id: subtaskId },
      select: {
        id: true,
        assigneeId: true,
        status: true,
        title: true,
        parentTask: {
          select: {
            id: true,
            assigneeId: true,
            assignee: { select: { id: true, name: true, email: true } },
            approvalType: true,
          },
        },
        assignee: { select: { id: true, name: true, email: true } },
      },
    }) as any;

    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }

    // Check if user is the subtask assignee
    if (subtask.assigneeId !== userId) {
      res.status(403).json({ error: 'Only the subtask assignee can submit for review' });
      return;
    }

    // Check if subtask is completed
    if (subtask.status !== 'completed') {
      res.status(400).json({ error: 'Subtask must be completed before submitting for review' });
      return;
    }

    // Check if parent task requires approval
    if (!subtask.parentTask.approvalType || subtask.parentTask.approvalType === 'none') {
      res.status(400).json({ 
        error: 'Parent task does not require approval. Review is not needed.' 
      });
      return;
    }

    // Fetch reviewStatus via raw MongoDB (Prisma 6.19.2 bug workaround)
    const reviewRaw: any = await prisma.$runCommandRaw({
      find: 'subtasks',
      filter: { _id: subtaskId },
      projection: { reviewStatus: 1 }
    });
    const currentReviewStatus = reviewRaw.cursor?.firstBatch?.[0]?.reviewStatus || 'not_submitted';

    // Check if already approved
    if (currentReviewStatus === 'approved') {
      res.status(400).json({ error: 'Subtask is already approved' });
      return;
    }

    // Update subtask status to pending_review using raw MongoDB
    await prisma.$runCommandRaw({
      update: 'subtasks',
      updates: [
        {
          q: { _id: subtaskId },
          u: {
            $set: {
              reviewStatus: 'pending_review',
              submittedForReviewAt: { $date: new Date().toISOString() },
            },
            $push: {
              reviewHistory: {
                action: 'submitted',
                userId,
                userName: req.user!.name,
                timestamp: new Date().toISOString(),
              }
            }
          }
        }
      ]
    });
    
    // Fetch updated subtask (exclude submittedForReviewAt)
    const updatedSubtask = await prisma.subtask.findUnique({
      where: { id: subtaskId },
      select: {
        id: true,
        title: true,
        status: true,
        assigneeId: true,
        assignee: { select: { id: true, name: true, email: true } },
        createdBy: { select: { id: true, name: true, email: true } },
        parentTask: {
          select: {
            id: true,
            title: true,
            assigneeId: true,
            assignee: { select: { id: true, name: true, email: true } },
          },
        },
      },
    });

    // Log activity
    await logSubtaskActivity(subtaskId, userId, 'submitted_for_review', {
      previousStatus: currentReviewStatus,
      newStatus: 'pending_review',
    });

    // TODO: Create notification for task owner when notifications system is available
    // if (subtask.parentTask.assigneeId) {
    //   await createNotification({
    //     userId: subtask.parentTask.assigneeId,
    //     title: 'Subtask Ready for Review',
    //     message: `${req.user!.name} has submitted subtask "${subtask.title}" for your review`,
    //     type: 'subtask_review',
    //   });
    // }

    res.json(updatedSubtask);
  } catch (error: any) {
    console.error('Submit subtask for review error:', error);
    res.status(500).json({ error: 'Failed to submit subtask for review' });
  }
};

// ============================================
// APPROVE SUBTASK
// ============================================
export const approveSubtask = async (req: AuthRequest, res: Response) => {
  try {
    const { id: subtaskId } = req.params;
    const { comments } = req.body;
    const userId = req.user!.userId;

    console.log(`[ApproveSubtask] START - subtaskId: ${subtaskId}, userId: ${userId}`);

    // Fetch subtask via Prisma (exclude submittedForReviewAt)
    const subtask = await prisma.subtask.findUnique({
      where: { id: subtaskId },
      select: {
        id: true,
        title: true,
        status: true,
        assigneeId: true,
        parentTask: {
          select: {
            id: true,
            title: true,
            assigneeId: true,
            creatorId: true,
            approvalType: true,
          },
        },
        assignee: { select: { id: true, name: true, email: true } },
      },
    }) as any;

    if (!subtask) {
      console.log(`[ApproveSubtask] Subtask not found: ${subtaskId}`);
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }

    console.log(`[ApproveSubtask] Subtask found, parentTask.assigneeId: ${subtask.parentTask.assigneeId}, creatorId: ${subtask.parentTask.creatorId}`);

    // Fetch reviewStatus via raw MongoDB (Prisma 6.19.2 bug workaround)
    let reviewFields: any = {};
    let currentReviewStatus = 'not_submitted';
    
    try {
      const reviewRaw: any = await prisma.$runCommandRaw({
        find: 'subtasks',
        filter: { _id: subtaskId },
        projection: { reviewStatus: 1, revisionCount: 1 }
      });
      
      console.log(`[ApproveSubtask] Raw MongoDB response:`, JSON.stringify(reviewRaw, null, 2));
      
      reviewFields = reviewRaw.cursor?.firstBatch?.[0] || {};
      currentReviewStatus = reviewFields.reviewStatus || 'not_submitted';
      
      console.log(`[ApproveSubtask] Parsed - reviewStatus: ${currentReviewStatus}, reviewFields:`, reviewFields);
    } catch (mongoError: any) {
      console.error(`[ApproveSubtask] MongoDB query failed:`, mongoError);
      res.status(500).json({ 
        error: 'Failed to fetch review status',
        details: mongoError.message 
      });
      return;
    }

    // Check if user is the parent task owner, creator, or admin
    const isTaskAssignee = subtask.parentTask.assigneeId === userId;
    const isTaskCreator = subtask.parentTask.creatorId === userId;
    const isAdmin = req.user!.role === 'admin';
    
    if (!isTaskAssignee && !isTaskCreator && !isAdmin) {
      console.log(`[ApproveSubtask] Permission denied - user ${userId} is not task assignee (${subtask.parentTask.assigneeId}), creator (${subtask.parentTask.creatorId}), or admin`);
      res.status(403).json({ error: 'Only the task owner, creator, or admin can approve subtasks' });
      return;
    }

    // Check if subtask is pending review
    // Workaround: If subtask is completed but reviewStatus is 'not_submitted' (legacy data),
    // auto-set it to 'pending_review' before proceeding
    if (currentReviewStatus === 'not_submitted' && subtask.status === 'completed') {
      console.log(`[ApproveSubtask] Auto-fixing legacy subtask - setting reviewStatus to pending_review`);
      try {
        await prisma.$runCommandRaw({
          update: 'subtasks',
          updates: [{
            q: { _id: subtaskId },
            u: {
              $set: {
                reviewStatus: 'pending_review',
                submittedForReviewAt: { $date: new Date().toISOString() },
              },
              $push: {
                reviewHistory: {
                  action: 'auto_submitted_legacy',
                  userId,
                  userName: req.user!.name,
                  timestamp: new Date().toISOString(),
                }
              }
            }
          }]
        });
        currentReviewStatus = 'pending_review';
        console.log(`[ApproveSubtask] Legacy subtask fixed - reviewStatus now: pending_review`);
      } catch (fixError: any) {
        console.error(`[ApproveSubtask] Failed to auto-fix legacy subtask:`, fixError);
        res.status(500).json({ 
          error: 'Failed to initialize review status',
          details: fixError.message 
        });
        return;
      }
    }
    
    if (currentReviewStatus !== 'pending_review') {
      console.log(`[ApproveSubtask] Validation failed - currentStatus: ${currentReviewStatus}, expected: pending_review`);
      res.status(400).json({ 
        error: 'Subtask is not pending review',
        currentStatus: currentReviewStatus,
        debug: { 
          reviewFields, 
          subtaskId,
          userId,
          parentTaskAssigneeId: subtask.parentTask.assigneeId
        }
      });
      return;
    }

    console.log(`[ApproveSubtask] Validation passed, proceeding with approval...`);

    // Approve subtask using raw MongoDB
    await prisma.$runCommandRaw({
      update: 'subtasks',
      updates: [
        {
          q: { _id: subtaskId },
          u: {
            $set: {
              reviewStatus: 'approved',
              reviewedBy: userId,
              reviewedAt: { $date: new Date().toISOString() },
              reviewComments: comments || null,
            },
            $push: {
              reviewHistory: {
                action: 'approved',
                userId,
                userName: req.user!.name,
                comments: comments || null,
                timestamp: new Date().toISOString(),
              }
            }
          }
        }
      ]
    });
    
    // Fetch updated subtask (exclude reviewedAt and submittedForReviewAt - stored as strings)
    const updatedSubtask = await prisma.subtask.findUnique({
      where: { id: subtaskId },
      select: {
        id: true,
        title: true,
        status: true,
        assigneeId: true,
        assignee: { select: { id: true, name: true, email: true } },
        parentTask: {
          select: {
            id: true,
            title: true,
          },
        },
      },
    });

    // Log activity
    await logSubtaskActivity(subtaskId, userId, 'approved', {
      comments: comments || null,
    });

    // Check if ALL subtasks of parent task are now approved → auto-set task.subtasksReviewed
    try {
      const siblingReview: any = await prisma.$runCommandRaw({
        find: 'subtasks',
        filter: { parentTaskId: subtask.parentTask.id },
        projection: { _id: 1, reviewStatus: 1, status: 1 }
      });

      const siblings = siblingReview.cursor?.firstBatch || [];
      const allApproved = siblings.length > 0 && siblings.every((s: any) => s.reviewStatus === 'approved');

      if (allApproved) {
        // Set subtasksReviewed = true on parent task using raw MongoDB
        await prisma.$runCommandRaw({
          update: 'tasks',
          updates: [{
            q: { _id: subtask.parentTask.id },
            u: {
              $set: {
                subtasksReviewed: true,
                subtasksReviewedAt: { $date: new Date().toISOString() },
                subtasksReviewedBy: userId,
              }
            }
          }]
        });
        console.log(`[SubtaskReview] All subtasks approved for task ${subtask.parentTask.id} — marked subtasksReviewed=true`);
      }

      // Recalculate parent status (e.g. at_risk → in_progress when all subtasks are done)
      await updateParentTaskStatus(subtask.parentTask.id);
    } catch (autoSetErr) {
      console.error('Failed to auto-set subtasksReviewed on parent task:', autoSetErr);
      // Don't fail the approval — just log the error
    }

    // TODO: Create notification for assignee when notifications system is available
    // if (subtask.assigneeId) {
    //   await createNotification({
    //     userId: subtask.assigneeId,
    //     title: 'Subtask Approved',
    //     message: `Your subtask "${subtask.title}" has been approved by ${req.user!.name}`,
    //     type: 'subtask_approved',
    //   });
    // }

    res.json(updatedSubtask);
  } catch (error: any) {
    console.error('Approve subtask error:', error);
    res.status(500).json({ error: 'Failed to approve subtask' });
  }
};

// ============================================
// REQUEST CHANGES ON SUBTASK
// ============================================
export const requestSubtaskChanges = async (req: AuthRequest, res: Response) => {
  try {
    const { id: subtaskId } = req.params;
    const { comments } = req.body;
    const userId = req.user!.userId;

    if (!comments || comments.trim() === '') {
      res.status(400).json({ error: 'Comments are required when requesting changes' });
      return;
    }

    // Fetch subtask via Prisma (exclude submittedForReviewAt)
    const subtask = await prisma.subtask.findUnique({
      where: { id: subtaskId },
      select: {
        id: true,
        title: true,
        status: true,
        assigneeId: true,
        parentTask: {
          select: {
            id: true,
            title: true,
            assigneeId: true,
            creatorId: true,
            approvalType: true,
          },
        },
        assignee: { select: { id: true, name: true, email: true } },
      },
    }) as any;

    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }

    // Fetch reviewStatus via raw MongoDB (Prisma 6.19.2 bug workaround)
    const reviewRaw: any = await prisma.$runCommandRaw({
      find: 'subtasks',
      filter: { _id: subtaskId },
      projection: { reviewStatus: 1, revisionCount: 1 }
    });
    const reviewFields = reviewRaw.cursor?.firstBatch?.[0] || {};
    const currentReviewStatus = reviewFields.reviewStatus || 'not_submitted';

    // Check if user is the parent task owner, creator, or admin
    const isTaskAssignee = subtask.parentTask.assigneeId === userId;
    const isTaskCreator = subtask.parentTask.creatorId === userId;
    const isAdmin = req.user!.role === 'admin';
    
    if (!isTaskAssignee && !isTaskCreator && !isAdmin) {
      res.status(403).json({ error: 'Only the task owner, creator, or admin can request changes on subtasks' });
      return;
    }

    // Workaround: If subtask is completed but reviewStatus is 'not_submitted' (legacy data),
    // auto-set it to 'pending_review' before proceeding
    if (currentReviewStatus === 'not_submitted' && subtask.status === 'completed') {
      try {
        await prisma.$runCommandRaw({
          update: 'subtasks',
          updates: [{
            q: { _id: subtaskId },
            u: {
              $set: {
                reviewStatus: 'pending_review',
                submittedForReviewAt: { $date: new Date().toISOString() },
              },
              $push: {
                reviewHistory: {
                  action: 'auto_submitted_legacy',
                  userId,
                  userName: req.user!.name,
                  timestamp: new Date().toISOString(),
                }
              }
            }
          }]
        });
      } catch (fixError: any) {
        console.error('Failed to auto-fix legacy subtask review status:', fixError);
      }
    }

    // Check if subtask is pending review (re-check after possible auto-fix)
    const effectiveStatus = (currentReviewStatus === 'not_submitted' && subtask.status === 'completed') 
      ? 'pending_review' : currentReviewStatus;
    if (effectiveStatus !== 'pending_review') {
      res.status(400).json({ 
        error: 'Subtask is not pending review',
        currentStatus: currentReviewStatus 
      });
      return;
    }

    // Request changes using raw MongoDB
    const newRevisionCount = (reviewFields.revisionCount || 0) + 1;
    
    await prisma.$runCommandRaw({
      update: 'subtasks',
      updates: [
        {
          q: { _id: subtaskId },
          u: {
            $set: {
              reviewStatus: 'revision_needed',
              reviewedBy: userId,
              reviewedAt: { $date: new Date().toISOString() },
              reviewComments: comments.trim(),
              revisionCount: newRevisionCount,
              status: 'in_progress', // Set back to in_progress
            },
            $push: {
              reviewHistory: {
                action: 'revision_requested',
                userId,
                userName: req.user!.name,
                comments: comments.trim(),
                revisionNumber: newRevisionCount,
                timestamp: new Date().toISOString(),
              }
            }
          }
        }
      ]
    });
    
    // Fetch updated subtask (exclude reviewedAt and submittedForReviewAt - stored as strings)
    const updatedSubtask = await prisma.subtask.findUnique({
      where: { id: subtaskId },
      select: {
        id: true,
        title: true,
        status: true,
        assigneeId: true,
        assignee: { select: { id: true, name: true, email: true } },
        parentTask: {
          select: {
            id: true,
            title: true,
          },
        },
      },
    });

    // Log activity
    await logSubtaskActivity(subtaskId, userId, 'revision_requested', {
      comments: comments.trim(),
      revisionNumber: newRevisionCount,
    });

    // Reset parent task's subtasksReviewed flag (since one subtask is no longer approved)
    try {
      await prisma.$runCommandRaw({
        update: 'tasks',
        updates: [{
          q: { _id: subtask.parentTask.id },
          u: {
            $set: {
              subtasksReviewed: false,
              subtasksReviewedAt: null,
              subtasksReviewedBy: null,
            }
          }
        }]
      });
      console.log(`[SubtaskReview] Revision requested — reset subtasksReviewed for task ${subtask.parentTask.id}`);
    } catch (resetErr) {
      console.error('Failed to reset subtasksReviewed on parent task:', resetErr);
    }

    // TODO: Create notification for assignee when notifications system is available
    // if (subtask.assigneeId) {
    //   await createNotification({
    //     userId: subtask.assigneeId,
    //     title: 'Changes Requested on Subtask',
    //     message: `${req.user!.name} has requested changes on your subtask "${subtask.title}": ${comments.trim()}`,
    //     type: 'subtask_revision_requested',
    //   });
    // }

    res.json(updatedSubtask);
  } catch (error: any) {
    console.error('Request subtask changes error:', error);
    res.status(500).json({ error: 'Failed to request changes on subtask' });
  }
};

// ============================================
// GET SUBTASKS PENDING REVIEW (for task owner)
// ============================================
export const getPendingReviewSubtasks = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const organizationId = req.user!.organizationId;

    // Get all tasks owned by user
    // NOTE: Type assertion needed due to Prisma 6.19.2 bug
    const tasks = await prisma.task.findMany({
      where: {
        assigneeId: userId,
        organizationId,
      } as any,
      select: { id: true },
    });

    const taskIds = tasks.map(t => t.id);

    if (taskIds.length === 0) {
      res.json([]);
      return;
    }

    // Get all subtasks for those tasks via Prisma (exclude reviewedAt and submittedForReviewAt)
    const subtasks = await prisma.subtask.findMany({
      where: {
        parentTaskId: { in: taskIds },
      },
      select: {
        id: true,
        parentTaskId: true,
        title: true,
        status: true,
        assigneeId: true,
        assignee: { select: { id: true, name: true, email: true } },
        createdBy: { select: { id: true, name: true, email: true } },
        parentTask: {
          select: {
            id: true,
            title: true,
            status: true,
          },
        },
      },
    });

    // Fetch reviewStatus via raw MongoDB for filtering
    const reviewRaw: any = await prisma.$runCommandRaw({
      find: 'subtasks',
      filter: { parentTaskId: { $in: taskIds }, reviewStatus: 'pending_review' },
      projection: { _id: 1, reviewStatus: 1, submittedForReviewAt: 1 }
    });
    
    const pendingIds = new Set(
      (reviewRaw.cursor?.firstBatch || []).map((r: any) => r._id)
    );

    // Filter to only pending review subtasks
    const pendingSubtasks = subtasks
      .filter((s: any) => pendingIds.has(s.id))
      .map((s: any) => ({ ...s, reviewStatus: 'pending_review' }));

    res.json(pendingSubtasks);
  } catch (error: any) {
    console.error('Get pending review subtasks error:', error);
    res.status(500).json({ error: 'Failed to fetch pending review subtasks' });
  }
};
