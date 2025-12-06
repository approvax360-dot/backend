import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

export interface WorkflowStage {
  id?: number;
  name: string;
  role: string; // Required: Cheque role for status mapping (creator, director, accounts, approver, reception)
  userId?: string; // Optional: specific user assignment (separate from cheque role)
  canIssue: boolean; // Can this stage issue cheques to next level?
  canAccept: boolean; // Can this stage accept cheques from previous level?
  validations?: string[]; // e.g., ['chequeDate', 'bankBalance']
  requiresOtp?: boolean;
  notifyVendor?: boolean;
  order: number;
  canSkipTo?: number[]; // Optional: which levels can be skipped to (only if strictFlow = false)
}

export class WorkflowTemplateService {
  /**
   * Get active workflow template for organization
   */
  static async getActiveTemplate(organizationId: string) {
    // First try to get default template
    let template = await prisma.workflowTemplate.findFirst({
      where: {
        organizationId,
        isActive: true,
        isDefault: true,
      },
    });

    // If no default, get any active template
    if (!template) {
      template = await prisma.workflowTemplate.findFirst({
        where: {
          organizationId,
          isActive: true,
        },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (!template) {
      throw new Error('No active workflow template found for organization');
    }

    return {
      ...template,
      stages: JSON.parse(template.stages) as WorkflowStage[],
    };
  }

  /**
   * Initialize workflow stages for a cheque
   */
  static async initializeChequeWorkflow(chequeId: string, organizationId: string) {
    const template = await this.getActiveTemplate(organizationId);
    const stages = template.stages as WorkflowStage[];

    // Get user assignments for this template
    const userAssignments = await prisma.workflowRoleAssignment.findMany({
      where: { workflowTemplateId: template.id },
    });

    // Create stage instances
    const stageInstances = await Promise.all(
      stages.map((stage, index) => {
        const stageOrder = stage.order || index + 1;
        // Find user assignment for this stage
        const assignment = userAssignments.find(
          a => a.stageOrder === stageOrder
        );

        // Determine assigned user: priority is assignment > stage.userId > null
        const assignedUserId = assignment?.userId || stage.userId || null;
        const stageRole = stage.role || assignment?.stageRole || '';

        return prisma.workflowStageInstance.create({
          data: {
            chequeId,
            templateId: template.id,
            stageOrder,
            stageName: stage.name,
            stageRole,
            assignedUserId,
            status: 'PENDING',
          },
        });
      })
    );

    // Set first stage as current
    await prisma.cheque.update({
      where: { id: chequeId },
      data: { currentStageId: stageInstances[0].id },
    });

    return stageInstances;
  }

  /**
   * Get current stage for a cheque
   */
  static async getCurrentStage(chequeId: string) {
    const cheque = await prisma.cheque.findUnique({
      where: { id: chequeId },
      include: {
        currentStage: {
          include: {
            issuedByUser: { select: { id: true, name: true, email: true } },
            acceptedByUser: { select: { id: true, name: true, email: true } },
          },
        },
      },
    });

    return cheque?.currentStage;
  }

  /**
   * Derive status from current stage role
   * Standard cheque roles: creator, director, accounts, approver, reception
   */
  static deriveStatusFromStage(stageRole: string): string {
    const role = stageRole.toLowerCase().trim();
    
    // Standard role-based status mapping
    const roleStatusMap: Record<string, string> = {
      'creator': 'PRINTED',
      'director': 'SIGNED',
      'accounts': 'PENDING_ACCOUNTS',
      'accounts manager': 'PENDING_ACCOUNTS',
      'approver': 'PENDING_APPROVER',
      'balance checker': 'PENDING_APPROVER',
      'balance_checker': 'PENDING_APPROVER',
      'reception': 'WITH_RECEPTION',
    };
    
    // Direct match
    if (roleStatusMap[role]) {
      return roleStatusMap[role];
    }
    
    // Partial match (e.g., "accounts manager" contains "accounts")
    for (const [key, status] of Object.entries(roleStatusMap)) {
      if (role.includes(key) || key.includes(role)) {
        return status;
      }
    }
    
    // Default fallback based on common patterns
    if (role.includes('creator') || role.includes('create')) return 'PRINTED';
    if (role.includes('director') || role.includes('sign')) return 'SIGNED';
    if (role.includes('accounts') || role.includes('account')) return 'PENDING_ACCOUNTS';
    if (role.includes('approver') || role.includes('approve') || role.includes('balance')) return 'PENDING_APPROVER';
    if (role.includes('reception') || role.includes('receive')) return 'WITH_RECEPTION';
    
    // Final fallback
    return 'PENDING_ACCOUNTS';
  }

  /**
   * Move to next stage and auto-update status
   */
  static async moveToNextStage(chequeId: string, targetStageOrder?: number) {
    const currentStage = await this.getCurrentStage(chequeId);
    if (!currentStage) {
      throw new Error('No current stage found');
    }

    // Get target stage
    let targetStage;
    if (targetStageOrder) {
      targetStage = await prisma.workflowStageInstance.findFirst({
        where: {
          chequeId,
          stageOrder: targetStageOrder,
        },
      });
    } else {
      // Get next stage
      targetStage = await prisma.workflowStageInstance.findFirst({
        where: {
          chequeId,
          stageOrder: { gt: currentStage.stageOrder },
        },
        orderBy: { stageOrder: 'asc' },
      });
    }

    if (targetStage) {
      // Auto-update status based on new stage
      const newStatus = this.deriveStatusFromStage(targetStage.stageRole);
      
      await prisma.cheque.update({
        where: { id: chequeId },
        data: {
          currentStageId: targetStage.id,
          status: newStatus,
        },
      });
    }

    return targetStage;
  }

  /**
   * Issue a stage (mark as issued by user)
   */
  static async issueStage(stageInstanceId: string, issuedBy: string, notes?: string) {
    return await prisma.workflowStageInstance.update({
      where: { id: stageInstanceId },
      data: {
        status: 'ISSUED',
        issuedBy,
        issuedAt: new Date(),
        notes,
      },
      include: {
        issuedByUser: { select: { id: true, name: true, email: true } },
      },
    });
  }

  /**
   * Accept a stage (mark as accepted by user)
   */
  static async acceptStage(stageInstanceId: string, acceptedBy: string, notes?: string, metadata?: Record<string, any>) {
    return await prisma.workflowStageInstance.update({
      where: { id: stageInstanceId },
      data: {
        status: 'ACCEPTED',
        acceptedBy,
        acceptedAt: new Date(),
        notes,
        metadata: metadata ? JSON.stringify(metadata) : null,
      },
      include: {
        acceptedByUser: { select: { id: true, name: true, email: true } },
      },
    });
  }

  /**
   * Get all stages for a cheque
   */
  static async getChequeStages(chequeId: string) {
    return await prisma.workflowStageInstance.findMany({
      where: { chequeId },
      include: {
        issuedByUser: { select: { id: true, name: true, email: true } },
        acceptedByUser: { select: { id: true, name: true, email: true } },
      },
      orderBy: { stageOrder: 'asc' },
    });
  }
}

