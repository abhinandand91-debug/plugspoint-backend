import { NextFunction, Request, Response } from 'express';
import { verifyToken } from '../utils/jwt';

// Augment Express's Request type so `req.user` is typed everywhere it's used.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: {
        id: string;
        role: 'DRIVER' | 'HOST' | 'ADMIN';
      };
    }
  }
}

/**
 * Verifies the `Authorization: Bearer <token>` header and attaches the
 * decoded user (id + role) to req.user. Matches the FE's ChargeMateApiService,
 * which sends this header on every authenticated route.
 */
export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or malformed Authorization header' });
  }

  const token = header.slice('Bearer '.length).trim();
  try {
    const payload = verifyToken(token);
    req.user = { id: payload.sub, role: payload.role };
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

/** Use after requireAuth to restrict a route to one role. */
export function requireRole(role: 'DRIVER' | 'HOST' | 'ADMIN') {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.user?.role !== role) {
      return res.status(403).json({ error: `This endpoint requires the ${role} role` });
    }
    next();
  };
}
