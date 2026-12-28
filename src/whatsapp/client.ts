import fs from 'fs';
import path from 'path';

// Apply Baileys patch safely at runtime if present
try {
  const patchScript = path.resolve(process.cwd(), 'scripts', 'patch-baileys.js');
  if (fs.existsSync(patchScript)) {
    require(patchScript);
  }
} catch {}
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  WASocket,
  proto,
  WAMessage
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import pino from 'pino';

import config from '../../config/env';
import Logger from '../utils/logger';
import reelQueue from '../utils/queue';
import { generateReelFromImage } from '../video/reelGenerator';
import { frameDarshanImage } from '../video/imageFramer';
import { calculateGujaratiPanchang, generateReelCaption } from '../../config/captions';
import { getMusicQueryForDay } from '../../config/music';
import { findSongs, publishReel, isAlreadyOnInstagram, isInstagramConfigured, Song } from '../instagram/publisher';
import {
  sendReelToAdmins,
  sendFailureToAdmins,
  setWhatsAppSocket,
  SendReelParams
} from './adminNotifier';
import { downloadWhatsAppImage, isImageMessage, getImageCaption } from './mediaHelper';
import { deleteFile } from '../utils/cleanup';

const logger = Logger.forModule('WhatsAppClient');
const baileyLogger = pino({ level: 'silent' });

// Remembers the last posted date so a restart or a second photo never posts twice in a day
const LAST_POSTED_FILE = path.join(config.tempDir, 'last_posted.txt');

function alreadyPostedFor(dateLabel: string): boolean {
  return fs.existsSync(LAST_POSTED_FILE) && fs.readFileSync(LAST_POSTED_FILE, 'utf8').trim() === dateLabel;
}

function extractNumericGroupId(jid?: string | null): string {
  if (!jid) return '';
  return jid.replace(/@.*$/, '').replace(/:.*$/, '').trim();
}

function parseTimestampSeconds(ts: any): number {
  if (!ts) return Math.floor(Date.now() / 1000);
  if (typeof ts === 'number') return ts;
  if (typeof ts.toNumber === 'function') {
    try {
      return ts.toNumber();
    } catch {}
  }
  if (typeof ts.low === 'number') return ts.low;
  const n = Number(ts);
  if (!isNaN(n) && n > 0) return n;
  return Math.floor(Date.now() / 1000);
}

function getISTTime(date: Date): { hours: number; minutes: number; timeInMinutes: number; timeStr: string } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  });
  const parts = formatter.formatToParts(date);
  const hourPart = parts.find(p => p.type === 'hour')?.value || '0';
  const minutePart = parts.find(p => p.type === 'minute')?.value || '0';
  const hours = parseInt(hourPart, 10) % 24;
  const minutes = parseInt(minutePart, 10);
  const timeInMinutes = hours * 60 + minutes;
  const timeStr = `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')} IST`;
  return { hours, minutes, timeInMinutes, timeStr };
}

export class WhatsAppClient {
  private _sock: WASocket | null = null;
  private _isReady = false;
  private _isReconnecting = false;
  private _groups = new Map<string, string>();
  private _processedMessageIds = new Set<string>();
  private _lastReel: SendReelParams | null = null;
  private _lastProcessedTime: Date | null = null;
  private _songChoices: Song[] = [];
  private _posting = false;
  private _postedVideoPath: string | null = null;

  /**
   * Safely closes and removes all listeners from the active WhatsApp socket.
   * Prevents multiple conflicting socket connections in the same process.
   */
  public async stop(): Promise<void> {
    setWhatsAppSocket(null);
    if (this._sock) {
      try {
        this._sock.ev.removeAllListeners('connection.update');
        this._sock.ev.removeAllListeners('creds.update');
        this._sock.ev.removeAllListeners('messages.upsert');
        this._sock.ev.removeAllListeners('messaging-history.set');
        this._sock.end(undefined);
      } catch {}
      this._sock = null;
    }
    this._isReady = false;
  }

