# Titld covers

Copies the book and comic covers Titld shows into its own Cloudflare R2 bucket, compressed, on a schedule. The app never loads covers from Hardcover, Metron or Open Library. Hardcover asks professional projects not to hot-link its images, Metron's servers may only be called by a scheduled job, and Open Library's covers are large JPEGs served from archive.org.

The Titld worker points every Hardcover, Metron or Open Library image at a key in the bucket (`cover:hc/f/…`, `cover:mt/t/…`, `cover:ol/f/…`). It also queues any Hardcover or Open Library cover the bucket lacks. This job reads its work from the worker's private covers routes and fills the bucket:

1. **Queued covers:** Hardcover and Open Library covers people were just shown.
2. **Opened series:** comic series someone opened, their cover and every issue.
3. **Series covers:** every comic series cover.
4. **Read catalog covers:** every live Read catalog series cover, then every album cover of those series (Open Library).
5. **Book covers:** every book cover in the title index.
6. **Issue covers:** every comic issue cover, as a thumbnail.

Walks 3–6 keep their place in `_state/cursors.json` in the bucket and start again 30 days after a full pass. A queued cover that fails (other than a 403 refusal) keeps its queue row and is tried again on the next run, up to 5 runs; then its row is dropped.

## Pace

Hardcover images are fetched 6 at a time. Metron images are fetched one at a time, half a second apart. Open Library images are fetched one at a time, a second apart. Covers fetched by cover ID are not rate-limited by Open Library, but they come from archive.org, which asks for gentle use. A worker without the Read catalog routes answers 404, which counts as an empty walk.

## Compression

| Class | Used for | Width | WebP quality |
|---|---|---|---|
| `f` | a title's own cover | at most 720 px | 50 |
| `t` | issues, editions, people | at most 300 px | 50 |

- Images are never enlarged, and metadata is removed.
- A cover still over 120 KB (`f`) or 30 KB (`t`) is encoded again 10 quality points lower.
- A JPEG or WebP that is already narrow enough and smaller than the WebP version is stored unchanged.
- Uploads stop at 9.5 GB, inside R2's free 10 GB.

Run `npm run sample` to check the averages on 40 real covers. It uploads nothing.

## Secrets

| Secret | What |
|---|---|
| `CF_ACCOUNT_ID` | Cloudflare account ID (for the R2 endpoint) |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | R2 API token with Object Read & Write on `titld-covers` only |
| `COVERS_JOB_KEY` | The key for the worker's private `/internal/covers/` routes; the same value is the worker secret `COVERS_JOB_KEY` |

The job reads its work list through the worker and has no database token. A leaked `COVERS_JOB_KEY` can only read the list of covers to copy and clear the two cover queues. The workflow's actions are pinned to exact commits, and fork pull requests never receive secrets.

## Running

The workflow runs every three hours, for up to 50 minutes each run. To start a run by hand:

```bash
gh workflow run covers.yml
```

Run the tests with `npm test`.
