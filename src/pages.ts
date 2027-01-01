/**
 * Page storage helpers shared by the deploy API and the admin list.
 *
 * Besides `<slug>/...` the bucket holds one empty object per page at `_meta/<slug>`
 * whose customMetadata carries the page title, last-update time and tags, so listing
 * pages is a single R2 list call. `_meta/` can never collide with a slug (slugs
 * cannot start with `_`) and is never served (see SLUG_RE in serve()).
 */

export interface Env {
  BUCKET: R2Bucket;
  /** Comma-separated bearer tokens. One per agent so each can be revoked alone. */
  DEPLOY_TOKENS?: string;
  /** Hostname that serves the page list. Unset disables the list. */
  ADMIN_HOST?: string;
  /** Public origin of the pages; the list links to `<origin>/<slug>/`. */
  PAGES_ORIGIN?: string;
  /** Secret that unlocks the page list (`wrangler secret put ADMIN_TOKEN`). */
  ADMIN_TOKEN?: string;
}

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{5,40}$/;

const META_PREFIX = "_meta/";
const TITLE_SCAN_BYTES = 32 * 1024;
const MAX_TITLE_CHARS = 200;
// Free-plan Workers allow 50 subrequests per invocation and R2 calls count toward it.
// A list view costs a few list calls plus 2 per backfilled page, so keep this modest.
const MAX_BACKFILL_PER_LIST = 15;

// Commas separate tags in metadata, headers and form fields, so no tag may contain one.
const TAG_RE = /^[a-z0-9][a-z0-9:._-]{0,39}$/;
const MAX_TAGS = 12;

export interface PageMeta {
  slug: string;
  title: string;
  /** ISO time of the last upload of index.html, or null if unknown. */
  updated: string | null;
  /** Lowercase labels. `project:<name>` marks the project a page belongs to. */
  tags: string[];
}

/** Parse comma-separated tags: lowercased, spaces to hyphens, deduplicated. Null if any is invalid. */
export function parseTags(raw: string): string[] | null {
  const tags = raw
    .split(",")
    .map((t) => t.trim().toLowerCase().replace(/\s*:\s*/g, ":").replace(/\s+/g, "-"))
    .filter(Boolean);
  const unique = [...new Set(tags)];
  return unique.length <= MAX_TAGS && unique.every((t) => TAG_RE.test(t)) ? unique : null;
}

export const TAG_RULES = `invalid tags: use up to ${MAX_TAGS}, separated by commas, each up to 40 letters, digits or . _ - : and starting with a letter or digit`;

export async function listSlugs(env: Env): Promise<string[]> {
  const slugs: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.BUCKET.list({ delimiter: "/", cursor });
    for (const p of page.delimitedPrefixes) {
      const s = p.replace(/\/$/, "");
      if (SLUG_RE.test(s)) slugs.push(s);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return slugs.sort();
}

export async function deleteSlug(env: Env, slug: string): Promise<number> {
  let deleted = 0;
  let cursor: string | undefined;
  do {
    const page = await env.BUCKET.list({ prefix: `${slug}/`, cursor, limit: 1000 });
    const keys = page.objects.map((o) => o.key);
    if (keys.length > 0) {
      await env.BUCKET.delete(keys);
      deleted += keys.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  await env.BUCKET.delete(META_PREFIX + slug);
  return deleted;
}

/**
 * Read `<slug>/index.html`, store its title and upload time as the page's metadata.
 * A slug whose index.html is missing or unreadable (R2 rejects a range on an empty
 * object) still gets an entry, with no title or date, so listing never retries it.
 * Without `tags`, the page keeps the ones it has.
 */
export async function recordPage(env: Env, slug: string, tags?: string[]): Promise<PageMeta> {
  // If this read throws, the old entry stays as it is rather than losing its tags.
  const keep = tags ?? tagsOf((await env.BUCKET.head(META_PREFIX + slug))?.customMetadata);
  const key = `${slug}/index.html`;
  let title = "";
  let updated: string | null = null;
  try {
    const obj = await env.BUCKET.get(key, { range: { offset: 0, length: TITLE_SCAN_BYTES } });
    if (obj) {
      title = extractTitle(new TextDecoder().decode(await obj.arrayBuffer()));
      updated = obj.uploaded.toISOString();
    }
  } catch {
    updated = (await env.BUCKET.head(key))?.uploaded.toISOString() ?? null;
  }
  const meta = { slug, title, updated, tags: keep };
  await putMeta(env, meta);
  return meta;
}

/** Replace a page's tags, leaving its title and date alone. False if there is no such page. */
export async function setTags(env: Env, slug: string, tags: string[]): Promise<boolean> {
  const m = (await env.BUCKET.head(META_PREFIX + slug))?.customMetadata;
  if (m) {
    await putMeta(env, { slug, title: m.title ?? "", updated: m.updated || null, tags });
    return true;
  }
  const files = await env.BUCKET.list({ prefix: `${slug}/`, limit: 1 });
  if (files.objects.length === 0) return false;
  await recordPage(env, slug, tags);
  return true;
}

async function putMeta(env: Env, m: PageMeta): Promise<void> {
  await env.BUCKET.put(META_PREFIX + m.slug, "", {
    customMetadata: { title: m.title, updated: m.updated ?? "", tags: m.tags.join(",") },
  });
}

function tagsOf(m: Record<string, string> | undefined): string[] {
  return m?.tags ? m.tags.split(",") : [];
}

/** Every page, newest first. Pages with no metadata yet are indexed on the way. */
export async function listPages(env: Env): Promise<PageMeta[]> {
  const slugs = await listSlugs(env);

  const known = new Map<string, PageMeta>();
  let cursor: string | undefined;
  do {
    const page = await env.BUCKET.list({ prefix: META_PREFIX, include: ["customMetadata"], cursor });
    for (const o of page.objects) {
      const slug = o.key.slice(META_PREFIX.length);
      const m = o.customMetadata;
      if (m) known.set(slug, { slug, title: m.title ?? "", updated: m.updated || null, tags: tagsOf(m) });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  const missing = slugs.filter((s) => !known.has(s)).slice(0, MAX_BACKFILL_PER_LIST);
  const filled = await Promise.all(
    missing.map((s) =>
      recordPage(env, s, []).catch((err) => {
        console.error("backfill failed", s, err);
        return null;
      }),
    ),
  );
  for (const m of filled) if (m) known.set(m.slug, m);

  return slugs
    .map((slug) => known.get(slug) ?? { slug, title: "", updated: null, tags: [] })
    .sort((a, b) => compare(b.updated ?? "", a.updated ?? "") || compare(a.slug, b.slug));
}

/** Plain string order. localeCompare costs about 4 ms of CPU on its first call in an isolate, and the free plan allows 10. */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** First `<title>` in the HTML. Linear scan: a regex here backtracks badly on hostile input. */
function extractTitle(html: string): string {
  const lower = html.replace(/[A-Z]+/g, (c) => c.toLowerCase()); // ASCII only, keeps indices aligned
  let open = lower.indexOf("<title");
  while (open !== -1 && !/[\s>]/.test(lower[open + 6] ?? "")) open = lower.indexOf("<title", open + 6);
  if (open === -1) return "";
  const start = lower.indexOf(">", open) + 1;
  const end = start === 0 ? -1 : lower.indexOf("</title", start);
  if (end === -1) return "";
  const text = html
    .slice(start, end)
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(text).slice(0, MAX_TITLE_CHARS).join(""); // by code point, never splits a surrogate pair
}
