> [!WARNING]
> this is an LLM-generated project to explore rendering rich diffs between myst-generated website, focused on [oaktree-sapling](https://github.com/Open-Scholar-Nexus/oaktree-sapling) based ones. this code was not reviewed.

# MyST paper diff website

Paste the address of a GitHub pull request on a MyST paper, and the page shows the published paper and the pull request's version side by side, rendered, with the changes marked. It works for papers built with [oaktree-sapling](https://github.com/Open-Scholar-Nexus/oaktree-sapling) or with plain mystmd. It uses the same rendering code (`viewer/src/`) as the `_diff/` page that `oak deploy-preview` adds to each preview, and it is left out of oak's npm package and releases.

## Finding the two versions

The page asks GitHub's API from the browser, without a token:

- The pull request's version is the first of these that serves a MyST `config.json`: the address in oak's preview comment, a deployment of the pull request's head commit, a commit status that links a preview host, or a preview link in the pull request's comments.
- The published version is the repository's homepage, else `https://<owner>.github.io/<repo>/`.

When either site is missing, the page renders both commits from their MyST source in the browser, with mystmd's own packages, and labels the result as approximate. That rendering skips plugins, notebook execution and exports, and the label lists what was skipped. A checkbox on the form renders from source even when both sites exist.

GitHub allows 60 requests an hour from one network without a token, and one comparison uses 3 to 10.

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

## The proxy

`functions/proxy.ts` is a Cloudflare Pages Function at `/proxy?url=<address>`. The page fetches each site directly, and uses the proxy for a site that sends no CORS headers. The proxy fetches only:

- GET requests over https, from subdomains of `pages.dev`, `github.io`, `netlify.app`, `readthedocs.build` and `readthedocs.io`, and from the hosts in `EXTRA_ALLOWED_HOSTS`;
- the files that a MyST site serves (JSON, HTML, CSS, images and fonts), up to 20 MB and 10 seconds, through at most 3 redirects that pass the same checks;
- DOI citations from doi.org, Crossref and DataCite, for when doi.org refuses the browser.

It sends no cookies or authorization headers. It returns each file with `access-control-allow-origin: *` and a content security policy that stops a proxied page from running scripts, and Cloudflare caches it for 5 minutes.

`EXTRA_ALLOWED_HOSTS` is a comma-separated list in `wrangler.toml`, for a journal that publishes papers on its own domain. `*.example.org` allows the subdomains of `example.org`. Edit the file, because Cloudflare's dashboard cannot change a variable that `wrangler.toml` sets.
