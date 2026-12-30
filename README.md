# pages-worker

Overview page, served by this Worker: https://pages.hari31416.in/26d27dc79d274c0ee296/

## Why

AI coding agents often answer with something to look at rather than read: a one-off HTML explainer, a chart, a small client-side React app built to show an idea. Those files usually end up in a temp folder, hard to open on another device and impossible to send to anyone.

This Worker gives each one a URL. An agent uploads the build output with one command and gets back `https://pages.hari31416.in/<slug>/`, which opens on my phone or can go straight to someone else. Pages are unlisted rather than private: the random slug is the only thing keeping a page from being found, so nothing is indexed or listed publicly. Deleting a page is one command too.

## Set up your own

You need a Cloudflare account with a domain on Cloudflare DNS (the free plan is enough; R2 needs a payment method on file but has a free tier), Node.js and pnpm.

1. **Install and sign in.**

   ```sh
   git clone https://github.com/Hari31416/pages-worker.git && cd pages-worker
   pnpm install
   pnpm exec wrangler login
   ```

2. **Create the R2 bucket.** The config expects it to be called `pages`; change `bucket_name` if you pick another name.

   ```sh
   pnpm exec wrangler r2 bucket create pages
   ```

3. **Pick two hostnames** on your domain, one for pages and one for the page list, e.g. `pages.example.com` and `pages-admin.example.com`. Copy the template and put them in:

   ```sh
   cp wrangler.jsonc wrangler.local.jsonc
   ```

   In `wrangler.local.jsonc`, replace every `example.com` hostname: the two `routes` patterns, `ADMIN_HOST` and `PAGES_ORIGIN`. This copy is git-ignored, so your domains stay out of the repo. You don't need to create DNS records; deploying creates them.

4. **Deploy.**

   ```sh
   pnpm run deploy
   ```

5. **Set the two secrets.** Generate each with `openssl rand -hex 32` and paste it when prompted. Keep them somewhere safe; Cloudflare won't show them again.

   ```sh
   pnpm exec wrangler secret put DEPLOY_TOKENS -c wrangler.local.jsonc  # for uploads; comma-separate several
   pnpm exec wrangler secret put ADMIN_TOKEN -c wrangler.local.jsonc    # unlocks the page list
   ```

   Give each agent or machine its own deploy token, so you can revoke one by removing it from the list.

6. **Publish a test page.**

   ```sh
   export PAGES_URL=https://pages.example.com PAGES_DEPLOY_TOKEN=<a deploy token>
   echo '<title>Hello</title><h1>It works</h1>' > hello.html
   skills/static-pages/deploy-page hello.html
   ```

   It prints the page's URL. The first request to a new custom domain can take a minute while Cloudflare issues the certificate.

## Publish pages

[`deploy-page`](skills/static-pages/deploy-page) needs bash and curl, plus npm, pnpm, yarn or bun when it builds a project. It reads `PAGES_URL` and `PAGES_DEPLOY_TOKEN` from the environment or from `~/.config/pages/env`. Put it on your PATH with `ln -s "$PWD/skills/static-pages/deploy-page" ~/.local/bin/`.

```sh
deploy-page report.html               # one file, served as the page's index.html
deploy-page ./site                    # a folder with index.html
deploy-page ./my-vite-app             # a project: installs, builds with base ./, publishes dist/
deploy-page --slug my-demo ./site     # update a page, or choose the slug
deploy-page --tags project:nccf,evaluation report.html   # publish with tags
deploy-page --slug my-demo --tags a,b # replace the tags only; --tags '' clears them
deploy-page --list                    # slug, updated, title, tags; newest first
deploy-page --list --tags a,b         # only pages with all of these tags
deploy-page --rm my-demo
```

Without `--slug`, the page gets a random 20-character slug. Dotfiles and `node_modules` are skipped. An update overwrites files but doesn't remove ones you deleted locally; remove the page and publish again for a clean copy.

Tags are lowercase labels, up to 12 per page. `project:<name>` marks the project a page belongs to and gets its own filter in the page list; anything else is a topic. An update without `--tags` keeps the page's tags.

## Use it from an AI agent

[`skills/static-pages`](skills/static-pages/SKILL.md) is an agent skill. It publishes, updates and deletes pages, and when no host is configured it walks the agent through deploying the Worker and installing `deploy-page`, stopping for the steps only you can do. Install it by linking the folder into your agent's skills directory, for Claude Code:

```sh
ln -s "$PWD/skills/static-pages" ~/.claude/skills/static-pages
```

## How it works

The Worker serves static pages from an R2 bucket at `PAGES_ORIGIN/<slug>/`.

| Route | Auth | Behaviour |
| --- | --- | --- |
| `GET/HEAD /<slug>/<path>` | none | Serves `<slug>/<path>`; directories serve `index.html`; extensionless misses fall back to `<slug>/index.html` (SPA). |
| `GET /` | none | 404. No listings anywhere. |
| `PUT /_deploy/<slug>/<path>` | Bearer | Upload one file (max 25 MiB). 409 if the slug exists, unless `X-Allow-Overwrite: 1`. `X-Page-Tags: a,b` on `index.html` sets the page's tags. |
| `PATCH /_deploy/<slug>` | Bearer | Replace the page's tags with `X-Page-Tags`; an empty value clears them. |
| `DELETE /_deploy/<slug>` | Bearer | Delete every object under the slug. |
| `GET /_deploy/` | Bearer | List pages, newest first: `slug<TAB>updated<TAB>title<TAB>tags` (`?json` for JSON, `?tags=a,b` for pages with all of them). |

Slugs match `^[a-z0-9][a-z0-9-]{5,40}$`. Every response carries `X-Robots-Tag: noindex, nofollow`. Until `PAGES_ORIGIN` is set, every request gets a 503, and requests to any other hostname get a 404.

## Page list

`ADMIN_HOST` shows every page by title, slug, tags and date, 25 at a time. Search and the project, tag and date filters combine, and stay in the URL fragment across reloads. Tags can be edited in place, and a page can be deleted after a confirmation. It is a separate origin from the pages on purpose: all pages share one origin, and a page's script could otherwise read a list of every slug (the slugs are the only secret).

- Sign in with `ADMIN_TOKEN` (a secret separate from the deploy tokens, which cannot unlock it). The session is a 30-day signed `HttpOnly`, `SameSite=Strict` cookie; rotating `ADMIN_TOKEN` signs everyone out. Without a token of 16+ characters the host answers 503.
- Titles, dates and tags live in `_meta/<slug>` objects (empty body, `customMetadata`), written when `index.html` is uploaded and removed on delete. Pages published before this existed are indexed lazily, up to 15 per list view.
- Free-plan cost: opening the list is one Worker request and usually two R2 list calls (Class A, 1 million free a month). Filtering and paging run in the browser and cost nothing. Saving tags is one request, one R2 read and one write. Deleting a page is one request and one R2 list call per 1,000 files.
- Every response carries a nonce-based CSP, and titles are HTML-escaped.

## Develop

```sh
pnpm run dev        # wrangler dev with wrangler.local.jsonc
pnpm run typecheck
```

Tokens are never stored in this repo.
