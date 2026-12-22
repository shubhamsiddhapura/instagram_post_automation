/**
 * Publishes a rendered Reel through Meta's official Instagram Graph API,
 * with a track from Instagram's music library.
 * Needs a Business/Creator account linked to a Facebook Page.
 */
import fs from 'fs';
import config from '../../config/env';
import Logger from '../utils/logger';
import { MATAJI_KEYWORDS } from '../../config/music';

const logger = Logger.forModule('Instagram');
const VERSION = process.env.GRAPH_VERSION || 'v22.0';
const GRAPH = `https://graph.facebook.com/${VERSION}`;

export interface Song {
  audio_id: string;
  title: string;
  display_artist?: string;
  duration_in_ms?: number;
}

export function isInstagramConfigured(): boolean {
  return Boolean(config.igUserId && config.igAccessToken);
}

async function graph(method: 'GET' | 'POST', path: string, params: Record<string, string> = {}): Promise<any> {
  const url = new URL(`${GRAPH}/${path}`);
  const headers = { Authorization: `Bearer ${config.igAccessToken}` };
  let res;
  if (method === 'GET') {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    res = await fetch(url, { headers });
  } else {
    res = await fetch(url, { method, headers, body: new URLSearchParams(params) });
  }
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    throw new Error(`Instagram API error: ${json.error?.message || res.status}`);
  }
  return json;
}

/**
 * Searches Instagram's library for the day's query, then the other Mataji keywords.
 * Never falls back to trending, so an unrelated song is not picked automatically.
 */
export async function findSongs(query: string): Promise<Song[]> {
  for (const q of [query, ...MATAJI_KEYWORDS.filter(k => k !== query)]) {
    const json = await graph('GET', 'ig_audio', { audio_type: 'music', user_id: config.igUserId, search_query: q });
    const songs: Song[] = (json.audio || json.data || []).filter(
      (s: Song) => !s.duration_in_ms || s.duration_in_ms >= config.reelDuration * 1000
    );
    if (songs.length) return songs.slice(0, 5);
  }
  return [];
}

/**
 * Checks Instagram itself for a recent post whose caption has this date.
 * Survives server restarts, unlike the local last_posted.txt file.
 */
export async function isAlreadyOnInstagram(dateLabel: string): Promise<boolean> {
  const json = await graph('GET', `${config.igUserId}/media`, { fields: 'caption', limit: '15' });
  return (json.data || []).some((m: { caption?: string }) => m.caption?.includes(dateLabel));
}

export async function publishReel(videoPath: string, caption: string, song: Song): Promise<string> {
  const container = await graph('POST', `${config.igUserId}/media`, {
    media_type: 'REELS',
    upload_type: 'resumable',
    caption,
    share_to_feed: 'true',
    audio_configuration: JSON.stringify({ audio_id: song.audio_id, audio_volume: 100, video_volume: 1 })
  });

  const bytes = fs.readFileSync(videoPath);
  const upload = await fetch(`https://rupload.facebook.com/ig-api-upload/${VERSION}/${container.id}`, {
    method: 'POST',
    headers: {
      Authorization: `OAuth ${config.igAccessToken}`,
      offset: '0',
      file_size: String(bytes.length)
    },
    body: new Uint8Array(bytes)
  });
  const uploadJson: any = await upload.json().catch(() => ({}));
  if (!upload.ok || uploadJson.success === false) {
    throw new Error(`Instagram upload failed: ${JSON.stringify(uploadJson)}`);
  }

  let finished = false;
  for (let i = 0; i < 40 && !finished; i++) {
    await new Promise(resolve => setTimeout(resolve, 15_000));
    const status = await graph('GET', container.id, { fields: 'status_code,status' });
    logger.info(`Processing status: ${status.status_code}`);
    if (status.status_code === 'ERROR' || status.status_code === 'EXPIRED') {
      throw new Error(`Instagram processing failed: ${status.status}`);
    }
    finished = status.status_code === 'FINISHED';
  }
  if (!finished) throw new Error('Timed out waiting for Instagram to process the video.');

  const published = await graph('POST', `${config.igUserId}/media_publish`, { creation_id: container.id });
  const media = await graph('GET', published.id, { fields: 'permalink' }).catch(() => ({}));
  return media.permalink || published.id;
}
