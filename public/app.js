const form = document.getElementById('form');
const urlInput = document.getElementById('url');
const qualityWrap = document.getElementById('qualityWrap');
const qualitySelect = document.getElementById('quality');
const submitBtn = document.getElementById('submit');
const hint = document.getElementById('hint');
const list = document.getElementById('list');
const empty = document.getElementById('empty');
const count = document.getElementById('count');
const autoDlInput = document.getElementById('autoDl');
const keepInput = document.getElementById('keep');
const playlistInput = document.getElementById('playlist');
const forgetBtn = document.getElementById('forget');
const startInput = document.getElementById('start');
const endInput = document.getElementById('end');
const turnstileWrap = document.getElementById('turnstile');
const sessionBanner = document.getElementById('sessionBanner');
const reloadSessionBtn = document.getElementById('reloadSession');

const state = new Map(); // job id → last known job

/* ---- Cloudflare Access session handling ---- */
let sessionExpired = false;
let eventSource = null;

class SessionExpiredError extends Error {
  constructor() {
    super('เซสชันหมดอายุ — โหลดหน้าใหม่เพื่อเข้าสู่ระบบอีกครั้ง');
    this.name = 'SessionExpiredError';
    this.sessionExpired = true;
  }
}

function markSessionExpired() {
  if (sessionExpired) return;
  sessionExpired = true;
  if (sessionBanner) sessionBanner.hidden = false;
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  reloadSessionBtn?.focus();
}

reloadSessionBtn?.addEventListener('click', () => location.reload());

/**
 * fetch for /api/* that notices an expired Cloudflare Access session. Access
 * answers with a redirect to its login page (or sometimes an HTML login page);
 * redirect:'manual' exposes a redirect as an opaqueredirect response instead of
 * a rejected CORS request, and the content-type check catches HTML bodies.
 */
async function apiFetch(url, options = {}) {
  if (sessionExpired) throw new SessionExpiredError();
  const res = await fetch(url, { ...options, redirect: 'manual' });
  const ctype = (res.headers.get('content-type') ?? '').toLowerCase();
  const expired =
    res.type === 'opaqueredirect' ||
    res.status === 0 ||
    res.status === 401 ||
    (res.status === 403 && !ctype.includes('application/json')) ||
    (res.status !== 204 && !ctype.includes('application/json'));
  if (expired) {
    markSessionExpired();
    throw new SessionExpiredError();
  }
  return res;
}

/** "90" | "1:30" | "01:02:03" → seconds; undefined when empty, null when invalid. */
function parseTime(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.round(Number(s));
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})$/.exec(s);
  if (!m) return null;
  const min = Number(m[2]);
  const sec = Number(m[3]);
  if (min >= 60 || sec >= 60) return null;
  return (m[1] ? Number(m[1]) * 3600 : 0) + min * 60 + sec;
}

/** Pull the first http(s) link out of pasted/shared text. */
function extractUrl(text) {
  const m = /https?:\/\/[^\s<>"']+/i.exec(String(text ?? ''));
  if (!m) return null;
  const raw = m[0].replace(/[)\].,;!?]+$/g, '');
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

