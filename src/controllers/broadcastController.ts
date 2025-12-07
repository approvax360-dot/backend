import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';

// Get active broadcasts for current user
export const getActiveBroadcasts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const now = new Date();
    
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { 
        department: true, 
        organization: true 
      },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Build where clause - handle null organizationId properly
    const whereClause: any = {
      isActive: true,
      startDate: { lte: now },
      OR: [
        { endDate: null },
        { endDate: { gte: now } },
      ],
    };

    // Only filter by organizationId if user has one
    if (user.organizationId) {
      whereClause.organizationId = user.organizationId;
    } else {
      // If user has no organization, only show broadcasts with null organizationId
      whereClause.organizationId = null;
    }

    const broadcasts = await prisma.broadcastMessage.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
    });

    // Filter broadcasts based on target audience
    const filteredBroadcasts = broadcasts.filter((broadcast) => {
      if (broadcast.targetAudience === 'all') return true;
      
      if (broadcast.targetAudience === 'role') {
        const userRoles = [user.role, ...(user.additionalRoles || [])];
        return broadcast.targetRoles.some(role => userRoles.includes(role));
      }
      
      if (broadcast.targetAudience === 'department' && user.departmentId) {
        return broadcast.targetDepartments.includes(user.departmentId);
      }
      
      if (broadcast.targetAudience === 'user') {
        return broadcast.targetUserIds.includes(userId);
      }
      
      return false;
    });

    res.json(filteredBroadcasts);
  } catch (error: any) {
    console.error('Get active broadcasts error:', error);
    console.error('Error details:', error.message, error.stack);
    res.status(500).json({ 
      error: 'Failed to fetch broadcasts',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Get all broadcasts (admin only)
export const getAllBroadcasts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.organizationId;
    
    if (!orgId) {
      res.status(403).json({ error: 'Organization required' });
      return;
    }

    const broadcasts = await prisma.broadcastMessage.findMany({
      where: { organizationId: orgId },
      include: { 
        creator: { 
          select: { 
            id: true, 
            name: true, 
            email: true 
          } 
        } 
      },
      orderBy: { createdAt: 'desc' },
    });
    
    res.json(broadcasts);
  } catch (error: any) {
    console.error('Get all broadcasts error:', error);
    res.status(500).json({ error: 'Failed to fetch broadcasts' });
  }
};

// Get broadcast by ID (admin only)
export const getBroadcastById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const orgId = req.user!.organizationId;

    const broadcast = await prisma.broadcastMessage.findFirst({
      where: { 
        id,
        organizationId: orgId 
      },
      include: { 
        creator: { 
          select: { 
            id: true, 
            name: true, 
            email: true 
          } 
        } 
      },
    });

    if (!broadcast) {
      res.status(404).json({ error: 'Broadcast not found' });
      return;
    }

    res.json(broadcast);
  } catch (error: any) {
    console.error('Get broadcast by ID error:', error);
    res.status(500).json({ error: 'Failed to fetch broadcast' });
  }
};

