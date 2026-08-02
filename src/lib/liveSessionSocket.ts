import { WebSocketServer, WebSocket } from 'ws';
import type { Server as HttpServer } from 'http';
import { verifyToken } from '../utils/jwt';
import { prisma } from './prisma';

/**
 * Live in-session updates (kWh ticking up, running cost) for the Android
 * app while a booking is ACTIVE. Connect with:
 *   ws://<host>/ws?bookingId=<id>&token=<jwt>
 * The server pushes a JSON message every time recordMeterReading() updates
 * that booking; it does not expect anything back from the client.
 *
 * This is a plain in-memory subscriber map — fine for a single backend
 * instance. If this ever runs behind multiple server instances, swap the
 * broadcast for something backed by Redis pub/sub instead.
 */
const subscribers = new Map<string, Set<WebSocket>>();

export function attachLiveSessionSocket(server: HttpServer) {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', async (ws, req) => {
    const url = new URL(req.url ?? '', 'http://localhost');
    const bookingId = url.searchParams.get('bookingId');
    const token = url.searchParams.get('token');

    if (!bookingId || !token) {
      ws.close(4000, 'bookingId and token query params are required');
      return;
    }

    try {
      const payload = verifyToken(token);
      const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
      if (!booking) {
        ws.close(4004, 'Booking not found');
        return;
      }
      // Only the driver on the session, or the host of that station, may subscribe.
      const isDriver = payload.sub === booking.driverId;
      let isHost = false;
      if (!isDriver && payload.role === 'HOST') {
        const hostProfile = await prisma.hostProfile.findUnique({ where: { userId: payload.sub } });
        isHost = !!hostProfile && (await prisma.station.count({ where: { id: booking.stationId, hostId: hostProfile.id } })) > 0;
      }
      if (!isDriver && !isHost) {
        ws.close(4003, 'Not authorized for this booking');
        return;
      }
    } catch {
      ws.close(4001, 'Invalid or expired token');
      return;
    }

    if (!subscribers.has(bookingId)) subscribers.set(bookingId, new Set());
    subscribers.get(bookingId)!.add(ws);

    ws.on('close', () => {
      subscribers.get(bookingId)?.delete(ws);
      if (subscribers.get(bookingId)?.size === 0) subscribers.delete(bookingId);
    });
  });

  console.log('[live-session-ws] Attached at /ws — connect with ?bookingId=&token=');
}

export function broadcastBookingUpdate(bookingId: string, payload: Record<string, unknown>) {
  const sockets = subscribers.get(bookingId);
  if (!sockets || sockets.size === 0) return;
  const message = JSON.stringify({ bookingId, ...payload });
  for (const ws of sockets) {
    if (ws.readyState === WebSocket.OPEN) ws.send(message);
  }
}