const fmtClock = (s) => {
  const n = Math.max(0, Math.round(Number(s) || 0));
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const r = n % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${m}:${String(r).padStart(2, '0')}`;
};

const fmtDuration = (s) =>
  s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '';
const fmtSize = (b) => {
  if (!b) return '';
  const n = Number(b);
  if (n > 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n > 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
};

/** Files are transient: done + expiresAt means "still downloadable". */
function fileState(job) {
  if (job.status !== 'done') return 'pending';
  if (!job.expiresAt) return job.deliveredAt ? 'delivered' : 'expired';
  return new Date(job.expiresAt) > new Date() ? 'available' : 'expired';
}

/* ---- Web Share Target: a link shared from the phone lands as ?url=/?text= ---- */
(() => {
  const params = new URLSearchParams(location.search);
  const raw = params.get('url') || params.get('text') || params.get('title');
  if (!raw) return;
  const link = extractUrl(raw);
  if (link) urlInput.value = link;
  history.replaceState(null, '', location.pathname);
})();

/* ---- Turnstile (only when the server has keys configured) ---- */
let turnstileEnabled = false;
let turnstileToken = '';
let turnstileWidget = null;

function initTurnstile(siteKey) {
  turnstileEnabled = true;
  if (!turnstileWrap) return;
  turnstileWrap.hidden = false;
  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  script.async = true;
  script.defer = true;
  script.onload = () => {
    if (!window.turnstile) return;
    turnstileWidget = window.turnstile.render(turnstileWrap, {
      sitekey: siteKey,
      callback: (token) => {
        turnstileToken = token;
      },
      'expired-callback': () => {
        turnstileToken = '';
      },
      'error-callback': () => {
        turnstileToken = '';
      },
    });
  };
  document.head.append(script);
}

function resetTurnstile() {
  turnstileToken = '';
  if (turnstileWidget != null && window.turnstile) window.turnstile.reset(turnstileWidget);
}

function withTurnstile(payload) {
  if (!turnstileEnabled) return payload;
  if (!turnstileToken) return null;
  return { ...payload, turnstileToken };
}

async function loadConfig() {
  try {
    const res = await apiFetch('/api/config');
    if (!res.ok) return;
    const cfg = await res.json();
    if (cfg.turnstileSiteKey) initTurnstile(cfg.turnstileSiteKey);
    if (playlistInput && cfg.playlistMax) {
      const ownerCap = cfg.ownerMaxActive > 0 ? cfg.ownerMaxActive : cfg.playlistMax;
      const cap = Math.min(cfg.playlistMax, ownerCap);
      playlistInput.closest('label')?.querySelector('span')?.replaceChildren(
        document.createTextNode(`ทั้ง playlist (สูงสุด ${cap} คลิป)`),
      );
    }
  } catch {
    /* server restarting — not critical */
  }
}

form.addEventListener('change', (e) => {
  if (e.target.name === 'format') qualityWrap.hidden = e.target.value !== 'mp4';
});

async function createJob(payload) {
  const res = await apiFetch('/api/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? 'เพิ่มงานไม่สำเร็จ');
  return data;
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  hint.textContent = '';
  const link = extractUrl(urlInput.value);
  if (!link) {
    hint.textContent = 'ไม่พบลิงก์ในข้อความ — ลิงก์ต้องขึ้นต้นด้วย http:// หรือ https://';
    return;
  }
  const format = form.querySelector('input[name="format"]:checked').value;
  const start = parseTime(startInput.value);
  const end = parseTime(endInput.value);
  if (start === null || end === null) {
    hint.textContent = 'ช่วงเวลาไม่ถูกต้อง — ใช้รูปแบบ m:ss (เช่น 0:30) หรือ h:mm:ss';
    return;
  }
  if (end !== undefined && end < 1) {
    hint.textContent = 'เวลาจบต้องมากกว่า 0';
    return;
  }
  if (start !== undefined && end !== undefined && end <= start) {
    hint.textContent = 'เวลาจบต้องมากกว่าเวลาเริ่ม';
    return;
  }
  const payload = withTurnstile({
    url: link,
    format,
    quality: format === 'mp4' ? qualitySelect.value : undefined,
    start,
    end,
    playlist: playlistInput?.checked || undefined,
    keep: keepInput?.checked || undefined,
  });
  if (!payload) {
    hint.textContent = 'รอการยืนยันว่าไม่ใช่บอทสักครู่ แล้วกดอีกครั้ง';
    return;
  }
  submitBtn.disabled = true;
  try {
    await createJob(payload);
    urlInput.value = '';
    startInput.value = '';
    endInput.value = '';
    if (playlistInput) playlistInput.checked = false;
    await refresh();
  } catch (err) {
    hint.textContent = err.message;
  } finally {
    submitBtn.disabled = false;
    resetTurnstile();
  }
});

list.addEventListener('click', async (e) => {
  const dl = e.target.closest('.dl');
  if (dl && sessionExpired) {
    e.preventDefault();
    hint.textContent = 'เซสชันหมดอายุ — โหลดหน้าใหม่ก่อนดาวน์โหลด';
    return;
  }

  const again = e.target.closest('.again');
  if (again) {
    const job = state.get(again.dataset.id);
    if (!job) return;
    const payload = withTurnstile({
      url: job.url,
      format: job.format,
      quality: job.quality,
      start: job.start ?? undefined,
      end: job.end ?? undefined,
      playlist: job.playlist || undefined,
      keep: job.keep || undefined,
    });
    if (!payload) {
      hint.textContent = 'รอการยืนยันว่าไม่ใช่บอทสักครู่ แล้วกดอีกครั้ง';
      resetTurnstile();
      return;
    }
    again.disabled = true;
    try {
      await createJob(payload);
      hint.textContent = 'ส่งงานใหม่อีกครั้งแล้ว';
      await refresh();
    } catch (err) {
      hint.textContent = err.message;
      again.disabled = false;
    } finally {
      resetTurnstile();
    }
    return;
  }

  const btn = e.target.closest('.del');
  if (btn) {
    btn.disabled = true;
    try {
      await apiFetch(`/api/jobs/${btn.dataset.id}`, { method: 'DELETE' });
      await refresh();
    } catch (err) {
      hint.textContent = err.message;
      btn.disabled = false;
    }
  }
});

forgetBtn?.addEventListener('click', async () => {
  if (!confirm('ล้างงานทั้งหมดของเบราว์เซอร์นี้ และออกคุกกี้ใหม่?')) return;
  forgetBtn.disabled = true;
  try {
    const res = await apiFetch('/api/jobs', { method: 'DELETE' });
    if (!res.ok) throw new Error('delete failed');
    await refresh();
    hint.textContent = 'ล้างประวัติและออกคุกกี้ใหม่แล้ว';
  } catch (err) {
    hint.textContent = err.sessionExpired
      ? 'เซสชันหมดอายุ — โหลดหน้าใหม่ก่อน'
      : 'ล้างประวัติไม่สำเร็จ — ลองใหม่อีกครั้ง';
  } finally {
    forgetBtn.disabled = false;
  }
});

let firstRender = true;

function metaBits(job, file) {
  const bits = [job.format.toUpperCase()];
  if (job.format === 'mp4') bits.push(`${job.quality}p`);
  if (job.playlist) bits.push('เพลย์ลิสต์');
  if (job.start != null || job.end != null) {
    bits.push(`✂ ${fmtClock(job.start ?? 0)}–${job.end != null ? fmtClock(job.end) : 'จบ'}`);
  }
  if (job.duration) bits.push(fmtDuration(job.duration));
  if (job.fileSize) bits.push(fmtSize(job.fileSize));
  if (file === 'available') {
    const mins = Math.max(1, Math.ceil((new Date(job.expiresAt) - Date.now()) / 60000));
    bits.push(`ลบในอีก ${mins} นาที`);
    if (job.keep) bits.push('เก็บจนหมดเวลา');
  }
  if (file === 'delivered') bits.push('ดาวน์โหลดแล้ว · ไฟล์ถูกลบ');
  if (file === 'expired') bits.push('หมดอายุ · ไฟล์ถูกลบ');
  return bits;
}

function row(job, queuePos) {
  const file = fileState(job);
  const li = document.createElement('li');
  li.className = 'job';
  li.dataset.id = job.id;

  if (job.thumbnail) {
    li.classList.add('has-thumb');
    const thumb = document.createElement('img');
    thumb.className = 'thumb';
    thumb.src = job.thumbnail;
    thumb.alt = '';
    thumb.loading = 'lazy';
    thumb.referrerPolicy = 'no-referrer';
    li.append(thumb);
  }

  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = job.title ?? job.url;

  const meta = document.createElement('div');
  meta.className = 'meta';
  for (const bit of metaBits(job, file)) {
    const span = document.createElement('span');
    span.textContent = bit;
    meta.append(span);
  }
  if (job.status === 'error' && job.error) {
    const err = document.createElement('span');
    err.className = 'err';
    err.textContent = job.error.slice(0, 140);
    meta.append(err);
  }

  const actions = document.createElement('div');
  actions.className = 'actions';

  const LABEL = {
    queued: 'รอคิว',
    error: 'ผิดพลาด',
    available: 'พร้อมโหลด',
    delivered: 'โหลดแล้ว',
    expired: 'หมดอายุ',
  };
  const pill = document.createElement('span');
  pill.className = `pill ${job.status}`;
  pill.dataset.file = file;
  pill.textContent =
    job.status === 'processing'
      ? `${job.progress}%`
      : job.status === 'done'
        ? LABEL[file]
        : job.status === 'queued'
          ? `รอคิว #${job.queuePosition ?? queuePos ?? 1}`
          : (LABEL[job.status] ?? job.status);
  actions.append(pill);

  if (file === 'available') {
    const a = document.createElement('a');
    a.className = 'dl';
    a.href = `/api/jobs/${job.id}/file`;
    a.textContent = 'ดาวน์โหลด';
    actions.append(a);
  } else if (job.status === 'done' || job.status === 'error') {
    const again = document.createElement('button');
    again.className = 'again';
    again.type = 'button';
    again.dataset.id = job.id;
    again.textContent = job.status === 'error' ? 'ลองใหม่' : 'แปลงใหม่';
    again.title = job.status === 'error' ? 'ส่งงานเดิมอีกครั้ง' : 'แปลงไฟล์เดิมอีกครั้ง';
    actions.append(again);
  }

  const del = document.createElement('button');
  del.className = 'del';
  del.type = 'button';
  del.dataset.id = job.id;
  del.title = job.status === 'processing' || job.status === 'queued' ? 'ยกเลิกงานนี้' : 'ลบงานนี้ออกจากรายการ';
  del.textContent = '✕';
  actions.append(del);

  li.append(title, meta, actions);

  if (job.status === 'processing') {
    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.style.width = `${job.progress}%`;
    li.append(bar);
  }
  return li;
}

