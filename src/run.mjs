import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { MAX_SOURCE_BYTES, compress } from './compress.mjs';
import { FRESH_WALKS, QueueDeletes, work } from './sources.mjs';
import { workerApi } from './worker_api.mjs';

// One scheduled run: copy the covers Titld's bucket lacks, most wanted first
// (src/sources.mjs), compressed (src/compress.mjs), until the time budget
// or the byte cap. Hardcover images 6 at a time; Metron images one at a
// time, half a second apart; Open Library images one at a time, a second
// apart (its covers are served from archive.org, which asks for gentle use). A cover that cannot be fetched or decoded is
// counted and passed over; only a bucket or worker error stops the run.
// A queued cover that fails for another reason than a refusal keeps its
// queue row, so the next run tries it again, up to [MAX_FAILURES] runs
// ([state.failures] counts them); then its row is dropped.

const STATE_KEY = '_state/cursors.json';
// A cover the provider refuses (403: the file is gone or private there) is
// not asked for again for 30 days; [state.dead] maps its key to the day.
export const DEAD_MS = 30 * 24 * 3600 * 1000;
/** Runs a queued cover may fail in (other than a 403) before its row is dropped. */
export const MAX_FAILURES = 5;

/**
 * @returns {Promise<{ uploaded: { f: number, t: number }, bytes: { f: number, t: number }, kept: number, skipped: number, dead: number, failed: number, totalBytes: number, stopped: 'done' | 'time' | 'cap' }>}
 */
export async function runOnce({ api, r2, fetchImage, now = Date.now(), budgetMs, capBytes, fullPass = false, metronGapMs = 500, openLibraryGapMs = 1000, hardcoverAtOnce = 6 }) {
  const started = Date.now();
  const listed = await r2.list();
  const present = new Set(listed.map((object) => object.key));
  let total = listed.reduce((sum, object) => sum + object.size, 0);
  const saved = await r2.get(STATE_KEY);
  const state = saved ? JSON.parse(Buffer.from(saved).toString('utf8')) : {};
  // Refusals older than 30 days are tried again.
  // A manual full pass walks everything again from the start (after a fix
  // that lets earlier failures through); what is already there is skipped.
  if (fullPass) Object.assign(state, FRESH_WALKS());
  state.failures ??= {};
  state.dead = Object.fromEntries(Object.entries(state.dead ?? {}).filter(([, at]) => now - at < DEAD_MS));
  const deletes = new QueueDeletes(api);
  const report = { uploaded: { f: 0, t: 0 }, bytes: { f: 0, t: 0 }, kept: 0, skipped: 0, dead: 0, failed: 0, totalBytes: total, stopped: 'done' };

  const pools = {
    hardcover: { open: 0, max: hardcoverAtOnce, gap: 0, last: -Infinity },
    metron: { open: 0, max: 1, gap: metronGapMs, last: -Infinity },
    openlibrary: { open: 0, max: 1, gap: openLibraryGapMs, last: -Infinity },
  };
  const running = new Set();
  let fatal = null;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  // Room for any next item: a free slot in every pool, each past its gap.
  const busy = (pool) => pool.open >= pool.max || Date.now() - pool.last < pool.gap;
  const room = async () => {
    while (!fatal && Object.values(pools).some(busy)) await tick();
  };

  /** Copies [entry]; false when it failed and its queue row should stay for the next run. */
  const copy = async (entry) => {
    const size = entry.key.split('/')[1];
    let body;
    let type;
    try {
      const source = await fetchImage(entry.url);
      ({ body, type, kept: entry.kept } = await compress(source, size));
    } catch (error) {
      report.failed++;
      console.error(JSON.stringify({ event: 'cover_failed', key: entry.key, error: String(error?.message ?? error) }));
      if (error?.status === 403) {
        state.dead[entry.key] = now;
        delete state.failures[entry.key];
        return true;
      }
      if (!entry.done) return true;
      const failures = (state.failures[entry.key] ?? 0) + 1;
      if (failures >= MAX_FAILURES) {
        delete state.failures[entry.key];
        return true;
      }
      state.failures[entry.key] = failures;
      return false;
    }
    delete state.failures[entry.key];
    await r2.put(entry.key, body, type);
    present.add(entry.key);
    total += body.length;
    report.uploaded[size]++;
    report.bytes[size] += body.length;
    if (entry.kept) report.kept++;
    return true;
  };

  const items = work(api, state, now, deletes)[Symbol.asyncIterator]();
  try {
    while (!fatal) {
      await room();
      if (fatal) break;
      if (Date.now() - started >= budgetMs) { report.stopped = 'time'; break; }
      if (total >= capBytes) { report.stopped = 'cap'; break; }
      const { value: entry, done } = await items.next();
      if (done) break;
      if (present.has(entry.key)) {
        report.skipped++;
        await entry.done?.();
        continue;
      }
      if (state.dead[entry.key]) {
        report.dead++;
        await entry.done?.();
        continue;
      }
      const pool = pools[entry.host];
      pool.open++;
      pool.last = Date.now();
      const task = copy(entry)
        .then((finished) => (finished ? entry.done?.() : undefined))
        .catch((error) => { fatal ??= error; })
        .finally(() => { pool.open--; running.delete(task); });
      running.add(task);
    }
  } catch (error) {
    fatal ??= error;
  }
  await Promise.all(running);
  report.totalBytes = total;
  // Whatever happened, keep the place reached and the rows handled.
  await deletes.flush().catch((error) => { fatal ??= error; });
  await r2.put(STATE_KEY, Buffer.from(JSON.stringify(state)), 'application/json').catch((error) => { fatal ??= error; });
  if (fatal) throw fatal;
  return report;
}

