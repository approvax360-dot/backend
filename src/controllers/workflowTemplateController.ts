import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { WorkflowTemplateService, WorkflowStage } from '../services/workflowTemplateService';

/**
 * Create workflow template
 */
export const createWorkflowTemplate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { name, description, stages, isDefault, strictFlow, statusMapping } = req.body;

    if (!name || !stages || !Array.isArray(stages)) {
      res.status(400).json({ error: 'Name and stages array are required' });
      return;
    }

    // Validate stages
    const validChequeRoles = ['creator', 'director', 'accounts', 'approver', 'reception'];
    for (const stage of stages) {
      if (!stage.name) {
        res.status(400).json({ error: 'Each stage must have a name' });
        return;
      }
      if (!stage.role) {
        res.status(400).json({ error: 'Each stage must have a cheque role (creator, director, accounts, approver, reception) for status mapping' });
        return;
      }
      // Validate cheque role
      if (!validChequeRoles.includes(stage.role.toLowerCase())) {
        res.status(400).json({ error: `Invalid cheque role: ${stage.role}. Must be one of: ${validChequeRoles.join(', ')}` });
        return;
      }
      if (typeof stage.canIssue !== 'boolean' || typeof stage.canAccept !== 'boolean') {
        res.status(400).json({ error: 'Each stage must have canIssue and canAccept boolean fields' });
        return;
      }
      // userId is optional - if not provided, system will match by user's system role
    }

    // If setting as default, unset other defaults
    if (isDefault) {
      await prisma.workflowTemplate.updateMany({
        where: {
          organizationId: req.user!.organizationId || '',
          isDefault: true,
        },
        data: { isDefault: false },
      });
    }

    const template = await prisma.workflowTemplate.create({
      data: {
        organizationId: req.user!.organizationId || '',
        name,
        description,
        stages: JSON.stringify(stages),
        strictFlow: strictFlow !== false, // Default to true
        statusMapping: statusMapping ? JSON.stringify(statusMapping) : null,
        isActive: true,
        isDefault: isDefault || false,
      },
    });

    // Save user assignments if provided
    if (req.body.userAssignments && Array.isArray(req.body.userAssignments)) {
      await Promise.all(
        req.body.userAssignments
          .filter((assignment: any) => assignment.userId && assignment.stageOrder)
          .map((assignment: any) =>
            prisma.workflowRoleAssignment.create({
              data: {
                workflowTemplateId: template.id,
                stageOrder: assignment.stageOrder,
                stageRole: assignment.stageRole || '',
                userId: assignment.userId,
              },
            })
          )
      );
    }

    // Fetch user assignments for response
    const userAssignments = await prisma.workflowRoleAssignment.findMany({
      where: { workflowTemplateId: template.id },
      include: { user: { select: { id: true, name: true, email: true } } },
    });

    res.status(201).json({
      ...template,
      stages: JSON.parse(template.stages),
      userAssignments,
    });
  } catch (error: any) {
    console.error('Create workflow template error:', error);
    res.status(400).json({ error: error.message || 'Failed to create workflow template' });
  }
};

/**
 * Get all workflow templates for organization
 */
export const getWorkflowTemplates = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const templates = await prisma.workflowTemplate.findMany({
      where: {
        organizationId: req.user!.organizationId || '',
      },
      orderBy: [
        { isDefault: 'desc' },
        { createdAt: 'desc' },
      ],
    });

    // Fetch user assignments for all templates
    const templatesWithStages = await Promise.all(
      templates.map(async (template) => {
        const userAssignments = await prisma.workflowRoleAssignment.findMany({
          where: { workflowTemplateId: template.id },
          include: { user: { select: { id: true, name: true, email: true } } },
        });

        const stages = JSON.parse(template.stages) as any[];
        // Convert old format (action) to new format (canIssue/canAccept)
        const convertedStages = stages.map((stage) => {
          if (stage.action && (stage.canIssue === undefined || stage.canAccept === undefined)) {
            return {
              ...stage,
              canIssue: stage.action === 'issue' || stage.action === undefined,
              canAccept: stage.action === 'accept' || stage.action === undefined,
            };
          }
          return stage;
        });

        return {
          ...template,
          stages: convertedStages,
          strictFlow: template.strictFlow !== false, // Default to true
          statusMapping: template.statusMapping ? JSON.parse(template.statusMapping) : undefined,
          userAssignments,
        };
      })
    );

    res.status(200).json(templatesWithStages);
  } catch (error: any) {
    console.error('Get workflow templates error:', error);
    res.status(500).json({ error: error.message || 'Failed to get workflow templates' });
  }
};

/**
 * Get workflow template by ID
 */