function render(jobs) {
  count.textContent = String(jobs.length);
  empty.hidden = jobs.length > 0;
  state.clear();

  // Oldest queued job is #1.
  const queuePos = new Map();
  let pos = 0;
  for (const job of [...jobs].reverse()) {
    if (job.status === 'queued') queuePos.set(job.id, ++pos);
  }

  for (const job of jobs) {
    state.set(job.id, job);
    const existing = list.querySelector(`[data-id="${job.id}"]`);
    const next = row(job, queuePos.get(job.id));
    if (existing) existing.replaceWith(next);
    else list.append(next);
  }

  const seen = new Set(jobs.map((j) => j.id));
  for (const li of [...list.children]) {
    if (!seen.has(li.dataset.id)) li.remove();
  }

  // Keep the DOM in the server's order (newest first).
  for (const job of jobs) {
    const li = list.querySelector(`[data-id="${job.id}"]`);
    if (li && li !== list.lastElementChild) list.append(li);
  }

  if (firstRender) {
    firstRender = false;
    list.querySelectorAll('.bar').forEach((b) => (b.style.transition = 'none'));
  }
}

/* ---- ดาวน์โหลดอัตโนมัติเมื่อแปลงเสร็จ ---------------------------------- */
const AUTO_KEY = 't2m:auto-downloaded';
const autoDownloaded = new Set(
  (() => {
    try {
      const saved = JSON.parse(localStorage.getItem(AUTO_KEY) ?? '[]');
      return Array.isArray(saved) ? saved : [];
    } catch {
      return [];
    }
  })(),
);
const AUTO_PREF_KEY = 't2m:auto-download';
if (autoDlInput) {
  try {
    autoDlInput.checked = localStorage.getItem(AUTO_PREF_KEY) !== '0';
  } catch {
    /* use default (on) */
  }
  autoDlInput.addEventListener('change', () => {
    try {
      localStorage.setItem(AUTO_PREF_KEY, autoDlInput.checked ? '1' : '0');
    } catch {
      /* keep the choice for this page only */
    }
  });
}
const autoDlOn = () => !autoDlInput || autoDlInput.checked;

