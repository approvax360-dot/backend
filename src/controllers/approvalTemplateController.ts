import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { moduleReadCache, SHORT_TTL_MS } from '../information/cache/tabCache';

const TEMPLATES_CACHE_KEY = 'approval-templates:all';

const invalidateTemplates = () => moduleReadCache.delete(TEMPLATES_CACHE_KEY);

/** Relation `_count` scans the tasks collection per template; an indexed groupBy does not. */
async function loadTemplates() {
  const templates = await prisma.approvalTemplate.findMany({
    include: { stages: { orderBy: { levelOrder: 'asc' } } },
    orderBy: { createdAt: 'desc' },
  });
  const ids = templates.map((t) => t.id);
  const counts = ids.length
    ? await prisma.task.groupBy({
        by: ['approvalTemplateId'],
        where: { approvalTemplateId: { in: ids } },
        _count: { _all: true },
      })
    : [];
  const byTemplate = new Map(counts.map((c) => [c.approvalTemplateId, c._count._all]));
  return templates.map((t) => ({ ...t, _count: { tasks: byTemplate.get(t.id) ?? 0 } }));
}

export const getTemplates = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const templates = await moduleReadCache.getOrLoad(
      TEMPLATES_CACHE_KEY,
      loadTemplates,
      { route: 'GET /admin/templates' },
      SHORT_TTL_MS,
    );

    res.json(templates);
  } catch (error: any) {
    console.error('Get templates error:', error);
    res.status(500).json({ error: 'Failed to fetch templates' });
  }
};

export const getTemplateById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const template = await prisma.approvalTemplate.findUnique({
      where: { id },
      include: {
        stages: { orderBy: { levelOrder: 'asc' } },
      },
    });

    if (!template) {
      res.status(404).json({ error: 'Template not found' });
      return;
    }

    res.json(template);
  } catch (error: any) {
    console.error('Get template error:', error);
    res.status(500).json({ error: 'Failed to fetch template' });
  }
};

export const createTemplate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { name, conditionJson, isActive, stages } = req.body;

    if (!name) {
      res.status(400).json({ error: 'Name is required' });
      return;
    }

    // Validate conditionJson
    let parsedConditionJson = {};
    if (conditionJson) {
      try {
        parsedConditionJson =
          typeof conditionJson === 'string' ? JSON.parse(conditionJson) : conditionJson;
      } catch {
        res.status(400).json({ error: 'Invalid conditionJson format' });
        return;
      }
    }

    // Create template with stages
    const template = await prisma.approvalTemplate.create({
      data: {
        name,
        conditionJson: JSON.stringify(parsedConditionJson),
        isActive: isActive !== undefined ? isActive : true,
        stages: {
          create: (stages || []).map((stage: any) => ({
            levelOrder: stage.levelOrder,
            approverType: stage.approverType,
            approverValue: stage.approverValue,
            conditionJson: stage.conditionJson
              ? JSON.stringify(
                  typeof stage.conditionJson === 'string'
                    ? JSON.parse(stage.conditionJson)
                    : stage.conditionJson
                )
              : '{}',
          })),
        },
      },
      include: {
        stages: { orderBy: { levelOrder: 'asc' } },
      },
    });

    invalidateTemplates();
    res.status(201).json(template);
  } catch (error: any) {
    console.error('Create template error:', error);
    res.status(500).json({ error: 'Failed to create template' });
  }
};

