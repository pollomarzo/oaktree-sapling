# MyST paper diff website

A static page where someone pastes a GitHub pull request of a MyST paper (built with oak or plain mystmd) and sees the pull request's preview beside the published site, rendered, with the changes marked. It renders with the same code as the `_diff/` page that `oak deploy-preview` adds to a preview (`viewer/src/`). It is not part of oak's npm package or releases.

The page finds the two sites in the browser, with GitHub's API and no token:

- The pull request's version: the address in oak's preview comment, else a successful deployment of the pull request's head commit, a commit status that links a preview host, or a preview link in the pull request's comments. The first one that serves a MyST `config.json` is used.
- The published version: the repository's homepage, else `https://<owner>.github.io/<repo>/`.

## Without a preview

Many pull requests have no preview site: oak attaches some previews to the workflow run as a downloadable artifact, and a plain mystmd repository may publish no preview at all. When either site is missing, the page renders both versions from their MyST source in the browser instead, and says that the result is approximate. Both sides always come from the same kind of source, since a build and a rendering from source differ in ways that are not changes. A checkbox on the form, and a link above the diff, render from source even when there is a preview.

Rendering from source reads the pull request's base commit and head commit (from the fork, for a pull request from a fork) from `raw.githubusercontent.com`, which does not count against GitHub's limit. It reads `myst.yml` and the files it `extends`, the pages of its `toc` (or, without one, the files as mystmd finds them, which takes one more API request per commit), included files and `.bib` files. It parses and transforms them with mystmd's own packages (`myst-parser`, `myst-transforms`, `myst-frontmatter`, `myst-config`, `myst-toc` and `citation-js-utils`, at the versions mystmd 1.12 uses), and looks DOIs up on doi.org. The renderer is downloaded only when it is needed.

It does not run plugins, execute notebooks (a notebook shows its stored outputs), build exports, or add oak's journal settings, and the banner above the diff lists what applies to the pull request. A DOI that cannot be looked up stays an unresolved citation.

GitHub allows 60 requests an hour from one network without a token, and one comparison uses 3 to 10. When the sites cannot be found, the page offers to compare two sites by address.

## Deploying on Cloudflare Pages

The page is the folder `viewer/web/dist/`, which `npm run build:web` writes at the repository root. The build downloads oak's pinned myst-theme release once, for the stylesheet of pages rendered from source. The proxy is `viewer/web/functions/proxy.ts`, and Cloudflare finds it because the deploy runs from `viewer/web/`.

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

The page fetches each site directly, and through `/proxy?url=<address>` when the site sends no CORS headers. After one refused fetch, the page sends every later request to that site through the proxy. The proxy fetches a site's file only when:

- the request is a GET, and the address is `https`, with no user name, password or port;
- the host is a subdomain of `pages.dev`, `github.io`, `netlify.app`, `readthedocs.build` or `readthedocs.io`, or is in `EXTRA_ALLOWED_HOSTS`;
- the path is a folder or ends in `.json`, `.html`, `.css`, an image extension or a font extension, and the response is of a matching type;
- the response is at most 20 MB and arrives within 10 seconds;
- each redirect, at most 3, leads to an address that passes the same checks.

It also looks up a DOI's citation when doi.org refuses the browser, with `/proxy?url=<address>&accept=bibtex` or `&accept=csl`. Then the host must be `doi.org`, `api.crossref.org`, `data.crossref.org`, `data.crosscite.org` or `api.datacite.org`, at any path; the proxy sends `Accept: application/x-bibtex` or `Accept: application/vnd.citationstyles.csl+json`, and returns the response only when it is of that type. Redirects, size and time are checked as for site files.

The proxy sends no cookies or authorization headers, and returns the file with `access-control-allow-origin: *` and a content security policy that stops a proxied page from running scripts. Cloudflare caches each response for 5 minutes.
