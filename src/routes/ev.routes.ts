import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../middleware/auth';

// NOTE: these two routers are intentionally mounted WITHOUT the /api/v1
// prefix in src/index.ts, because that's literally what
// ChargeMateApiService.kt declares (@GET("ev-models"), @GET("driver/ev-profiles"),
// etc). It's an inconsistency versus the rest of the API, but the Retrofit
// interface is the contract that has to match, not the other routes' style.

export const evModelsRouter = Router();

// GET /ev-models — no auth header on this one in the FE interface.
evModelsRouter.get('/ev-models', async (_req, res) => {
  const models = await prisma.eVModel.findMany();
  res.json(
    models.map((m) => ({
      id: m.id,
      brand: m.brand,
      model: m.model,
      variant: m.variant,
      connectors: JSON.parse(m.connectors) as string[],
      maxACPowerKw: m.maxACPowerKw,
      maxDCPowerKw: m.maxDCPowerKw,
    })),
  );
});

export const evProfilesRouter = Router();
evProfilesRouter.use(requireAuth);

function serializeProfile(p: {
  id: string;
  userId: string;
  brand: string;
  model: string;
  variant: string;
  connectors: string;
  maxACPowerKw: number;
  maxDCPowerKw: number;
}) {
  return {
    id: p.id,
    userId: p.userId,
    brand: p.brand,
    model: p.model,
    variant: p.variant,
    connectors: JSON.parse(p.connectors) as string[],
    maxACPowerKw: p.maxACPowerKw,
    maxDCPowerKw: p.maxDCPowerKw,
  };
}

// GET /driver/ev-profiles — the current driver's saved vehicles
evProfilesRouter.get('/driver/ev-profiles', async (req, res) => {
  const profiles = await prisma.eVProfile.findMany({ where: { userId: req.user!.id } });
  res.json(profiles.map(serializeProfile));
});

// POST /driver/ev-profiles
evProfilesRouter.post('/driver/ev-profiles', async (req, res) => {
  const { brand, model, variant, connectors, maxACPowerKw, maxDCPowerKw } = req.body ?? {};
  if (!brand || !model || !Array.isArray(connectors)) {
    return res.status(400).json({ error: 'brand, model and connectors[] are required' });
  }

  const profile = await prisma.eVProfile.create({
    data: {
      userId: req.user!.id,
      brand,
      model,
      variant: variant ?? '',
      connectors: JSON.stringify(connectors),
      maxACPowerKw: maxACPowerKw ?? 7.2,
      maxDCPowerKw: maxDCPowerKw ?? 50.0,
    },
  });

  res.status(201).json(serializeProfile(profile));
});

// PUT /driver/ev-profiles/{id}
evProfilesRouter.put('/driver/ev-profiles/:id', async (req, res) => {
  const existing = await prisma.eVProfile.findUnique({ where: { id: req.params.id } });
  if (!existing || existing.userId !== req.user!.id) {
    return res.status(404).json({ error: 'EV profile not found' });
  }

  const { brand, model, variant, connectors, maxACPowerKw, maxDCPowerKw } = req.body ?? {};

  const updated = await prisma.eVProfile.update({
    where: { id: existing.id },
    data: {
      ...(brand !== undefined ? { brand } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(variant !== undefined ? { variant } : {}),
      ...(Array.isArray(connectors) ? { connectors: JSON.stringify(connectors) } : {}),
      ...(maxACPowerKw !== undefined ? { maxACPowerKw } : {}),
      ...(maxDCPowerKw !== undefined ? { maxDCPowerKw } : {}),
    },
  });

  res.json(serializeProfile(updated));
});

// DELETE /driver/ev-profiles/{id}
evProfilesRouter.delete('/driver/ev-profiles/:id', async (req, res) => {
  const existing = await prisma.eVProfile.findUnique({ where: { id: req.params.id } });
  if (!existing || existing.userId !== req.user!.id) {
    return res.status(404).json({ error: 'EV profile not found' });
  }
  await prisma.eVProfile.delete({ where: { id: existing.id } });
  res.status(204).send();
});
