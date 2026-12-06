/**
 * Token-locked list of published pages, served only on ADMIN_HOST.
 *
 *   GET  /        list (signed in) or sign-in form
 *   POST /login   form field `token`; sets the session cookie
 *   POST /logout  clears it
 *
 * The session cookie is `<expiry>.<HMAC-SHA256(ADMIN_TOKEN, "session." + expiry)>`,
 * so there is no server-side session state and rotating ADMIN_TOKEN signs everyone out.
 * Fails closed: without a long enough ADMIN_TOKEN every route answers 503.
 */

import { listPages, type Env, type PageMeta } from "./pages";

const COOKIE = "__Host-pages-session";
const SESSION_SECONDS = 30 * 24 * 3600;
const MIN_TOKEN_CHARS = 16;
const DEFAULT_PAGES_ORIGIN = "https://pages.hari31416.in";

const enc = new TextEncoder();

export async function admin(request: Request, env: Env, url: URL): Promise<Response> {
  const secret = env.ADMIN_TOKEN ?? "";
  if (secret.length < MIN_TOKEN_CHARS) return plain("admin is not configured", 503);

  const { pathname } = url;
  const method = request.method;

  if (pathname === "/" && (method === "GET" || method === "HEAD")) {
    if (!(await hasSession(request, secret))) return html(loginPage(""), 200);
    return html(listPage(await listPages(env), env.PAGES_ORIGIN ?? DEFAULT_PAGES_ORIGIN), 200);
  }

  if ((pathname === "/login" || pathname === "/logout") && method === "POST") {
    // Refuse POSTs that did not come from this page. Sec-Fetch-Site is set by the browser
    // and cannot be forged by page scripts; Origin is the fallback for older clients. The
    // global `Referrer-Policy: no-referrer` makes Chrome send `Origin: null`, so Origin
    // alone would lock out the real form.
    const fetchSite = request.headers.get("Sec-Fetch-Site");
    const sameOrigin = fetchSite ? fetchSite === "same-origin" : request.headers.get("Origin") === url.origin;
    if (!sameOrigin) return plain("forbidden", 403);

    if (pathname === "/logout") {
      return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": cookie("", 0) } });
    }
    const form = await request.formData().catch(() => null);
    const presented = form?.get("token");
    if (typeof presented !== "string" || !(await sameSecret(presented, secret))) {
      return html(loginPage("Wrong token."), 401);
    }
    const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
    const value = `${expires}.${await sign(secret, expires)}`;
    return new Response(null, {
      status: 303,
      headers: { Location: "/", "Set-Cookie": cookie(value, SESSION_SECONDS) },
    });
  }

  if (pathname === "/" || pathname === "/login" || pathname === "/logout") {
    return plain("method not allowed", 405);
  }
  return plain("not found", 404);
}

// ------------------------------------------------------------------ session

function cookie(value: string, maxAge: number): string {
  return `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`;
}

async function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

