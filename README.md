# pages-worker

## Why

AI coding agents often answer with something to look at rather than read: a one-off HTML explainer, a chart, a small client-side React app built to show an idea. Those files usually end up in a temp folder, hard to open on another device and impossible to send to anyone.

This Worker gives each one a URL. An agent uploads the build output with one command and gets back `https://pages.hari31416.in/<slug>/`, which opens on my phone or can go straight to someone else. Pages are unlisted rather than private: the random slug is the only thing keeping a page from being found, so nothing is indexed or listed publicly. Deleting a page is one command too.

## How it works

Cloudflare Worker serving static pages from the R2 bucket `pages` at https://pages.hari31416.in/<slug>/.

| Route | Auth | Behaviour |
| --- | --- | --- |
| `GET/HEAD /<slug>/<path>` | none | Serves `<slug>/<path>`; directories serve `index.html`; extensionless misses fall back to `<slug>/index.html` (SPA). |
| `GET /` | none | 404. No listings anywhere. |
| `PUT /_deploy/<slug>/<path>` | Bearer | Upload one file (max 25 MiB). 409 if the slug exists, unless `X-Allow-Overwrite: 1`. |
| `DELETE /_deploy/<slug>` | Bearer | Delete every object under the slug. |
| `GET /_deploy/` | Bearer | List pages, newest first: `slug<TAB>updated<TAB>title` (`?json` for JSON). |

## Page list

`https://pages-admin.hari31416.in` (`ADMIN_HOST`) shows every page by title, slug and date, with search. It is a separate origin from the pages on purpose: all pages share `pages.hari31416.in`, and a page's script could otherwise read a list of every slug (the slugs are the only secret).

- Sign in with `ADMIN_TOKEN` (a secret separate from the deploy tokens, which cannot unlock it). The session is a 30-day signed `HttpOnly`, `SameSite=Strict` cookie; rotating `ADMIN_TOKEN` signs everyone out. Without a token of 16+ characters the host answers 503.
- Titles and dates live in `_meta/<slug>` objects (empty body, `customMetadata`), written when `index.html` is uploaded and removed on delete. Pages published before this existed are indexed lazily, up to 15 per list view.
- Every response carries a nonce-based CSP, and titles are HTML-escaped.

Slugs match `^[a-z0-9][a-z0-9-]{5,40}$`. Every response carries `X-Robots-Tag: noindex, nofollow`.

## Operate

```sh
pnpm install
pnpm deploy                      # wrangler deploy
wrangler secret put DEPLOY_TOKENS   # comma-separated tokens, one per agent
wrangler secret put ADMIN_TOKEN     # unlocks the page list; openssl rand -hex 32
```

Tokens are never stored in this repo.
