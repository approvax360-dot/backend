import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';

// Get all document types
export const getDocumentTypes = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const documentTypes = await prisma.documentType.findMany({
      where: {
        isActive: true,
      },
      include: {
        template: {
          select: {
            id: true,
            name: true,
            description: true,
          },
        },
      },
      orderBy: {
        name: 'asc',
      },
    });

    res.json(documentTypes);
  } catch (error: any) {
    console.error('Get document types error:', error);
    res.status(500).json({ error: 'Failed to fetch document types' });
  }
};

// Get document type by ID
export const getDocumentTypeById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const documentType = await prisma.documentType.findUnique({
      where: { id },
      include: {
        template: {
          select: {
            id: true,
            name: true,
            description: true,
            templateJson: true,
          },
        },
      },
    });

    if (!documentType) {
      res.status(404).json({ error: 'Document type not found' });
      return;
    }

    res.json(documentType);
  } catch (error: any) {
    console.error('Get document type error:', error);
    res.status(500).json({ error: 'Failed to fetch document type' });
  }
};

