import pg from 'pg';

/**
 * Two drivers behind one tiny interface:
 *  - "pg"     → a real PostgreSQL server (Docker, HomeLab)
 *  - "pglite" → embedded Postgres in WASM, so you can run the app on a laptop
 *               without installing Postgres. Same SQL, same behaviour.
 */
let driver = null;

export async function initDb() {
  if (driver) return driver;
  driver = await createDriver();
  await migrate();
  return driver;
}

async function createDriver() {
  if ((process.env.DB_DRIVER ?? 'pg') === 'pglite') {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite(process.env.PGLITE_DIR ?? './.pglite');
    await db.waitReady;
    return {
      query: (text, params) => db.query(text, params),
      close: () => db.close(),
    };
  }

  const pool = new pg.Pool({
    connectionString:
      process.env.DATABASE_URL ?? 'postgres://tube2media:tube2media@localhost:5432/tube2media',
    max: 5,
  });
  return {
    query: (text, params) => pool.query(text, params),
    close: () => pool.end(),
  };
}

async function migrate() {
  await q(`
    CREATE TABLE IF NOT EXISTS jobs (
      id          uuid PRIMARY KEY,
      url         text        NOT NULL,
      format      text        NOT NULL CHECK (format IN ('mp3', 'mp4')),
      quality     text        NOT NULL DEFAULT '1080',
      status      text        NOT NULL DEFAULT 'queued'
                              CHECK (status IN ('queued', 'processing', 'done', 'error')),
      progress    integer     NOT NULL DEFAULT 0,
      title       text,
      duration    integer,
      thumbnail   text,
      file_size   bigint,
      error       text,
      created_at  timestamptz NOT NULL DEFAULT now(),
      updated_at  timestamptz NOT NULL DEFAULT now()
    );
  `);
  // Files are transient now: the name lives in the row, the path is derived
  // from the job id, and `expires_at` is NULL once the file is gone.
  // `owner` is a SHA-256 of the browser's secret cookie — a job is visible
  // only to the browser that submitted it.
  await q(`
    ALTER TABLE jobs
      ADD COLUMN IF NOT EXISTS file_name      text,
      ADD COLUMN IF NOT EXISTS expires_at     timestamptz,
      ADD COLUMN IF NOT EXISTS delivered_at   timestamptz,
      ADD COLUMN IF NOT EXISTS owner          text,
      ADD COLUMN IF NOT EXISTS start_seconds   integer,
      ADD COLUMN IF NOT EXISTS end_seconds     integer,
      ADD COLUMN IF NOT EXISTS keep           boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS playlist       boolean NOT NULL DEFAULT false;
  `);
  await q(`CREATE INDEX IF NOT EXISTS jobs_queue_idx ON jobs (status, created_at);`);
  await q(`CREATE INDEX IF NOT EXISTS jobs_expiry_idx ON jobs (expires_at) WHERE expires_at IS NOT NULL;`);
  await q(`CREATE INDEX IF NOT EXISTS jobs_owner_idx ON jobs (owner, created_at DESC);`);
}

export function q(text, params) {
  if (!driver) throw new Error('initDb() must be awaited once before querying');
  return driver.query(text, params);
}

export const COLUMNS = `id, url, format, quality, status, progress, title, duration,
  thumbnail, file_size AS "fileSize", error, expires_at AS "expiresAt",
  delivered_at AS "deliveredAt", created_at AS "createdAt",
  start_seconds AS "start", end_seconds AS "end", keep, playlist`;

export async function createJob({
  id,
  url,
  format,
  quality,
  owner,
  start = null,
  end = null,
  keep = false,
  playlist = false,
}) {
  const { rows } = await q(
    `INSERT INTO jobs (id, url, format, quality, owner, start_seconds, end_seconds, keep, playlist)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${COLUMNS}`,
    [id, url, format, quality, owner, start, end, keep, playlist],
  );
  return rows[0];
}

/** Jobs waiting or running right now (used for the queue cap). */
export async function countActiveJobs() {
  const { rows } = await q(
    `SELECT count(*)::int AS n FROM jobs WHERE status IN ('queued', 'processing')`,
  );
  return Number(rows[0]?.n ?? 0);
}

/** Jobs waiting or running right now for one browser (used for the fairness cap). */
export async function countActiveJobsByOwner(owner) {
  const { rows } = await q(
    `SELECT count(*)::int AS n FROM jobs
      WHERE owner = $1 AND status IN ('queued', 'processing')`,
    [owner],
  );
  return Number(rows[0]?.n ?? 0);
}

/** Positions of all queued jobs in submit order (1 = next in the global queue). */
export async function getQueuePositions() {
  const { rows } = await q(
    `SELECT id FROM jobs WHERE status = 'queued' ORDER BY created_at ASC, id ASC`,
  );
  const pos = new Map();
  rows.forEach((row, i) => pos.set(row.id, i + 1));
  return pos;
}

