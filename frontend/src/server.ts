import {
  AngularNodeAppEngine,
  createNodeRequestHandler,
  isMainModule,
  writeResponseToNodeResponse,
} from '@angular/ssr/node';
import compression from 'compression';
import express from 'express';
import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { environment } from './environments/environment';
import { isPrefixedLocale } from './app/core/models/language.model';

const browserDistFolder = join(import.meta.dirname, '../browser');
const app = express();

/**
 * Hostnames this server will render for.
 *
 * Angular 21 validates the `Host` and `X-Forwarded-Host` headers against an
 * allow-list, to stop a forged Host from steering server-side fetches and
 * absolute URLs at somebody else's origin. With no list configured the check
 * rejects EVERY request — and the rejection is quiet: it logs and falls back
 * to client-side rendering, so the server returns 200 with the 4.8 KB shell.
 *
 * Which is what was happening. Every Server-mode route — `/rooms/:id` above
 * all, the pages the whole listing business depends on being indexed — was
 * served unrendered, with an error logged per request that nothing was
 * reading. Angular's own message says it becomes a hard 400 in a future major
 * version, so this was also a time bomb.
 *
 * The list is derived from the environment file the build was compiled with,
 * so each deployment allows its own site and nothing else. NG_ALLOWED_HOSTS
 * adds to it for anything the environment file cannot know about.
 */
function allowedHosts(): string[] {
  const hosts = new Set<string>();

  try {
    const host = new URL(environment.siteUrl).hostname;
    hosts.add(host);
    // Both apex and www resolve to this app in production; a visitor arriving
    // on the other one must not get an unrendered page.
    hosts.add(host.startsWith('www.') ? host.slice(4) : `www.${host}`);
  } catch {
    // A malformed siteUrl is an environment-file bug. Carry on with whatever
    // NG_ALLOWED_HOSTS provides rather than refusing to serve anything.
  }

  if (!environment.production) {
    hosts.add('localhost');
    hosts.add('127.0.0.1');
    // Vercel gives every preview deployment a generated hostname, so staging
    // cannot enumerate them. Scoped to non-production on purpose.
    hosts.add('*.vercel.app');
  }

  /**
   * The hostnames the platform says this deployment answers on.
   *
   * Vercel sets these at runtime: VERCEL_URL is the deployment's own
   * hostname, VERCEL_BRANCH_URL the branch alias, and
   * VERCEL_PROJECT_PRODUCTION_URL the project's production domain. They are
   * bare hostnames, no scheme.
   *
   * Without them a production build deployed anywhere other than the domain
   * in its environment file answers **400** to every route the Angular engine
   * handles — measured, not assumed: /auth/login returned 400 with a 67-byte
   * body on a preview host, while the prerendered pages kept working because
   * the middleware above serves those from disk before the engine sees them.
   * A site that is half 400 and half fine is worse than one that is plainly
   * broken, and it would have been the state of every preview deployment.
   *
   * This is deliberately not a `*.vercel.app` wildcard. The platform names
   * the exact hostnames it is serving; a wildcard would also accept a
   * deployment belonging to somebody else.
   */
  for (const key of ['VERCEL_URL', 'VERCEL_BRANCH_URL', 'VERCEL_PROJECT_PRODUCTION_URL']) {
    const host = process.env[key]?.trim();
    if (host) hosts.add(host);
  }

  for (const extra of (process.env['NG_ALLOWED_HOSTS'] ?? '').split(',')) {
    const trimmed = extra.trim();
    if (trimmed) hosts.add(trimmed);
  }

  return [...hosts];
}

const serverAllowedHosts = allowedHosts();

