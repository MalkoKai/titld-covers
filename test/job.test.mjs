import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { coverKey } from '../src/keys.mjs';
import { CLASSES, MAX_SOURCE_BYTES, compress } from '../src/compress.mjs';
import { decodeBmp } from '../src/bmp.mjs';
import { work } from '../src/sources.mjs';
import { DEAD_MS, MAX_FAILURES, runOnce } from '../src/run.mjs';
import { workerApi } from '../src/worker_api.mjs';

const HC = 'https://assets.hardcover.app';
const MT = 'https://static.metron.cloud';
const OL = 'https://covers.openlibrary.org';

// The worker's private covers routes (backend/worker/src/covers_job.ts),
// answered from SQLite with the same queries.
function memoryApi() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE comic_series (id INTEGER PRIMARY KEY, cover_url TEXT);
    CREATE TABLE comic_issues (series_id INTEGER NOT NULL, id INTEGER NOT NULL, image TEXT, PRIMARY KEY (series_id, id));
    CREATE TABLE title_index (rowid INTEGER PRIMARY KEY, type TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE cover_queue (key TEXT PRIMARY KEY, url TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE cover_wanted (series_id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE read_series (id INTEGER PRIMARY KEY, cover_url TEXT, status TEXT NOT NULL DEFAULT 'live', albums TEXT NOT NULL DEFAULT '[]');`);
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const calls = [];
  return {
    db,
    calls,
    queue: async (after) => all('SELECT key, url FROM cover_queue WHERE key > ? ORDER BY key LIMIT 500', after),
    wanted: async () => all('SELECT w.series_id, s.cover_url FROM cover_wanted w LEFT JOIN comic_series s ON s.id = w.series_id ORDER BY w.at DESC LIMIT 20'),
    seriesIssues: async (series, after) => all('SELECT id, image FROM comic_issues WHERE series_id = ? AND id > ? ORDER BY id LIMIT 500', series, after),
    series: async (after) => all('SELECT id, cover_url FROM comic_series WHERE id > ? AND cover_url IS NOT NULL ORDER BY id LIMIT 500', after),
    readCatalog: async (after) => all("SELECT id, cover_url FROM read_series WHERE id > ? AND status = 'live' AND cover_url IS NOT NULL ORDER BY id LIMIT 500", after),
    readAlbums: async ([series, idx]) => all(`SELECT s.id AS series_id, a.key AS idx, json_extract(a.value, '$.cover') AS cover_url
      FROM read_series s, json_each(s.albums) a
      WHERE s.id >= ? AND (s.id > ? OR a.key > ?) AND s.status = 'live' AND json_type(a.value, '$.cover') = 'text'
      ORDER BY s.id, a.key LIMIT 500`, series, series, idx),
    books: async (after) => all("SELECT rowid AS id, json_extract(json, '$.imageUrl') AS url FROM title_index WHERE rowid > ? AND type = 'book' ORDER BY rowid LIMIT 500", after),
    issues: async ([series, id]) => all('SELECT series_id, id, image FROM comic_issues WHERE (series_id, id) > (?, ?) AND image IS NOT NULL ORDER BY series_id, id LIMIT 500', series, id),
    async done({ queue = [], wanted = [] }) {
      calls.push({ queue, wanted });
      for (const key of queue) db.prepare('DELETE FROM cover_queue WHERE key = ?').run(key);
      for (const id of wanted) db.prepare('DELETE FROM cover_wanted WHERE series_id = ?').run(id);
    },
  };
}

function memoryR2(existing = {}) {
  const objects = new Map(Object.entries(existing).map(([key, size]) => [key, { body: Buffer.alloc(0), size }]));
  return {
    objects,
    async list() { return [...objects].map(([key, o]) => ({ key, size: o.size })); },
    async put(key, body, type) { objects.set(key, { body, type, size: body.length }); },
    async get(key) { return objects.get(key)?.body ?? null; },
  };
}

const jpeg = (width, height, quality = 90, sigma = 6) =>
  sharp({ create: { width, height, channels: 3, background: { r: 120, g: 80, b: 160 }, noise: { type: 'gaussian', mean: 128, sigma } } }).jpeg({ quality }).toBuffer();

const images = (map) => async (url) => {
  const body = map[url];
  if (body instanceof Error) throw body;
  if (!body) throw new Error(`404 ${url}`);
  return body;
};

const options = (api, r2, fetchImage, extra = {}) => ({ api, r2, fetchImage, now: Date.parse('2026-10-28T00:00:00Z'), budgetMs: 60_000, capBytes: 9.5 * 1024 ** 3, metronGapMs: 0, ...extra });

test('job keys match the worker keys', () => {
  assert.equal(coverKey(`${HC}/editions/31544885/72ed6606-0392.jpg`, 'f'), 'hc/f/editions/31544885/72ed6606-0392.webp');
  assert.equal(coverKey(`${HC}/external_data/60657104/60d4dd14?w=300`, 't'), 'hc/t/external_data/60657104/60d4dd14.webp');
  assert.equal(coverKey(`${MT}/media/issue/2018/11/11/6497376-01.jpg`, 'f'), 'mt/f/media/issue/2018/11/11/6497376-01.webp');
  assert.equal(coverKey(`${OL}/b/id/6636466-L.jpg`, 'f'), 'ol/f/b/id/6636466-L.webp');
  assert.equal(coverKey('https://images.igdb.com/igdb/image/upload/t_cover_big/x.jpg', 'f'), null);
});

test('a large cover becomes a 720 px WebP under 120 KB', async () => {
  const { body, type, kept } = await compress(await jpeg(1500, 2254), 'f');
  const meta = await sharp(body).metadata();
  assert.equal(type, 'image/webp');
  assert.equal(kept, false);
  assert.equal(meta.width, 720);
  assert.ok(body.length < CLASSES.f.ceiling, String(body.length));
});

test('thumbnails are 300 px', async () => {
  const { body } = await compress(await jpeg(1500, 2254), 't');
  assert.equal((await sharp(body).metadata()).width, 300);
});

test('a small source is kept as it is', async () => {
  // Busy detail saved as a heavily compressed JPEG: WebP at q50 comes out bigger.
  const source = await jpeg(300, 450, 15, 60);
  const result = await compress(source, 't');
  assert.equal(result.kept, true);
  assert.equal(result.type, 'image/jpeg');
  assert.ok(result.body.equals(source));
});

test('a non-image or broken cover is counted and skipped', async () => {
  const api = memoryApi();
  api.db.exec(`INSERT INTO cover_queue VALUES ('hc/f/a.webp', '${HC}/a.jpg', 1), ('hc/f/b.webp', '${HC}/b.jpg', 2)`);
  const r2 = memoryR2();
  const report = await runOnce(options(api, r2, images({ [`${HC}/a.jpg`]: Buffer.from('<html>no</html>'), [`${HC}/b.jpg`]: await jpeg(400, 600) })));
  assert.equal(report.failed, 1);
  assert.deepEqual([...r2.objects.keys()].filter((k) => !k.startsWith('_state/')), ['hc/f/b.webp']);
  // The failed one keeps its queue row for the next run.
  assert.deepEqual(api.db.prepare('SELECT key FROM cover_queue').all().map((r) => r.key), ['hc/f/a.webp']);
});

test('a queued cover that fails is tried again next run, then dropped after 5 failed runs', async () => {
  const api = memoryApi();
  api.db.exec(`INSERT INTO cover_queue VALUES ('hc/f/flaky.webp', '${HC}/flaky.jpg', 1)`);
  const r2 = memoryR2();
  let fetches = 0;
  const failing = async () => { fetches++; throw new Error('HTTP 502'); };
  const rows = () => api.db.prepare('SELECT COUNT(*) AS n FROM cover_queue').get().n;
  const state = async () => JSON.parse(Buffer.from(await r2.get('_state/cursors.json')).toString('utf8'));
  for (let run = 1; run < MAX_FAILURES; run++) {
    await runOnce(options(api, r2, failing));
    assert.equal(rows(), 1, `run ${run}`);
    assert.equal((await state()).failures['hc/f/flaky.webp'], run);
  }
  await runOnce(options(api, r2, failing));
  assert.equal(fetches, MAX_FAILURES);
  assert.equal(rows(), 0);
  assert.deepEqual((await state()).failures, {});
  // A success clears the count.
  api.db.exec(`INSERT INTO cover_queue VALUES ('hc/f/flaky.webp', '${HC}/flaky.jpg', 2)`);
  await runOnce(options(api, r2, failing));
  await runOnce(options(api, r2, async () => jpeg(400, 600)));
  assert.equal(rows(), 0);
  assert.deepEqual((await state()).failures, {});
  assert.ok(r2.objects.has('hc/f/flaky.webp'));
});

test('sources come in order: queue, opened series, series, Read catalog, its albums, books, issues', async () => {
  const api = memoryApi();
  api.db.exec(`INSERT INTO cover_queue VALUES ('hc/f/q.webp', '${HC}/q.jpg', 1);
    INSERT INTO cover_wanted VALUES (2, 1);
    INSERT INTO comic_series VALUES (1, '${MT}/s1.jpg'), (2, '${MT}/s2.jpg');
    INSERT INTO comic_issues VALUES (1, 11, '${MT}/i11.jpg'), (2, 21, '${MT}/i21.jpg');
    INSERT INTO title_index VALUES (1, 'book', '{"imageUrl":"${HC}/b1.jpg"}'), (2, 'movie', '{"imageUrl":"https://x/m.jpg"}');
    INSERT INTO read_series (id, cover_url, status, albums) VALUES (1, '${OL}/b/id/1-L.jpg', 'live', '[{"id":"1","cover":"${OL}/b/id/1-L.jpg"},{"id":"2"},{"id":"3","cover":"${OL}/b/id/13-L.jpg"}]'),
      (2, NULL, 'live', '[]'), (3, '${OL}/b/id/3-L.jpg', 'hidden', '[{"id":"1","cover":"${OL}/b/id/3-L.jpg"}]');`);
  const keys = [];
  for await (const item of work(api, {}, Date.parse('2026-10-28T00:00:00Z'))) {
    keys.push(item.key);
    await item.done?.();
  }
  assert.deepEqual(keys, ['hc/f/q.webp', 'mt/f/s2.webp', 'mt/t/i21.webp', 'mt/f/s1.webp', 'mt/f/s2.webp', 'ol/f/b/id/1-L.webp', 'ol/f/b/id/1-L.webp', 'ol/f/b/id/13-L.webp', 'hc/f/b1.webp', 'mt/t/i11.webp', 'mt/t/i21.webp']);
  assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM cover_wanted').get().n, 0);
});

test('a present key is not fetched again and its queue row is deleted', async () => {
  const api = memoryApi();
  api.db.exec(`INSERT INTO cover_queue VALUES ('hc/f/a.webp', '${HC}/a.jpg', 1)`);
  const fetched = [];
  const report = await runOnce(options(api, memoryR2({ 'hc/f/a.webp': 10 }), async (url) => { fetched.push(url); throw new Error('no'); }));
  assert.deepEqual(fetched, []);
  assert.equal(report.skipped, 1);
  assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM cover_queue').get().n, 0);
});

test('the run stops at the byte cap and saves its cursors', async () => {
  const api = memoryApi();
  api.db.exec(`INSERT INTO comic_series VALUES (1, '${MT}/s1.jpg'), (2, '${MT}/s2.jpg')`);
  const r2 = memoryR2({ 'old.webp': 1000 });
  const report = await runOnce(options(api, r2, images({ [`${MT}/s1.jpg`]: await jpeg(400, 600), [`${MT}/s2.jpg`]: await jpeg(400, 600) }), { capBytes: 1001 }));
  assert.equal(report.stopped, 'cap');
  assert.equal(report.uploaded.f, 1);
  assert.ok(r2.objects.has('_state/cursors.json'));
});

test('the run stops at its time budget', async () => {
  const api = memoryApi();
  api.db.exec(`INSERT INTO comic_series VALUES (1, '${MT}/s1.jpg'), (2, '${MT}/s2.jpg')`);
  const report = await runOnce(options(api, memoryR2(), images({ [`${MT}/s1.jpg`]: await jpeg(400, 600), [`${MT}/s2.jpg`]: await jpeg(400, 600) }), { budgetMs: 0 }));
  assert.equal(report.stopped, 'time');
  assert.equal(report.uploaded.f + report.uploaded.t, 0);
});

test('Metron images are fetched one at a time, a gap apart', async () => {
  const api = memoryApi();
  api.db.exec(`INSERT INTO comic_series VALUES (1, '${MT}/s1.jpg'), (2, '${MT}/s2.jpg'), (3, '${MT}/s3.jpg')`);
  const body = await jpeg(200, 300);
  const spans = [];
  let open = 0;
  let overlap = false;
  const fetchImage = async () => {
    const start = Date.now();
    if (++open > 1) overlap = true;
    await new Promise((r) => setTimeout(r, 5));
    open--;
    spans.push(start);
    return body;
  };
  await runOnce(options(api, memoryR2(), fetchImage, { metronGapMs: 40 }));
  assert.equal(overlap, false);
  assert.equal(spans.length, 3);
  for (let i = 1; i < spans.length; i++) assert.ok(spans[i] - spans[i - 1] >= 38, String(spans[i] - spans[i - 1]));
});

test('Open Library images are fetched one at a time, a gap apart', async () => {
  const api = memoryApi();
  api.db.exec(`INSERT INTO read_series (id, cover_url, status) VALUES (1, '${OL}/b/id/1-L.jpg', 'live'), (2, '${OL}/b/id/2-L.jpg', 'live'), (3, '${OL}/b/id/3-L.jpg', 'live')`);
  const body = await jpeg(200, 300);
  const spans = [];
  let open = 0;
  let overlap = false;
  const fetchImage = async () => {
    const start = Date.now();
    if (++open > 1) overlap = true;
    await new Promise((r) => setTimeout(r, 5));
    open--;
    spans.push(start);
    return body;
  };
  const report = await runOnce(options(api, memoryR2(), fetchImage, { openLibraryGapMs: 40 }));
  assert.equal(report.uploaded.f, 3);
  assert.equal(overlap, false);
  for (let i = 1; i < spans.length; i++) assert.ok(spans[i] - spans[i - 1] >= 38, String(spans[i] - spans[i - 1]));
});

test('a worker without the Read catalog route gives no walk (null)', async () => {
  const fetchFn = async (url) => (String(url).includes('/read-catalog') ? Response.json({ error: 'Not Found' }, { status: 404 }) : Response.json({ rows: [] }));
  const api = workerApi({ base: 'https://api.test', key: 'k', fetchFn });
  assert.equal(await api.readCatalog(0), null);
  await assert.rejects(workerApi({ base: 'https://api.test', key: 'k', fetchFn: async () => Response.json({ error: 'Not Found' }, { status: 404 }) }).series(0), /404/);
});

test('walks rest 30 days after a full pass', async () => {
  const api = memoryApi();
  api.db.exec(`INSERT INTO comic_series VALUES (1, '${MT}/s1.jpg')`);
  const now = Date.parse('2026-10-28T00:00:00Z');
  const keys = [];
  for await (const item of work(api, { finished: now - 86_400_000, readSeen: true, albumsSeen: true }, now)) keys.push(item.key);
  assert.deepEqual(keys, []);
  for await (const item of work(api, { finished: now - 31 * 86_400_000, readSeen: true, albumsSeen: true }, now)) keys.push(item.key);
  assert.deepEqual(keys, ['mt/f/s1.webp']);
});

test('a pass made without the Read catalog route does not rest', async () => {
  const api = memoryApi();
  api.db.exec(`INSERT INTO read_series (id, cover_url, status) VALUES (20, 'https://covers.openlibrary.org/b/id/15249420-L.jpg', 'live')`);
  const now = Date.parse('2026-12-06T00:00:00Z');
  // The run before the worker had the route: finished an hour ago, no readSeen.
  const state = { finished: now - 3_600_000, series: 0, read: 0, books: 0, issues: [0, 0] };
  const keys = [];
  for await (const item of work(api, state, now)) keys.push(item.key);
  assert.deepEqual(keys, ['ol/f/b/id/15249420-L.webp']);
  assert.equal(state.readSeen, true);
  // A missing route leaves readSeen false, so the next run walks again.
  const missing = { ...api, readCatalog: async () => null };
  const again = {};
  for await (const _ of work(missing, again, now));
  assert.equal(again.readSeen, false);
  const third = [];
  for await (const item of work(api, again, now + 1000)) third.push(item.key);
  assert.deepEqual(third, ['ol/f/b/id/15249420-L.webp']);
});

test('the worker client sends the job key and reads rows', async () => {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url: String(url), auth: init?.headers?.Authorization, method: init?.method ?? 'GET', body: init?.body });
    return Response.json(String(url).endsWith('/done') ? { ok: true } : { rows: [{ key: 'hc/f/a b.webp' }] });
  };
  const api = workerApi({ base: 'https://api.test/', key: 'secret', fetchFn });
  assert.deepEqual(await api.queue('hc/f/a b.webp'), [{ key: 'hc/f/a b.webp' }]);
  await api.issues([3, 7]);
  await api.done({ queue: ['k'], wanted: [2] });
  assert.equal(seen[0].url, 'https://api.test/internal/covers/queue?after=hc%2Ff%2Fa+b.webp');
  assert.equal(seen[1].url, 'https://api.test/internal/covers/issues?after=3%3A7');
  assert.ok(seen.every((call) => call.auth === 'Bearer secret'));
  assert.deepEqual([seen[2].method, JSON.parse(seen[2].body)], ['POST', { queue: ['k'], wanted: [2] }]);
});

test('a refused worker call stops the run', async () => {
  const api = workerApi({ base: 'https://api.test', key: 'wrong', fetchFn: async () => Response.json({ error: 'Unauthorized' }, { status: 401 }) });
  await assert.rejects(api.series(0), /401/);
});

/** A bottom-up uncompressed BMP of [w]x[h] pixels, [bpp] 24 or 32, filled by [px](x, y) => [r, g, b]. */
function bmp(w, h, bpp, px) {
  const row = Math.ceil((bpp * w) / 32) * 4;
  const buf = Buffer.alloc(54 + row * h);
  buf.write('BM', 0, 'latin1');
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(w, 18);
  buf.writeInt32LE(h, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(bpp, 28);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = px(x, y);
      const at = 54 + (h - 1 - y) * row + x * (bpp / 8);
      buf[at] = b; buf[at + 1] = g; buf[at + 2] = r;
    }
  }
  return buf;
}

test('a BMP cover is decoded the right way up and compressed', async () => {
  // Top half red, bottom half blue.
  const source = bmp(800, 1200, 32, (x, y) => (y < 600 ? [255, 0, 0] : [0, 0, 255]));
  const { data, width, height } = decodeBmp(source);
  assert.deepEqual([width, height], [800, 1200]);
  assert.deepEqual([...data.subarray(0, 4)], [255, 0, 0, 255]);
  assert.deepEqual([...data.subarray(data.length - 4)], [0, 0, 255, 255]);
  const { body, type } = await compress(source, 'f');
  assert.equal(type, 'image/webp');
  const meta = await sharp(body).metadata();
  assert.equal(meta.width, 720);
  const { data: top } = await sharp(body).extract({ left: 10, top: 10, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  assert.ok(top[0] > 200 && top[2] < 60, String([...top]));
  const small = await compress(bmp(30, 30, 24, () => [10, 200, 10]), 't');
  assert.equal(small.type, 'image/webp');
  assert.throws(() => decodeBmp(Buffer.concat([source.subarray(0, 30), Buffer.from([1, 0, 0, 0]), source.subarray(34)])), /unsupported BMP/);
});

test('sources up to 30 MB are accepted', async () => {
  assert.equal(MAX_SOURCE_BYTES, 30 * 1024 * 1024);
  await assert.rejects(compress(Buffer.alloc(MAX_SOURCE_BYTES + 1), 'f'), /over 30 MB/);
});

test('a cover the provider refuses (403) is skipped for 30 days', async () => {
  const api = memoryApi();
  api.db.exec(`INSERT INTO cover_queue VALUES ('mt/t/gone.webp', '${MT}/gone.jpg', 1)`);
  const r2 = memoryR2();
  const refused = Object.assign(new Error('HTTP 403'), { status: 403 });
  let fetches = 0;
  const fetchImage = async () => { fetches++; throw refused; };
  const day = Date.parse('2026-12-06T00:00:00Z');
  const first = await runOnce(options(api, r2, fetchImage, { now: day }));
  assert.equal(first.failed, 1);
  // Queued again (someone was shown it): not fetched within 30 days.
  api.db.exec(`INSERT INTO cover_queue VALUES ('mt/t/gone.webp', '${MT}/gone.jpg', 2)`);
  const second = await runOnce(options(api, r2, fetchImage, { now: day + DEAD_MS - 1000 }));
  assert.equal(second.dead, 1);
  assert.equal(fetches, 1);
  assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM cover_queue').get().n, 0);
  // After 30 days it is tried again; other failures are never remembered.
  api.db.exec(`INSERT INTO cover_queue VALUES ('mt/t/gone.webp', '${MT}/gone.jpg', 3), ('hc/f/x.webp', '${HC}/x.jpg', 3)`);
  const third = await runOnce(options(api, r2, async (url) => { fetches++; throw url.includes('x.jpg') ? new Error('HTTP 500') : refused; }, { now: day + DEAD_MS + 1000 }));
  assert.equal(third.failed, 2);
  assert.equal(fetches, 3);
  const state = JSON.parse(Buffer.from(await r2.get('_state/cursors.json')).toString('utf8'));
  assert.deepEqual(Object.keys(state.dead), ['mt/t/gone.webp']);
});

test('a full pass walks every source again from the start', async () => {
  const api = memoryApi();
  api.db.exec(`INSERT INTO comic_series VALUES (1, '${MT}/s1.jpg')`);
  const now = Date.parse('2026-12-06T00:00:00Z');
  const resting = { finished: now - 3_600_000, readSeen: true, albumsSeen: true, series: 1, read: 0, readAlbums: [0, -1], books: 0, issues: [0, 0], dead: {} };
  const r2 = memoryR2();
  await r2.put('_state/cursors.json', Buffer.from(JSON.stringify(resting)));
  const fetched = [];
  const fetchImage = async (url) => { fetched.push(url); return jpeg(400, 600); };
  await runOnce(options(api, r2, fetchImage, { now }));
  assert.deepEqual(fetched, []);
  await runOnce(options(api, r2, fetchImage, { now, fullPass: true }));
  assert.deepEqual(fetched, [`${MT}/s1.jpg`]);
});

test('Read catalog album covers are walked by series and place, resuming where a run stopped', async () => {
  const api = memoryApi();
  api.db.exec(`INSERT INTO read_series (id, cover_url, status, albums) VALUES
    (6, '${OL}/b/id/61-L.jpg', 'live', '[{"id":"1","cover":"${OL}/b/id/61-L.jpg"},{"id":"2","cover":"${OL}/b/id/62-L.jpg"},{"id":"3","cover":"${OL}/b/id/63-L.jpg"}]'),
    (8, NULL, 'live', '[{"id":"HS1","cover":"${OL}/b/id/81-L.jpg"}]');`);
  const now = Date.parse('2026-12-06T00:00:00Z');
  // A run that stopped after album 2 of series 6 (its place is 1).
  const state = { read: 8, readAlbums: [6, 1], series: 0, books: 0, issues: [0, 0] };
  const keys = [];
  for await (const item of work(api, state, now)) keys.push(item.key);
  assert.deepEqual(keys, ['ol/f/b/id/63-L.webp', 'ol/f/b/id/81-L.webp']);
  assert.deepEqual(state.readAlbums, [8, 0]);
  assert.equal(state.albumsSeen, true);
});

test('a worker without the album route gives no album walk, and the pass does not rest', async () => {
  const fetchFn = async (url) => (String(url).includes('/read-albums') ? Response.json({ error: 'Not Found' }, { status: 404 }) : Response.json({ rows: [] }));
  const client = workerApi({ base: 'https://api.test', key: 'k', fetchFn });
  assert.equal(await client.readAlbums([6, 1]), null);
  const asked = [];
  await workerApi({ base: 'https://api.test', key: 'k', fetchFn: async (url) => { asked.push(String(url)); return Response.json({ rows: [] }); } }).readAlbums([6, 1]);
  assert.match(asked[0], /\/internal\/covers\/read-albums\?after=6%3A1$/);
  const api = { ...memoryApi(), readAlbums: async () => null };
  const now = Date.parse('2026-12-06T00:00:00Z');
  const state = {};
  for await (const _ of work(api, state, now));
  assert.equal(state.albumsSeen, false);
  // Not resting: the next run walks again.
  api.db.exec(`INSERT INTO comic_series VALUES (1, '${MT}/s1.jpg')`);
  const keys = [];
  for await (const item of work(api, state, now + 1000)) keys.push(item.key);
  assert.deepEqual(keys, ['mt/f/s1.webp']);
});