// --- Production clients ---------------------------------------------------

/** The covers bucket through R2's S3 API. */
export async function s3Bucket({ accountId, accessKeyId, secretAccessKey, bucket }) {
  const { S3Client, ListObjectsV2Command, PutObjectCommand, GetObjectCommand } = await import('@aws-sdk/client-s3');
  const s3 = new S3Client({ region: 'auto', endpoint: `https://${accountId}.r2.cloudflarestorage.com`, credentials: { accessKeyId, secretAccessKey } });
  return {
    async list() {
      const all = [];
      let token;
      do {
        const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }));
        for (const object of page.Contents ?? []) all.push({ key: object.Key, size: object.Size ?? 0 });
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
      return all;
    },
    async put(key, body, type) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: type, CacheControl: 'public, max-age=31536000, immutable' }));
    },
    async get(key) {
      try {
        const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return Buffer.from(await object.Body.transformToByteArray());
      } catch (error) {
        if (error?.name === 'NoSuchKey') return null;
        throw error;
      }
    },
  };
}

/** One provider image, refused past 30 MB or 20 seconds. A refusal keeps its HTTP status. */
export async function fetchImage(url) {
  const response = await fetch(url, { headers: { 'User-Agent': 'TitldCovers/1.0 (+https://github.com/MalkoKai/titld-covers)' }, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  if (Number(response.headers.get('content-length')) > MAX_SOURCE_BYTES) throw new Error('over 30 MB');
  return Buffer.from(await response.arrayBuffer());
}

const kb = (bytes, count) => (count ? `${(bytes / count / 1024).toFixed(1)} KB` : '-');

async function main() {
  const env = process.env;
  const need = (name) => env[name] || (() => { throw new Error(`${name} is not set`); })();
  const accountId = need('CF_ACCOUNT_ID');
  const report = await runOnce({
    api: workerApi({ base: env.TITLD_API || 'https://titld-api.malkokaidev.workers.dev', key: need('COVERS_JOB_KEY') }),
    r2: await s3Bucket({ accountId, accessKeyId: need('R2_ACCESS_KEY_ID'), secretAccessKey: need('R2_SECRET_ACCESS_KEY'), bucket: env.COVERS_BUCKET || 'titld-covers' }),
    fetchImage,
    budgetMs: Number(env.BUDGET_MINUTES || 50) * 60_000,
    capBytes: 9.5 * 1024 ** 3,
    fullPass: env.FULL_PASS === 'true',
  });
  console.log(JSON.stringify({ event: 'covers_run', ...report }));
  if (env.GITHUB_STEP_SUMMARY) {
    await appendFile(env.GITHUB_STEP_SUMMARY, [
      '## Covers run',
      '',
      '| | Uploaded | Average |',
      '|---|---|---|',
      `| Title covers (720 px) | ${report.uploaded.f} | ${kb(report.bytes.f, report.uploaded.f)} |`,
      `| Thumbnails (300 px) | ${report.uploaded.t} | ${kb(report.bytes.t, report.uploaded.t)} |`,
      '',
      `Kept as they were: ${report.kept} · already there: ${report.skipped} · refused lately: ${report.dead} · failed: ${report.failed} · stopped: ${report.stopped}`,
      `Bucket: ${(report.totalBytes / 1024 ** 3).toFixed(2)} GB of the 9.5 GB cap`,
      '',
    ].join('\n'));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
