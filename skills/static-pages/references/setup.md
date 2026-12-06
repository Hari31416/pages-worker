# Setting up the host and client

Two branches. Ask the user which applies if you can't tell:

- **A host already runs** (the user has its URL and a deploy token): do [Install the client](#install-the-client) only.
- **No host yet**: do [Deploy the Worker](#deploy-the-worker), then [Install the client](#install-the-client).

Some steps need the user: signing in to Cloudflare, choosing hostnames, enabling R2 billing. Stop at each one, say what to do and why, and wait. Generate and store secrets yourself; keep their values out of the chat and your command output.

## Deploy the Worker

Needs Node.js and pnpm. Work in a checkout of https://github.com/Hari31416/pages-worker: if this skill sits inside one (`../../wrangler.jsonc` exists), use it; otherwise clone it. Run every command below from the checkout root.

1. **Install and sign in.** `pnpm install`, then `pnpm exec wrangler whoami`. If it reports no login, the user runs `pnpm exec wrangler login` (it opens a browser). On a machine without a browser, the user exports `CLOUDFLARE_API_TOKEN` instead, made in the dashboard with the "Edit Cloudflare Workers" template plus R2 edit. Done when `whoami` names an account.

2. **Create the bucket.** `pnpm exec wrangler r2 bucket create pages` (or `wrangler r2 bucket list` already shows `pages`). An error asking to enable R2 means the user turns on R2 in the Cloudflare dashboard, which needs a payment method; the free tier covers personal use. Done when `r2 bucket list` shows the bucket.

3. **Choose hostnames.** Ask the user for a domain already on Cloudflare DNS in this account and two hostnames on it, one for pages and one for the page list (e.g. `pages.example.com`, `pages-admin.example.com`). Neither may already have a DNS record; deploying creates them. Then `cp wrangler.jsonc wrangler.local.jsonc` and replace every `example.com` hostname in the copy: both `routes` patterns, `ADMIN_HOST`, and `PAGES_ORIGIN` (with `https://`). The copy is git-ignored. Done when `grep example.com wrangler.local.jsonc` prints nothing.

4. **Deploy.** `pnpm run deploy`. Done when it lists both custom domains.

5. **Set the secrets.** Write each token straight to a mode-600 file and pipe it into Wrangler, so it never appears on screen:

   ```sh
   mkdir -p ~/.config/pages && chmod 700 ~/.config/pages
   (umask 077; openssl rand -hex 32 > ~/.config/pages/deploy-token; openssl rand -hex 32 > ~/.config/pages/admin-token)
   pnpm exec wrangler secret put DEPLOY_TOKENS -c wrangler.local.jsonc < ~/.config/pages/deploy-token
   pnpm exec wrangler secret put ADMIN_TOKEN -c wrangler.local.jsonc < ~/.config/pages/admin-token
   ```

   `DEPLOY_TOKENS` is comma-separated, one token per agent or machine. Putting it again replaces the whole list, so to add a machine to a live host, set the existing tokens plus the new one. Tell the user that `~/.config/pages/admin-token` signs them in to the page list at the admin hostname.

## Install the client

1. **Put `deploy-page` on PATH.** Link it from this skill folder: `mkdir -p ~/.local/bin && ln -sf "$PWD/deploy-page" ~/.local/bin/deploy-page`, with `$PWD` being this skill's folder. If `command -v deploy-page` still finds nothing, `~/.local/bin` is missing from PATH; tell the user which shell profile line adds it.

2. **Write the config.** `~/.config/pages/env`, mode 600, holds two lines:

   ```sh
   PAGES_URL=https://pages.example.com
   PAGES_DEPLOY_TOKEN=<token>
   ```

   After a fresh deploy, build it from the token file without printing it:

   ```sh
   (umask 077; { echo 'PAGES_URL=https://<pages hostname>'; printf 'PAGES_DEPLOY_TOKEN=%s\n' "$(cat ~/.config/pages/deploy-token)"; } > ~/.config/pages/env)
   ```

   For an existing host, ask the user to write the file with their URL and token, so the token never passes through the chat.

3. **Smoke test.** Publish a throwaway page and remove it:

   ```sh
   printf '<title>setup check</title><p>ok</p>' > /tmp/setup-check.html
   url=$(deploy-page /tmp/setup-check.html) && curl -sI "$url" | head -1
   deploy-page --rm "$(basename "$url")"
   ```

   A brand-new custom domain can fail TLS for a minute or two while Cloudflare issues its certificate; retry before debugging. Done when the `curl` line shows 200 and the delete succeeds.
