/**
 * Static page host backed by R2.
 *
 *   GET|HEAD /<slug>/<path>     public, serves R2 object `<slug>/<path>`
 *   PUT      /_deploy/<slug>/<path>   upload one file        (Bearer token)
 *   DELETE   /_deploy/<slug>          delete a whole page    (Bearer token)
 *   PATCH    /_deploy/<slug>          replace a page's tags  (Bearer token)
 *   GET      /_deploy/                list pages             (Bearer token)
 *
 * On ADMIN_HOST (a separate origin, so page scripts cannot reach it) the worker
 * serves only the token-locked page list; see admin.ts.
 */

import { admin } from "./admin";
import { deleteSlug, listPages, parseTags, recordPage, setTags, SLUG_RE, TAG_RULES, type Env } from "./pages";

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_KEY_CHARS = 512;
const MIN_TOKEN_CHARS = 16;

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  webmanifest: "application/manifest+json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  pdf: "application/pdf",
  wasm: "application/wasm",
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (err) {
      console.error("unhandled", err);
      return text("internal error", 500);
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  // Fail closed until the deployment names its own pages origin.
  let pages: URL;
  try {
    pages = new URL(env.PAGES_ORIGIN ?? "");
  } catch {
    return withBase(text("PAGES_ORIGIN is not configured", 503));
  }

  if (env.ADMIN_HOST && url.hostname === env.ADMIN_HOST) {
    return withBase(await admin(request, env, url, pages.origin));
  }
  // Serve pages and the deploy API only on the public host, so no other hostname
  // routed to this Worker (such as the admin host, if ADMIN_HOST were dropped) can run page scripts.
  if (url.hostname !== pages.hostname) {
    return withBase(text("not found", 404));
  }
  if (path === "/_deploy" || path.startsWith("/_deploy/")) {
    return withBase(await deploy(request, env, url));
  }
  return withBase(await serve(request, env, url));
}

// ---------------------------------------------------------------- helpers

function withBase(res: Response): Response {
  const out = new Response(res.body, res);
  out.headers.set("X-Robots-Tag", "noindex, nofollow");
  out.headers.set("X-Content-Type-Options", "nosniff");
  out.headers.set("Referrer-Policy", "no-referrer");
  return out;
}

