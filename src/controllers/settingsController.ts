import { Request, Response } from 'express';
import prisma from '../database';

// Status Handlers
export const getStatuses = async (req: Request, res: Response) => {
  try {
    const statuses = await prisma.status.findMany({
      orderBy: { order: 'asc' },
    });
    res.json(statuses);
  } catch (error) {
    console.error('Failed to get statuses:', error);
    res.status(500).json({ error: 'Failed to retrieve statuses' });
  }
};

export const createStatus = async (req: Request, res: Response) => {
  try {
    const { name, color, order } = req.body;
    
    if (!name) {
      return res.status(400).json({ error: 'Status name is required' });
    }

    const newStatus = await prisma.status.create({
      data: { 
        name, 
        color: color || '#808080', 
        order: order || 0 
      },
    });
    res.status(201).json(newStatus);
  } catch (error: any) {
    console.error('Failed to create status:', error);
    console.error('Error details:', error.message, error.stack);
    
    // Handle unique constraint violation
    if (error.code === 'P2002') {
      return res.status(400).json({ error: 'Status with this name already exists' });
    }
    
    res.status(500).json({ error: 'Failed to create status', details: error.message });
  }
};

export const updateStatus = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, color, order } = req.body;
    const updatedStatus = await prisma.status.update({
      where: { id },
      data: { name, color, order },
    });
    res.json(updatedStatus);
  } catch (error) {
    console.error(`Failed to update status ${req.params.id}:`, error);
    res.status(500).json({ error: 'Failed to update status' });
  }
};

export const deleteStatus = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    // Note: You might want to handle what happens to tasks with this status
    await prisma.status.delete({ where: { id } });
    res.status(204).send();
  } catch (error) {
    console.error(`Failed to delete status ${req.params.id}:`, error);
    res.status(500).json({ error: 'Failed to delete status' });
  }
};


// Flag Handlers
export const getFlags = async (req: Request, res: Response) => {
    try {
      const flags = await prisma.flag.findMany({
        orderBy: { order: 'asc' },
      });
      res.json(flags);
    } catch (error) {
      console.error('Failed to get flags:', error);
      res.status(500).json({ error: 'Failed to retrieve flags' });
    }
  };
  
  export const createFlag = async (req: Request, res: Response) => {
    try {
      const { name, color, order } = req.body;
      const newFlag = await prisma.flag.create({
        data: { name, color, order },
      });
      res.status(201).json(newFlag);
    } catch (error) {
      console.error('Failed to create flag:', error);
      res.status(500).json({ error: 'Failed to create flag' });
    }
  };
  
  export const updateFlag = async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { name, color, order } = req.body;
      const updatedFlag = await prisma.flag.update({
        where: { id },
        data: { name, color, order },
      });
      res.json(updatedFlag);
    } catch (error) {
      console.error(`Failed to update flag ${req.params.id}:`, error);
      res.status(500).json({ error: 'Failed to update flag' });
    }
  };
  
  export const deleteFlag = async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      await prisma.flag.delete({ where: { id } });
      res.status(204).send();
    } catch (error) {
      console.error(`Failed to delete flag ${req.params.id}:`, error);
      res.status(500).json({ error: 'Failed to delete flag' });
    }
  };
