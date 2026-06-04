import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';

// Get all bank holidays (organization-specific + global)
export const getBankHolidays = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    
    const holidays = await prisma.bankHoliday.findMany({
      where: {
        OR: [
          { organizationId: organizationId || null },
          { organizationId: null }, // Global holidays
        ],
      },
      orderBy: { date: 'asc' },
    });

    // Convert to date strings (YYYY-MM-DD) for frontend
    const holidayDates = holidays.map(h => {
      const date = new Date(h.date);
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const day = String(date.getDate()).padStart(2, '0');
      return {
        id: h.id,
        name: h.name,
        date: `${year}-${month}-${day}`,
        isRecurring: h.isRecurring,
      };
    });

    res.json(holidayDates);
  } catch (error: any) {
    console.error('Get bank holidays error:', error);
    res.status(500).json({ error: 'Failed to fetch bank holidays' });
  }
};

// Get Saturday configuration
export const getSaturdayConfig = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    
    if (!organizationId) {
      res.json({ saturdayWorking: 'none' });
      return;
    }

    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { settings: true },
    });

    // Keep default aligned with workingDaysCalculator fallback.
    let saturdayWorking = 'none';
    if (org?.settings) {
      try {
        const settings = JSON.parse(org.settings);
        saturdayWorking = settings.saturdayWorking || 'none';
      } catch {
        // Invalid JSON, use default
      }
    }

    res.json({ saturdayWorking });
  } catch (error: any) {
    console.error('Get Saturday config error:', error);
    res.status(500).json({ error: 'Failed to fetch Saturday configuration' });
  }
};

// Admin only: Create bank holiday
export const createBankHoliday = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Access denied: Admin only' });
      return;
    }

    const { name, date, isRecurring } = req.body;
    const organizationId = req.user?.organizationId || null;

    if (!name || !date) {
      res.status(400).json({ error: 'Name and date are required' });
      return;
    }

    const holiday = await prisma.bankHoliday.create({
      data: {
        name,
        date: new Date(date),
        organizationId,
        isRecurring: isRecurring || false,
      },
    });

    res.status(201).json(holiday);
  } catch (error: any) {
    console.error('Create bank holiday error:', error);
    res.status(500).json({ error: 'Failed to create bank holiday' });
  }
};

// Admin only: Delete bank holiday
export const deleteBankHoliday = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Access denied: Admin only' });
      return;
    }

    const { id } = req.params;

    await prisma.bankHoliday.delete({
      where: { id },
    });

    res.json({ message: 'Holiday deleted successfully' });
  } catch (error: any) {
    console.error('Delete bank holiday error:', error);
    res.status(500).json({ error: 'Failed to delete bank holiday' });
  }
};

// Admin only: Update Saturday configuration
export const updateSaturdayConfig = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Access denied: Admin only' });
      return;
    }

    const { saturdayWorking } = req.body;
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      res.status(400).json({ error: 'Organization ID required' });
      return;
    }

    if (!['none', 'all', 'alternate', '2nd_4th'].includes(saturdayWorking)) {
      res.status(400).json({ error: 'Invalid Saturday configuration' });
      return;
    }

    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { settings: true },
    });

    let settings: any = {};
    if (org?.settings) {
      try {
        settings = JSON.parse(org.settings);
      } catch {
        // Invalid JSON, start fresh
      }
    }

    settings.saturdayWorking = saturdayWorking;

    await prisma.organization.update({
      where: { id: organizationId },
      data: {
        settings: JSON.stringify(settings),
      },
    });

    res.json({ message: 'Saturday configuration updated', saturdayWorking });
  } catch (error: any) {
    console.error('Update Saturday config error:', error);
    res.status(500).json({ error: 'Failed to update Saturday configuration' });
  }
};

// Admin only: Bulk import holidays from CSV/Excel
export const importHolidays = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Access denied: Admin only' });
      return;
    }

    const { holidays } = req.body; // Array of { name, date, isRecurring }
    const organizationId = req.user?.organizationId || null;

    if (!Array.isArray(holidays) || holidays.length === 0) {
      res.status(400).json({ error: 'Holidays array is required' });
      return;
    }

    const holidayData = holidays.map((h: any) => ({
      name: h.name,
      date: new Date(h.date),
      organizationId,
      isRecurring: h.isRecurring || false,
    }));

    // Replace createMany with individual creates to handle duplicates (MongoDB compatibility)
    let importedCount = 0;
    for (const holiday of holidayData) {
      try {
        await prisma.bankHoliday.create({
          data: holiday,
        });
        importedCount++;
      } catch (error: any) {
        // Ignore duplicate key errors (P2002)
        if (error.code === 'P2002') {
          console.log(`Holiday already exists: ${holiday.date}`);
          continue;
        }
        throw error;
      }
    }

    res.json({ message: `${importedCount} holidays imported successfully` });
  } catch (error: any) {
    console.error('Import holidays error:', error);
    res.status(500).json({ error: 'Failed to import holidays' });
  }
};

