import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { startOCPPMockServer } from './ocpp-mock';
import { authRouter } from './routes/auth.routes';
import { stationsRouter } from './routes/stations.routes';
import { bookingsRouter } from './routes/bookings.routes';
import { walletRouter } from './routes/wallet.routes';
import { evModelsRouter, evProfilesRouter } from './routes/ev.routes';
import { queueRouter } from './routes/queue.routes';
import { paymentsRouter } from './routes/payments.routes';
import { notificationsRouter } from './routes/notifications.routes';
import { adminRouter } from './routes/admin.routes';
import { attachLiveSessionSocket } from './lib/liveSessionSocket';
import './lib/firebase'; // side-effect: initializes firebase-admin if a service account is present

dotenv.config();

const app = express();

app.use(cors());
// `verify` stashes the raw request bytes on req.rawBody — the Razorpay
// webhook needs to HMAC the exact bytes Razorpay sent, not a re-serialized
// copy of the parsed JSON (those aren't guaranteed to be byte-identical).
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as any).rawBody = buf;
    },
  }),
);

// Everything below matches app/src/main/java/com/example/data/network/ChargeMateApiService.kt
// route-for-route. See ChargeMate_Backend_Plan.md for the reasoning behind
// treating that file as the canonical contract instead of the two markdown
// docs in the repo root. /api/v1/payments/* is the one addition ahead of the
// FE contract — see payments.routes.ts.

app.use('/api/v1/auth', authRouter);
app.use('/api/v1', stationsRouter); // /driver/stations, /host/stations, /stations/:id, /chargers/nearby, intents
app.use('/api/v1/bookings', bookingsRouter);
app.use('/api/v1/wallet', walletRouter);
app.use('/api/v1/queue', queueRouter);
app.use('/api/v1/payments', paymentsRouter);
app.use('/api/v1/notifications', notificationsRouter);
app.use('/api/v1/admin', adminRouter); // station review queue only, for now — see admin.routes.ts

// These two are intentionally NOT under /api/v1 — see ev.routes.ts for why.
app.use('/', evModelsRouter);
app.use('/', evProfilesRouter);

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = Number(process.env.PORT) || 3000;
const httpServer = app.listen(PORT, () => {
  console.log(`ChargeMate API listening on port ${PORT}`);
});

// Live in-session updates (kWh/cost ticking up while a booking is ACTIVE)
// share this same HTTP server/port — connect at ws://<host>:${PORT}/ws?bookingId=&token=
attachLiveSessionSocket(httpServer);

startOCPPMockServer(Number(process.env.OCPP_MOCK_PORT) || 3001);
