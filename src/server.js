import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  clearExpiredFiles,
  countActiveJobs,
  createJob,
  expiredFileJobs,
  findActiveDuplicate,
  getJob,
  initDb,
  listJobs,
  markDelivered,
  markExpired,
  removeJob,
  requeueStaleJobs,
} from './db.js';
import { TMP_DIR, cancelJob, jobDir, startWorker } from './worker.js';

const PORT = Number(process.env.PORT ?? 8080);
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const FORMATS = new Set(['mp3', 'mp4']);
const QUALITIES = new Set(['2160', '1440', '1080', '720', '480', '360']);
const SWEEP_MS = 60_000;
// Small grace period so a slow client can finish reading before the file vanishes.
const DELETE_DELAY_MS = 2_000;
// Optional source allowlist: comma-separated domains, subdomains included.
// Empty = any public http(s) URL that yt-dlp supports.
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS ?? '')
  .split(',')
  .map((h) => h.trim().toLowerCase().replace(/^\.+/, ''))
  .filter(Boolean);

// Public-service guards: queue cap and per-IP submit rate.
const MAX_QUEUE = Math.max(0, Number(process.env.MAX_QUEUE ?? 30));
const RATE_LIMIT_MAX = Math.max(0, Number(process.env.JOB_RATE_LIMIT ?? 20));
const RATE_LIMIT_WINDOW_MS = Math.max(1, Number(process.env.JOB_RATE_WINDOW_MIN ?? 10)) * 60_000;
const rateBuckets = new Map(); // ip → timestamps of accepted jobs

// Per-browser identity without accounts: a random secret cookie. Jobs store
// only its SHA-256, so two people using the site at the same time never see
// each other's jobs, titles, thumbnails or files.
const CLIENT_COOKIE = 't2m_client';
const CLIENT_COOKIE_MAX_AGE = 400 * 24 * 60 * 60; // seconds (browser maximum)
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{32,64}$/;

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function ownerFromRequest(req) {
  return createHash('sha256').update(req.clientId).digest('hex');
}

function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf) return cf.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return req.socket.remoteAddress ?? 'unknown';
}

/** @returns {number} seconds to wait, or 0 when the request is allowed. */
function rateLimitHit(ip) {
  if (RATE_LIMIT_MAX <= 0) return 0;
  const now = Date.now();
  const recent = (rateBuckets.get(ip) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    rateBuckets.set(ip, recent);
    return Math.max(1, Math.ceil((recent[0] + RATE_LIMIT_WINDOW_MS - now) / 1000));
  }
  recent.push(now);
  rateBuckets.set(ip, recent);
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) {
      if (!v.length || now - v[v.length - 1] > RATE_LIMIT_WINDOW_MS) rateBuckets.delete(k);
    }
  }
  return 0;
}

function hostAllowed(host) {
  if (ALLOWED_HOSTS.length === 0) return true;
  return ALLOWED_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

/** Only plain public http(s) URLs — keeps the extractor away from the LAN. */
function parseSourceUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  const blocked =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^(127\.|0\.|10\.|169\.254\.|192\.168\.)/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === '::1' ||
    host.startsWith('[');
  return blocked ? null : url;
}

function downloadName(job) {
  const ext = job.format === 'mp3' ? 'mp3' : 'mp4';
  const base = (job.title ?? 'media')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90) || 'media';
  return `${base}.${ext}`;
}

/** A file can be served only while `expires_at` is in the future. */
function fileExpired(job) {
  return !job.file_name || !job.expiresAt || new Date(job.expiresAt) <= new Date();
}

const MAX_TRIM_SEC = 24 * 60 * 60;

/**
 * Parse a clip time: number of seconds, "mm:ss" or "hh:mm:ss".
 * Returns undefined for an empty value and null for a malformed one.
 */
