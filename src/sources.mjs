import { coverKey } from './keys.mjs';

// The covers to copy, most wanted first, read through the Titld worker's
// private covers routes (src/worker_api.mjs):
//   1. cover_queue: Hardcover covers people were just shown (the worker
//      queues the ones the bucket lacks);
//   2. cover_wanted: comic series someone opened, their cover and issues;
//   3. every comic series cover;
//   4. every Read catalog series cover (Open Library), then every album
//      cover of those series;
//   5. every book cover in the title index (the seeded catalog);
//   6. every comic issue cover, as a thumbnail.
// Walks 3-6 keep their place in [state] and start again 30 days after a
// full pass. A pass made while the worker lacked the Read catalog routes
// (`readSeen` or `albumsSeen` unset) never counts as full, so walk 4 runs
// as soon as the routes are there. The worker answers a page (up to 500
// rows) at a time.

const REST_MS = 30 * 24 * 3600 * 1000;

/** Every walk's cursor at its start. */
export const FRESH_WALKS = () => ({ finished: 0, series: 0, read: 0, readAlbums: [0, -1], books: 0, issues: [0, 0] });

/** Handled queue rows, cleared 50 at a time: one worker call each. */
export class QueueDeletes {
  constructor(api) {
    this.api = api;
    this.keys = [];
  }

  async add(key) {
    this.keys.push(key);
    if (this.keys.length >= 50) await this.flush();
  }

  async flush() {
    const keys = this.keys.splice(0);
    if (keys.length > 0) await this.api.done({ queue: keys });
  }
}

const host = (url) =>
  url.startsWith('https://static.metron.cloud/') ? 'metron' : url.startsWith('https://covers.openlibrary.org/') ? 'openlibrary' : 'hardcover';

function item(url, size, done) {
  const key = typeof url === 'string' ? coverKey(url, size) : null;
  return key ? { key, url, host: host(url), done } : null;
}

/**
 * Yields { key, url, host, done? } in order. Walk cursors in [state] move
 * as items are taken, so the caller must finish every item it takes before
 * saving [state], then flush [deletes].
 */
export async function* work(api, state, now, deletes = new QueueDeletes(api)) {
  // 1. The queue, in key order; each row is cleared once handled.
  for (let after = ''; ;) {
    const rows = await api.queue(after);
    if (rows.length === 0) break;
    for (const row of rows) {
      const done = () => deletes.add(row.key);
      if (row.key === coverKey(row.url, row.key.split('/')[1])) yield { key: row.key, url: row.url, host: host(row.url), done };
      else await done();
    }
    after = rows.at(-1).key;
  }

  // 2. Opened series, newest first: cover, then issues; the row goes after the last.
  for (const { series_id: id, cover_url: cover } of await api.wanted()) {
    const forget = () => api.done({ wanted: [id] });
    const list = [item(cover, 'f')];
    for (let after = 0; ;) {
      const rows = await api.seriesIssues(id, after);
      if (rows.length === 0) break;
      list.push(...rows.map((row) => item(row.image, 't')));
      after = rows.at(-1).id;
    }
    const found = list.filter(Boolean);
    if (found.length === 0) await forget();
    for (const [i, entry] of found.entries()) yield i === found.length - 1 ? { ...entry, done: forget } : entry;
  }

  // 3-6. The walks, resting 30 days after a full pass.
  if (state.finished && state.readSeen && state.albumsSeen && now - state.finished < REST_MS) return;
  if (state.finished) Object.assign(state, FRESH_WALKS());

  for (state.series ??= 0; ;) {
    const rows = await api.series(state.series);
    if (rows.length === 0) break;
    for (const row of rows) {
      state.series = row.id;
      const entry = item(row.cover_url, 'f');
      if (entry) yield entry;
    }
  }
  let readSeen = true;
  for (state.read ??= 0; ;) {
    const rows = await api.readCatalog(state.read);
    if (rows === null) {
      readSeen = false;
      break;
    }
    if (rows.length === 0) break;
    for (const row of rows) {
      state.read = row.id;
      const entry = item(row.cover_url, 'f');
      if (entry) yield entry;
    }
  }
  // Album covers: the series' first is its cover (walk 4 above); the rest
  // were only copied when a page opened them.
  let albumsSeen = true;
  for (state.readAlbums ??= [0, -1]; ;) {
    const rows = await api.readAlbums(state.readAlbums);
    if (rows === null) {
      albumsSeen = false;
      break;
    }
    if (rows.length === 0) break;
    for (const row of rows) {
      state.readAlbums = [row.series_id, row.idx];
      const entry = item(row.cover_url, 'f');
      if (entry) yield entry;
    }
  }
  for (state.books ??= 0; ;) {
    const rows = await api.books(state.books);
    if (rows.length === 0) break;
    for (const row of rows) {
      state.books = row.id;
      const entry = item(row.url, 'f');
      if (entry) yield entry;
    }
  }
  for (state.issues ??= [0, 0]; ;) {
    const rows = await api.issues(state.issues);
    if (rows.length === 0) break;
    for (const row of rows) {
      state.issues = [row.series_id, row.id];
      const entry = item(row.image, 't');
      if (entry) yield entry;
    }
  }
  state.readSeen = readSeen;
  state.albumsSeen = albumsSeen;
  state.finished = now;
}
