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
import { hashPassword } from '../utils/password';

const router = Router();

// One-time bootstrap endpoint to seed the very first admin user.
//
// Hardening vs. the previous implementation:
//   1. Requires `x-bootstrap-token` header matching the env-only
//      ADMIN_BOOTSTRAP_TOKEN. If the env var is not set, the endpoint is
//      disabled and returns 404 — preventing accidental exposure on
//      production deploys where bootstrap is not in progress.
//   2. Still refuses to run if any admin already exists, so it is
//      effectively a one-shot initialisation tool.
//   3. Hashes the password and enforces a minimum length.
router.post('/admin', async (req, res) => {
  try {
    const expectedToken = process.env.ADMIN_BOOTSTRAP_TOKEN;
    if (!expectedToken || expectedToken.length < 16) {
      return res.status(404).json({ error: 'Not found' });
    }

    const providedToken = req.headers['x-bootstrap-token'];
    if (typeof providedToken !== 'string' || providedToken !== expectedToken) {
      return res.status(401).json({ error: 'Invalid bootstrap token' });
    }

    const { name, email, password } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Name, email, and password are required' });
    }
    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long' });
    }

    const existingAdmin = await prisma.user.findFirst({
      where: { role: 'admin' },
    });
    if (existingAdmin) {
      return res.status(403).json({ error: 'Admin user already exists. Use admin panel to create more.' });
    }

    const passwordHash = await hashPassword(password);
    const admin = await prisma.user.create({
      data: {
        name,
        email,
        password: passwordHash,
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
      user: admin,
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
