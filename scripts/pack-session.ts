/**
 * scripts/pack-session.ts
 * Run: npm run session:pack
 *
 * Packs the full WhatsApp session into temp/wa_session.txt.
 * Upload its content as a Render Secret File named wa_session.txt.
 * Treat it like a password: never commit or share it.
 */

import fs from 'fs';
import path from 'path';
import config from '../config/env';
import { packSession } from '../src/utils/sessionSync';

const waDir = config.waSessionDir;

if (!fs.existsSync(path.join(waDir, 'creds.json'))) {
  console.error('❌ wa-session/creds.json not found. Run "npm run wa:scan" first.');
  process.exit(1);
}

const packed = packSession(waDir);
const outPath = path.join(config.tempDir, 'wa_session.txt');
fs.mkdirSync(config.tempDir, { recursive: true });
fs.writeFileSync(outPath, packed, 'utf8');

console.log(`✅ Session packed (${Math.round(packed.length / 1024)} KB): ${outPath}`);
console.log('Copy it with:  clip < temp\\wa_session.txt');
console.log('Then paste it in Render > Environment > Secret Files, file name: wa_session.txt');
