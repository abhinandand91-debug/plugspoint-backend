import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { prisma } from '../lib/prisma';
import { signToken } from '../utils/jwt';

export const authRouter = Router();

/**
 * Not part of the FE's Retrofit contract (the app assumes accounts already
 * exist), but needed so we have a way to create test users without hand
 * editing the DB. Keep this route around for QA/seeding; the seed script
 * also creates a couple of accounts directly.
 */
authRouter.post('/register', async (req, res) => {
  const { email, password, name, role, phone } = req.body ?? {};

  if (!email || !password || !name || !role) {
    return res.status(400).json({ error: 'email, password, name and role are required' });
  }
  if (role !== 'DRIVER' && role !== 'HOST') {
    return res.status(400).json({ error: 'role must be DRIVER or HOST' });
  }

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    return res.status(409).json({ error: 'A user with this email already exists' });
  }

  const passwordHash = await bcrypt.hash(password, 10);

  const user = await prisma.user.create({
    data: {
      email,
      passwordHash,
      name,
      phone: phone ?? '',
      role,
      ...(role === 'DRIVER'
        ? { driverProfile: { create: {} } }
        : { hostProfile: { create: {} } }),
    },
    include: { driverProfile: true, hostProfile: true },
  });

  res.status(201).json({ id: user.id, email: user.email, name: user.name, role: user.role });
});

// POST /api/v1/auth/login
// Matches ChargeMateApiService.login(LoginRequest): Response<LoginResponse>
authRouter.post('/login', async (req, res) => {
  const { email, password } = req.body ?? {};

  if (!email || !password) {
    return res.status(400).json({ status: 'error', message: 'email and password are required' });
  }

  const user = await prisma.user.findUnique({
    where: { email },
    include: { driverProfile: true, hostProfile: true },
  });

  if (!user) {
    return res.status(401).json({ status: 'error', message: 'Invalid credentials' });
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    return res.status(401).json({ status: 'error', message: 'Invalid credentials' });
  }

  const token = signToken({ sub: user.id, role: user.role as 'DRIVER' | 'HOST' | 'ADMIN' });

  res.json({
    status: 'success',
    token,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    },
    driverProfile: user.driverProfile
      ? {
          id: user.driverProfile.id,
          vehiclePlate: user.driverProfile.vehiclePlate,
          walletBalance: user.driverProfile.walletBalance,
        }
      : null,
    hostProfile: user.hostProfile
      ? {
          id: user.hostProfile.id,
          rating: user.hostProfile.rating,
          joinedDate: user.hostProfile.joinedDate.toISOString(),
        }
      : null,
    message: 'Login successful',
  });
});
