import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { getUserTaskPrefs, setUserTaskPrefs } from '../services/userTaskPrefs';

export const getMyTaskPrefs = async (req: AuthRequest, res: Response): Promise<void> => {
  const prefs = getUserTaskPrefs(req.user?.userId);
  res.json({ ...prefs, listOrder: prefs.order });
};

export const updateMyTaskPrefs = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json({ error: 'Not signed in' });
    return;
  }
  const order = req.body?.order ?? req.body?.listOrder;
  if (order !== 'oldest' && order !== 'default') {
    res.status(400).json({ error: 'order must be "default" or "oldest"' });
    return;
  }
  try {
    const prefs = setUserTaskPrefs(userId, { order });
    res.json({ ...prefs, listOrder: prefs.order });
  } catch (error: any) {
    console.error('updateMyTaskPrefs', error);
    res.status(500).json({ error: 'Could not save preference' });
  }
};