/**
 * Proxy headers this server will accept without giving up on rendering.
 *
 * Angular 21 trusts exactly two by default — `x-forwarded-host` and
 * `x-forwarded-proto` — and any OTHER `x-forwarded-*` header sets
 * `deoptToCSR`: the engine stops server-rendering and returns the 4.8 KB
 * client shell instead, with nothing but a `console.warn` to say so. See
 * `sanitizeRequestHeaders` in @angular/ssr's _validation-chunk.
 *
 * Every reverse proxy in existence sends `x-forwarded-for`. Vercel does,
 * nginx does, Cloudflare does, Render does. So on the deployment, every route
 * the engine had to render — room pages, the 404, anything not prerendered —
 * came back as an unrendered shell under HTTP 200, while the prerendered
 * pages looked perfect because they are served from disk above and never
 * reach the engine. It took a header-by-header bisect running inside the
 * function to find it, because the symptom is a page that renders correctly
 * when you ask the engine directly.
 *
 * `x-forwarded-prefix` is deliberately NOT trusted. It is the one of these
 * that changes behaviour rather than describing the client: @angular/ssr
 * prepends it to redirect Locations, so trusting a spoofable value would let
 * a request steer its own redirect target. Nothing we deploy behind sets it,
 * and if something starts to, the check in verify-build.sh will say so.
 */
const TRUSTED_PROXY_HEADERS = [
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-for',
  'x-forwarded-port',
] as const;

const angularApp = new AngularNodeAppEngine({
  allowedHosts: serverAllowedHosts,
  trustProxyHeaders: TRUSTED_PROXY_HEADERS,
});

/**
 * Every prerendered page, by the URL path it answers.
 *
 * Built once at startup by walking the build output, which is immutable while
 * the server runs. An explicit map rather than a filesystem lookup per
 * request: the request path never touches the filesystem, so there is no
 * traversal to defend against, and a hit is a Map lookup.
 *
 * Both `/pricing` and `/pricing/` map to the same file. That is the whole
 * reason this exists — see the express.static comment below.
 */
function collectPrerenderedPages(): Map<string, string> {
  const pages = new Map<string, string>();

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name === 'index.html') {
        const segments = relative(browserDistFolder, dir).split(sep).filter(Boolean);
        const route = `/${segments.join('/')}`;
        // Relative to browserDistFolder, not absolute — see the sendFile
        // call below for why that distinction decides whether the page is
        // served at all.
        pages.set(route === '/' ? '/' : route, relative(browserDistFolder, full));
      }
    }
  };

  try {
    walk(browserDistFolder);
  } catch {
    // An empty or missing build folder is a build problem, not a reason to
    // refuse to boot: everything falls through to the Angular engine below.
  }
  return pages;
}

const prerenderedPages = collectPrerenderedPages();

/**
 * Static assets — JS, CSS, images. All content-hashed, hence the long cache.
 *
 * `index: false` used to be set here, from the Angular scaffold, and meant
 * express.static would not serve a directory's index.html — so NONE of the
 * prerendered pages were ever served. Every request fell through to the
 * Angular engine, which returned the 4.8 KB client-side shell: no canonical,
 * no per-page title, no description. `/pricing` served 4,803 bytes with the
 * generic site title while a fully prerendered 23,658-byte version of that
 * exact page sat unused on disk. That is the precise failure prerendering
 * exists to prevent, and it also meant the Lighthouse budgets, which boot this
 * same server, were scoring a client-rendered shell rather than the real page.
 *
 * Simply dropping the flag fixed the content but introduced two new problems,
 * which is why the pages are served by the handler below instead:
 *
 *  1. express.static answers `/pricing` with a 301 to `/pricing/`, because
 *     that is what it does for a directory. Every internal link, the sitemap
 *     and every canonical tag use the unslashed form, so each one became a
 *     redirect hop.
 *  2. `maxAge: '1y'` is correct for a hashed filename and badly wrong for
 *     HTML at a stable URL. `/pricing/index.html` would have been cached for
 *     a year, still referencing `main-<oldhash>.js` — a file the next deploy
 *     deletes. The page breaks for that visitor and a reload does not fix it.
 *
 * So: no directory indexes, no redirects, and any .html that does get served
 * from here is revalidated rather than pinned.
 */

/**
 * gzip, before anything else can write a response.
 *
 * Vercel compresses at its edge, so production was never shipping uncompressed
 * bytes — but the Lighthouse job serves this file directly, which meant
 * `uses-text-compression` flagged 382–386 KiB on every run and the whole
 * performance budget was being measured against a page no visitor receives. A
 * budget that only fails in the harness teaches people to ignore it.
 *
 * It also stops this being Vercel-shaped: anywhere else this server runs — a
 * container, a VM, Render — now compresses without depending on an edge that
 * happens to do it for us.
 *
 * First in the chain on purpose. compression() decides by sniffing the
 * Content-Type and length of what the handlers below write, so it has to be
 * installed before they run.
 */
