/**
 * scripts/test-reel.ts
 * Run: npm run test:reel [optional_image_path]
 *
 * Runs framing (image_framer.py) + rendering (reelGenerator.ts) on a sample image
 * and saves the finished 1080x1920 15s MP4 locally in temp/videos/test_reel_latest.mp4.
 */

import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import config from '../config/env';
import { ensureDirectories, deleteFile } from '../src/utils/cleanup';
import { frameDarshanImage } from '../src/video/imageFramer';
import { generateReelFromImage } from '../src/video/reelGenerator';
import Logger from '../src/utils/logger';

// @ts-ignore
import ffmpegStatic from 'ffmpeg-static';

const logger = Logger.forModule('TestReel');

const ffmpegPath =
  ffmpegStatic && typeof ffmpegStatic === 'string' ? `"${ffmpegStatic}"` : 'ffmpeg';

function findSampleImage(): string {
  const argPath = process.argv[2];
  if (argPath && fs.existsSync(argPath)) {
    return path.resolve(argPath);
  }

  const assetsDir = path.resolve(process.cwd(), 'assets');
  if (fs.existsSync(assetsDir)) {
    const candidates = fs.readdirSync(assetsDir).filter((f) => {
      const lower = f.toLowerCase();
      return (
        (lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.png')) &&
        !lower.startsWith('template')
      );
    });
    if (candidates.length > 0) {
      return path.join(assetsDir, candidates[0]);
    }
  }

  const fallbackSample = path.join(config.tempImagesDir, 'sample_darshan_test.jpg');
  if (!fs.existsSync(fallbackSample)) {
    logger.info('No sample image found in assets/. Generating a test darshan photo via FFmpeg...');
    try {
      execSync(
        `${ffmpegPath} -y -f lavfi -i "color=c=0x7c2d12:s=1080x1350" -vframes 1 "${fallbackSample}"`,
        { stdio: 'ignore' }
      );
    } catch {
      throw new Error('Failed to generate sample test image. Pass an image path as argument: npm run test:reel <path>');
    }
  }
  return fallbackSample;
}

async function run(): Promise<void> {
  const startMs = Date.now();

  ensureDirectories([
    config.tempDir,
    config.tempImagesDir,
    config.tempVideosDir,
    config.musicDir
  ]);

  const inputImage = findSampleImage();
  logger.info(`📸 Input image: ${inputImage}`);

  const framedImage = await frameDarshanImage(inputImage);
  const outputVideo = path.join(config.tempVideosDir, 'test_reel_latest.mp4');

  const resultPath = await generateReelFromImage(framedImage, {
    outputPath: outputVideo,
    duration: config.reelDuration || 15
  });

  if (framedImage !== inputImage) {
    deleteFile(framedImage);
  }

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
  logger.success('======================================================');
  logger.success(`🎉 Test Reel ready in ${elapsedSec}s: ${resultPath}`);
  logger.success('Run "npm run test:send" to test sending it to admins.');
  logger.success('======================================================');
}

run().catch((err: unknown) => {
  logger.error('Test Reel failed:', err);
  process.exit(1);
});
