import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth';
import {
  getUsers,
  getUserById,
  createUser,
  updateUser,
  deleteUser,
} from '../controllers/userController';
import { enforceUserLimit } from '../middleware/subscriptionLimits';
import prisma from '../database';

const router = Router();

// Create admin user endpoint (no auth required for initial setup - must be first)
router.post('/admin', async (req, res) => {
  try {
    const { name, email, password } = req.body;
    
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Name, email, and password are required' });
    }

    // Check if any admin exists
    const existingAdmin = await prisma.user.findFirst({
      where: { role: 'admin' },
    });

    if (existingAdmin) {
      return res.status(403).json({ error: 'Admin user already exists. Use admin panel to create more.' });
    }

    const admin = await prisma.user.create({
      data: {
        name,
        email,
        password,
        role: 'admin',
        active: true,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        active: true,
      },
    });

    res.status(201).json({ 
      message: 'Admin user created successfully',
      user: admin 
    });
  } catch (error: any) {
    console.error('Create admin error:', error);
    res.status(500).json({ error: 'Failed to create admin user' });
  }
});

// All other routes require authentication
router.use(authenticate);

// GET routes (read-only) - available to all authenticated users
router.get('/', getUsers);  // Anyone can view users for task assignment
router.get('/:id', getUserById);

// Write routes - admin only
router.post('/', requireRole(['admin']), enforceUserLimit, createUser);
router.put('/:id', requireRole(['admin']), updateUser);
router.delete('/:id', requireRole(['admin']), deleteUser);

export default router;