app.use(compression());

/**
 * `X-Robots-Tag: noindex` on every private route, set by the SERVER.
 *
 * 🔴 Why this is needed when those routes already carry `seo: { noIndex: true }`.
 *
 * The private trees render client-side (`RenderMode.Client` in app.routes.ts),
 * which is right — private data must never be rendered into cacheable HTML.
 * But it means a crawler asking for `/tenant/dashboard` is handed the CSR
 * shell: 200 OK, about 6KB, and **no robots directive of any kind**. The
 * `noIndex` is applied by SeoService after hydration, so a crawler that does
 * not execute JavaScript never sees it. Measured, not assumed — curl returns
 * that shell with no `<meta name="robots">` and no header.
 *
 * ⚠️ robots.txt does not close this. It stops a well-behaved crawler
 * FETCHING the URL; it does not stop the URL being indexed from a link
 * somewhere else, which is exactly what Google's "Indexed, though blocked by
 * robots.txt" state is. A Disallow also means the crawler never reads a
 * noindex it is not allowed to fetch.
 *
 * A header is the one signal that does not depend on rendering, on
 * JavaScript, or on the crawler being allowed in. It is defence in depth, not
 * the defence: the guards are what keep the data private — see
 * CLAUDE.md on controls that only look like controls.
 */
const PRIVATE_PREFIXES = ['auth', 'welcome', 'tenant', 'landlord', 'account', 'admin', 'reference'];

app.use((req, res, next) => {
  const segments = req.path.split('/').filter(Boolean);
  // Skip a locale prefix if there is one, so /zu/tenant/... is covered too.
  const first = segments[0] && isPrefixedLocale(segments[0]) ? segments[1] : segments[0];
  if (first && PRIVATE_PREFIXES.includes(first)) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  }
  next();
});

/**
 * robots.txt and sitemap.xml, from the API that generates them.
 *
 * Both are served by the backend (seo.controller.ts) — on the API host. A
 * crawler reads robots.txt from the origin it is crawling and nowhere else, so
 * `https://api.<site>/robots.txt` governs the API and says nothing about the
 * site. At the site's own origin both paths fell through to the catch-all and
 * answered **200 with the "Page not found" HTML page**: no robots.txt at all
 * (so every Disallow in it was inert), and a sitemap URL that would have been
 * submitted to Search Console as a 200-with-HTML soft 404. Lighthouse found
 * it — its robots-txt audit reported 58 "syntax not understood" errors,
 * because it was parsing our 404 page line by line.
 *
 * Proxied rather than copied so there stays one generator: the sitemap has to
 * be built from live rooms, and robots.txt differs per deployment (staging
 * disallows everything). The production deployment is static, so vercel.json
 * carries the same two rewrites at the edge — see the comment there. This
 * route is what makes development, `node server.mjs` and the Lighthouse job
 * behave the way the deployed site does.
 *
 * Cached for five minutes in memory: a crawler asking for robots.txt must not
 * put a request on the API every time, and the content changes on deploy.
 */
const SEO_FILE_TTL_MS = 5 * 60 * 1000;
const seoFileCache = new Map<string, { body: string; type: string; at: number }>();

/**
 * What to serve when the API cannot be reached.
 *
 * It answers from `environment.indexable` — the deployment's own statement
 * about whether it should be in an index — rather than picking a direction.
 *
 * The first version of this served `Disallow: /` on any failure, reasoning
 * that refusing a crawl is the safe direction. It is the opposite. A missing
 * robots.txt means "crawl freely"; a robots.txt that says Disallow: / is an
 * instruction Google obeys, and obeying it on a live site removes pages from
 * the index. It also broke the thing it was meant to fix: Lighthouse read the
 * fallback, correctly concluded every page was blocked, and SEO went from
 * 0.92 to 0.66 with `is-crawlable` at 0 — worse than the missing file had
 * been, and found only because the CI run was read afterwards.
 *
 * So the fallback states the truth this bundle already knows. Production
 * allows, with the same private-area exclusions the API's own robots.txt
 * carries; staging and development disallow, matching their meta tag and the
 * X-Robots-Tag header set in vercel.json.
 */
