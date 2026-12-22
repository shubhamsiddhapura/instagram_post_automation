import path from 'path';
import dotenv from 'dotenv';

// Load .env
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

function normalizePhoneNumber(phone?: string): string {
  if (!phone) return '';
  const cleaned = phone.replace(/[^0-9]/g, '');
  // If Indian 10-digit number without country code, prepend 91
  if (cleaned.length === 10) {
    return '91' + cleaned;
  }
  return cleaned;
}

function parseAdminNumbers(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map(item => normalizePhoneNumber(item.trim()))
    .filter(num => num.length >= 8);
}

export interface AppConfig {
  targetGroupJid: string;
  waSessionDir: string;
  waPairingNumber: string;

  adminWhatsAppNumbers: string[];
  adminWhatsAppJids: string[];
  adminSendMode: 'document' | 'video';
  bakeLocalMusic: boolean;
  dryRun: boolean;

  reelDuration: number;
  musicDir: string;
  videoWidth: number;
  videoHeight: number;

  deleteTempAfterUpload: boolean;

  igUserId: string;
  igAccessToken: string;
  igAutoPost: boolean;

  darshanStartHour: number;
  darshanEndHour: number;

  tempDir: string;
  tempImagesDir: string;
  tempVideosDir: string;
}

const rawSendMode = (process.env.ADMIN_SEND_MODE || 'document').trim().toLowerCase();
const adminSendMode: 'document' | 'video' = rawSendMode === 'video' ? 'video' : 'document';
const adminWhatsAppNumbers = parseAdminNumbers(process.env.ADMIN_WHATSAPP_NUMBERS);

const config: AppConfig = {
  // WhatsApp settings
  targetGroupJid: process.env.TARGET_WHATSAPP_GROUP_JID ? process.env.TARGET_WHATSAPP_GROUP_JID.trim() : '',
  waSessionDir: path.resolve(process.cwd(), process.env.WA_SESSION_DIR || './wa-session'),
  waPairingNumber: normalizePhoneNumber(process.env.WA_PAIRING_PHONE_NUMBER),

  // Semi-automatic admin delivery settings
  adminWhatsAppNumbers,
  adminWhatsAppJids: adminWhatsAppNumbers.map(num => `${num}@s.whatsapp.net`),
  adminSendMode,
  bakeLocalMusic: (process.env.BAKE_LOCAL_MUSIC || 'false').toLowerCase() === 'true',
  dryRun: (process.env.DRY_RUN || 'false').toLowerCase() === 'true',

  // Reel settings
  reelDuration: parseInt(process.env.REEL_DURATION_SECONDS || '15', 10),
  musicDir: path.resolve(process.cwd(), process.env.MUSIC_DIR || './assets/music'),
  videoWidth: parseInt(process.env.VIDEO_WIDTH || '1080', 10),
  videoHeight: parseInt(process.env.VIDEO_HEIGHT || '1920', 10),

  // Instagram posting (official Graph API)
  igUserId: (process.env.IG_USER_ID || '').trim(),
  igAccessToken: (process.env.IG_ACCESS_TOKEN || '').trim(),
  igAutoPost: (process.env.IG_AUTO_POST || 'true').toLowerCase() === 'true',

  // Cleanup flags
  deleteTempAfterUpload: (process.env.DELETE_TEMP_AFTER_UPLOAD || 'true').toLowerCase() === 'true',

  // Daily morning darshan allowed time window (default 5:00 AM to 1:00 PM IST)
  darshanStartHour: parseInt(process.env.DARSHAN_START_HOUR || '5', 10),
  darshanEndHour: parseInt(process.env.DARSHAN_END_HOUR || '13', 10),

  // Directories
  tempDir: path.resolve(process.cwd(), 'temp'),
  tempImagesDir: path.resolve(process.cwd(), 'temp', 'images'),
  tempVideosDir: path.resolve(process.cwd(), 'temp', 'videos'),
};

/**
 * Validates required runtime environment variables and fails fast with clear error messages.
 */
export function validateConfig(options: { requireGroup?: boolean; requireAdmins?: boolean } = {}): void {
  const { requireGroup = true, requireAdmins = true } = options;

  if (requireGroup && !config.targetGroupJid) {
    throw new Error('TARGET_WHATSAPP_GROUP_JID is missing in .env! Bot will not start to prevent processing non-target groups.');
  }

  if (requireAdmins && config.adminWhatsAppJids.length === 0) {
    throw new Error('ADMIN_WHATSAPP_NUMBERS is missing or empty! Provide comma-separated international numbers without "+" (e.g. 919876543210).');
  }

  if (process.env.ADMIN_SEND_MODE && !['document', 'video'].includes(rawSendMode)) {
    throw new Error(`Invalid ADMIN_SEND_MODE="${process.env.ADMIN_SEND_MODE}". Must be "document" or "video".`);
  }
}

export default config;