  /**
   * Initializes Baileys connection and starts event listening.
   */
  public async start(): Promise<void> {
    if (this._isReconnecting) return;
    this._isReconnecting = true;

    // Clean up any existing socket before opening a new connection
    if (this._sock) {
      await this.stop();
    }

    logger.info('Initializing WhatsApp connection via Baileys...');

    if (!fs.existsSync(config.waSessionDir)) {
      fs.mkdirSync(config.waSessionDir, { recursive: true });
    }

    try {
      const { state, saveCreds } = await useMultiFileAuthState(config.waSessionDir);
      const { version, isLatest } = await fetchLatestBaileysVersion();
      logger.info(`Using Baileys v${version.join('.')} (Latest: ${isLatest})`);

      this._sock = makeWASocket({
        version,
        logger: baileyLogger,
        auth: state,
        printQRInTerminal: false,
        getMessage: async () => ({ conversation: '' }),
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
        connectTimeoutMs: 60_000,
        keepAliveIntervalMs: 30_000,
      });

      // Save auth credentials whenever updated
      this._sock.ev.on('creds.update', saveCreds);

      // Connection state updates
      this._sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
        if (qr && !config.waPairingNumber) {
          logger.info('Scan the QR code below using WhatsApp (Linked Devices):');
          qrcode.generate(qr, { small: true });
        }

        // Phone pairing code support
        if (qr && config.waPairingNumber && this._sock && !this._sock.authState.creds.registered) {
          try {
            logger.info(`Requesting pairing code for phone number: ${config.waPairingNumber}`);
            const code = await this._sock.requestPairingCode(config.waPairingNumber);
            logger.success(`================================================`);
            logger.success(`🔑 Your WhatsApp 8-Digit Pairing Code: ${code}`);
            logger.success(`================================================`);
          } catch (pairErr: unknown) {
            const msg = pairErr instanceof Error ? pairErr.message : String(pairErr);
            logger.error(`Failed to request pairing code: ${msg}`);
          }
        }

        if (connection === 'close') {
          this._isReady = false;
          setWhatsAppSocket(null);
          const statusCode = (lastDisconnect?.error instanceof Boom)
            ? lastDisconnect.error.output.statusCode
            : null;

          logger.warn(`WhatsApp connection closed (Status code: ${statusCode || 'unknown'}).`);

          // Code 440: Connection Replaced by another active instance
          if (statusCode === DisconnectReason.connectionReplaced) {
            logger.error('❌ Connection Replaced (Code 440): Another instance (e.g. running on your laptop while also deployed on Render) has connected with this WhatsApp session.');
            logger.error('⚠️ IMPORTANT: WhatsApp strictly permits ONLY ONE active connection per session. To prevent WhatsApp from revoking your device, please stop the other instance!');
            this._isReconnecting = false;
            await this.stop();
            // On the server, take the session back later instead of staying offline until a redeploy.
            // A computer stays stopped, so the two never fight over the connection.
            if (process.env.RENDER) {
              logger.info('Will try to reconnect in 10 minutes.');
              setTimeout(() => this.start(), 10 * 60_000);
            }
            return;
          }

          // Code 401: Logged Out
          if (statusCode === DisconnectReason.loggedOut) {
            logger.error('❌ WhatsApp session logged out permanently by user or server. Please delete ./wa-session, re-scan QR code, and update WA_SESSION_DATA.');
            this._isReconnecting = false;
            await this.stop();
            return;
          }

          // Temporary network glitch / restartRequired (515) / timeout (408)
          logger.info(`Cleaning up socket and reconnecting in 5 seconds (Status: ${statusCode})...`);
          await this.stop();
          setTimeout(() => {
            this._isReconnecting = false;
            this.start();
          }, 5000);
        }

        if (connection === 'open') {
          this._isReady = true;
          this._isReconnecting = false;
          setWhatsAppSocket(this._sock);
          logger.success('✅ Connected to WhatsApp successfully!');
          await this._loadAndDisplayGroups();
        }
      });

