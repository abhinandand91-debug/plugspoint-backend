import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../middleware/auth';

export const notificationsRouter = Router();

notificationsRouter.use(requireAuth);

// POST /api/v1/notifications/device-token — call this once after login (and
// again whenever FCM hands the app a refreshed token) so the backend knows
// where to push notifications for this user. A token can only belong to one
// user at a time (e.g. after a logout/login as someone else on the same
// device), so registering it here reassigns it.
notificationsRouter.post('/device-token', async (req, res) => {
  const { token, platform } = req.body ?? {};
  if (!token) return res.status(400).json({ error: 'token is required' });

  await prisma.deviceToken.upsert({
    where: { token },
    update: { userId: req.user!.id, platform: platform ?? 'ANDROID' },
    create: { userId: req.user!.id, token, platform: platform ?? 'ANDROID' },
  });

  res.status(204).send();
});

// DELETE /api/v1/notifications/device-token — call on logout so a shared/
// reset device stops receiving this user's notifications.
notificationsRouter.delete('/device-token', async (req, res) => {
  const { token } = req.body ?? {};
  if (!token) return res.status(400).json({ error: 'token is required' });

  await prisma.deviceToken.deleteMany({ where: { token, userId: req.user!.id } });
  res.status(204).send();
});