function rememberAuto(id) {
  autoDownloaded.add(id);
  while (autoDownloaded.size > 200) {
    autoDownloaded.delete(autoDownloaded.values().next().value);
  }
  try {
    localStorage.setItem(AUTO_KEY, JSON.stringify([...autoDownloaded]));
  } catch {
    /* private mode — still works on this page */
  }
}

function startDownload(job) {
  if (sessionExpired) return;
  const a = document.createElement('a');
  a.href = `/api/jobs/${job.id}/file`;
  a.download = '';
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  setTimeout(() => a.remove(), 2000);
}

function autoDownloadFinished(jobs) {
  if (!autoDlOn()) return;
  for (const job of jobs) {
    if (fileState(job) !== 'available') continue;
    if (autoDownloaded.has(job.id)) continue;
    rememberAuto(job.id);
    startDownload(job);
  }
}

function applyJobs(jobs) {
  render(jobs);
  autoDownloadFinished(jobs);
}

async function refresh() {
  try {
    const res = await apiFetch('/api/jobs');
    if (!res.ok) return;
    applyJobs(await res.json());
  } catch {
    /* server restarting or session expired — banner/tick handles it */
  }
}

/* ---- live updates (SSE) with a slow fallback tick ---- */
let sseOpen = false;
function connectEvents() {
  if (!('EventSource' in window)) return;
  const es = new EventSource('/api/events');
  eventSource = es;
  es.addEventListener('jobs', (e) => {
    sseOpen = true;
    try {
      applyJobs(JSON.parse(e.data));
    } catch {
      /* ignore malformed frame */
    }
  });
  es.onopen = () => {
    sseOpen = true;
  };
  es.onerror = () => {
    sseOpen = false; // EventSource reconnects by itself
    // The session may have expired (or the server restarted): probe once so an
    // Access login redirect shows the banner quickly instead of after 10s.
    if (!sessionExpired) setTimeout(refresh, 1500);
  };
  setInterval(() => {
    if (!sseOpen) refresh();
  }, 10_000);
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

loadConfig();
refresh();
connectEvents();
setInterval(refresh, 30_000); // slow tick: keeps the "ลบในอีก N นาที" countdown fresh
