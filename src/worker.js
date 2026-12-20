import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readdir, readFile, rm, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { claimNextJob, completeJob, getJobById, updateJob } from './db.js';

const YTDLP = process.env.YTDLP_PATH ?? 'yt-dlp';
const FFMPEG_DIR = process.env.FFMPEG_PATH ?? '';
// Nothing is kept: every file lives under TMP_DIR and is deleted as soon as it
// has been downloaded (or when FILE_TTL_MIN runs out).
const TMP_DIR = path.resolve(process.env.TMP_DIR ?? './tmp');
const FILE_TTL_MIN = Math.max(0.02, Number(process.env.FILE_TTL_MIN ?? 15));
const MAX_HEIGHT = new Set(['2160', '1440', '1080', '720', '480', '360']);
// Safety caps so one huge or endless job cannot fill the disk. 0 disables a cap.
const MAX_DURATION_MIN = Math.max(0, Number(process.env.MAX_DURATION_MIN ?? 180));
const MAX_FILE_SIZE_MB = Math.max(0, Number(process.env.MAX_FILE_SIZE_MB ?? 2048));
const MIN_FREE_DISK_MB = Math.max(0, Number(process.env.MIN_FREE_DISK_MB ?? 1024));
const POSIX = process.platform !== 'win32';

// yt-dlp needs an external JS runtime to solve YouTube's signature challenges.
// Node 22+ can do the job and it is already present wherever this app runs —
// but very old yt-dlp builds don't know the flag, so only pass it when supported.
const NODE_JS_RUNTIME = Number(process.versions.node.split('.')[0]) >= 22;
let helpText;

/** `--help` ครั้งเดียวแล้วใช้ร่วมกัน (ฟีเจอร์ใหม่ต้องตรวจว่ามีธงนี้ไหม) */
function ytdlpHelp() {
  if (helpText === undefined) {
    const help = spawnSync(YTDLP, ['--help'], { encoding: 'utf8', windowsHide: true });
    helpText = `${help.stdout ?? ''}${help.stderr ?? ''}`;
  }
  return helpText;
}

let jsRuntimeSupported;

function useNodeRuntime() {
  if (jsRuntimeSupported === undefined) {
    jsRuntimeSupported = NODE_JS_RUNTIME && ytdlpHelp().includes('--js-runtimes');
  }
  return jsRuntimeSupported;
}

let progressTemplateSupported;

function useProgressTemplate() {
  if (progressTemplateSupported === undefined) {
    progressTemplateSupported = ytdlpHelp().includes('--progress-template');
  }
  return progressTemplateSupported;
}

const POT_URL = process.env.YTDLP_POT_URL ?? '';
// YouTube bot walls are flaky per client: try the default client first, then
// fall back to others (each attempt gets a fresh request).
const YT_FALLBACK_CLIENTS = (process.env.YTDLP_YT_CLIENTS ?? 'default,tv_embedded,android_vr,ios,web_safari,mweb')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const YT_HOSTS = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i;

