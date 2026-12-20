import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  clearExpiredFiles,
  createJob,
  expiredFileJobs,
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
app.use(express.json({ limit: '16kb' }));
app.use(express.static(PUBLIC_DIR, { extensions: ['html'] }));

app.get('/api/jobs', async (_req, res, next) => {
  try {
    res.json(await listJobs());
  } catch (err) {
    next(err);
  }
});

app.get('/api/jobs/:id', async (req, res, next) => {
  try {
    const job = await getJob(req.params.id);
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

    const job = await createJob({ id: randomUUID(), url: url.toString(), format, quality });
    res.status(201).json(job);
  } catch (err) {
    next(err);
  }
});

app.get('/api/jobs/:id/file', async (req, res, next) => {
  try {
    const job = await getJob(req.params.id);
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
    const job = await getJob(req.params.id);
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
