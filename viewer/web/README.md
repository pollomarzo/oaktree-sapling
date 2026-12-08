# MyST paper diff website

A static page where someone pastes a GitHub pull request of a MyST paper (built with oak or plain mystmd) and sees the pull request's preview beside the published site, rendered, with the changes marked. It renders with the same code as the `_diff/` page that `oak deploy-preview` adds to a preview (`viewer/src/`). It is not part of oak's npm package or releases.

The page finds the two sites in the browser, with GitHub's API and no token:

- The pull request's version: the address in oak's preview comment, else a successful deployment of the pull request's head commit, a commit status that links a preview host, or a preview link in the pull request's comments. The first one that serves a MyST `config.json` is used.
- The published version: the repository's homepage, else `https://<owner>.github.io/<repo>/`.

GitHub allows 60 requests an hour from one network without a token, and one comparison uses 3 to 8. When the sites cannot be found, the page offers to compare two sites by address.

## Deploying on Cloudflare Pages

The page is the folder `viewer/web/dist/`, which `npm run build:web` writes at the repository root. The proxy is `viewer/web/functions/proxy.ts`, and Cloudflare finds it because the deploy runs from `viewer/web/`.

From a terminal, with Node 22 or later, from the repository root:

```sh
npm ci
npm run build:web
cd viewer/web
npx wrangler pages deploy --project-name <your-project>
```

`wrangler pages deploy` reads the output folder (`dist`) from `wrangler.toml`. The first deploy creates the project.

With Cloudflare's Git integration, create a Pages project from the repository with these build settings:

| setting | value |
|---|---|
| Framework preset | None |
| Root directory | `viewer/web` |
| Build command | `cd ../.. && npm ci && npm run build:web` |
| Build output directory | `dist` |
| Environment variable | `NODE_VERSION` = `22` |

## Settings

`EXTRA_ALLOWED_HOSTS` in `wrangler.toml` adds hosts that the proxy may fetch from, separated by commas: a journal whose papers are published on its own domain needs it. `*.example.org` allows the subdomains of `example.org`. When `wrangler.toml` sets a variable, Cloudflare's dashboard shows it but does not change it, so edit the file.

## The proxy

The page fetches each site directly, and through `/proxy?url=<address>` when the site sends no CORS headers. After one refused fetch, the page sends every later request to that site through the proxy. The proxy fetches a file only when:

- the request is a GET, and the address is `https`, with no user name, password or port;
- the host is a subdomain of `pages.dev`, `github.io`, `netlify.app`, `readthedocs.build` or `readthedocs.io`, or is in `EXTRA_ALLOWED_HOSTS`;
- the path is a folder or ends in `.json`, `.html`, `.css`, an image extension or a font extension, and the response is of a matching type;
- the response is at most 20 MB and arrives within 10 seconds;
- each redirect, at most 3, leads to an address that passes the same checks.

It sends no cookies or authorization headers, and returns the file with `access-control-allow-origin: *` and a content security policy that stops a proxied page from running scripts. Cloudflare caches each response for 5 minutes.