function parseTime(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0 || raw > MAX_TRIM_SEC) return null;
    return Math.round(raw);
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (s === '') return undefined;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n >= 0 && n <= MAX_TRIM_SEC ? Math.round(n) : null;
  }
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})$/.exec(s);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const min = Number(m[2]);
  const sec = Number(m[3]);
  if (min >= 60 || sec >= 60) return null;
  const total = h * 3600 + min * 60 + sec;
  return total <= MAX_TRIM_SEC ? total : null;
}

const activeDownloads = new Map(); // job id → open response count
// Jobs whose file was fully flushed at least once (per-job, not per-response):
// if two people download the same job and one hangs up, the one that finished
// still counts as delivered.
const completedDownloads = new Set();

async function dropFile(id, { delivered = false } = {}) {
  await rm(jobDir(id), { recursive: true, force: true }).catch(() => {});
  if (delivered) await markDelivered(id);
  else await markExpired(id);
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '16kb' }));

// Every API request gets a browser identity: reuse a valid cookie or issue one.
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  let clientId = readCookie(req, CLIENT_COOKIE);
  if (!CLIENT_ID_RE.test(clientId ?? '')) {
    clientId = randomBytes(24).toString('base64url');
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.append(
      'Set-Cookie',
      `${CLIENT_COOKIE}=${clientId}; Path=/; Max-Age=${CLIENT_COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`,
    );
  }
  req.clientId = clientId;
  req.owner = ownerFromRequest(req);
  next();
});
app.use(
  express.static(PUBLIC_DIR, {
    extensions: ['html'],
    // Always revalidate: otherwise a deploy can leave browsers on old CSS/JS for hours.
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
  }),
);

app.get('/api/jobs', async (req, res, next) => {
  try {
    res.json(await listJobs(req.owner));
  } catch (err) {
    next(err);
  }
});

app.get('/api/jobs/:id', async (req, res, next) => {
  try {
    const job = await getJob(req.params.id, req.owner);
    if (!job) return res.status(404).json({ error: 'not found' });
    const { file_name: _name, ...pub } = job;
    res.json(pub);
  } catch (err) {
    next(err);
  }
});

app.post('/api/jobs', async (req, res, next) => {
  try {
    const url = parseSourceUrl(req.body?.url);
    if (!url) return res.status(400).json({ error: 'ลิงก์ไม่ถูกต้อง (ต้องเป็น http/https และไม่ใช่ที่อยู่ในวง LAN)' });
    if (!hostAllowed(url.hostname.toLowerCase())) {
      return res.status(400).json({ error: 'ลิงก์นี้ไม่อยู่ในรายการโดเมนที่อนุญาต' });
    }

    const format = FORMATS.has(req.body?.format) ? req.body.format : 'mp3';
    const quality = QUALITIES.has(String(req.body?.quality)) ? String(req.body.quality) : '1080';
    const start = parseTime(req.body?.start);
    const end = parseTime(req.body?.end);
    if (start === null || end === null) {
      return res
        .status(400)
        .json({ error: 'ช่วงเวลาไม่ถูกต้อง — ใช้รูปแบบ mm:ss หรือ hh:mm:ss เช่น 0:30 หรือ 1:30:00' });
    }
    if (end !== undefined && end < 1) {
      return res.status(400).json({ error: 'เวลาจบต้องมากกว่า 0' });
    }
    if (start !== undefined && end !== undefined && end <= start) {
      return res.status(400).json({ error: 'เวลาจบต้องมากกว่าเวลาเริ่ม' });
    }
    const sourceUrl = url.toString();

    // Asking again for the same thing that is already waiting/running is free.
    const duplicate = await findActiveDuplicate({
      url: sourceUrl,
      format,
      quality,
      owner: req.owner,
      start: start ?? null,
      end: end ?? null,
    });
    if (duplicate) return res.status(200).json(duplicate);

    if (MAX_QUEUE > 0 && (await countActiveJobs()) >= MAX_QUEUE) {
      return res.status(429).json({ error: 'คิวเต็ม กรุณารอให้งานเดิมเสร็จก่อน' });
    }
    const wait = rateLimitHit(clientIp(req));
    if (wait > 0) {
      res.setHeader('Retry-After', String(wait));
      return res.status(429).json({ error: `ส่งงานบ่อยเกินไป — ลองใหม่ในอีก ${wait} วินาที` });
    }

    const job = await createJob({
      id: randomUUID(),
      url: sourceUrl,
      format,
      quality,
      owner: req.owner,
      start: start ?? null,
      end: end ?? null,
    });
    res.status(201).json(job);
  } catch (err) {
    next(err);
  }
});

