/**
 * Token-locked list of published pages, served only on ADMIN_HOST.
 *
 *   GET  /        list (signed in) or sign-in form
 *   POST /login   form field `token`; sets the session cookie
 *   POST /logout  clears it
 *   POST /tags    form fields `slug`, `tags`; replaces a page's tags (signed in)
 *   POST /delete  form field `slug`; deletes the page and all its files (signed in)
 *
 * The list is sent whole and filtered and paged in the browser: one view costs one
 * request and a couple of R2 list calls however much the viewer filters.
 *
 * The session cookie is `<expiry>.<HMAC-SHA256(ADMIN_TOKEN, "session." + expiry)>`,
 * so there is no server-side session state and rotating ADMIN_TOKEN signs everyone out.
 * Fails closed: without a long enough ADMIN_TOKEN every route answers 503.
 */

import { deleteSlug, listPages, parseTags, setTags, SLUG_RE, TAG_RULES, type Env, type PageMeta } from "./pages";

const COOKIE = "__Host-pages-session";
const SESSION_SECONDS = 30 * 24 * 3600;
const MIN_TOKEN_CHARS = 16;

const POST_ROUTES = ["/login", "/logout", "/tags", "/delete"];

const enc = new TextEncoder();

export async function admin(request: Request, env: Env, url: URL, pagesOrigin: string): Promise<Response> {
  const secret = env.ADMIN_TOKEN ?? "";
  if (secret.length < MIN_TOKEN_CHARS) return plain("admin is not configured", 503);

  const { pathname } = url;
  const method = request.method;

  if (pathname === "/" && (method === "GET" || method === "HEAD")) {
    if (!(await hasSession(request, secret))) return html(loginPage(""), 200);
    return html(listPage(await listPages(env), pagesOrigin), 200);
  }

  if (POST_ROUTES.includes(pathname) && method === "POST") {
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

    if (pathname === "/tags") {
      if (!(await hasSession(request, secret))) return plain("signed out; reload the page", 401);
      const form = await request.formData().catch(() => null);
      const slug = form?.get("slug");
      const raw = form?.get("tags");
      if (typeof slug !== "string" || !SLUG_RE.test(slug) || typeof raw !== "string") return plain("bad request", 400);
      const tags = parseTags(raw);
      if (!tags) return plain(TAG_RULES, 400);
      if (!(await setTags(env, slug, tags))) return plain("no such page", 404);
      return Response.json({ tags }, { headers: { "Cache-Control": "no-store" } });
    }

    if (pathname === "/delete") {
      if (!(await hasSession(request, secret))) return plain("signed out; reload the page", 401);
      const slug = (await request.formData().catch(() => null))?.get("slug");
      if (typeof slug !== "string" || !SLUG_RE.test(slug)) return plain("bad request", 400);
      const deleted = await deleteSlug(env, slug);
      console.log(JSON.stringify({ event: "delete", by: "admin", slug, deleted }));
      if (deleted === 0) return plain("no such page", 404);
      return Response.json({ deleted }, { headers: { "Cache-Control": "no-store" } });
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

  if (pathname === "/" || POST_ROUTES.includes(pathname)) {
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
      "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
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
.bar{position:sticky;top:0;z-index:2;padding:1.5rem 0 .75rem;background:color-mix(in srgb,var(--bg) 88%,transparent);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px)}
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
.row{position:relative;display:flex;align-items:center;gap:.85rem;padding:.6rem .75rem;border-radius:.8rem}
.row:hover,.row:focus-within{background:var(--hover)}
[hidden]{display:none!important}
.tile{flex:none;display:grid;place-items:center;width:2.4rem;height:2.4rem;border-radius:.65rem;font-weight:600;background:hsl(var(--h) 60% 50%/.16);color:hsl(var(--h) 60% var(--tile-l))}
.body{flex:1;min-width:0}
.name{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-weight:500;word-break:break-word;color:inherit;text-decoration:none}
.name::after{content:"";position:absolute;inset:0;border-radius:.8rem}
.name:focus-visible{outline:none}
.name:focus-visible::after{outline:2px solid var(--accent);outline-offset:-2px}
.tags{display:flex;flex-wrap:wrap;gap:.1rem .7rem;font-size:.8125rem;color:var(--muted)}
.tags button,.edit{position:relative;z-index:1}
.tags button:hover{color:var(--accent)}
.tags .add,.tags .del{opacity:.75}
.tags .del:hover,.edit .del{color:#dc2626}
.edit button:disabled{opacity:.5;cursor:default}
.edit{display:flex;flex-wrap:wrap;gap:.4rem .8rem;align-items:center;margin-top:.3rem;font-size:.875rem}
.edit input{flex:1 1 12rem;width:auto;padding:.35rem .6rem;border-radius:.5rem;font-size:1rem}
.edit .err{flex-basis:100%;margin:0}
.filters{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem;margin-top:.6rem;font-size:.875rem}
.filters select,.filters input{width:auto;max-width:14rem;font:inherit;color:inherit;background:var(--panel);border:1px solid var(--line);border-radius:.6rem;padding:.4rem .6rem}
.filters button{color:var(--accent)}
#active{display:contents}
#range{display:flex;align-items:center;gap:.5rem}
#pager{display:flex;align-items:center;justify-content:center;gap:1.25rem;margin-top:1.5rem;font-size:.875rem}
#pager button{color:var(--accent);padding:.4rem}
#pager button:disabled{color:var(--muted);opacity:.5;cursor:default}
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
  const data = JSON.stringify(pages.map((p) => ({ s: p.slug, t: p.title, u: p.updated, g: p.tags }))).replace(/</g, "\\u003c");
  return (nonce: string) =>
    shell(
      "Pages",
      `<main data-origin="${esc(origin)}">
<div class="bar">
<div class="top"><h1>Pages<span id="count" class="muted"></span></h1>
<form method="post" action="/logout"><button class="out" type="submit">Sign out</button></form></div>
<div class="search"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="9" cy="9" r="6"/><path d="m14 14 3.5 3.5"/></svg>
<input id="q" type="search" placeholder="Search by title, tag, slug or date. Press / to focus" autocomplete="off" autofocus aria-label="Search pages"></div>
<div class="filters">
<select id="project" aria-label="Project"></select>
<select id="tag" aria-label="Add a tag filter"></select>
<select id="when" aria-label="Updated"><option value="">Any time</option><option value="1">Today</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option><option value="custom">Custom dates</option></select>
<span id="range" hidden><input id="from" type="date" aria-label="Updated from"> to <input id="to" type="date" aria-label="Updated to"></span>
<span id="active"></span>
<button id="clear" type="button" hidden>Clear filters</button>
</div>
</div>
<div id="list"></div>
<nav id="pager" aria-label="Pagination" hidden><button id="prev" type="button">Previous</button><span id="pos" class="muted" aria-live="polite"></span><button id="next" type="button">Next</button></nav>
<datalist id="known"></datalist>
<p id="none" class="muted" hidden></p>
<noscript><p class="muted">This page needs JavaScript.</p></noscript>
<script type="application/json" id="d">${data}</script>
</main>`,
      nonce,
      CLIENT_JS,
    );
}

const CLIENT_JS = `
const PER_PAGE=25,UNTAGGED="-",PROJECT="project:";
const $=id=>document.getElementById(id),D=JSON.parse($("d").textContent),O=document.querySelector("main").dataset.origin;
const q=$("q"),list=$("list"),project=$("project"),tag=$("tag"),when=$("when"),from=$("from"),to=$("to");
const el=(name,cls,text)=>{const e=document.createElement(name);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e};
const button=(text,cls,fn)=>{const b=el("button",cls,text);b.type="button";b.addEventListener("click",fn);return b};

// ---- dates, in the viewer's time zone
const dayOf=d=>new Date(d.getFullYear(),d.getMonth(),d.getDate()).getTime(),today=dayOf(new Date());
const F=o=>new Intl.DateTimeFormat(undefined,o);
const fTime=F({hour:"2-digit",minute:"2-digit"}),fDay=F({day:"numeric",month:"short"}),fWeek=F({weekday:"short",day:"numeric",month:"short"}),fMonth=F({month:"long",year:"numeric"}),fFull=F({dateStyle:"medium",timeStyle:"short"});
function ago(d){return d?Math.max(0,Math.round((today-dayOf(d))/864e5)):-1}
function groupOf(d,n){return !d?"Undated":n<1?"Today":n<2?"Yesterday":n<7?"Previous 7 days":fMonth.format(d)}
const isoDay=d=>d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0");

const items=D.map(p=>{const d=p.u?new Date(p.u):null,n=ago(d);
 return{p,d,n,day:d?isoDay(d):"",group:groupOf(d,n),row:null}});
const hay=i=>(i.p.t+" "+i.p.s+" "+i.p.g.join(" ")+" "+i.day+" "+i.group+" "+(i.d?fDay.format(i.d):"")).toLowerCase();

// ---- state, mirrored in the URL fragment so a reload keeps it (a fragment never reaches the server)
let S;
function load(){const h=new URLSearchParams(location.hash.slice(1));
 S={q:h.get("q")||"",project:h.get("project")||"",tags:h.getAll("tag"),when:h.get("when")||"",from:h.get("from")||"",to:h.get("to")||"",page:Math.max(1,parseInt(h.get("page"),10)||1)};
 q.value=S.q;when.value=S.when;if(when.selectedIndex<0)when.value=S.when="";from.value=S.from;to.value=S.to}
function save(){const h=new URLSearchParams();
 for(const k of["q","project","when"])if(S[k])h.set(k,S[k]);
 for(const t of S.tags)h.append("tag",t);
 if(S.when==="custom")for(const k of["from","to"])if(S[k])h.set(k,S[k]);
 if(S.page>1)h.set("page",S.page);
 history.replaceState(null,"",h.size?"#"+h:location.pathname)}

// ---- filtering
const hasTag=(i,t)=>t===UNTAGGED?!i.p.g.length:i.p.g.includes(t);
function inDates(i){if(!S.when)return true;
 if(S.when!=="custom")return i.n>=0&&i.n<Number(S.when);
 if(!S.from&&!S.to)return true;
 return !!i.day&&(!S.from||i.day>=S.from)&&(!S.to||i.day<=S.to)}
function counts(from,keep){const m=new Map();for(const i of from)for(const t of i.p.g)if(keep(t))m.set(t,(m.get(t)||0)+1);
 return[...m].sort((a,b)=>a[0].localeCompare(b[0]))}
const isProject=t=>t.startsWith(PROJECT),label=t=>t===UNTAGGED?"untagged":isProject(t)?t.slice(PROJECT.length):t;
function options(sel,first,entries,value){sel.replaceChildren(new Option(first,""),...entries.map(([t,c])=>new Option(label(t)+" ("+c+")",t)));sel.value=value;sel.hidden=!entries.length}

function render(){
 const words=S.q.toLowerCase().split(/\\s+/).filter(Boolean);
 const base=items.filter(i=>inDates(i)&&S.tags.every(t=>hasTag(i,t))&&words.every(w=>hay(i).includes(w)));
 const hits=S.project?base.filter(i=>hasTag(i,S.project)):base;
 // Option counts show what choosing each one would leave.
 const projects=counts(base,isProject);if(S.project&&!projects.some(e=>e[0]===S.project))projects.push([S.project,0]);
 options(project,"All projects",projects,S.project);
 const tags=counts(hits,t=>!isProject(t)&&!S.tags.includes(t)),bare=hits.filter(i=>!i.p.g.length).length;
 if(bare&&!S.tags.includes(UNTAGGED))tags.unshift([UNTAGGED,bare]);
 options(tag,S.tags.length?"Add tag":"All tags",tags,"");
 $("active").replaceChildren(...S.tags.map(t=>{const b=button(label(t)+" \\u00d7","",()=>update({tags:S.tags.filter(x=>x!==t)}));b.setAttribute("aria-label","Remove tag filter "+label(t));return b}));
 $("range").hidden=S.when!=="custom";
 const filtered=!!(words.length||S.project||S.tags.length||S.when);
 $("clear").hidden=!(S.project||S.tags.length||S.when);

 const last=Math.max(1,Math.ceil(hits.length/PER_PAGE));S.page=Math.min(S.page,last);
 const start=(S.page-1)*PER_PAGE,shown=hits.slice(start,start+PER_PAGE);
 list.replaceChildren();let group=null,rows;
 for(const i of shown){
  if(i.group!==group){group=i.group;const s=el("section");rows=el("div","rows");s.append(el("h2","",group),rows);list.append(s)}
  rows.append(i.row||(i.row=rowOf(i)))}
 $("count").textContent=filtered?hits.length+" of "+items.length:String(items.length);
 $("none").hidden=hits.length>0;$("none").textContent=items.length?"No pages match.":"No pages yet.";
 $("pager").hidden=last<2;$("prev").disabled=S.page<2;$("next").disabled=S.page>=last;
 $("pos").textContent=(start+1)+" to "+(start+shown.length)+" of "+hits.length;
 save()}
// Any filter change goes back to the first page.
function update(change){Object.assign(S,{page:1},change);render()}
function go(n){S.page=n;render();scrollTo(0,0)}

// ---- rows
function rowOf(i){const p=i.p;let h=0;for(const c of p.s)h=(h*31+c.charCodeAt(0))%360;
 const row=el("div","row");row.style.setProperty("--h",h);
 const tile=el("span","tile",((p.t||"").match(/[\\p{L}\\p{N}]/u)||["#"])[0].toUpperCase());tile.setAttribute("aria-hidden","true");
 const a=el("a","name",p.t||"Untitled");a.href=O+"/"+p.s+"/";a.target="_blank";a.rel="noopener noreferrer";a.title=p.t||p.s;
 const body=el("div","body");body.append(a,el("span","slug",p.s),tagLine(i));
 const t=el("time");if(i.d){t.dateTime=p.u;t.title=fFull.format(i.d);t.textContent=i.n<2?fTime.format(i.d):(i.n<7?fWeek:fDay).format(i.d)}
 row.append(tile,body,t);return row}
function tagLine(i){const line=el("div","tags");
 for(const t of i.p.g)line.append(button(isProject(t)?label(t):"#"+t,"",()=>update(isProject(t)?{project:t}:{tags:[...new Set([...S.tags,t])]})));
 const e=button(i.p.g.length?"Edit tags":"Add tags","add",()=>edit(i,line));e.setAttribute("aria-label",e.textContent+" for "+(i.p.t||i.p.s));
 const x=button("Delete","del",()=>confirmDelete(i,line));x.setAttribute("aria-label","Delete "+(i.p.t||i.p.s));
 line.append(e,x);return line}
function edit(i,line){const f=el("form","edit"),input=el("input"),ok=el("button","","Save"),err=el("p","err");
 input.value=i.p.g.join(", ");input.placeholder="project:name, topic, topic";input.setAttribute("aria-label","Tags, comma-separated");input.setAttribute("list","known");input.autocomplete="off";err.hidden=true;err.setAttribute("role","alert");
 const close=()=>{const n=tagLine(i);f.replaceWith(n);n.querySelector(".add").focus()};
 // A datalist completes the whole field, so each suggestion repeats the tags already typed.
 const all=counts(items,()=>true).map(e=>e[0]);
 const suggest=()=>{const done=input.value.split(",").slice(0,-1).map(t=>t.trim()).filter(Boolean),head=done.length?done.join(", ")+", ":"";
  $("known").replaceChildren(...all.filter(t=>!done.includes(t)).map(t=>new Option("",head+t)))};
 input.addEventListener("input",suggest);
 f.addEventListener("keydown",e=>{if(e.key==="Escape"){e.stopPropagation();close()}});
 f.addEventListener("submit",async e=>{e.preventDefault();ok.disabled=true;err.hidden=true;
  try{const r=await fetch("/tags",{method:"POST",body:new URLSearchParams({slug:i.p.s,tags:input.value})});
   if(!r.ok)throw new Error((await r.text()).trim());
   i.p.g=(await r.json()).tags;close();i.row=null;render()}
  catch(x){err.textContent=x.message||"Could not save.";err.hidden=false;ok.disabled=false}});
 f.append(input,ok,button("Cancel","",close),err);line.replaceWith(f);suggest();input.focus()}
function confirmDelete(i,line){const f=el("form","edit"),ok=el("button","del","Delete"),err=el("p","err");let busy=false;
 err.hidden=true;err.setAttribute("role","alert");
 const close=()=>{if(busy)return;const n=tagLine(i);f.replaceWith(n);n.querySelector(".del").focus()};
 const no=button("Cancel","",close);
 f.addEventListener("keydown",e=>{if(e.key==="Escape"){e.stopPropagation();close()}});
 f.addEventListener("submit",async e=>{e.preventDefault();if(busy)return;busy=ok.disabled=no.disabled=true;err.hidden=true;
  try{const r=await fetch("/delete",{method:"POST",body:new URLSearchParams({slug:i.p.s})});
   // 404 means it was already deleted elsewhere, so the row goes either way.
   if(!r.ok&&r.status!==404)throw new Error((await r.text()).trim());
   const at=links().indexOf(i.row.querySelector("a.name"));
   items.splice(items.indexOf(i),1);render();
   if(at>=0){const v=links();(v[Math.min(at,v.length-1)]||q).focus()}}
  catch(x){err.textContent=x.message||"Could not delete.";err.hidden=false;busy=ok.disabled=no.disabled=false}});
 f.append(el("span","","Delete for good?"),ok,no,err);line.replaceWith(f);no.focus()}

// ---- events
q.addEventListener("input",()=>update({q:q.value}));
project.addEventListener("change",()=>update({project:project.value}));
tag.addEventListener("change",()=>{if(tag.value)update({tags:[...S.tags,tag.value]})});
when.addEventListener("change",()=>{update({when:when.value});if(S.when==="custom")from.focus()});
from.addEventListener("change",()=>update({from:from.value}));
to.addEventListener("change",()=>update({to:to.value}));
$("clear").addEventListener("click",()=>{when.value=from.value=to.value="";update({project:"",tags:[],when:"",from:"",to:""})});
$("prev").addEventListener("click",()=>go(S.page-1));
$("next").addEventListener("click",()=>go(S.page+1));
addEventListener("hashchange",()=>{load();render()});
const links=()=>[...list.querySelectorAll("a.name")];
q.addEventListener("keydown",e=>{if(e.key==="Enter"){const r=links()[0];if(r)window.open(r.href,"_blank","noopener,noreferrer")}});
addEventListener("keydown",e=>{const at=document.activeElement;
 if(at!==q&&at.matches("input,select"))return;
 if(e.key==="/"&&at!==q){e.preventDefault();q.focus();q.select();return}
 if(e.key==="Escape"&&q.value){q.value="";update({q:""});return}
 if(e.key!=="ArrowDown"&&e.key!=="ArrowUp")return;
 const v=links(),i=v.indexOf(at),n=e.key==="ArrowDown"?i+1:i-1;
 e.preventDefault();if(n<0)q.focus();else if(v.length)v[Math.min(n,v.length-1)].focus()});
load();render();
`;