/** Same owner's job with the same source + format + quality already queued/running. */
export async function findActiveDuplicate({
  url,
  format,
  quality,
  owner,
  start = null,
  end = null,
  playlist = false,
}) {
  const { rows } = await q(
    `SELECT ${COLUMNS} FROM jobs
      WHERE url = $1 AND format = $2 AND quality = $3 AND owner = $4
        AND start_seconds IS NOT DISTINCT FROM $5
        AND end_seconds IS NOT DISTINCT FROM $6
        AND playlist = $7
        AND status IN ('queued', 'processing')
      ORDER BY created_at LIMIT 1`,
    [url, format, quality, owner, start, end, playlist],
  );
  return rows[0] ?? null;
}

/** Only the jobs submitted by this browser. */
export async function listJobs(owner, limit = 100) {
  const { rows } = await q(
    `SELECT ${COLUMNS} FROM jobs WHERE owner = $1 ORDER BY created_at DESC LIMIT $2`,
    [owner, limit],
  );
  return rows;
}

/** Scoped lookup: another browser's job id behaves the same as an unknown id. */
export async function getJob(id, owner) {
  const { rows } = await q(
    `SELECT ${COLUMNS}, file_name FROM jobs WHERE id = $1 AND owner = $2`,
    [id, owner],
  );
  return rows[0] ?? null;
}

/** Worker-side lookup; ignores the owner so any worker can finish any job. */
export async function getJobById(id) {
  const { rows } = await q(
    `SELECT ${COLUMNS}, file_name, owner FROM jobs WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/**
 * Atomically take the next queued job. Owners with fewer jobs running right
 * now go first (round-robin between browsers), so one browser's long queue
 * cannot keep the workers away from everybody else.
 */
export async function claimNextJob() {
  const { rows } = await q(`
    UPDATE jobs
       SET status = 'processing', progress = 0, error = NULL, updated_at = now()
     WHERE id = (
             SELECT j.id FROM jobs j
              WHERE j.status = 'queued'
              ORDER BY (
                         SELECT count(*) FROM jobs p
                          WHERE p.status = 'processing'
                            AND p.owner IS NOT DISTINCT FROM j.owner
                       ) ASC,
                       j.created_at ASC
                FOR UPDATE SKIP LOCKED
              LIMIT 1
           )
    RETURNING ${COLUMNS}, owner
  `);
  return rows[0] ?? null;
}

export async function updateJob(id, fields) {
  const allowed = ['status', 'progress', 'title', 'duration', 'thumbnail', 'file_name', 'file_size', 'error'];
  const keys = Object.keys(fields).filter((k) => allowed.includes(k));
  if (keys.length === 0) return;
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  await q(`UPDATE jobs SET ${sets}, updated_at = now() WHERE id = $1`, [
    id,
    ...keys.map((k) => fields[k]),
  ]);
}

/** Job finished: the file is only guaranteed to live for `ttlSeconds`. */
export async function completeJob(id, { title, duration, thumbnail, fileName, fileSize, ttlSeconds }) {
  await q(
    `UPDATE jobs
        SET status = 'done', progress = 100, error = NULL,
            title = $2, duration = $3, thumbnail = $4,
            file_name = $5, file_size = $6,
            expires_at = now() + make_interval(secs => $7),
            updated_at = now()
      WHERE id = $1`,
    [id, title, duration, thumbnail, fileName, fileSize, ttlSeconds],
  );
}

/** The file was handed to the user and deleted. */
export async function markDelivered(id) {
  await q(
    `UPDATE jobs SET delivered_at = now(), expires_at = NULL, updated_at = now() WHERE id = $1`,
    [id],
  );
}

/** The file hit its TTL (or never made it to disk) and was deleted. */
export async function markExpired(id) {
  await q(`UPDATE jobs SET expires_at = NULL, updated_at = now() WHERE id = $1`, [id]);
}

/** Every temp file died with the previous process — mark the rows accordingly. */
export async function clearExpiredFiles() {
  await q(`UPDATE jobs SET expires_at = NULL, updated_at = now() WHERE expires_at IS NOT NULL`);
}

/** Jobs whose temp file is past its TTL and can be swept. */
export async function expiredFileJobs() {
  const { rows } = await q(
    `SELECT id FROM jobs
      WHERE status IN ('done', 'error')
        AND expires_at IS NOT NULL
        AND expires_at < now()`,
  );
  return rows.map((r) => r.id);
}

export async function removeJob(id) {
  await q(`DELETE FROM jobs WHERE id = $1`, [id]);
}

/** Forget this browser: remove every job it owns. */
export async function deleteJobsByOwner(owner) {
  const { rows } = await q(
    `DELETE FROM jobs WHERE owner = $1 RETURNING id, status, file_name`,
    [owner],
  );
  return rows;
}

/** Old finished/error rows (URLs, titles) are removed after N days. */
export async function pruneOldJobs(days) {
  const { rows } = await q(
    `DELETE FROM jobs
      WHERE status IN ('done', 'error')
        AND updated_at < now() - make_interval(days => $1)
      RETURNING id`,
    [days],
  );
  return rows.map((r) => r.id);
}

/** A worker that died mid-job leaves rows stuck in 'processing'. Put them back. */
export async function requeueStaleJobs() {
  const { rows } = await q(
    `UPDATE jobs SET status = 'queued', progress = 0, updated_at = now()
      WHERE status = 'processing' RETURNING id`,
  );
  return rows.length;
}
