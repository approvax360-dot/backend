import { AuthRequest } from '../middleware/auth';
import prisma from '../database';

/**
 * Builds task access filter based on user role
 * - Admin: sees all tasks
 * - HOD: sees tasks in their department and tasks their team is working on
 * - Other roles: sees only tasks they created, are assigned to, or need to approve
 */
export const buildTaskAccessFilter = async (req: AuthRequest): Promise<any> => {
  const userId = req.user!.userId;
  const role = req.user!.role;
  
  // Admin can see all tasks
  if (role === 'admin') {
    return {}; // No filter - see all
  }
  
  // HOD: see tasks in their department and tasks their team is working on
  if (role === 'hod') {
    // Get HOD's department
    const hodUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { departmentId: true },
    });
    
    if (!hodUser?.departmentId) {
      // HOD without department - only see tasks they're directly involved in
      return {
        OR: [
          { creatorId: userId },
          { assigneeId: userId },
        ],
      };
    }
    
    // Get all users in HOD's department (team members)
    const teamMembers = await prisma.user.findMany({
      where: {
        departmentId: hodUser.departmentId,
        active: true,
      },
      select: { id: true },
    });
    
    const teamMemberIds = teamMembers.map(u => u.id);
    
    // Get task IDs where HOD is an approver
    const approverTaskIds = await prisma.taskApprover.findMany({
      where: { approverUserId: userId },
      select: { taskId: true },
    });
    const approverTaskIdSet = new Set(approverTaskIds.map(a => a.taskId));
    
    return {
      OR: [
        // Tasks in HOD's department
        { departmentId: hodUser.departmentId },
        // Tasks assigned to team members
        { assigneeId: { in: teamMemberIds } },
        // Tasks created by team members
        { creatorId: { in: teamMemberIds } },
        // Tasks where HOD is an approver
        { id: { in: Array.from(approverTaskIdSet) } },
      ],
    };
  }
  
  // Other roles: only tasks where user is creator, assignee, or approver
  // Get task IDs where user is an approver
  const approverTaskIds = await prisma.taskApprover.findMany({
    where: { approverUserId: userId },
    select: { taskId: true },
  });
  const approverTaskIdSet = new Set(approverTaskIds.map(a => a.taskId));
  
  return {
    OR: [
      { creatorId: userId },
      { assigneeId: userId },
      { id: { in: Array.from(approverTaskIdSet) } },
    ],
  };
};

/**
 * Checks if user has access to a specific task
 */
export const checkTaskAccess = async (
  req: AuthRequest,
  taskId: string
): Promise<{ hasAccess: boolean; reason?: string }> => {
  const userId = req.user!.userId;
  const role = req.user!.role;
  
  // Admin always has access
  if (role === 'admin') {
    return { hasAccess: true };
  }
  
  // Get task
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      creatorId: true,
      assigneeId: true,
      departmentId: true,
    },
  });
  
  if (!task) {
    return { hasAccess: false, reason: 'Task not found' };
  }
  
  // HOD access check
  if (role === 'hod') {
    // Get HOD's department
    const hodUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { departmentId: true },
    });
    
    if (!hodUser?.departmentId) {
      // HOD without department - only direct involvement
      const isCreator = task.creatorId === userId;
      const isAssignee = task.assigneeId === userId;
      const isApprover = await prisma.taskApprover.findFirst({
        where: {
          taskId: taskId,
          approverUserId: userId,
        },
      });
      
      if (isCreator || isAssignee || isApprover) {
        return { hasAccess: true };
      }
      return { hasAccess: false, reason: 'HOD without department can only access tasks they are directly involved in' };
    }
    
    // Check if task is in HOD's department
    if (task.departmentId === hodUser.departmentId) {
      return { hasAccess: true };
    }
    
    // Check if task is assigned to or created by team member
    const teamMembers = await prisma.user.findMany({
      where: {
        departmentId: hodUser.departmentId,
        active: true,
      },
      select: { id: true },
    });
    
    const teamMemberIds = teamMembers.map(u => u.id);
    const isTeamTask = teamMemberIds.includes(task.creatorId) || 
                      (task.assigneeId && teamMemberIds.includes(task.assigneeId));
    
    if (isTeamTask) {
      return { hasAccess: true };
    }
    
    // Check if HOD is an approver
    const isApprover = await prisma.taskApprover.findFirst({
      where: {
        taskId: taskId,
        approverUserId: userId,
      },
    });
    
    if (isApprover) {
      return { hasAccess: true };
    }
    
    return { hasAccess: false, reason: 'Task is not in your department or assigned to your team' };
  }
  
  // Other roles: check direct involvement
  const isCreator = task.creatorId === userId;
  const isAssignee = task.assigneeId === userId;
  const isApprover = await prisma.taskApprover.findFirst({
    where: {
      taskId: taskId,
      approverUserId: userId,
    },
  });
  
  if (isCreator || isAssignee || isApprover) {
    return { hasAccess: true };
  }

  // Allow access if user is assigned any subtask under this parent task
  const assignedSubtask = await prisma.subtask.findFirst({
    where: { parentTaskId: taskId, assigneeId: userId },
    select: { id: true },
  });
  if (assignedSubtask) {
    return { hasAccess: true };
  }
  
  return { hasAccess: false, reason: 'You can only access tasks you created, are assigned to, or need to approve' };
};


