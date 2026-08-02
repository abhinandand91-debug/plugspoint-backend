import admin from 'firebase-admin';
import fs from 'fs';
import path from 'path';

/**
 * Two ways to supply the service account, so this works both locally and on
 * a git-based deploy:
 *  1. FIREBASE_SERVICE_ACCOUNT_JSON_BASE64 — the whole key file, base64
 *     encoded, as an env var. This is what production hosts (Railway,
 *     Render, ...) should use — the JSON file itself is gitignored on
 *     purpose, so it never reaches a git-deployed server.
 *  2. A file on disk (FIREBASE_SERVICE_ACCOUNT_PATH, or
 *     backend/firebase-service-account.json by default) — simplest for
 *     local dev, where you can just drop the downloaded file in place.
 * Neither present -> push notifications are disabled but nothing crashes;
 * every call site in notificationService.ts treats this as a no-op.
 */
function loadServiceAccount(): Record<string, unknown> | null {
  const base64 = process.env.FIREBASE_SERVICE_ACCOUNT_JSON_BASE64;
  if (base64) {
    try {
      return JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
    } catch (err) {
      console.error('[firebase] FIREBASE_SERVICE_ACCOUNT_JSON_BASE64 is set but failed to decode/parse', err);
      return null;
    }
  }

  const filePath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH
    ? path.resolve(process.env.FIREBASE_SERVICE_ACCOUNT_PATH)
    : path.resolve(__dirname, '../../firebase-service-account.json');

  if (fs.existsSync(filePath)) {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }

  console.warn(
    `[firebase] No FIREBASE_SERVICE_ACCOUNT_JSON_BASE64 env var and no file at ${filePath} — push notifications are disabled (device-token registration still works, sends are silently skipped).`,
  );
  return null;
}

let messaging: admin.messaging.Messaging | null = null;

const serviceAccount = loadServiceAccount();
if (serviceAccount) {
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount as admin.ServiceAccount) });
  messaging = admin.messaging();
  console.log(`[firebase] Initialized for project ${serviceAccount.project_id} — push notifications are live.`);
}

export { messaging };