function text(body: string, status: number, headers: HeadersInit = {}): Response {
  return new Response(body + "\n", {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body) + "\n", {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/**
 * Split a URL pathname into decoded, validated segments.
 * Returns null on anything suspicious (traversal, encoded slashes, control chars, empty middle segments).
 * A trailing "" segment is kept: it marks a directory request.
 */
function parseSegments(pathname: string): string[] | null {
  const raw = pathname.split("/").slice(1); // drop leading ""
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    let seg: string;
    try {
      seg = decodeURIComponent(raw[i]);
    } catch {
      return null;
    }
    const last = i === raw.length - 1;
    if (seg === "" && !last) return null;
    if (seg === "." || seg === "..") return null;
    if (seg.includes("/") || seg.includes("\\") || /[\u0000-\u001f\u007f]/.test(seg)) return null;
    if (seg.length > 255) return null;
    out.push(seg);
  }
  return out;
}

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

function contentTypeFor(key: string, fallback?: string | null): string {
  const t = TYPES[extOf(key.slice(key.lastIndexOf("/") + 1))];
  return t ?? fallback ?? "application/octet-stream";
}

// ----------------------------------------------------------------- public

async function serve(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return text("method not allowed", 405, { Allow: "GET, HEAD" });
  }
  if (url.pathname === "/robots.txt") {
    return new Response("User-agent: *\nDisallow: /\n", {
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400" },
    });
  }

  const segs = parseSegments(url.pathname);
  if (!segs || segs.length === 0 || !SLUG_RE.test(segs[0])) return text("not found", 404);
  const slug = segs[0];
  const rest = segs.slice(1);

  // /<slug> -> /<slug>/ so relative asset URLs (base './') resolve inside the slug.
  if (rest.length === 0) {
    return Response.redirect(`${url.origin}/${slug}/${url.search}`, 301);
  }

  const isDir = rest[rest.length - 1] === "";
  const parts = isDir ? rest.slice(0, -1) : rest;
  const base = [slug, ...parts].join("/");
  const hasExt = !isDir && parts.length > 0 && extOf(parts[parts.length - 1]) !== "";

  // Candidates, first hit wins.
  const candidates: { key: string; shell: boolean }[] = [];
  if (parts.length === 0) {
    candidates.push({ key: `${slug}/index.html`, shell: true });
  } else if (hasExt) {
    candidates.push({ key: base, shell: false });
  } else {
    if (!isDir) candidates.push({ key: base, shell: false });
    candidates.push({ key: `${base}/index.html`, shell: true });
    candidates.push({ key: `${slug}/index.html`, shell: true }); // SPA fallback
  }

  const head = request.method === "HEAD";
  for (const c of candidates) {
    const obj = head
      ? await env.BUCKET.head(c.key)
      : await env.BUCKET.get(c.key, { range: request.headers });
    if (!obj) continue;
    return objectResponse(obj, c.key, c.shell, head, request.headers);
  }
  return text("not found", 404);
}

function cacheControlFor(key: string, shell: boolean): string {
  // HTML must revalidate so --slug updates show immediately.
  if (shell || extOf(key) === "html" || extOf(key) === "htm") return "public, max-age=0, must-revalidate";
  // Vite-style hashed bundles: assets/name-<hash>.ext
  if (/\/assets\/.+[-.][A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(key)) return "public, max-age=31536000, immutable";
  return "public, max-age=60";
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === "*") return true;
  const weak = (v: string) => v.trim().replace(/^W\//, "");
  return ifNoneMatch.split(",").some((v) => weak(v) === etag);
}

function objectResponse(
  obj: R2Object | R2ObjectBody,
  key: string,
  shell: boolean,
  head: boolean,
  reqHeaders: Headers,
): Response {
  const headers = new Headers();
  headers.set("Content-Type", contentTypeFor(key, obj.httpMetadata?.contentType));
  headers.set("Cache-Control", cacheControlFor(key, shell));
  headers.set("ETag", obj.httpEtag);
  headers.set("Last-Modified", obj.uploaded.toUTCString());
  headers.set("Accept-Ranges", "bytes");

  if (etagMatches(reqHeaders.get("If-None-Match"), obj.httpEtag)) {
    if ("body" in obj) void obj.body.cancel();
    return new Response(null, { status: 304, headers });
  }
  if (head || !("body" in obj)) {
    headers.set("Content-Length", String(obj.size));
    return new Response(null, { status: 200, headers });
  }
  // R2 reports obj.range even for a full read; only answer 206 when the client asked.
  const r = reqHeaders.has("Range")
    ? (obj.range as { offset?: number; length?: number; suffix?: number } | undefined)
    : undefined;
  if (r) {
    const offset = r.suffix !== undefined ? Math.max(obj.size - r.suffix, 0) : (r.offset ?? 0);
    const length = r.suffix !== undefined ? Math.min(r.suffix, obj.size) : (r.length ?? obj.size - offset);
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set("Content-Length", String(length));
    return new Response(obj.body, { status: 206, headers });
  }
  return new Response(obj.body, { status: 200, headers });
}

// ----------------------------------------------------------------- deploy

async function authenticate(request: Request, env: Env): Promise<number | null> {
  const header = request.headers.get("Authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(header);
  if (!m) return null;
  const enc = new TextEncoder();
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  const presented = await digest(m[1]);
  const tokens = (env.DEPLOY_TOKENS ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length >= MIN_TOKEN_CHARS);

  // Compare against every token, no early exit. Digests are equal length, so
  // timingSafeEqual (a Workers extension to SubtleCrypto) never throws.
  let match: number | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const ok = (crypto.subtle as unknown as {
      timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean;
    }).timingSafeEqual(presented, await digest(tokens[i]));
    if (ok && match === null) match = i;
  }
  return match;
}

async function deploy(request: Request, env: Env, url: URL): Promise<Response> {
  const tokenIdx = await authenticate(request, env);
  if (tokenIdx === null) {
    return text("unauthorized", 401, { "WWW-Authenticate": 'Bearer realm="pages"' });
  }

  const segs = parseSegments(url.pathname);
  if (!segs || segs[0] !== "_deploy") return text("bad path", 400);
  const args = segs.slice(1); // after /_deploy
  const log = (event: string, extra: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ event, token: tokenIdx, ...extra }));

  // GET /_deploy/  -> list pages, newest first
  if (args.length === 0 || (args.length === 1 && args[0] === "")) {
    if (request.method !== "GET") return text("method not allowed", 405, { Allow: "GET" });
    const wanted = parseTags(url.searchParams.get("tags") ?? "");
    if (!wanted) return text(TAG_RULES, 400);
    const pages = (await listPages(env)).filter((p) => wanted.every((t) => p.tags.includes(t)));
    if (url.searchParams.has("json")) return json({ slugs: pages.map((p) => p.slug), pages });
    // slug <TAB> updated <TAB> title <TAB> tags
    return text(pages.map((p) => [p.slug, p.updated ?? "-", p.title, p.tags.join(",")].join("\t")).join("\n"), 200);
  }

  const slug = args[0];
  if (!SLUG_RE.test(slug)) return text("invalid slug: must match ^[a-z0-9][a-z0-9-]{5,40}$", 400);
  const rest = args.slice(1);

  // X-Page-Tags: comma-separated. Absent means "leave the tags alone"; empty clears them.
  const tagHeader = request.headers.get("X-Page-Tags");
  const tags = tagHeader === null ? undefined : parseTags(tagHeader);
  if (tags === null) return text(TAG_RULES, 400);

  // PATCH /_deploy/<slug>
  if (request.method === "PATCH") {
    if (rest.length > 0 && !(rest.length === 1 && rest[0] === "")) {
      return text("PATCH takes a slug only", 400);
    }
    if (!tags) return text("PATCH needs an X-Page-Tags header", 400);
    if (!(await setTags(env, slug, tags))) return text("no such slug", 404);
    log("tags", { slug, tags });
    return json({ ok: true, slug, tags });
  }

  // DELETE /_deploy/<slug>
  if (request.method === "DELETE") {
    if (rest.length > 0 && !(rest.length === 1 && rest[0] === "")) {
      return text("DELETE takes a slug only", 400);
    }
    const deleted = await deleteSlug(env, slug);
    log("delete", { slug, deleted });
    if (deleted === 0) return text("no such slug", 404);
    return json({ ok: true, slug, deleted });
  }

  // PUT /_deploy/<slug>/<path>
  if (request.method === "PUT") {
    if (rest.length === 0 || rest[rest.length - 1] === "") {
      return text("PUT needs /_deploy/<slug>/<file path>", 400);
    }
    const key = [slug, ...rest].join("/");
    if (key.length > MAX_KEY_CHARS) return text("path too long", 400);

    const lenHeader = request.headers.get("Content-Length");
    if (lenHeader === null) return text("Content-Length required", 411);
    const len = Number(lenHeader);
    if (!Number.isFinite(len) || len < 0) return text("bad Content-Length", 400);
    if (len > MAX_FILE_BYTES) return text(`file exceeds ${MAX_FILE_BYTES} bytes`, 413);

    // Without X-Allow-Overwrite, the slug must not exist yet.
    if (request.headers.get("X-Allow-Overwrite") !== "1") {
      const existing = await env.BUCKET.list({ prefix: `${slug}/`, limit: 1 });
      if (existing.objects.length > 0) {
        return text("slug already exists; send 'X-Allow-Overwrite: 1' to update it", 409);
      }
    }

    const ct = contentTypeFor(key, request.headers.get("Content-Type"));
    await env.BUCKET.put(key, request.body, { httpMetadata: { contentType: ct } });
    log("put", { slug, key, bytes: len });
    // Every publish uploads index.html; refresh the page's list entry from it.
    if (rest.length === 1 && rest[0] === "index.html") {
      await recordPage(env, slug, tags).catch((err) => console.error("recordPage failed", slug, err));
    }
    return json({ ok: true, key, bytes: len, contentType: ct }, 201);
  }

  return text("method not allowed", 405, { Allow: "GET, PUT, PATCH, DELETE" });
}