function fallbackRobots(indexable: boolean): string {
  if (!indexable) {
    return ['User-agent: *', 'Disallow: /', ''].join('\n');
  }
  return [
    'User-agent: *',
    'Allow: /',
    '',
    '# Private and authenticated areas — no SEO value, and must not be crawled.',
    'Disallow: /auth/',
    'Disallow: /tenant/',
    'Disallow: /landlord/',
    'Disallow: /account/',
    'Disallow: /admin/',
    'Disallow: /api/',
    '',
    // AI TRAINING crawlers/tokens are blocked in full, the same split the
    // API's own robots.txt carries (seo.controller.ts). Search/retrieval
    // crawlers are deliberately absent so they fall through to "*". Kept in
    // step by hand because this is the degraded copy served only when the API
    // is unreachable; if that list changes there, change it here too.
    'User-agent: GPTBot',
    'User-agent: CCBot',
    'User-agent: ClaudeBot',
    'User-agent: anthropic-ai',
    'User-agent: Claude-Web',
    'User-agent: Google-Extended',
    'User-agent: Applebot-Extended',
    'User-agent: Meta-ExternalAgent',
    'User-agent: Bytespider',
    'Disallow: /',
    '',
    `Sitemap: ${environment.siteUrl.replace(/\/$/, '')}/sitemap.xml`,
    '',
  ].join('\n');
}

/**
 * Is this request arriving at the site itself, or at some other hostname the
 * deployment happens to answer on?
 *
 * A deployment URL, a branch alias, a preview — they all serve the production
 * build, so `environment.indexable` says "yes, index me" on every one of them.
 * That is right for the site and wrong for its copies: robots.txt on
 * rentboard-za1.vercel.app was answering `Allow: /` while the site it is a
 * copy of does not exist yet. The `x-robots-tag` header stopped anything being
 * indexed, so nothing was exposed — but a robots.txt that invites crawlers to
 * a staging copy is an instruction we do not mean, and the static deployment
 * it replaced got this right.
 */
/**
 * Hostnames an operator has declared to be this site, on top of the ones the
 * environment file knows.
 *
 * There is exactly one caller: the Lighthouse `budgets` job, which serves the
 * PRODUCTION bundle on `localhost:4000` and audits it. `localhost` is not
 * `www.umastande.co.za`, so the copy rule above fired and robots.txt answered
 * `Disallow: /` — correct for a copy, and it meant Lighthouse scored every
 * audited URL as blocked from indexing. `is-crawlable` 0, `categories:seo`
 * 0.66 against a budget of 1.0, on all four URLs, every run since the job was
 * written. Measured here before the fix, with the same numbers the runner
 * reported, by serving the bundle and reading robots.txt.
 *
 * So the job states what it is auditing rather than the server guessing. It is
 * an addition and never a replacement: the real site stays canonical whatever
 * this says, an unset variable changes nothing, and nothing here relaxes the
 * `X-Robots-Tag` header or the meta tag that keep a copy out of an index even
 * when its robots.txt invites a crawl.
 */
