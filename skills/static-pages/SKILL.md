---
name: static-pages
description: Publish an HTML file, static site or front-end build to an unlisted URL, and update, list or delete published pages. Also sets up the pages-worker host and the deploy-page client when they are missing.
---

# Static pages

`deploy-page` (in this folder) uploads a page to a [pages-worker](https://github.com/Hari31416/pages-worker) host and prints its URL. It reads `PAGES_URL` and `PAGES_DEPLOY_TOKEN` from the environment or `~/.config/pages/env`.

## 0. Check the host

Run `deploy-page --list`. Exit 0 means the host is ready: go to step 1.

Anything else means setup is missing: `command not found`, `PAGES_URL is not set`, `PAGES_DEPLOY_TOKEN is not set`, or a connection error. Read [references/setup.md](references/setup.md), finish it, then come back here. `HTTP 401` is the exception: the host exists and the token is wrong, so ask the user for a valid deploy token.

## 1. Read before publishing

Pages are unlisted, not private: anyone with the URL can read them, and the random slug is the only barrier. Publish only what the user would be fine posting publicly. Read the files for tokens, keys, credentials and personal data first, and stop to ask if you find any.

All pages share one origin, so a page keeps sensitive state out of `localStorage`.

## 2. Publish

```sh
deploy-page --tags project:nccf,evaluation page.html   # one file, published as index.html under a new random slug
deploy-page --tags project:nccf,evaluation ./site      # a directory with index.html at its root
```

Tag every new page so it can be found later: `project:<name>` when it belongs to a project, plus one to three topic tags such as `architecture` or `travel`. Run `deploy-page --list` first and reuse tags from its last column where they fit. A page takes up to 12 tags of letters, digits, `.`, `_`, `-` and `:`.

A directory with a `package.json` is installed and built first (`vite build --base=./` for Vite, the `build` script otherwise), and its `dist/`, `build/` or `out/` is published. `--no-build` publishes the directory as is.

Each page lives under `/<slug>/`, not the domain root. Asset URLs and links stay relative, and client-side routes live in the URL fragment. A warning about root-absolute asset URLs means the build's base needs to be `./`. Hosting is static only; dotfiles and `node_modules` are skipped; each file is capped at 25 MiB.

Done when `curl -sI <url> | head -1` shows 200. Give the user the URL, which is the last line of stdout.

## 3. Update, delete, list

```sh
deploy-page --slug <slug> ./site   # replace an existing page; its URL stays the same
deploy-page --slug <slug> --tags a,b   # replace the page's tags, nothing else; --tags '' clears them
deploy-page --rm <slug>            # delete; the URL then returns 404
deploy-page --list                 # slug, last update, title, tags; newest first
deploy-page --list --tags a,b      # only pages with all of these tags
```

Update when the user refers to a page published earlier or names its slug, so a link they already shared keeps working. New work gets a new page. An update leaves old hashed asset files behind, which is harmless; `--rm` then `--slug` gives a clean slate. An update without `--tags` keeps the page's tags; `--rm` drops them.

The user can also edit tags and delete pages in the page list at the admin hostname, so a slug missing from `--list` may have been deleted there. Ask before publishing it again.

`--list` shows each page's `<title>`, so give every page a descriptive one. Use it to find an older page when the user remembers the topic but not the slug.

## Failures

| Message | Cause and fix |
| --- | --- |
| `HTTP 401` | Token wrong or revoked. Ask the user for a valid one. |
| `HTTP 400` with `invalid tags` | Fix the tags to match the rule in the message. |
| `HTTP 409` | Slug exists. Pass `--slug` to update it. |
| `HTTP 413` | A file is over 25 MiB. Compress or drop it. |
| `build failed` | Run the build by hand in the project, fix it, publish again. |