app.get('/api/jobs/:id/file', async (req, res, next) => {
  try {
    const job = await getJob(req.params.id, req.owner);
    if (!job) return res.status(404).json({ error: 'not found' });
    if (job.status !== 'done') return res.status(409).json({ error: 'ไฟล์ยังไม่พร้อม' });
    if (fileExpired(job)) {
      await dropFile(job.id);
      return res.status(410).json({ error: 'ไฟล์ถูกลบแล้ว กรุณาแปลงใหม่', gone: true });
    }

    const id = job.id;
    const filePath = path.join(jobDir(id), job.file_name);
    activeDownloads.set(id, (activeDownloads.get(id) ?? 0) + 1);
    // 'finish' = every byte was handed to the socket; an aborted client never
    // gets here (only 'close'), which is how we tell a real delivery apart.
    res.on('finish', () => completedDownloads.add(id));

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const left = (activeDownloads.get(id) ?? 1) - 1;
      if (left > 0) {
        activeDownloads.set(id, left);
        return;
      }
      activeDownloads.delete(id);
      // Delete only after the whole file actually went out. A dropped
      // connection (wi-fi blip, browser cancel, screen lock) leaves the file on
      // disk so the user can retry; the TTL sweeper still cleans it up later.
      if (!completedDownloads.delete(id)) return;
      setTimeout(() => {
        dropFile(id, { delivered: true }).catch(() => {});
      }, DELETE_DELAY_MS).unref?.();
    };
    res.on('close', release);
    res.on('error', release);

    const name = downloadName(job);
    res.setHeader('Content-Type', job.format === 'mp3' ? 'audio/mpeg' : 'video/mp4');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    );
    res.sendFile(filePath, (err) => {
      if (!err) return;
      if (res.headersSent) {
        release();
        return;
      }
      release();
      if (err.code === 'ENOENT') {
        dropFile(id).catch(() => {});
        res.status(410).json({ error: 'ไฟล์ถูกลบแล้ว กรุณาแปลงใหม่', gone: true });
      } else {
        next(err);
      }
    });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/jobs/:id', async (req, res, next) => {
  try {
    const job = await getJob(req.params.id, req.owner);
    if (!job) return res.status(404).json({ error: 'not found' });
    await removeJob(req.params.id);
    // A running job keeps downloading unless its process is killed too.
    cancelJob(req.params.id);
    await rm(jobDir(req.params.id), { recursive: true, force: true }).catch(() => {});
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

app.use((err, _req, res, _next) => {
  console.error('[api]', err);
  res.status(500).json({ error: 'server error' });
});

await initDb();

// Temp files never outlive the process: wipe leftovers before anything else.
await rm(TMP_DIR, { recursive: true, force: true });
await mkdir(TMP_DIR, { recursive: true });
await clearExpiredFiles();

const requeued = await requeueStaleJobs();
if (requeued) console.log(`[worker] requeued ${requeued} interrupted job(s)`);
startWorker();

// Files nobody downloaded are removed when their TTL runs out.
const sweeper = setInterval(async () => {
  try {
    for (const id of await expiredFileJobs()) {
      if (activeDownloads.has(id)) continue;
      await dropFile(id);
    }
  } catch (err) {
    console.error('[sweeper]', err.message ?? err);
  }
}, SWEEP_MS);
sweeper.unref?.();

app.listen(PORT, () => {
  console.log(`tube2media listening on http://localhost:${PORT} (temp dir: ${TMP_DIR})`);
});