// Create broadcast (admin only)
export const createBroadcast = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      message,
      type,
      targetAudience,
      targetRoles,
      targetDepartments,
      targetUserIds,
      startDate,
      endDate,
      isActive,
    } = req.body;

    if (!message || !message.trim()) {
      res.status(400).json({ error: 'Message is required' });
      return;
    }

    if (!type || !['info', 'warning', 'error', 'success'].includes(type)) {
      res.status(400).json({ error: 'Valid type is required (info, warning, error, success)' });
      return;
    }

    if (!targetAudience || !['all', 'role', 'department', 'user'].includes(targetAudience)) {
      res.status(400).json({ error: 'Valid target audience is required (all, role, department, user)' });
      return;
    }

    if (!startDate) {
      res.status(400).json({ error: 'Start date is required' });
      return;
    }

    const orgId = req.user!.organizationId;
    if (!orgId) {
      res.status(403).json({ error: 'Organization required' });
      return;
    }

    // Validate targetRoles if targetAudience is 'role'
    if (targetAudience === 'role' && (!targetRoles || !Array.isArray(targetRoles) || targetRoles.length === 0)) {
      res.status(400).json({ error: 'At least one role must be selected when target audience is "role"' });
      return;
    }

    // Validate targetDepartments if targetAudience is 'department'
    if (targetAudience === 'department' && (!targetDepartments || !Array.isArray(targetDepartments) || targetDepartments.length === 0)) {
      res.status(400).json({ error: 'At least one department must be selected when target audience is "department"' });
      return;
    }

    // Validate targetUserIds if targetAudience is 'user'
    if (targetAudience === 'user' && (!targetUserIds || !Array.isArray(targetUserIds) || targetUserIds.length === 0)) {
      res.status(400).json({ error: 'At least one user must be selected when target audience is "user"' });
      return;
    }

    const broadcast = await prisma.broadcastMessage.create({
      data: {
        message: message.trim(),
        type,
        targetAudience,
        targetRoles: targetRoles || [],
        targetDepartments: targetDepartments || [],
        targetUserIds: targetUserIds || [],
        startDate: new Date(startDate),
        endDate: endDate ? new Date(endDate) : null,
        isActive: isActive !== undefined ? isActive : true,
        organizationId: orgId,
        createdBy: req.user!.userId,
      },
      include: {
        creator: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    res.status(201).json(broadcast);
  } catch (error: any) {
    console.error('Create broadcast error:', error);
    res.status(500).json({ error: 'Failed to create broadcast' });
  }
};

// Update broadcast (admin only)
export const updateBroadcast = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const {
      message,
      type,
      targetAudience,
      targetRoles,
      targetDepartments,
      targetUserIds,
      startDate,
      endDate,
      isActive,
    } = req.body;

    const orgId = req.user!.organizationId;
    if (!orgId) {
      res.status(403).json({ error: 'Organization required' });
      return;
    }

    // Check if broadcast exists and belongs to organization
    const existing = await prisma.broadcastMessage.findFirst({
      where: { 
        id,
        organizationId: orgId 
      },
    });

    if (!existing) {
      res.status(404).json({ error: 'Broadcast not found' });
      return;
    }

    // Validate if message is provided
    if (message !== undefined && !message.trim()) {
      res.status(400).json({ error: 'Message cannot be empty' });
      return;
    }

    // Validate type if provided
    if (type && !['info', 'warning', 'error', 'success'].includes(type)) {
      res.status(400).json({ error: 'Valid type is required (info, warning, error, success)' });
      return;
    }

    // Validate targetAudience if provided
    if (targetAudience && !['all', 'role', 'department', 'user'].includes(targetAudience)) {
      res.status(400).json({ error: 'Valid target audience is required (all, role, department, user)' });
      return;
    }

    // Validate targetRoles if targetAudience is 'role'
    if (targetAudience === 'role' && (!targetRoles || !Array.isArray(targetRoles) || targetRoles.length === 0)) {
      res.status(400).json({ error: 'At least one role must be selected when target audience is "role"' });
      return;
    }

    // Validate targetDepartments if targetAudience is 'department'
    if (targetAudience === 'department' && (!targetDepartments || !Array.isArray(targetDepartments) || targetDepartments.length === 0)) {
      res.status(400).json({ error: 'At least one department must be selected when target audience is "department"' });
      return;
    }

    // Validate targetUserIds if targetAudience is 'user'
    if (targetAudience === 'user' && (!targetUserIds || !Array.isArray(targetUserIds) || targetUserIds.length === 0)) {
      res.status(400).json({ error: 'At least one user must be selected when target audience is "user"' });
      return;
    }

    const updateData: any = {};
    if (message !== undefined) updateData.message = message.trim();
    if (type !== undefined) updateData.type = type;
    if (targetAudience !== undefined) updateData.targetAudience = targetAudience;
    if (targetRoles !== undefined) updateData.targetRoles = targetRoles || [];
    if (targetDepartments !== undefined) updateData.targetDepartments = targetDepartments || [];
    if (targetUserIds !== undefined) updateData.targetUserIds = targetUserIds || [];
    if (startDate !== undefined) updateData.startDate = new Date(startDate);
    if (endDate !== undefined) updateData.endDate = endDate ? new Date(endDate) : null;
    if (isActive !== undefined) updateData.isActive = isActive;

    const broadcast = await prisma.broadcastMessage.update({
      where: { id },
      data: updateData,
      include: {
        creator: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    res.json(broadcast);
  } catch (error: any) {
    console.error('Update broadcast error:', error);
    res.status(500).json({ error: 'Failed to update broadcast' });
  }
};

// Delete broadcast (admin only)
export const deleteBroadcast = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const orgId = req.user!.organizationId;

    if (!orgId) {
      res.status(403).json({ error: 'Organization required' });
      return;
    }

    // Check if broadcast exists and belongs to organization
    const existing = await prisma.broadcastMessage.findFirst({
      where: { 
        id,
        organizationId: orgId 
      },
    });

    if (!existing) {
      res.status(404).json({ error: 'Broadcast not found' });
      return;
    }

    await prisma.broadcastMessage.delete({
      where: { id },
    });

    res.json({ message: 'Broadcast deleted successfully' });
  } catch (error: any) {
    console.error('Delete broadcast error:', error);
    res.status(500).json({ error: 'Failed to delete broadcast' });
  }
};

