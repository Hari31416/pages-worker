# pages-worker

Cloudflare Worker serving static pages from the R2 bucket `pages` at https://pages.hari31416.in/<slug>/.

| Route | Auth | Behaviour |
| --- | --- | --- |
| `GET/HEAD /<slug>/<path>` | none | Serves `<slug>/<path>`; directories serve `index.html`; extensionless misses fall back to `<slug>/index.html` (SPA). |
| `GET /` | none | 404. No listings anywhere. |
| `PUT /_deploy/<slug>/<path>` | Bearer | Upload one file (max 25 MiB). 409 if the slug exists, unless `X-Allow-Overwrite: 1`. |
| `DELETE /_deploy/<slug>` | Bearer | Delete every object under the slug. |
| `GET /_deploy/` | Bearer | List slugs (`?json` for JSON). |

Slugs match `^[a-z0-9][a-z0-9-]{5,40}$`. Every response carries `X-Robots-Tag: noindex, nofollow`.

## Operate

```sh
pnpm install
pnpm deploy                      # wrangler deploy
wrangler secret put DEPLOY_TOKENS   # comma-separated tokens, one per agent
```

Tokens are never stored in this repo. The client script and the `static-pages` skill live in [Hari31416/mac-setup](https://github.com/Hari31416/mac-setup/tree/main/static-pages), which also has the setup guide.
