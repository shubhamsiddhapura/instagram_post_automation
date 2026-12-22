import fs from 'fs';
import { WASocket, AnyMessageContent } from '@whiskeysockets/baileys';
import config from '../../config/env';
import Logger from '../utils/logger';

const logger = Logger.forModule('AdminNotifier');

export interface SendReelParams {
  videoPath: string;
  caption: string;
  songSuggestion: string;
  dateLabel: string;
}

export interface SendReelResult {
  success: boolean;
  sentCount: number;
  failedAdmins: string[];
}

export interface SendFailureParams {
  reason: string;
  imagePath?: string | null;
  dateLabel: string;
}

const RETRY_DELAYS_MS = [2000, 5000, 10000];
const INTER_ADMIN_DELAY_MS = 2000;

let activeSocket: WASocket | null = null;

export function setWhatsAppSocket(sock: WASocket | null): void {
  activeSocket = sock;
}

export function getWhatsAppSocket(): WASocket | null {
  return activeSocket;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildAdminFollowUpMessage(params: {
  caption: string;
  songSuggestion: string;
  dateLabel: string;
}): string {
  return [
    '🌺 આજ ની દર્શન Reel તૈયાર છે! 🌺',
    `🗓️ તારીખ: ${params.dateLabel}`,
    '',
    `🎵 Instagram માં આ ગીત શોધો: "${params.songSuggestion}"`,
    '',
    '📝 Caption (copy કરો):',
    params.caption,
    '',
    ...(config.igUserId && config.igAccessToken
      ? config.igAutoPost
        ? ['🚀 આ Reel Instagram પર આપોઆપ post થાય છે (દિવસની પહેલી photo)', '']
        : ['🚀 Instagram પર post કરવા અહીં reply કરો: !post', '🎵 ગીત પસંદ કરવા: !songs', '']
      : []),
    '✅ Post કરવાની રીત (manual):',
    '1. ઉપરનો video ફોન માં save કરો',
    '2. Instagram > Reel > video select કરો',
    '3. Add Audio માં ઉપર નું ગીત શોધી ઉમેરો > Caption paste કરો > Share'
  ].join('\n');
}

async function sendWithRetry(jid: string, content: AnyMessageContent, label: string): Promise<boolean> {
  const maxAttempts = RETRY_DELAYS_MS.length + 1; // initial attempt + 3 retries

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!activeSocket) {
      logger.warn(`Socket not open while sending ${label} to ${jid} (attempt ${attempt}/${maxAttempts}).`);
    } else {
      try {
        await activeSocket.sendMessage(jid, content);
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(`Failed to send ${label} to ${jid} (attempt ${attempt}/${maxAttempts}): ${msg}`);
      }
    }

    if (attempt < maxAttempts) {
      const delayMs = RETRY_DELAYS_MS[attempt - 1];
      logger.info(`Retrying ${label} to ${jid} in ${delayMs / 1000}s...`);
      await sleep(delayMs);
    }
  }

  logger.error(`❌ Exhausted all retries sending ${label} to ${jid}.`);
  return false;
}

/**
 * Sends the rendered Reel MP4 and ready-to-copy Instagram instructions to all configured admin JIDs.
 * Streams video from disk ({ url: videoPath }) to keep memory footprint minimal.
 */
export async function sendReelToAdmins(params: SendReelParams): Promise<SendReelResult> {
  const { videoPath, caption, songSuggestion, dateLabel } = params;
  const adminJids = config.adminWhatsAppJids;

  if (adminJids.length === 0) {
    logger.error('❌ No ADMIN_WHATSAPP_NUMBERS configured. Cannot notify admins.');
    return { success: false, sentCount: 0, failedAdmins: [] };
  }

  if (!fs.existsSync(videoPath)) {
    logger.error(`❌ Video file not found at ${videoPath}. Cannot send to admins.`);
    return { success: false, sentCount: 0, failedAdmins: [...adminJids] };
  }

  const safeDate = dateLabel.replace(/\//g, '-');
  const fileName = `Darshan_${safeDate}.mp4`;
  const followUpText = buildAdminFollowUpMessage({ caption, songSuggestion, dateLabel });

  if (config.dryRun) {
    logger.info(`🧪 [DRY_RUN] Would send Reel (${config.adminSendMode} mode, "${fileName}") to ${adminJids.length} admin(s): ${adminJids.join(', ')}`);
    logger.info(`🧪 [DRY_RUN] Video path: ${videoPath}`);
    logger.info(`🧪 [DRY_RUN] Follow-up message:\n${followUpText}`);
    return { success: true, sentCount: adminJids.length, failedAdmins: [] };
  }

  const mediaPayload: AnyMessageContent =
    config.adminSendMode === 'video'
      ? { video: { url: videoPath }, mimetype: 'video/mp4' }
      : { document: { url: videoPath }, mimetype: 'video/mp4', fileName };

  let sentCount = 0;
  const failedAdmins: string[] = [];

  for (let i = 0; i < adminJids.length; i++) {
    const jid = adminJids[i];
    logger.info(`📤 Sending Reel (${config.adminSendMode}: ${fileName}) to admin ${jid}...`);

    const mediaOk = await sendWithRetry(jid, mediaPayload, `Reel ${config.adminSendMode}`);
    if (!mediaOk) {
      failedAdmins.push(jid);
      continue;
    }

    const textOk = await sendWithRetry(jid, { text: followUpText }, 'follow-up caption');
    if (!textOk) {
      failedAdmins.push(jid);
      continue;
    }

    sentCount++;
    logger.success(`✅ Delivered Reel + caption to admin ${jid}`);

    if (i < adminJids.length - 1) {
      await sleep(INTER_ADMIN_DELAY_MS);
    }
  }

  return {
    success: failedAdmins.length === 0 && sentCount > 0,
    sentCount,
    failedAdmins
  };
}

/**
 * Notifies admins on WhatsApp if Reel framing/rendering fails, attaching the original image if available.
 */
export async function sendFailureToAdmins(params: SendFailureParams): Promise<void> {
  const { reason, imagePath, dateLabel } = params;
  const adminJids = config.adminWhatsAppJids;
  if (adminJids.length === 0) return;

  const errorText = [
    `⚠️ Darshan Reel Error (${dateLabel})`,
    `Reason: ${reason}`,
    imagePath && fs.existsSync(imagePath)
      ? 'Original darshan image is attached below so you can post manually.'
      : 'Please check the server logs.'
  ].join('\n');

  if (config.dryRun) {
    logger.warn(`🧪 [DRY_RUN] Would send failure alert to admins:\n${errorText}`);
    return;
  }

  for (let i = 0; i < adminJids.length; i++) {
    const jid = adminJids[i];
    if (imagePath && fs.existsSync(imagePath)) {
      await sendWithRetry(jid, { image: { url: imagePath }, caption: errorText }, 'failure alert with image');
    } else {
      await sendWithRetry(jid, { text: errorText }, 'failure alert');
    }

    if (i < adminJids.length - 1) {
      await sleep(INTER_ADMIN_DELAY_MS);
    }
  }
}
