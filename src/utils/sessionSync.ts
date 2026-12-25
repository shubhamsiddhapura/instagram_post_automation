import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import config from '../../config/env';
import Logger from './logger';

const logger = Logger.forModule('SessionSync');

// Render mounts Secret Files here
const SECRET_FILE = process.env.WA_SESSION_SECRET_FILE || '/etc/secrets/wa_session.txt';

// Not needed to read messages, and WhatsApp sends them again. Leaving them out keeps the
// packed session around 80 KB: Render's Docker build fails when a secret is too large.
const SKIP_PREFIXES = ['lid-', 'tctoken-', 'app-state-sync-version-'];

/**
 * Packs the session folder into one gzipped, base64 string.
 * Includes the pre-keys and sessions: without them WhatsApp connects,
 * but incoming messages fail to decrypt (Bad MAC).
 */
export function packSession(waDir: string): string {
  const files: Record<string, string> = {};
  for (const name of fs.readdirSync(waDir)) {
    if (!name.endsWith('.json') || SKIP_PREFIXES.some(prefix => name.startsWith(prefix))) continue;
    files[name] = fs.readFileSync(path.join(waDir, name), 'utf8');
  }
  return zlib.gzipSync(Buffer.from(JSON.stringify(files), 'utf8')).toString('base64');
}

/** Writes a packed session to disk. Also accepts the older format that held only creds.json. */
export function unpackSession(raw: string, waDir: string): number {
  const buf = Buffer.from(raw.trim(), 'base64');
  let text: string;
  try {
    text = zlib.gunzipSync(buf).toString('utf8');
  } catch {
    text = buf.toString('utf8');
  }
  const parsed = JSON.parse(text);
  const files: Record<string, string> = parsed['creds.json'] ? parsed : { 'creds.json': text };

  fs.mkdirSync(waDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(waDir, path.basename(name)), content, 'utf8');
  }
  return Object.keys(files).length;
}

/**
 * Restores the WhatsApp session on a fresh container, from the Render
 * Secret File first, then the WA_SESSION_DATA environment variable.
 */
export function ensureSessionsRestored(): void {
  const waDir = config.waSessionDir;
  if (fs.existsSync(path.join(waDir, 'creds.json'))) return;

  const fromFile = fs.existsSync(SECRET_FILE);
  const raw = fromFile ? fs.readFileSync(SECRET_FILE, 'utf8') : process.env.WA_SESSION_DATA;
  if (!raw) {
    logger.warn('No saved WhatsApp session found. A new QR scan is needed.');
    return;
  }

  const source = fromFile ? 'secret file' : 'WA_SESSION_DATA';
  try {
    const count = unpackSession(raw, waDir);
    logger.success(`✅ Restored WhatsApp session from ${source} (${count} files).`);
    if (count === 1) {
      logger.warn('Only creds.json was restored, so messages may fail to decrypt. Run npm run session:pack again.');
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(`Failed to restore WhatsApp session from ${source}: ${msg}`);
  }
}
