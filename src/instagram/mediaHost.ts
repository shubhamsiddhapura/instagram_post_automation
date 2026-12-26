/**
 * Gives Instagram a temporary public link to one rendered Reel.
 * Meta documents audio_configuration only with video_url, so the video
 * is downloaded by Instagram from this server instead of being uploaded.
 */
import fs from 'fs';
import http from 'http';
import { randomUUID } from 'crypto';

const shared = new Map<string, string>();

/** Render sets RENDER_EXTERNAL_URL by itself. PUBLIC_BASE_URL is for other hosts. */
function publicBaseUrl(): string {
  const base = process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!base) throw new Error('No public URL for the video. Run on Render or set PUBLIC_BASE_URL.');
  return base.replace(/\/+$/, '');
}

export function shareVideo(videoPath: string): { url: string; stop: () => void } {
  const base = publicBaseUrl();
  const route = `/media/${randomUUID()}.mp4`;
  shared.set(route, videoPath);
  return { url: base + route, stop: () => void shared.delete(route) };
}

/** Answers requests for /media/. Returns false for every other path. */
export function serveSharedVideo(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const route = (req.url || '').split('?')[0];
  if (!route.startsWith('/media/')) return false;

  const file = shared.get(route);
  if (!file || !fs.existsSync(file)) {
    res.writeHead(404).end();
    return true;
  }

  const size = fs.statSync(file).size;
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const start = range ? Number(range[1]) : 0;
  const end = range && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
    return true;
  }

  res.writeHead(range ? 206 : 200, {
    'Content-Type': 'video/mp4',
    'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes',
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {})
  });
  if (req.method === 'HEAD') {
    res.end();
  } else {
    fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
  }
  return true;
}