      // Listen for incoming messages (both real-time and synced)
      this._sock.ev.on('messages.upsert', async ({ messages }) => {
        for (const msg of messages) {
          await this._handleIncomingMessage(msg);
        }
      });

      // Listen for history sync (only process recent messages to prevent memory spike on fresh start)
      this._sock.ev.on('messaging-history.set', async ({ messages }) => {
        const recent = messages.slice(-5);
        for (const msg of recent) {
          await this._handleIncomingMessage(msg);
        }
      });

    } catch (err: unknown) {
      this._isReconnecting = false;
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`Error initializing WhatsApp client: ${msg}`, err);
    }
  }

  /**
   * Loads all participating groups into memory.
   */
  private async _loadAndDisplayGroups(): Promise<void> {
    if (!this._sock) return;

    try {
      const groups = await this._sock.groupFetchAllParticipating();
      this._groups.clear();

      for (const [id, group] of Object.entries(groups)) {
        this._groups.set(id, group.subject);
      }

      const allowedGroupIds = config.targetGroupJid
        .split(',')
        .map(id => extractNumericGroupId(id))
        .filter(Boolean);

      if (allowedGroupIds.length === 0) {
        logger.warn('⚠️ TARGET_WHATSAPP_GROUP_JID is empty in .env.');
      } else {
        const targetNames = allowedGroupIds.map(id => `"${this._groups.get(id + '@g.us') || this._groups.get(id) || id}"`).join(', ');
        logger.success(`🎯 Actively monitoring target group(s): ${targetNames} (${config.targetGroupJid})`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`Could not fetch group list: ${msg}`);
    }
  }

  /**
   * Handles !resend and !status commands from authorized admins in private/self chat.
   */
  private async _handleAdminCommand(msg: WAMessage, remoteJid: string): Promise<void> {
    if (!msg.message) return;

    const text = (
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      ''
    ).trim();

    if (!text.startsWith('!')) return;

    const command = text.split(/\s+/)[0].toLowerCase();
    if (!['!resend', '!status', '!songs', '!post'].includes(command)) return;

    const chatNumber = extractNumericGroupId(remoteJid);
    const botOwnerNumber = extractNumericGroupId(this._sock?.user?.id);

    // With WhatsApp LIDs, the phone number arrives in remoteJidAlt
    const altNumber = extractNumericGroupId(msg.key.remoteJidAlt);
    const isAdminChat =
      config.adminWhatsAppNumbers.includes(chatNumber) || config.adminWhatsAppNumbers.includes(altNumber);
    const isAdminSelfChat =
      Boolean(msg.key.fromMe) &&
      Boolean(botOwnerNumber) &&
      config.adminWhatsAppNumbers.includes(botOwnerNumber) &&
      (chatNumber === botOwnerNumber || remoteJid.endsWith('@lid'));

    if (!isAdminChat && !isAdminSelfChat) {
      return;
    }

    const msgId = msg.key.id;
    if (msgId) {
      if (this._processedMessageIds.has(msgId)) return;
      this._processedMessageIds.add(msgId);
    }

    if (command === '!songs' || command === '!post') {
      const choice = parseInt(text.split(/\s+/)[1] || '1', 10);
      await this._handleInstagramCommand(command, choice, remoteJid, msg);
      return;
    }

    if (command === '!resend') {
      if (this._lastReel && fs.existsSync(this._lastReel.videoPath)) {
        logger.info(`🔁 Admin requested !resend from ${remoteJid}`);
        await this.sendMessage(remoteJid, '🔄 Re-sending the most recent Darshan Reel...', msg);
        await sendReelToAdmins(this._lastReel);
      } else {
        await this.sendMessage(remoteJid, 'No recent Reel available', msg);
      }
      return;
    }

    if (command === '!status') {
      const mem = process.memoryUsage();
      const rssMB = Math.round(mem.rss / 1024 / 1024);
      const heapUsedMB = Math.round(mem.heapUsed / 1024 / 1024);
      const uptimeSec = Math.floor(process.uptime());
      const hours = Math.floor(uptimeSec / 3600);
      const mins = Math.floor((uptimeSec % 3600) / 60);
      const secs = uptimeSec % 60;

      const allowedGroupIds = config.targetGroupJid
        .split(',')
        .map(id => extractNumericGroupId(id))
        .filter(Boolean);
      const targetNames = allowedGroupIds
        .map(id => this._groups.get(id + '@g.us') || this._groups.get(id) || id)
        .join(', ');

      const lastTimeStr = this._lastProcessedTime
        ? this._lastProcessedTime.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST'
        : 'None yet';

      const statusText = [
        '🤖 *Bot Status*',
        `• Uptime: ${hours}h ${mins}m ${secs}s`,
        `• Memory: ${rssMB} MB RSS / ${heapUsedMB} MB Heap`,
        `• Queue length: ${reelQueue.pendingCount}`,
        `• Last processed: ${lastTimeStr}`,
        `• Target group: ${targetNames || 'Not set'}`
      ].join('\n');

      await this.sendMessage(remoteJid, statusText, msg);
    }
  }

  /**
   * !songs lists tracks for today's Reel; !post [n] publishes it with track n (default 1).
   */
  private async _handleInstagramCommand(
    command: string,
    choice: number,
    jid: string,
    msg?: WAMessage
  ): Promise<void> {
    const reel = this._lastReel;
    if (!isInstagramConfigured()) {
      await this.sendMessage(jid, 'Set IG_USER_ID and IG_ACCESS_TOKEN in .env first.', msg);
      return;
    }
    if (!reel || !fs.existsSync(reel.videoPath)) {
      await this.sendMessage(jid, 'No recent Reel available', msg);
      return;
    }

    try {
      if (command === '!songs' || this._songChoices.length === 0) {
        this._songChoices = await findSongs(reel.songSuggestion);
      }
      if (this._songChoices.length === 0) {
        await this.sendMessage(jid, 'No matching song found in Instagram library. Please post manually.', msg);
        return;
      }
      if (command === '!songs') {
        const list = this._songChoices.map((s, i) => `${i + 1}. ${s.title} - ${s.display_artist || ''}`);
        await this.sendMessage(jid, [...list, '', 'Reply !post 1 (or 2, 3...) to publish.'].join('\n'), msg);
        return;
      }

      const song = this._songChoices[choice - 1];
      if (!song) {
        await this.sendMessage(jid, 'Invalid song number. Send !songs to see the list.', msg);
        return;
      }
      if (this._posting || this._postedVideoPath === reel.videoPath) {
        await this.sendMessage(jid, 'This Reel is already posted or being posted.', msg);
        return;
      }
      if (config.dryRun) {
        await this.sendMessage(jid, `DRY_RUN: would post with "${song.title}".`, msg);
        return;
      }

      this._posting = true;
      try {
        await this.sendMessage(jid, `⏳ Posting to Instagram with "${song.title}"...`, msg);
        const link = await publishReel(reel.videoPath, reel.caption, song);
        this._postedVideoPath = reel.videoPath;
        fs.writeFileSync(LAST_POSTED_FILE, reel.dateLabel);
        await this.sendMessage(jid, `✅ Posted! ${link}`, msg);
      } finally {
        this._posting = false;
      }
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.error(`Instagram posting failed: ${reason}`);
      await this.sendMessage(jid, `❌ Instagram post failed: ${reason}\nYou can still post manually.`, msg);
    }
  }

  /**
   * Processes an incoming message to check if it's an image strictly from the target group,
   * or an admin command in a private chat.
   */
  private async _handleIncomingMessage(msg: WAMessage): Promise<void> {
    if (!msg.message || !msg.key) return;

    const remoteJid = msg.key.remoteJid;
    if (!remoteJid) return;

    // 0. Check private/self chats strictly for admin commands (!resend, !status)
    if (remoteJid.endsWith('@s.whatsapp.net') || remoteJid.endsWith('@lid')) {
      await this._handleAdminCommand(msg, remoteJid);
      return;
    }

    // 0b. Deduplication check
    const msgId = msg.key.id;
    if (msgId && this._processedMessageIds.has(msgId)) {
      return;
    }

    // 1. Must be a WhatsApp group (@g.us). Never process status broadcasts or channels!
    if (!remoteJid.endsWith('@g.us')) return;

    // 2. Strict Target Group Enforcement:
    // Supports multiple comma-separated groups (e.g. both Shree Momaidham Mandir groups)
    const allowedGroupIds = config.targetGroupJid
      .split(',')
      .map(id => extractNumericGroupId(id))
      .filter(Boolean);

    if (allowedGroupIds.length === 0) {
      logger.error('❌ SAFETY BLOCK: TARGET_WHATSAPP_GROUP_JID is not configured in .env! Refusing to process messages.');
      return;
    }

    // 3. Strictly match the incoming group with the configured target groups.
    const incomingGroupId = extractNumericGroupId(remoteJid);
    if (!allowedGroupIds.includes(incomingGroupId)) {
      if (isImageMessage(msg.message)) {
        logger.info(`🚫 Ignoring image from non-target group (ID: ${incomingGroupId}). Only accepting from: ${allowedGroupIds.join(', ')}.`);
      }
      return;
    }

    // 4. Must be an image message
    if (!isImageMessage(msg.message)) {
      return;
    }

    // 5. Parse timestamp safely (handles protobuf Long, number, and fallback)
    const msgTimestampSeconds = parseTimestampSeconds(msg.messageTimestamp);
    const msgDate = new Date(msgTimestampSeconds * 1000);
    const nowIST = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const msgIST = msgDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    if (msgIST !== nowIST) {
      logger.info(`ℹ️ Skipping image from earlier date: ${msgIST} (Current date: ${nowIST}).`);
      return;
    }

    // 6. Daily Darshan Time Window Check (Strictly 5:00 AM to 1:00 PM IST):
    const { timeInMinutes, timeStr } = getISTTime(msgDate);
    const startMinutes = config.darshanStartHour * 60; // 5:00 AM IST = 300
    const endMinutes = config.darshanEndHour * 60;     // 1:00 PM IST = 780 (default)

    if (timeInMinutes < startMinutes || timeInMinutes > endMinutes) {
      logger.warn(`⏰ Image received at ${timeStr}, which is OUTSIDE the allowed Darshan window (${config.darshanStartHour}:00 AM - ${config.darshanEndHour}:00 PM IST). Skipping upload.`);
      return;
    }

    if (msgId) {
      this._processedMessageIds.add(msgId);
    }

    const groupName = this._groups.get(remoteJid) || `Group ${incomingGroupId}`;
    const sender = msg.key.participant || msg.pushName || 'Participant';
    const waCaption = getImageCaption(msg.message);

    logger.success(`🎯 Verified Darshan image received from Target Group "${groupName}" by ${sender}`);
    if (waCaption) {
      logger.info(`📝 Caption attached in WhatsApp: "${waCaption}"`);
    }

    // Enqueue the complete Reel creation & admin delivery pipeline
    reelQueue.add(`Reel for image from ${groupName}`, async () => {
      let downloadedImagePath: string | null = null;
      let framedImagePath: string | null = null;
      let generatedVideoPath: string | null = null;
      const panchang = calculateGujaratiPanchang(msgDate);

      try {
        // Step 1: Download image from WhatsApp
        downloadedImagePath = await downloadWhatsAppImage(msg);

        // Step 2: Frame raw darshan photo into official Shree MomaiDham template
        framedImagePath = await frameDarshanImage(downloadedImagePath);

        // Step 3: Render Reel with FFmpeg (silent by default unless BAKE_LOCAL_MUSIC=true)
        generatedVideoPath = await generateReelFromImage(framedImagePath);

        // Step 4: Format Gujarati caption & today's suggested Instagram song
        const instagramCaption = generateReelCaption({ customText: waCaption, date: msgDate });
        const songSuggestion = getMusicQueryForDay(msgDate);

        // Step 5: Send Reel MP4 + ready-to-copy instructions to admin(s) via WhatsApp
        const reelPayload: SendReelParams = {
          videoPath: generatedVideoPath,
          caption: instagramCaption,
          songSuggestion,
          dateLabel: panchang.dateStr
        };
        const sendResult = await sendReelToAdmins(reelPayload);
        this._lastProcessedTime = new Date();
        this._songChoices = [];

        // Step 6: Cleanup temp files, keeping ONLY the single most recent Reel MP4 for !resend
        if (config.deleteTempAfterUpload) {
          deleteFile(downloadedImagePath);
        }
        if (framedImagePath && framedImagePath !== downloadedImagePath) {
          deleteFile(framedImagePath);
        }

        if (sendResult.success) {
          if (this._lastReel && this._lastReel.videoPath !== generatedVideoPath) {
            deleteFile(this._lastReel.videoPath);
          }
          this._lastReel = reelPayload;
        } else {
          // Keep failed-send video so !resend can retry
          if (this._lastReel && this._lastReel.videoPath !== generatedVideoPath) {
            deleteFile(this._lastReel.videoPath);
          }
          this._lastReel = reelPayload;
          logger.warn('⚠️ Sending to admin failed; kept generated MP4 for !resend.');
        }

        if (
          config.igAutoPost &&
          isInstagramConfigured() &&
          config.adminWhatsAppJids.length > 0 &&
          !alreadyPostedFor(reelPayload.dateLabel)
        ) {
          const adminJid = config.adminWhatsAppJids[0];
          try {
            if (await isAlreadyOnInstagram(reelPayload.dateLabel)) {
              logger.info(`Already on Instagram for ${reelPayload.dateLabel}, skipping auto-post.`);
              fs.writeFileSync(LAST_POSTED_FILE, reelPayload.dateLabel);
            } else {
              await this._handleInstagramCommand('!post', 1, adminJid);
            }
          } catch (err: unknown) {
            const reason = err instanceof Error ? err.message : String(err);
            logger.error(`Auto-post check failed: ${reason}`);
            await this.sendMessage(adminJid, `❌ Auto-post skipped: ${reason}\nSend !post to try again.`);
          }
        }

      } catch (err: unknown) {
        const msgStr = err instanceof Error ? err.message : String(err);
        logger.error(`Pipeline failed for image: ${msgStr}`, err);

        // Notify admin with reason and original image so they can still post manually
        await sendFailureToAdmins({
          reason: msgStr,
          imagePath: downloadedImagePath,
          dateLabel: panchang.dateStr
        });

        if (config.deleteTempAfterUpload) {
          deleteFile(downloadedImagePath);
        }
        if (framedImagePath && framedImagePath !== downloadedImagePath) {
          deleteFile(framedImagePath);
        }
        throw err;
      } finally {
        // Free memory immediately via V8 garbage collector if exposed
        if (typeof (global as any).gc === 'function') {
          try {
            (global as any).gc();
            logger.info('🧹 Explicit garbage collection executed.');
          } catch {}
        }
      }
    });
  }

  /**
   * Sends a text message to a WhatsApp chat or group.
   * Gracefully falls back to plain text if quoting fails.
   */
  public async sendMessage(
    jid: string,
    text: string,
    quoted?: WAMessage
  ): Promise<void> {
    if (!this._sock) {
      logger.warn('Cannot send message: WhatsApp socket is not connected.');
      return;
    }

    try {
      if (quoted) {
        await this._sock.sendMessage(jid, { text }, { quoted });
      } else {
        await this._sock.sendMessage(jid, { text });
      }
    } catch (err: unknown) {
      if (quoted) {
        try {
          await this._sock.sendMessage(jid, { text });
        } catch (retryErr: unknown) {
          const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          logger.error(`Failed to send WhatsApp message to ${jid}: ${msg}`);
        }
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`Failed to send WhatsApp message to ${jid}: ${msg}`);
      }
    }
  }

  public get isReady(): boolean {
    return this._isReady;
  }
}

export default WhatsAppClient;
