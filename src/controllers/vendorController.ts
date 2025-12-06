import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';

/**
 * Create vendor
 */
export const createVendor = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { name, mobile, email, address } = req.body;

    if (!name) {
      res.status(400).json({ error: 'Vendor name is required' });
      return;
    }

    const vendor = await prisma.vendor.create({
      data: {
        organizationId: req.user!.organizationId || '',
        name,
        mobile,
        email,
        address,
        isActive: true,
      },
    });

    res.status(201).json(vendor);
  } catch (error: any) {
    console.error('Create vendor error:', error);
    res.status(400).json({ error: error.message || 'Failed to create vendor' });
  }
};

/**
 * Get all vendors for organization
 */
export const getVendors = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { search, isActive } = req.query;

    const where: any = {
      organizationId: req.user!.organizationId || '',
    };

    if (isActive !== undefined) {
      where.isActive = isActive === 'true';
    }

    if (search) {
      where.OR = [
        { name: { contains: search as string } },
        { mobile: { contains: search as string } },
        { email: { contains: search as string } },
      ];
    }

    const vendors = await prisma.vendor.findMany({
      where,
      orderBy: { name: 'asc' },
    });

    res.status(200).json(vendors);
  } catch (error: any) {
    console.error('Get vendors error:', error);
    res.status(500).json({ error: error.message || 'Failed to get vendors' });
  }
};

/**
 * Get vendor by ID
 */
export const getVendorById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const vendor = await prisma.vendor.findUnique({
      where: { id },
    });

    if (!vendor) {
      res.status(404).json({ error: 'Vendor not found' });
      return;
    }

    // Check organization access
    if (vendor.organizationId !== req.user!.organizationId) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    res.status(200).json(vendor);
  } catch (error: any) {
    console.error('Get vendor error:', error);
    res.status(500).json({ error: error.message || 'Failed to get vendor' });
  }
};

/**
 * Update vendor
 */
export const updateVendor = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, mobile, email, address, isActive } = req.body;

    const vendor = await prisma.vendor.findUnique({
      where: { id },
    });

    if (!vendor) {
      res.status(404).json({ error: 'Vendor not found' });
      return;
    }

    // Check organization access
    if (vendor.organizationId !== req.user!.organizationId) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    const updated = await prisma.vendor.update({
      where: { id },
      data: {
        name,
        mobile,
        email,
        address,
        isActive,
      },
    });

    res.status(200).json(updated);
  } catch (error: any) {
    console.error('Update vendor error:', error);
    res.status(400).json({ error: error.message || 'Failed to update vendor' });
  }
};

/**
 * Delete vendor
 */
export const deleteVendor = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const vendor = await prisma.vendor.findUnique({
      where: { id },
    });

    if (!vendor) {
      res.status(404).json({ error: 'Vendor not found' });
      return;
    }

    // Check organization access
    if (vendor.organizationId !== req.user!.organizationId) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    await prisma.vendor.delete({
      where: { id },
    });

    res.status(200).json({ message: 'Vendor deleted successfully' });
  } catch (error: any) {
    console.error('Delete vendor error:', error);
    res.status(400).json({ error: error.message || 'Failed to delete vendor' });
  }
};