export const getWorkflowTemplateById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const template = await prisma.workflowTemplate.findUnique({
      where: { id },
    });

    if (!template) {
      res.status(404).json({ error: 'Workflow template not found' });
      return;
    }

    // Check organization access
    if (template.organizationId !== req.user!.organizationId) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    // Fetch user assignments
    const userAssignments = await prisma.workflowRoleAssignment.findMany({
      where: { workflowTemplateId: id },
      include: { user: { select: { id: true, name: true, email: true } } },
    });

    const stages = JSON.parse(template.stages) as any[];
    // Convert old format (action) to new format (canIssue/canAccept)
    const convertedStages = stages.map((stage) => {
      if (stage.action && (stage.canIssue === undefined || stage.canAccept === undefined)) {
        return {
          ...stage,
          canIssue: stage.action === 'issue' || stage.action === undefined,
          canAccept: stage.action === 'accept' || stage.action === undefined,
        };
      }
      return stage;
    });

    res.status(200).json({
      ...template,
      stages: convertedStages,
      strictFlow: template.strictFlow !== false, // Default to true
      statusMapping: template.statusMapping ? JSON.parse(template.statusMapping) : undefined,
      userAssignments,
    });
  } catch (error: any) {
    console.error('Get workflow template error:', error);
    res.status(500).json({ error: error.message || 'Failed to get workflow template' });
  }
};

/**
 * Update workflow template
 */
export const updateWorkflowTemplate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, description, stages, isActive, isDefault, strictFlow, statusMapping } = req.body;

    const template = await prisma.workflowTemplate.findUnique({
      where: { id },
    });

    if (!template) {
      res.status(404).json({ error: 'Workflow template not found' });
      return;
    }

    // Check organization access
    if (template.organizationId !== req.user!.organizationId) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    // If setting as default, unset other defaults
    if (isDefault) {
      await prisma.workflowTemplate.updateMany({
        where: {
          organizationId: req.user!.organizationId || '',
          isDefault: true,
          id: { not: id },
        },
        data: { isDefault: false },
      });
    }

    const updated = await prisma.workflowTemplate.update({
      where: { id },
      data: {
        name,
        description,
        stages: stages ? JSON.stringify(stages) : undefined,
        strictFlow: strictFlow !== undefined ? strictFlow : undefined,
        statusMapping: statusMapping ? JSON.stringify(statusMapping) : undefined,
        isActive,
        isDefault,
      },
    });

    // Update user assignments if provided
    if (req.body.userAssignments && Array.isArray(req.body.userAssignments)) {
      // Delete existing assignments
      await prisma.workflowRoleAssignment.deleteMany({
        where: { workflowTemplateId: id },
      });

      // Create new assignments
      await Promise.all(
        req.body.userAssignments
          .filter((assignment: any) => assignment.userId && assignment.stageOrder)
          .map((assignment: any) =>
            prisma.workflowRoleAssignment.create({
              data: {
                workflowTemplateId: id,
                stageOrder: assignment.stageOrder,
                stageRole: assignment.stageRole || '',
                userId: assignment.userId,
              },
            })
          )
      );
    }

    // Fetch user assignments for response
    const userAssignments = await prisma.workflowRoleAssignment.findMany({
      where: { workflowTemplateId: id },
      include: { user: { select: { id: true, name: true, email: true } } },
    });

    res.status(200).json({
      ...updated,
      stages: JSON.parse(updated.stages) as WorkflowStage[],
      userAssignments,
    });
  } catch (error: any) {
    console.error('Update workflow template error:', error);
    res.status(400).json({ error: error.message || 'Failed to update workflow template' });
  }
};

/**
 * Delete workflow template
 */
export const deleteWorkflowTemplate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const template = await prisma.workflowTemplate.findUnique({
      where: { id },
    });

    if (!template) {
      res.status(404).json({ error: 'Workflow template not found' });
      return;
    }

    // Check organization access
    if (template.organizationId !== req.user!.organizationId) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    await prisma.workflowTemplate.delete({
      where: { id },
    });

    res.status(200).json({ message: 'Workflow template deleted successfully' });
  } catch (error: any) {
    console.error('Delete workflow template error:', error);
    res.status(400).json({ error: error.message || 'Failed to delete workflow template' });
  }
};

/**
 * Get active workflow template for organization
 */
export const getActiveWorkflowTemplate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const template = await WorkflowTemplateService.getActiveTemplate(req.user!.organizationId || '');
    res.status(200).json(template);
  } catch (error: any) {
    console.error('Get active workflow template error:', error);
    res.status(404).json({ error: error.message || 'No active workflow template found' });
  }
};