function declaredCanonicalHosts(): string[] {
  return (process.env['SITE_CANONICAL_HOSTS'] ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

function isCanonicalHost(req: express.Request): boolean {
  const header = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (!header) return false;

  // Through a URL, so the PORT comes off. A Host header carries one and a
  // hostname does not: comparing them raw made `localhost:4000` fail to match
  // a siteUrl of `http://localhost:4200`, and the development server started
  // refusing to serve its own sitemap. Caught by the build gate, which asks
  // on a port.
  let requested: string;
  try {
    requested = new URL(`http://${header}`).hostname.toLowerCase();
  } catch {
    return false;
  }

  // A development build is its own site whichever loopback name you use to
  // reach it: siteUrl says localhost, and someone typing 127.0.0.1 should not
  // silently get a different answer.
  if (!environment.production && (requested === 'localhost' || requested === '127.0.0.1')) {
    return true;
  }

  if (declaredCanonicalHosts().includes(requested)) {
    return true;
  }

  try {
    const canonical = new URL(environment.siteUrl).hostname.toLowerCase();
    const bare = canonical.startsWith('www.') ? canonical.slice(4) : canonical;
    return requested === bare || requested === `www.${bare}`;
  } catch {
    return false;
  }
}

app.get(['/robots.txt', '/sitemap.xml'], async (req, res) => {
  const path = req.path;

  // Anything that is not the site itself gets the same answer, without asking
  // the API: do not crawl this. No sitemap either — a copy of the site must
  // not advertise the real one's URLs as its own.
  if (!isCanonicalHost(req)) {
    if (path === '/robots.txt') {
      res.setHeader('Content-Type', 'text/plain');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(['User-agent: *', 'Disallow: /', ''].join('\n'));
      return;
    }
    res.status(404).type('text/plain').send('No sitemap for this hostname.');
    return;
  }
  const cached = seoFileCache.get(path);
  if (cached && Date.now() - cached.at < SEO_FILE_TTL_MS) {
    res.setHeader('Content-Type', cached.type);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(cached.body);
    return;
  }

  // environment.apiUrl ends in /api; these two live above it, next to /health.
  const origin = environment.apiUrl.replace(/\/api\/?$/, '');

  try {
    const upstream = await fetch(origin + path, { signal: AbortSignal.timeout(5000) });
    if (!upstream.ok) throw new Error(`upstream ${upstream.status}`);
    const body = await upstream.text();
    const type = upstream.headers.get('content-type')
      ?? (path === '/robots.txt' ? 'text/plain' : 'application/xml');
    seoFileCache.set(path, { body, type, at: Date.now() });
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(body);
  } catch (err) {
    console.error(`[seo] ${path} could not be fetched from ${origin}:`, err);
    if (path === '/robots.txt') {
      res.setHeader('Content-Type', 'text/plain');
      res.status(200).send(fallbackRobots(environment.indexable));
    } else {
      // Never a 200 with the wrong body: a sitemap that answers 503 is
      // retried, and one that answers 200 with an error page is believed.
      res.status(503).setHeader('Retry-After', '120');
      res.type('text/plain').send('Sitemap temporarily unavailable.');
    }
  }
});

/**
 * Google Search Console's HTML-file verification, from an environment variable.
 *
 * Search Console offers several ways to prove you own a site. The one everyone
 * reaches for is a DNS TXT record, and that is the one this project cannot use:
 * zone edits are not reaching the authoritative nameservers, which is a support
 * ticket with the host rather than something a deploy can fix.
 *
 * So: the file method, driven by `GOOGLE_SITE_VERIFICATION` set to the exact
 * filename Search Console offers (`google<hash>.html`). The body is derivable
 * from the name, which is why no file needs to be committed — set the variable
 * in Vercel and the route exists on the next request, with no rebuild and no
 * code change when the token is rotated or a second property is added.
 *
 * The token is not a secret. It proves possession of the site to Google and
 * nothing else; publishing it grants no access to anything.
 *
 * Registered before the static middleware and the Angular engine, because the
 * catch-all answers 404 to anything it does not recognise — which is correct,
 * and would swallow this.
 */
const googleVerificationFile = process.env['GOOGLE_SITE_VERIFICATION']?.trim();
if (googleVerificationFile) {
  // Shaped like Search Console's own filename, so a mistyped value fails
  // visibly at boot rather than turning the server into an open redirect for
  // arbitrary paths.
  if (/^google[a-z0-9]+\.html$/.test(googleVerificationFile)) {
    app.get(`/${googleVerificationFile}`, (_req, res) => {
      res.type('text/plain').send(`google-site-verification: ${googleVerificationFile}`);
    });
    console.log(`Search Console verification served at /${googleVerificationFile}`);
  } else {
    console.warn(
      `GOOGLE_SITE_VERIFICATION is "${googleVerificationFile}", which is not a google<hash>.html filename — ignoring it.`,
    );
  }
}

/**
 * IndexNow key file, from an environment variable.
 *
 * IndexNow (Bing, Yandex, Seznam, Naver) accepts URL submissions for this host
 * only when a plain-text file at `/{key}.txt` serves back the exact key. The
 * API signs its pings with the SAME `INDEXNOW_KEY` (backend IndexNowService),
 * so the two must match. The key is not a secret — it is published here on
 * purpose — but it is validated so a mistyped value cannot turn this into an
 * open text-echo for an arbitrary path.
 *
 * Registered before the static middleware for the same reason as the block
 * above: the catch-all would otherwise answer 404.
 */
const indexNowKey = process.env['INDEXNOW_KEY']?.trim();
if (indexNowKey) {
  if (/^[a-zA-Z0-9-]{8,128}$/.test(indexNowKey)) {
    app.get(`/${indexNowKey}.txt`, (_req, res) => {
      res.type('text/plain').send(indexNowKey);
    });
    console.log(`IndexNow key served at /${indexNowKey}.txt`);
  } else {
    console.warn(
      `INDEXNOW_KEY is set but is not 8–128 chars of [a-zA-Z0-9-] — ignoring it.`,
    );
  }
}

app.use(
  express.static(browserDistFolder, {
    maxAge: '1y',
    index: false,
    redirect: false,
    setHeaders: (res, path) => {
      if (path.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  }),
);

/**
 * Prerendered pages, served at the exact URL asked for.
 *
 * `no-cache` means "revalidate", not "do not store": the browser keeps the
 * copy and re-checks it with an If-None-Match, so an unchanged page still
 * costs one 304 rather than a full download, and a deploy is picked up
 * immediately. Correct for HTML whose URL stays the same across releases.
 */
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();

  const path = req.path.length > 1 && req.path.endsWith('/') ? req.path.slice(0, -1) : req.path;
  const file = prerenderedPages.get(path);
  if (!file) return next();

  res.setHeader('Cache-Control', 'no-cache');
  // Root-scoped, and that is not a style preference.
  //
  // `res.sendFile(absolutePath)` refuses any path containing a dot-prefixed
  // segment: send's `dotfiles` option defaults to 'ignore' and it inspects
  // the WHOLE path, so a deployment that happens to live under a directory
  // like `.vercel/output/functions/ssr.func` makes every prerendered page
  // answer 404 — with an Express error page, on the pages that matter most.
  // That is not hypothetical; it is what the Build Output API bundle did the
  // first time it was booted.
  //
  // With `root`, send only checks the part below it, and it also confines
  // what can be served to the build folder, which is the right constraint for
  // a path that comes from a map rather than from the request.
  res.sendFile(file, { root: browserDistFolder }, (err) => {
    if (err) next(err);
  });
});

/**
 * The marker a "not found" page renders about itself.
 *
 * Angular 21 takes a response status from the matched SERVER route, and a
 * component cannot set one. That is fine for '/a/b/c', which reaches the
 * catch-all — but a ':lang' server route matches any single segment, because
 * server route matching happens before localeMatchGuard can rule the segment
 * out. So '/foo' matched ':lang', '/xx/pricing' matched ':lang/pricing', and
 * both rendered the not-found page under 200. Enumerating the ten locales in
 * serverRoutes instead is rejected by the build, since the client tree
 * declares them under a ':lang' parameter.
 *
 * So the page that IS the 404 says so, and this turns that into the status:
 * error-page.ts and room-detail.ts render <meta name="mastande-status"
 * content="404"> and nothing else does. One string, checked in one place,
 * rather than a second copy of the route table living out here and drifting
 * from the first.
 */
/**
 * How long a rendered board may be reused by a shared cache.
 *
 * The board is `RenderMode.Server` so that a room let last week stops being
 * advertised, and that would be a bad trade on its own: a render per request,
 * each one waiting on an API that sleeps when idle on its current plan, on the
 * page a first-time visitor lands on.
 *
 * So the freshness is bounded rather than per-request. `s-maxage=60` lets
 * Vercel's CDN answer for a minute from one render, and
 * `stale-while-revalidate=600` lets it keep answering instantly from the old
 * copy while it fetches a new one behind the scenes. A cold API therefore
 * delays a background revalidation, not a person — and after the first fill,
 * nobody waits on it again.
 *
 * `max-age=0` so a browser still revalidates: the visitor's own tab should
 * not hold a board for a minute when they hit reload looking for new rooms.
 *
 * Safe to cache publicly because the server renders the same HTML for
 * everyone. There is no session on the server — the auth interceptor drops
 * anything needing one — so a signed-in visitor is served the signed-out
 * shell and hydration corrects it, exactly as it did when this page was
 * prerendered for everybody.
 */
const BOARD_CACHE_CONTROL = 'public, max-age=0, s-maxage=60, stale-while-revalidate=600';

/** `/` and `/af`, `/zu`, … — the same page, once per published locale. */
function isBoardPath(path: string): boolean {
  if (path === '/') return true;
  const segments = path.split('/').filter(Boolean);
  return segments.length === 1 && isPrefixedLocale(segments[0]);
}

const STATUS_MARKER =
  /<meta[^>]*name=["']mastande-status["'][^>]*content=["'](\d{3})["']/i;

/**
 * Statuses a page is allowed to ask for.
 *
 * 404 for a page that is genuinely not there, 503 for one we could not build
 * because something we depend on did not answer. Anything else in the markup
 * is ignored rather than trusted: this is the one place a rendered page can
 * change an HTTP status, so it gets a list, not a parse.
 */
const ALLOWED_MARKER_STATUSES = new Set([404, 503]);

// No path pattern — this already matches every request that reaches it,
// and Express 5's path-to-regexp no longer accepts '/**' as a route pattern.
app.use((req, res, next) => {
  angularApp
    .handle(req)
    .then(async (response) => {
      if (!response) return next();

      const type = response.headers.get('content-type') ?? '';
      if (!type.includes('text/html') || response.status !== 200) {
        return writeResponseToNodeResponse(response, res);
      }

      const html = await response.text();
      // A regex, not an exact string: emulated view encapsulation puts an
      // _ngcontent attribute inside the tag, so the literal never matched —
      // the marker was in the HTML and the status stayed 200 until this was
      // measured on the rendered page rather than assumed from the template.
      const declared = Number(STATUS_MARKER.exec(html)?.[1]);
      const status = ALLOWED_MARKER_STATUSES.has(declared) ? declared : response.status;

      if (status === 503) res.setHeader('Retry-After', '120');
      res.status(status);
      response.headers.forEach((value, key) => {
        // Length changes with nothing else, but it is the one header that
        // becomes a lie if the body is re-sent from a string.
        if (key.toLowerCase() !== 'content-length') res.setHeader(key, value);
      });
      // AFTER the copy above, not before: the engine sets its own
      // Cache-Control and would overwrite this one. Only a good render of the
      // board is worth caching — a 404 or a 503 must not be held by the CDN
      // for ten minutes.
      if (status === 200 && isBoardPath(req.path)) {
        res.setHeader('Cache-Control', BOARD_CACHE_CONTROL);
      }
      res.send(html);
      return undefined;
    })
    .catch(next);
});

if (isMainModule(import.meta.url)) {
  const port = process.env['PORT'] || 4000;
  app.listen(port, () =>
    console.log(
      `Node Express server listening on http://localhost:${port} — ` +
        `${prerenderedPages.size} prerendered pages, ` +
        `rendering for ${serverAllowedHosts.join(', ')}`,
    ),
  );
}

/**
 * Named `reqHandler`, and that name is not decorative.
 *
 * `@angular/build`'s SSR middleware does
 * `const { reqHandler } = await server.ssrLoadModule('./server.mjs')` and then
 * checks it for the `__ng_node_request_handler__` marker that
 * `createNodeRequestHandler` attaches. A default export — even a correctly
 * wrapped one — is never read, so it cannot satisfy that destructure.
 *
 * v1.62.0 got this wrong: it wrapped the default export and I confirmed the
 * warning was gone by reading `ng serve`'s log at startup. The warning is
 * emitted on the first REQUEST, not at boot, so the log was clean because
 * nothing had asked the server for a page yet.
 *
 * What the warning means, when it appears: everything in this file is
 * bypassed in development — the prerendered page map, the Cache-Control
 * downgrade on .html, and the allowedHosts check that exists to stop SSRF
 * through the Host header. Angular serves the app with its own middleware
 * instead, which is why the site still works and nothing looks wrong.
 *
 * The default export stays for anything that imports this module directly.
 * `node server.mjs` is unaffected either way: it runs the isMainModule listen
 * block above and never touches either export.
 */
export const reqHandler = createNodeRequestHandler(app);

export default app;
