/**
 * scripts/test-send.ts
 * Run: npm run test:send
 *
 * Sends the latest test Reel from temp/videos/ to configured admins via WhatsApp.
 * Honors DRY_RUN=true.
 */

import fs from 'fs';
import path from 'path';
import config, { validateConfig } from '../config/env';
import { ensureSessionsRestored } from '../src/utils/sessionSync';
import { calculateGujaratiPanchang, generateReelCaption } from '../config/captions';
import { getMusicQueryForDay } from '../config/music';
import { sendReelToAdmins } from '../src/whatsapp/adminNotifier';
import WhatsAppClient from '../src/whatsapp/client';
import Logger from '../src/utils/logger';

const logger = Logger.forModule('TestSend');

function findLatestVideo(): string {
  const preferred = path.join(config.tempVideosDir, 'test_reel_latest.mp4');
  if (fs.existsSync(preferred)) {
    return preferred;
  }

  if (!fs.existsSync(config.tempVideosDir)) {
    throw new Error('temp/videos/ does not exist. Run "npm run test:reel" first.');
  }

  const videos = fs
    .readdirSync(config.tempVideosDir)
    .filter((f) => f.toLowerCase().endsWith('.mp4'))
    .map((f) => {
      const fullPath = path.join(config.tempVideosDir, f);
      return { fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (videos.length === 0) {
    throw new Error('No .mp4 files found in temp/videos/. Run "npm run test:reel" first.');
  }

  return videos[0].fullPath;
}

async function run(): Promise<void> {
  validateConfig({ requireGroup: false, requireAdmins: true });

  const videoPath = findLatestVideo();
  const now = new Date();
  const panchang = calculateGujaratiPanchang(now);
  const caption = generateReelCaption({ date: now });
  const songSuggestion = getMusicQueryForDay(now);

  logger.info(`🎬 Selected video: ${videoPath}`);

  if (config.dryRun) {
    const res = await sendReelToAdmins({
      videoPath,
      caption,
      songSuggestion,
      dateLabel: panchang.dateStr
    });
    logger.success(`DRY_RUN test:send complete: ${JSON.stringify(res)}`);
    return;
  }

  ensureSessionsRestored();
  const client = new WhatsAppClient();
  await client.start();

  // Wait up to 45s for WhatsApp connection to open
  const deadline = Date.now() + 45_000;
  while (!client.isReady && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
  }

  if (!client.isReady) {
    await client.stop();
    throw new Error('Timed out waiting for WhatsApp connection.');
  }

  try {
    const res = await sendReelToAdmins({
      videoPath,
      caption,
      songSuggestion,
      dateLabel: panchang.dateStr
    });
    logger.success(`test:send complete: ${JSON.stringify(res)}`);
  } finally {
    await client.stop();
  }
}

run()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    logger.error('Test send failed:', err);
    process.exit(1);
  });
