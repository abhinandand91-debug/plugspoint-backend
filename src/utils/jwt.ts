import jwt from 'jsonwebtoken';

const JWT_SECRET = process.env.JWT_SECRET || 'chargemate-dev-secret-change-me';
const JWT_EXPIRES_IN = '30d';

export interface TokenPayload {
  sub: string; // userId
  role: 'DRIVER' | 'HOST' | 'ADMIN';
}

export function signToken(payload: TokenPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}

export function verifyToken(token: string): TokenPayload {
  return jwt.verify(token, JWT_SECRET) as TokenPayload;
}