function isYouTube(url) {
  try {
    return YT_HOSTS.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Extra yt-dlp args: PO token provider (if configured) and YouTube client. */
function extractorArgsFor(client) {
  const args = [];
  if (POT_URL) args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${POT_URL}`);
  if (client && client !== 'default') args.push('--extractor-args', `youtube:player_client=${client}`);
  return args;
}

/**
 * Run yt-dlp for a job; for YouTube bot/login errors retry with other player
 * clients. `preferClient` (from the probe) is tried first.
 */
async function runYoutubeAware(job, makeArgs, opts = {}, preferClient) {
  const base = isYouTube(job.url) ? YT_FALLBACK_CLIENTS : ['default'];
  const clients = preferClient ? [preferClient, ...base.filter((c) => c !== preferClient)] : base;
  let lastErr;
  for (const client of clients) {
    checkCancelled(job.id);
    try {
      const out = await run(job.id, makeArgs(client), opts);
      return { out, client };
    } catch (err) {
      lastErr = err;
      // YouTube failures are client/IP dependent (bot check, 403, DRM); try the
      // next client instead of giving up on the first one. Other sites fail fast.
      if (!isYouTube(job.url) || cancelledJobs.has(job.id)) throw err;
    }
  }
  throw lastErr;
}

export const jobDir = (id) => path.join(TMP_DIR, id);

const runningJobs = new Set();
const activeChildren = new Map(); // job id → yt-dlp child process
const cancelledJobs = new Set();

/** Stop a running job: kills the whole process group (yt-dlp + ffmpeg). */
export function cancelJob(id) {
  if (!runningJobs.has(id)) return false;
  cancelledJobs.add(id);
  const child = activeChildren.get(id);
  if (child?.pid) {
    try {
      if (POSIX) process.kill(-child.pid, 'SIGTERM');
      else child.kill();
    } catch {
      /* already gone */
    }
    const hard = setTimeout(() => {
      try {
        if (POSIX) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }, 3000);
    hard.unref?.();
  }
  return true;
}

function checkCancelled(id) {
  if (cancelledJobs.has(id)) throw new Error('ยกเลิกแล้ว');
}

function fmtTime(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

/**
 * Requested clip range, clamped to the source duration when it is known.
 * Returns null when the job converts the whole video.
 */
function trimWindow(job, info) {
  if (job.start == null && job.end == null) return null;
  const src = Number(info?.duration);
  const srcKnown = Number.isFinite(src) && src > 0;
  const start = Math.max(0, job.start ?? 0);
  if (srcKnown && start >= src) {
    throw new Error(`เวลาเริ่ม ${fmtTime(start)} เกินความยาวคลิป (~${fmtTime(src)})`);
  }
  let end = job.end ?? (srcKnown ? src : null);
  if (end != null && srcKnown) end = Math.min(end, src);
  if (end != null && end <= start) {
    throw new Error(`ช่วงเวลา ${fmtTime(start)}–${fmtTime(end)} ไม่มีความยาวเหลือ`);
  }
  return { start, end, length: end != null ? end - start : null };
}

/** Build the yt-dlp arguments for one job. Audio → MP3, video → MP4. */
export function buildArgs(job, client, range) {
  const out = path.join(jobDir(job.id), '%(title).120B.%(ext)s');
  const args = [
    '--no-playlist',
    '--no-color',
    '--newline',
    '--no-mtime',
    '--write-info-json',
    '--retries', '3',
    '--fragment-retries', '10',
    '--concurrent-fragments', '4',
  ];
  // ตัวเลขดิบจาก yt-dlp: fragment_index/fragment_count (HLS) · downloaded/total (DASH)
  if (useProgressTemplate()) args.push('--progress-template', PROGRESS_TEMPLATE);
  args.push('-o', out);
  if (FFMPEG_DIR) args.push('--ffmpeg-location', FFMPEG_DIR);
  if (useNodeRuntime()) args.push('--js-runtimes', 'node');
  // Optional: a cookies.txt exported from a logged-in browser beats YouTube's
  // "Sign in to confirm you're not a bot" blocks on server IPs.
  if (process.env.YTDLP_COOKIES) args.push('--cookies', process.env.YTDLP_COOKIES);
  args.push(...extractorArgsFor(client));
  // Only the requested section is downloaded; re-encode at the cuts so the
  // start time is exact instead of landing on the previous keyframe.
  if (range) {
    args.push('--download-sections', `*${range.start}-${range.end}`, '--force-keyframes-at-cuts');
  }

  if (job.format === 'mp3') {
    args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
  } else {
    const h = MAX_HEIGHT.has(job.quality) ? job.quality : '1080';
    args.push(
      '-f',
      `bv*[ext=mp4][height<=${h}]+ba[ext=m4a]/b[ext=mp4][height<=${h}]/b[height<=${h}]/b`,
      '--merge-output-format', 'mp4',
    );
  }
  args.push('--', job.url);
  return args;
}

function run(jobId, args, { onLine, collect = false } = {}) {
  return new Promise((resolve, reject) => {
    // Own process group on POSIX so a cancel can kill yt-dlp and ffmpeg together.
    const child = spawn(YTDLP, args, { windowsHide: true, detached: POSIX });
    activeChildren.set(jobId, child);
    let stdoutAll = '';
    let stderr = '';
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      if (collect) stdoutAll += text;
      buffer += text;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) onLine?.(line);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    const done = () => {
      if (activeChildren.get(jobId) === child) activeChildren.delete(jobId);
    };
    child.on('error', (err) => {
      done();
      reject(Object.assign(err, { hint: 'yt-dlp not found' }));
    });
    child.on('close', (code) => {
      done();
      if (cancelledJobs.has(jobId)) reject(new Error('ยกเลิกแล้ว'));
      else if (code === 0) resolve(stdoutAll);
      else reject(new Error(lastMeaningful(stderr) || `yt-dlp exited with code ${code}`));
    });
  });
}

function probeArgs(job, client) {
  const args = ['--no-playlist', '--no-color', '--skip-download', '--dump-single-json', '--retries', '2'];
  if (useNodeRuntime()) args.push('--js-runtimes', 'node');
  if (process.env.YTDLP_COOKIES) args.push('--cookies', process.env.YTDLP_COOKIES);
  args.push(...extractorArgsFor(client));
  args.push('--', job.url);
  return args;
}

const toMB = (bytes) => Number((bytes / 1024 / 1024).toFixed(1));

/** Refuse to start a job when the temp disk is nearly full. */
async function ensureDiskSpace(needBytes = 0) {
  if (MIN_FREE_DISK_MB <= 0) return;
  const s = await statfs(TMP_DIR);
  const freeMB = (Number(s.bavail) * Number(s.bsize)) / 1024 / 1024;
  const floorMB = MIN_FREE_DISK_MB + needBytes / 1024 / 1024;
  if (freeMB < floorMB) {
    throw new Error(`ดิสก์เหลือว่าง ${Math.round(freeMB)} MB ไม่พอ (ต้องเหลืออย่างน้อย ${Math.round(floorMB)} MB)`);
  }
}

/** Reject live streams and clips over the configured duration/size caps. */
function checkLimits(info, job) {
  const live = info?.is_live === true || info?.live_status === 'is_live' || info?.live_status === 'is_upcoming';
  if (live) throw new Error('ไม่รองรับไลฟ์สด — รอให้จบก่อนแล้วค่อยแปลง');
  const range = trimWindow(job, info);
  const sourceDuration = Number(info?.duration);
  // With a trim range the caps apply to the selected part, not the whole source.
  const duration = range ? range.length : sourceDuration;
  if (MAX_DURATION_MIN > 0 && Number.isFinite(duration) && duration > MAX_DURATION_MIN * 60) {
    const label = range ? 'ช่วงเวลาที่เลือกยาว' : 'คลิปยาว';
    throw new Error(`${label} ~${Math.max(1, Math.ceil(duration / 60))} นาที เกินเพดาน ${MAX_DURATION_MIN} นาที`);
  }
  let approx = Number(info?.filesize_approx) || 0;
  if (
    approx > 0 &&
    range &&
    range.length != null &&
    Number.isFinite(sourceDuration) &&
    sourceDuration > 0
  ) {
    approx = approx * (range.length / sourceDuration);
  }
  if (job.format === 'mp4' && MAX_FILE_SIZE_MB > 0 && approx > MAX_FILE_SIZE_MB * 1024 * 1024) {
    throw new Error(`ไฟล์คาดว่าจะใหญ่ ~${toMB(approx)} MB เกินเพดาน ${MAX_FILE_SIZE_MB} MB`);
  }
  return { approx, range };
}

function lastMeaningful(stderr) {
  const lines = stderr
    .split(/\r?\n/)
    .filter((l) => !/^\s*WARNING:/i.test(l)) // keep the message useful, drop hints
    .map((l) => l.replace(/^\s*ERROR:\s*/i, '').trim())
    .filter(Boolean);
  return lines.slice(-3).join(' · ');
}

const PROGRESS = /^\[download\]\s+(\d+(?:\.\d+)?)%/;
const POSTPROCESS = /^\[(ExtractAudio|Merger|VideoConvertor|FixupM3u8)\]/;
const PROGRESS_TEMPLATE =
  'download:t2m %(progress.fragment_index)s %(progress.fragment_count)s ' +
  '%(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s';
const TEMPLATE_LINE = /^t2m\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*$/;
const MP3_BYTES_PER_SEC = 30_625; // ~245 kbps (mp3 -q 0) — ใช้เดาขนาดตอนเข้ารหัสเท่านั้น
// HLS ช่วงแรกยัҶรายงาน total_bytes_estimate เป็น 712 ไบต์ (= เท่ากับ downloaded_bytes)
// ถ้าเชื่อทันทีจะได้ 100% ตั้งแต่บรรทัดแรก ⇒ ต้องรอให้ตัวเลข“ใหญ่พอที่จะเป็นไฟล์จริง”
const MIN_TOTAL_BYTES = 1024 * 1024;

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

async function readInfo(dir) {
  try {
    const name = (await readdir(dir)).find((n) => n.endsWith('.info.json'));
    if (!name) return null;
    return JSON.parse(await readFile(path.join(dir, name), 'utf8'));
  } catch {
    return null;
  }
}

async function listSizes(dir) {
  const names = await readdir(dir).catch(() => []);
  return Promise.all(
    names.map(async (name) => {
      const st = await stat(path.join(dir, name)).catch(() => null);
      return { name, size: st?.isFile() ? Number(st.size) : 0 };
    }),
  );
}

/**
 * ความคืบหน้าของการโหลด — ใช้ตัวเลขดิบของ yt-dlp เท่านั้น
 *  - HLS: fragment_index/fragment_count (ของจริง; `_percent_str` ของ HLS เชื่อไม่ได้เลย
 *    เคยรายงาน 0.4% ทั้งที่โหลดไป 96 MB แล้วกระโดด 100% ตั้งแต่ 13 วินาทีแรก)
 *  - DASH: downloaded_bytes/total_bytes
 * วิดีโอ+เสียงเป็นสองสตรีม ⇒ ถ่วงน้ำหนักด้วยไบต์ของสตรีมที่จบแล้ว + สตรีมปัจจุบัน
 */
function downloadTracker() {
  let finishedBytes = 0;
  let bytes = 0;
  let prevBytes = 0;
  let fragIndex = 0;
  let fragCount = 0;
  let total = 0;
  let estimate = 0;

  const next = () => {
    finishedBytes += bytes;
    bytes = 0;
    prevBytes = 0;
    fragIndex = 0;
    fragCount = 0;
    total = 0;
    estimate = 0;
  };

  return {
    next,
    /** @returns {number} 0..1 ของทั้งงาน */
    update([, idx, count, down, tot, est]) {
      const b = num(down);
      if (b > 0 && b < prevBytes) next(); // สตรีมใหม่เริ่มนับไบต์ใหม่
      prevBytes = b;
      bytes = b;
      fragIndex = num(idx);
      fragCount = num(count);
      total = num(tot);
      estimate = num(est);

      let frac = 0;
      if (fragCount > 0) frac = fragIndex / fragCount; // HLS: จำนวน fragment ที่จบ = ของจริง
      else if (total > 0) frac = bytes / total; // DASH: ขนาดจริงจาก Content-Length
      else if (estimate >= MIN_TOTAL_BYTES && bytes <= estimate) frac = bytes / estimate;
      frac = Math.min(frac, 1);
      if (!(frac > 0)) return 0;

      const streamTotal = bytes / frac;
      const seen = finishedBytes + bytes;
      const expected = finishedBytes + Math.max(streamTotal, bytes);
      return expected > 0 ? Math.min(1, seen / expected) : 0;
    },
  };
}

async function processJob(job) {
  const dir = jobDir(job.id);
  checkCancelled(job.id);
  await ensureDiskSpace();

  // Cheap metadata probe first: reject live streams and over-long clips
  // before any media bytes are downloaded.
  const probed = await runYoutubeAware(job, (c) => probeArgs(job, c), { collect: true });
  const probeOut = probed.out;
  checkCancelled(job.id);
  let probeInfo = null;
  try {
    probeInfo = JSON.parse(probeOut.trim().split(/\r?\n/).pop() ?? '');
  } catch {
    /* limits still apply after the download via info.json and the file size */
  }
  const { approx, range } = checkLimits(probeInfo, job);
  if (range && range.end == null) {
    throw new Error('อ่านความยาวคลิปไม่ได้ จึงตัดช่วงเวลาแบบไม่ระบุเวลาจบไม่ได้');
  }
  if (approx > 0) await ensureDiskSpace(approx);
  await mkdir(dir, { recursive: true });

  // 2–90% ดาวน์โหลด · 90–99% รวม/แปลงไฟล์ · 100% ตอน done (completeJob)
  const DL_FROM = 2;
  const DL_TO = 90;
  const POST_TO = 99;

  let pct = DL_FROM;
  let lastWrite = 0;
  const report = (next) => {
    const value = Math.max(pct, Math.min(POST_TO, Math.round(next)));
    if (value === pct) return;
    pct = value;
    const now = Date.now();
    if (now - lastWrite < 600) return; // เขียน DB ~ไม่เกิน 1.6 ครั้ง/วิ
    lastWrite = now;
    updateJob(job.id, { progress: pct }).catch(() => {});
  };

  const dl = downloadTracker();
  let phase = 'download';
  let postName = '';
  let inputBytes = 0;
  let clipDuration = 0;

  const onLine = (line) => {
    const tpl = TEMPLATE_LINE.exec(line);
    if (tpl) {
      report(DL_FROM + (DL_TO - DL_FROM) * dl.update(tpl));
      return;
    }
    if (line.startsWith('[download] Destination:')) {
      dl.next(); // สตรีมถัดไป (วิดีโอ → เสียง)
      return;
    }
    if (!useProgressTemplate()) {
      const m = PROGRESS.exec(line);
      if (m) {
        // ไม่มี template (yt-dlp เก่ามาก): ใช้ % ของมัน แต่เพดานแค่ 90%
        report(DL_FROM + (DL_TO - DL_FROM) * Math.min(1, Number(m[1]) / 100));
        return;
      }
    }
    const post = POSTPROCESS.exec(line);
    if (post) {
      phase = 'post';
      postName = post[1];
      report(DL_TO);
    }
  };

  // merge/extract ไม่มี progress ให้จาก yt-dlp (มีแต่ started/finished) → วัดจาก
  // ไฟล์ที่ ffmpeg กำลังเขียน (`<ชื่อ>.temp.<ext>` โตขึ้นจริง) เทียบขนาดที่คาดว่าได้ตอนจบ
  const ticker = setInterval(async () => {
    if (phase !== 'post') return;
    try {
      const files = await listSizes(dir);
      if (!inputBytes) {
        inputBytes = files
          .filter(
            (f) =>
              !f.name.includes('.temp.') &&
              !f.name.endsWith('.info.json') &&
              !f.name.endsWith('.ytdl'),
          )
          .reduce((sum, f) => sum + f.size, 0);
        clipDuration = Number((await readInfo(dir))?.duration) || 0;
      }
      const written = files
        .filter((f) => f.name.includes('.temp.'))
        .reduce((max, f) => Math.max(max, f.size), 0);
      if (!inputBytes || !written) return;
      // merge = -c copy ⇒ ขนาดออก ≈ ผลรวมขาเข้า · mp3 = เข้ารหัสใหม่ ⇒ คิดจากความยาวคลิป
      const expected =
        postName === 'ExtractAudio' && clipDuration
          ? Math.max(inputBytes, clipDuration * MP3_BYTES_PER_SEC)
          : inputBytes;
      report(DL_TO + (POST_TO - DL_TO) * Math.min(1, written / expected));
    } catch {
      /* อ่านโฟลเดอร์ไม่ได้ชั่วคราว — รอรอบถัดไป */
    }
  }, 700);
  ticker.unref?.();

  try {
    checkCancelled(job.id);
    await runYoutubeAware(job, (c) => buildArgs(job, c, range), { onLine }, probed.client);
  } finally {
    clearInterval(ticker);
  }

  const files = await readdir(dir);
  const media = [];
  for (const name of files) {
    if (name.endsWith('.info.json') || name.endsWith('.part') || name.endsWith('.ytdl')) continue;
    const full = path.join(dir, name);
    const st = await stat(full);
    if (st.isFile()) media.push({ full, size: Number(st.size) });
  }
  if (media.length === 0) throw new Error('yt-dlp finished but produced no media file');

  media.sort((a, b) => b.size - a.size);
  const file = media[0];

  // Metadata comes free from --write-info-json, no extra request needed.
  let title = path.parse(file.full).name;
  let duration = null;
  let thumbnail = null;
  const infoName = files.find((n) => n.endsWith('.info.json'));
  if (infoName) {
    try {
      const info = JSON.parse(await readFile(path.join(dir, infoName), 'utf8'));
      title = info.title ?? title;
      duration = Number.isFinite(info.duration) ? Math.round(info.duration) : null;
      thumbnail = info.thumbnail ?? null;
    } catch {
      /* metadata is a nicety, not a requirement */
    }
  }

  // Final caps on the real output (the probe estimate can be missing or wrong).
  if (MAX_FILE_SIZE_MB > 0 && file.size > MAX_FILE_SIZE_MB * 1024 * 1024) {
    throw new Error(`ไฟล์ใหญ่ ${toMB(file.size)} MB เกินเพดาน ${MAX_FILE_SIZE_MB} MB`);
  }
  const outDuration = range?.length != null ? Math.round(range.length) : duration;
  if (MAX_DURATION_MIN > 0 && outDuration && outDuration > MAX_DURATION_MIN * 60) {
    const label = range ? 'ช่วงเวลาที่เลือกยาว' : 'คลิปยาว';
    throw new Error(`${label} ~${Math.max(1, Math.ceil(outDuration / 60))} นาที เกินเพดาน ${MAX_DURATION_MIN} นาที`);
  }

  await completeJob(job.id, {
    title,
    duration: outDuration,
    thumbnail,
    fileName: path.basename(file.full),
    fileSize: file.size,
    ttlSeconds: FILE_TTL_MIN * 60,
  });
}

function startLoop(intervalMs) {
  let running = false;
  let stopped = false;

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const job = await claimNextJob();
      if (job) {
        runningJobs.add(job.id);
        try {
          await processJob(job);
        } catch (err) {
          const fresh = await getJobById(job.id).catch(() => null);
          // Deleted while it was running → just drop the leftovers.
          if (fresh) {
            await updateJob(job.id, {
              status: 'error',
              progress: 0,
              error: String(err.message ?? err).slice(0, 500),
            });
          }
          await rm(jobDir(job.id), { recursive: true, force: true }).catch(() => {});
        } finally {
          runningJobs.delete(job.id);
          cancelledJobs.delete(job.id);
        }
      }
    } catch (err) {
      console.error('[worker]', err.message ?? err);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(tick, intervalMs);
  tick();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** Start N parallel worker loops; claimNextJob is atomic, so they never share a job. */
export function startWorker({ intervalMs = 1500, concurrency } = {}) {
  const n = Math.max(1, Math.floor(concurrency ?? Number(process.env.WORKER_CONCURRENCY ?? 2)));
  const stops = [];
  for (let i = 0; i < n; i++) stops.push(startLoop(intervalMs + i * 120));
  return () => stops.forEach((stop) => stop());
}

export { TMP_DIR };