export const updateTemplate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, conditionJson, isActive, stages } = req.body;

    // Check if template exists first
    const existingTemplate = await prisma.approvalTemplate.findUnique({
      where: { id },
    });

    if (!existingTemplate) {
      res.status(404).json({ error: 'Template not found' });
      return;
    }

    // Validate conditionJson if provided
    let parsedConditionJson = undefined;
    if (conditionJson !== undefined) {
      try {
        // Handle empty object or string
        if (conditionJson === null || conditionJson === '') {
          parsedConditionJson = {};
        } else {
          parsedConditionJson =
            typeof conditionJson === 'string' ? JSON.parse(conditionJson) : conditionJson;
        }
      } catch (parseError) {
        res.status(400).json({ error: 'Invalid conditionJson format' });
        return;
      }
    }

    // Update template
    const updateData: any = {};
    if (name !== undefined) updateData.name = name;
    if (parsedConditionJson !== undefined) {
      updateData.conditionJson = JSON.stringify(parsedConditionJson);
    }
    if (isActive !== undefined) updateData.isActive = isActive;

    // If stages provided, validate and update
    if (stages !== undefined) {
      // Validate stages array
      if (!Array.isArray(stages)) {
        res.status(400).json({ error: 'Stages must be an array' });
        return;
      }

      // Validate each stage has required fields
      for (let i = 0; i < stages.length; i++) {
        const stage = stages[i];
        if (stage.levelOrder === undefined || stage.levelOrder === null || typeof stage.levelOrder !== 'number') {
          res.status(400).json({ 
            error: `Stage ${i + 1}: levelOrder is required and must be a number` 
          });
          return;
        }
        if (!stage.approverType || typeof stage.approverType !== 'string') {
          res.status(400).json({ 
            error: `Stage ${i + 1}: approverType is required and must be a string` 
          });
          return;
        }
        if (!stage.approverValue || typeof stage.approverValue !== 'string' || !stage.approverValue.trim()) {
          res.status(400).json({ 
            error: `Stage ${i + 1}: approverValue is required and must be a non-empty string` 
          });
          return;
        }
      }

      // Check for duplicate levelOrder
      const levelOrders = stages.map((s: any) => s.levelOrder);
      const uniqueLevelOrders = new Set(levelOrders);
      if (levelOrders.length !== uniqueLevelOrders.size) {
        res.status(400).json({ error: 'Duplicate levelOrder values found in stages' });
        return;
      }

      // Delete old stages first
      await prisma.approvalTemplateStage.deleteMany({
        where: { templateId: id },
      });

      // Create new stages (only if array is not empty)
      if (stages.length > 0) {
        updateData.stages = {
          create: stages.map((stage: any) => {
            // Handle conditionJson for each stage
            let stageConditionJson = '{}';
            if (stage.conditionJson) {
              try {
                stageConditionJson = typeof stage.conditionJson === 'string'
                  ? stage.conditionJson
                  : JSON.stringify(stage.conditionJson);
              } catch {
                stageConditionJson = '{}';
              }
            }

            return {
              levelOrder: Number(stage.levelOrder),
              approverType: stage.approverType.trim(),
              approverValue: stage.approverValue.trim(),
              conditionJson: stageConditionJson,
            };
          }),
        };
      }
    }

    const template = await prisma.approvalTemplate.update({
      where: { id },
      data: updateData,
      include: {
        stages: { orderBy: { levelOrder: 'asc' } },
      },
    });

    invalidateTemplates();
    res.json(template);
  } catch (error: any) {
    console.error('Update template error:', error);
    console.error('Error details:', {
      message: error.message,
      code: error.code,
      meta: error.meta,
    });
    
    // Provide more specific error messages
    if (error.code === 'P2002') {
      res.status(400).json({ 
        error: 'Duplicate levelOrder: Each stage must have a unique levelOrder' 
      });
      return;
    }
    if (error.code === 'P2025') {
      res.status(404).json({ error: 'Template not found' });
      return;
    }
    if (error.code === 'P2003') {
      res.status(400).json({ 
        error: 'Invalid reference: One or more approver values are invalid' 
      });
      return;
    }
    
    res.status(500).json({ 
      error: 'Failed to update template',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

export const deleteTemplate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Check if template is used in any tasks
    const tasksUsingTemplate = await prisma.task.count({
      where: { approvalTemplateId: id },
    });

    if (tasksUsingTemplate > 0) {
      res.status(400).json({
        error: 'Cannot delete template that is used in tasks',
        tasksCount: tasksUsingTemplate,
      });
      return;
    }

    // Delete related stages first, then delete the template
    // This prevents Prisma relation constraint errors
    await prisma.$transaction(async (tx) => {
      // Delete all stages associated with this template
      await tx.approvalTemplateStage.deleteMany({
        where: { templateId: id },
      });

      // Now delete the template
      await tx.approvalTemplate.delete({
        where: { id },
      });
    });

    invalidateTemplates();
    res.json({ message: 'Template deleted successfully' });
  } catch (error: any) {
    console.error('Delete template error:', error);
    res.status(500).json({ error: 'Failed to delete template' });
  }
};
