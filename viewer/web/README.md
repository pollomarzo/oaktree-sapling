> [!WARNING]
> this is an LLM-generated project to explore rendering rich diffs between myst-generated website, focused on [oaktree-sapling](https://github.com/Open-Scholar-Nexus/oaktree-sapling) based ones. this code was not reviewed.

# MyST paper diff website

Paste the address of a GitHub pull request on a MyST paper, and the page shows the published paper and the pull request's version side by side, rendered, with the changes marked. It works for papers built with [oaktree-sapling](https://github.com/Open-Scholar-Nexus/oaktree-sapling) or with plain mystmd. It uses the same rendering code (`viewer/src/`) as the `_diff/` page that `oak deploy-preview` adds to each preview, and it is left out of oak's npm package and releases.

## Finding the two versions

The page asks GitHub's API from the browser, without a token:

- The pull request's version is the first of these that serves a MyST `config.json`: the address in oak's preview comment, a deployment of the pull request's head commit, a commit status that links a preview host, or a preview link in the pull request's comments.
- The published version is the repository's homepage, else `https://<owner>.github.io/<repo>/`.

When either site is missing, the page renders both commits from their MyST source in the browser, with mystmd's own packages, and labels the result as approximate. That rendering skips plugins, notebook execution and exports, and the label lists what was skipped. A checkbox on the form renders from source even when both sites exist.

GitHub allows 60 requests an hour from one network without a token, and one comparison uses 3 to 10. A reader who signs in with GitHub gets 5,000 an hour.

## Deploying on Cloudflare Pages

From the repository root, with Node 22 or later:

```sh
npm ci
npm run build:web
cd viewer/web
npx wrangler pages deploy --project-name <your-project>
```

The first deploy creates the project. With Cloudflare's Git integration, use these build settings:

| setting | value |
|---|---|
| Framework preset | None |
| Root directory | `viewer/web` |
| Build command | `cd ../.. && npm ci && npm run build:web` |
| Build output directory | `dist` |
| Environment variable | `NODE_VERSION` = `22` |

## Signing in with GitHub

Sixty requests an hour run out after a few comparisons, so the page offers "Sign in with GitHub", which raises the limit to 5,000 an hour. It uses a GitHub OAuth App that asks for no scopes, so the token reads public data only. GitHub's token endpoint needs the app's client secret and sends no CORS headers, so `functions/api/token.ts` swaps the sign-in code for a token; it checks the request's origin, stores nothing and logs nothing. The page keeps the token in the browser's localStorage and sends it only to `api.github.com`, never through the proxy. Without the two settings below, the page shows "Sign-in not configured" and works without a token.

To set it up:

1. Create an OAuth App in GitHub's Settings, Developer settings, OAuth Apps. Set the homepage to `https://<project>.pages.dev/` and the callback address to `https://<project>.pages.dev/auth/callback`.
2. Set `GITHUB_CLIENT_ID` in `wrangler.toml` to the app's client ID. It is a variable, and the client ID is public.
3. Set the client secret as a secret: `npx wrangler pages secret put GITHUB_CLIENT_SECRET --project-name <project>`.

An OAuth App has one callback address, so sign-in works only on that address: a Cloudflare branch preview (`https://<branch>.<project>.pages.dev`) sends GitHub a callback address that does not match, and GitHub refuses it.

## The proxy

`functions/proxy.ts` is a Cloudflare Pages Function at `/proxy?url=<address>`. The page fetches each site directly, and uses the proxy for a site that sends no CORS headers. The proxy fetches only:

- GET requests over https, from subdomains of `pages.dev`, `github.io`, `netlify.app`, `readthedocs.build` and `readthedocs.io`, and from the hosts in `EXTRA_ALLOWED_HOSTS`;
- the files that a MyST site serves (JSON, HTML, CSS, images and fonts), up to 20 MB and 10 seconds, through at most 3 redirects that pass the same checks;
- DOI citations from doi.org, Crossref and DataCite, for when doi.org refuses the browser.

It sends no cookies or authorization headers. It returns each file with `access-control-allow-origin: *` and a content security policy that stops a proxied page from running scripts, and Cloudflare caches it for 5 minutes.

`EXTRA_ALLOWED_HOSTS` is a comma-separated list in `wrangler.toml`, for a journal that publishes papers on its own domain. `*.example.org` allows the subdomains of `example.org`. Edit the file, because Cloudflare's dashboard cannot change a variable that `wrangler.toml` sets.