async function sign(secret: string, expires: number): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), enc.encode(`session.${expires}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hasSession(request: Request, secret: string): Promise<boolean> {
  const jar = request.headers.get("Cookie") ?? "";
  const raw = jar.split(";").map((c) => c.trim()).find((c) => c.startsWith(COOKIE + "="));
  const m = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(raw?.slice(COOKIE.length + 1) ?? "");
  if (!m) return false;
  const expires = Number(m[1]);
  if (expires <= Date.now() / 1000) return false;
  const mac = Uint8Array.from(m[2].match(/../g)!, (h) => parseInt(h, 16));
  // subtle.verify compares in constant time.
  return crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), mac, enc.encode(`session.${expires}`));
}

/** Constant-time string comparison: equal-length SHA-256 digests through timingSafeEqual. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return (crypto.subtle as unknown as {
    timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean;
  }).timingSafeEqual(await digest(a), await digest(b));
}

// -------------------------------------------------------------------- views

function plain(body: string, status: number): Response {
  return new Response(body + "\n", {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function html(render: (nonce: string) => string, status: number): Response {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  return new Response(render(nonce), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // Titles come from published pages, so treat them as hostile: escaped below, and no
      // script or style runs without this response's nonce.
      "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const CSS = `
:root{color-scheme:light dark;--bg:#faf9f7;--panel:#fff;--fg:#1c1917;--muted:#78716c;--line:#e7e5e4;--hover:#f1efec;--accent:#2563eb;--tile-l:38%}
@media(prefers-color-scheme:dark){:root{--bg:#141210;--panel:#1c1917;--fg:#f5f5f4;--muted:#a8a29e;--line:#2a2623;--hover:#23201d;--accent:#7aa7ff;--tile-l:72%}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:44rem;margin:0 auto;padding:0 1rem 4rem}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer}
input{width:100%;font:inherit;color:inherit;background:var(--panel);border:1px solid var(--line);border-radius:.75rem;padding:.7rem .9rem}
input::placeholder{color:var(--muted)}
input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 25%,transparent)}
.muted{color:var(--muted)}
.bar{position:sticky;top:0;z-index:1;padding:1.5rem 0 .75rem;background:color-mix(in srgb,var(--bg) 88%,transparent);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px)}
.top{display:flex;align-items:baseline;justify-content:space-between;gap:1rem;margin-bottom:.9rem}
h1{font-size:1.5rem;letter-spacing:-.02em;margin:0}
#count{font-size:.875rem;margin-left:.6rem;font-weight:400;letter-spacing:0}
.out{font-size:.875rem;color:var(--muted)}
.out:hover{color:var(--fg)}
.search{position:relative}
.search svg{position:absolute;left:.9rem;top:50%;translate:0 -50%;width:1.1rem;height:1.1rem;color:var(--muted);pointer-events:none}
.search input{padding-left:2.6rem}
h2{margin:1.5rem .75rem .4rem;font-size:.72rem;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.rows{display:flex;flex-direction:column;gap:.125rem}
.row{display:flex;align-items:center;gap:.85rem;padding:.6rem .75rem;border-radius:.8rem;color:inherit;text-decoration:none}
.row:hover,.row:focus-visible{background:var(--hover)}
.row[hidden],section[hidden]{display:none}
.tile{flex:none;display:grid;place-items:center;width:2.4rem;height:2.4rem;border-radius:.65rem;font-weight:600;background:hsl(var(--h) 60% 50%/.16);color:hsl(var(--h) 60% var(--tile-l))}
.body{flex:1;min-width:0}
.name{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-weight:500;word-break:break-word}
.slug{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:.75rem ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}
time{flex:none;font-size:.8125rem;color:var(--muted);font-variant-numeric:tabular-nums}
#none{margin:3rem 0;text-align:center}
.card{max-width:22rem;margin:22vh auto 0;padding:1.75rem;background:var(--panel);border:1px solid var(--line);border-radius:1rem;box-shadow:0 8px 30px rgb(0 0 0/.06)}
.card h1{margin-bottom:.25rem}
.card p{margin:0 0 1.1rem}
.err{color:#dc2626;margin:.6rem 0 0;font-size:.875rem}
.go{display:block;width:100%;margin-top:.9rem;padding:.7rem;border-radius:.75rem;background:var(--accent);color:#fff;font-weight:500}
@media(prefers-color-scheme:dark){.go{color:#0b1220}}
.go:hover{filter:brightness(1.08)}
.u{position:absolute;left:-9999px}
`;

function shell(title: string, body: string, nonce: string, script = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title><style nonce="${nonce}">${CSS}</style></head>
<body>${body}${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`;
}

function loginPage(error: string) {
  return (nonce: string) =>
    shell(
      "Sign in",
      `<main><form class="card" method="post" action="/login">
<h1>Pages</h1>
<p class="muted">Enter the admin token to continue.</p>
<input class="u" name="username" value="pages" autocomplete="username" tabindex="-1" aria-hidden="true">
<input type="password" name="token" placeholder="Admin token" autocomplete="current-password" required autofocus aria-label="Admin token">
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<button class="go" type="submit">Sign in</button>
</form></main>`,
      nonce,
    );
}

// The list is rendered in the browser from a JSON block, so dates group by the viewer's
// local day and every title goes in through textContent (never parsed as HTML).
function listPage(pages: PageMeta[], origin: string) {
  const data = JSON.stringify(pages.map((p) => ({ s: p.slug, t: p.title, u: p.updated }))).replace(/</g, "\\u003c");
  return (nonce: string) =>
    shell(
      "Pages",
      `<main data-origin="${esc(origin)}">
<div class="bar">
<div class="top"><h1>Pages<span id="count" class="muted"></span></h1>
<form method="post" action="/logout"><button class="out" type="submit">Sign out</button></form></div>
<div class="search"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="9" cy="9" r="6"/><path d="m14 14 3.5 3.5"/></svg>
<input id="q" type="search" placeholder="Search by title, slug or date. Press / to focus" autocomplete="off" autofocus aria-label="Search pages"></div>
</div>
<div id="list"></div>
<p id="none" class="muted" hidden></p>
<noscript><p class="muted">This page needs JavaScript.</p></noscript>
<script type="application/json" id="d">${data}</script>
</main>`,
      nonce,
      CLIENT_JS,
    );
}

const CLIENT_JS = `
const D=JSON.parse(document.getElementById("d").textContent),O=document.querySelector("main").dataset.origin;
const q=document.getElementById("q"),list=document.getElementById("list"),count=document.getElementById("count"),none=document.getElementById("none");
const dayOf=d=>new Date(d.getFullYear(),d.getMonth(),d.getDate()).getTime(),today=dayOf(new Date());
const F=o=>new Intl.DateTimeFormat(undefined,o);
const fTime=F({hour:"2-digit",minute:"2-digit"}),fDay=F({day:"numeric",month:"short"}),fWeek=F({weekday:"short",day:"numeric",month:"short"}),fMonth=F({month:"long",year:"numeric"}),fFull=F({dateStyle:"medium",timeStyle:"short"});
function ago(d){return d?Math.max(0,Math.round((today-dayOf(d))/864e5)):-1}
function groupOf(d,n){return !d?"Undated":n<1?"Today":n<2?"Yesterday":n<7?"Previous 7 days":fMonth.format(d)}
const items=D.map(p=>{const d=p.u?new Date(p.u):null,n=ago(d),g=groupOf(d,n);
 let h=0;for(const c of p.s)h=(h*31+c.charCodeAt(0))%360;
 const a=document.createElement("a");a.className="row";a.href=O+"/"+p.s+"/";a.target="_blank";a.rel="noopener noreferrer";a.title=p.t||p.s;a.style.setProperty("--h",h);
 const tile=document.createElement("span");tile.className="tile";tile.textContent=((p.t||"").match(/[\\p{L}\\p{N}]/u)||["#"])[0].toUpperCase();
 const body=document.createElement("span");body.className="body";
 const name=document.createElement("span");name.className="name";name.textContent=p.t||"Untitled";
 const slug=document.createElement("span");slug.className="slug";slug.textContent=p.s;body.append(name,slug);
 const t=document.createElement("time");if(d){t.dateTime=p.u;t.title=fFull.format(d);t.textContent=n<2?fTime.format(d):(n<7?fWeek:fDay).format(d)}
 a.append(tile,body,t);
 return{a,g,hay:(p.t+" "+p.s+" "+(p.u||"")+" "+g+" "+(d?fDay.format(d):"")).toLowerCase()}});
const sections=[];
for(const it of items){let s=sections[sections.length-1];
 if(!s||s.g!==it.g){const el=document.createElement("section"),h=document.createElement("h2"),rows=document.createElement("div");h.textContent=it.g;rows.className="rows";el.append(h,rows);list.append(el);s={g:it.g,el,rows,items:[]};sections.push(s)}
 s.rows.append(it.a);s.items.push(it)}
const visible=()=>items.filter(i=>!i.a.hidden).map(i=>i.a);
function filter(){const w=q.value.toLowerCase().split(/\\s+/).filter(Boolean);let c=0;
 for(const s of sections){let any=false;for(const i of s.items){const ok=w.every(x=>i.hay.includes(x));i.a.hidden=!ok;if(ok){c++;any=true}}s.el.hidden=!any}
 count.textContent=w.length?c+" of "+items.length:String(items.length);
 none.hidden=c>0;none.textContent=items.length?"No pages match.":"No pages yet."}
q.addEventListener("input",filter);filter();
q.addEventListener("keydown",e=>{if(e.key==="Enter"){const r=visible()[0];if(r)window.open(r.href,"_blank","noopener,noreferrer")}});
addEventListener("keydown",e=>{
 if(e.key==="/"&&document.activeElement!==q){e.preventDefault();q.focus();q.select();return}
 if(e.key==="Escape"&&q.value){q.value="";filter();return}
 if(e.key!=="ArrowDown"&&e.key!=="ArrowUp")return;
 const v=visible(),i=v.indexOf(document.activeElement),n=e.key==="ArrowDown"?i+1:i-1;
 e.preventDefault();if(n<0)q.focus();else if(v[Math.min(n,v.length-1)])v[Math.min(n,v.length-1)].focus()});
`;
