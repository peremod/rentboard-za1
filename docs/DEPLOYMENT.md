# Deploying to Staging

Everything so far runs on a laptop. This puts it on real infrastructure, where a
different class of problem lives: environment variables, CORS, SSL, cold starts,
prerendering against a live API, and migrations on a database you cannot reset.

Three services, all free to start:

| Piece | Where | Why |
|---|---|---|
| Postgres | **Neon** | Free tier does not expire, only sleeps |
| Backend (NestJS) | **Render** | Deploys from `render.yaml`, no CI token needed |
| Frontend (Angular) | **Vercel** | Free, and handles Angular SSR |

Budget about two hours for the first run, most of it waiting for DNS and
clicking through dashboards.

> Its two deploy workflows were deleted in v1.55.0 rather than left to fail on
> every push: Render and Vercel both deploy on push by themselves, so a CI
> deploy step is redundant here, not just broken.

## 1. What you need before starting

| | Why | Cost |
|---|---|---|
| GitHub repo with the code pushed | The workflows deploy from it | Free |
| Vercel account | Frontend | Free tier is enough |
| Resend account + a domain | Magic links and every notification | Free to 3,000/mo |
| ImageKit account | Already have one | Free tier |
| A domain | Email deliverability needs one | ~R100/yr |

**The domain is not optional.** Resend will not send from an unverified domain,
and magic-link sign-in is now the main path for returning users. Without working
email, staging cannot be tested properly.

---

## 2. Push the code to GitHub

If the repo is still only local:

```bash
cd ~/Downloads/mastande-za1
git remote -v                      # check whether a remote already exists
git remote add origin git@github.com:YOURNAME/mastande-za.git
git push -u origin master
git push --tags
```

The workflows deploy `develop` to staging and `main` to production. Create the
staging branch:

```bash
git checkout -b develop
git push -u origin develop
```

---

## 2b. Hosting

real trade-offs.

**Free-tier terms change often. Verify current limits before committing** —
what follows was accurate when written and these providers revise it regularly.

### Neon — the database

Create the project first: the backend cannot start without its connection
strings, and it is the only piece with no free alternative worth having.

1. neon.tech → new project, region **eu-central-1 (Frankfurt)** — the closest
   to South Africa, roughly 150ms rather than 250ms from Cape Town
2. Create a branch for staging if you want production isolated later; the free
   tier allows it and a shared database between environments is how test data
   ends up in front of real users
3. Copy **both** connection strings from the dashboard

Neon gives two, and they are not interchangeable:

| Variable | Which string | Used by |
|---|---|---|
| `DATABASE_URL` | **Pooled** — host contains `-pooler` | The running app |
| `DIRECT_URL` | **Unpooled** | `prisma migrate` only |

`schema.prisma` already declares `directUrl`, so this works once both are set.
Running migrations against the pooled string fails with an advisory-lock error
that reads like a permissions problem and is not one.

Append `?sslmode=require` to both. Neon rejects unencrypted connections, and
the failure is a timeout rather than a clear message.

**The free tier sleeps after five minutes of inactivity.** It wakes in about a
second, so the first request after a quiet period is slow but not broken —
worth knowing before you conclude the API has a performance problem.

### Render — the application host

| | Free tier | Catch |
|---|---|---|
| **Render** web service | 750 hours/month | **Sleeps after ~15 min idle.** Next request takes 30–60s |
| **Neon** Postgres | ~0.5 GB | Pauses on inactivity, resumes automatically in a second or two |

Neon rather than Render's own free Postgres, because Render's free database
has historically expired after a fixed period and taken the data with it. Neon's
free tier does not expire — it just sleeps.

`render.yaml` in the repo root is a ready blueprint: Render dashboard → New →
Blueprint → point at the repo. It needs no GitHub token and no CI secrets,
which makes it the easier of the two to start with.

Then set `DATABASE_URL` from Neon in the Render dashboard, along with the
ImageKit, Resend and PayFast values.

### Alternative: Fly.io

More generous on uptime and closer to a real production setup — it does not
sleep the same way. It requires a card on file even for the free allowance, and
Postgres is unmanaged, meaning backups are yours to arrange. Worth it if you
are comfortable with a bit more operations work.

### What the sleeping actually costs you

Cold starts matter more here than on a typical side project:

- **PayFast ITN**: PayFast retries, so a payment eventually confirms even if
  the first call hits a sleeping service. Slow, not broken
- **Resend webhooks**: also retried
- **The daily digest and monthly advertiser reports** are cron jobs inside the
  app. **A sleeping service does not run them.** On a free tier, expect these
  to fire unreliably. Not a problem for staging; it is a reason to pay for
  production
- **Anyone you show the site to** will hit a 30-second first load and assume it
  is broken. Warm it up before a demo by loading it yourself first

### When to pay

Move off free when you have real users. Roughly $5–7/month on Render's starter
plan removes the sleeping, which fixes cold starts and makes the scheduled jobs
reliable. That is the point where free stops being a saving and starts being a
liability.


### The environment guard, and what it will not let you start with

`validateEnvironment()` runs before `app.listen()` and refuses to boot on a
misconfigured environment rather than serving traffic that is subtly wrong. In
production it requires:

| variable | why the boot fails without it |
|---|---|
| `SITE_URL`, `FRONTEND_URL`, `DATABASE_URL`, `JWT_SECRET` | required in every environment |
| `API_URL` | PayFast POSTs its payment notification here. Wrong, and a landlord is charged while the payment is never marked paid — silently, with nothing logged |
| `IMAGEKIT_PRIVATE_KEY` | signed uploads — **and file deletion.** Without it, uploaded documents are never removed from storage, while the privacy policy, the PAIA manual and the tenant-facing upload screen all state that they are. The hourly drain logs this at error level rather than passing quietly |
| `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET` | the webhook fails closed without the secret: bounces stop being recorded and the sending domain's reputation degrades quietly |
| `ADMIN_ALERT_EMAIL` | where the alerts go |
| `PAYFAST_SANDBOX` must not be `"true"` | real payments would go to the sandbox |

It also rejects a **placeholder** in `SITE_URL`, `FRONTEND_URL` or `API_URL` —
`example.com`, `localhost`, `changeme` and friends. That check exists because
`API_URL=https://example.com` sat on the live deployment and passed every
"is it set" test in this file.

And it warns when `FRONTEND_URL` and `SITE_URL` differ in production: email
links, the WhatsApp claim URL, the reference-request link and PayFast's return
URL are all built from `FRONTEND_URL`, so while they disagree, real people are
being sent somewhere other than the canonical site.

CI drives it both ways — a broken production config must be refused, and a
correct one must boot.


## 3. Render — the backend

1. **New Project** → Deploy from GitHub repo → select the repo
   automatically
3. **Settings → Root Directory**: `backend`
4. **Create a staging environment**: Settings → Environments → New → `staging`

### Environment variables

Set these on the staging environment. `DATABASE_URL` is already there.

```
NODE_ENV=production
PORT=3000

# The environment's own identity. APP_ENV decides which origins are accepted
# and whether the site is indexable; NODE_ENV alone cannot, because staging
# runs with NODE_ENV=production. Unset means `development`, which is the safe
# direction.
APP_ENV=staging

JWT_SECRET=            # openssl rand -base64 48
JWT_EXPIRES_IN=15m
REFRESH_TOKEN_TTL_DAYS=30

# SITE_URL is REQUIRED — the API refuses to start without it, on purpose. It
# is the public origin of the FRONTEND for this environment, and it is what
# sitemap.xml and robots.txt are built from. It must differ per environment:
# the old fallback was the production origin, so a misconfigured staging box
# published production URLs in its own sitemap and looked fine in every log.
SITE_URL=https://rentboard-za1.vercel.app
FRONTEND_URL=https://rentboard-za1.vercel.app
API_URL=https://<your-render-url>

# Google sign-in. The callback must match the URI registered in the Google
# Cloud console for THIS environment — see docs/AUTHENTICATION.md.
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_CALLBACK_URL=https://<your-render-url>/api/auth/google/callback

IMAGEKIT_PUBLIC_KEY=
IMAGEKIT_PRIVATE_KEY=
IMAGEKIT_URL_ENDPOINT=https://ik.imagekit.io/l4on8rrpx
# Leave BLANK. Defaults to https://api.imagekit.io. It exists only so file
# deletion can be driven against a local stub in development; set here, nothing
# would ever be deleted.
IMAGEKIT_API_BASE=

RESEND_API_KEY=
RESEND_FROM=noreply@yourdomain.co.za
RESEND_FROM_NAME=Mastande
RESEND_WEBHOOK_SECRET=
ADMIN_ALERT_EMAIL=you@yourdomain.co.za

PAYFAST_MERCHANT_ID=
PAYFAST_MERCHANT_KEY=
PAYFAST_PASSPHRASE=
PAYFAST_SANDBOX=true

# Performance instrumentation. Milliseconds; 0 or unset means OFF, and off is
# the default because a threshold of 0 read as "log everything" would write a
# line per request and per SQL statement on a 512 MB instance. Suggested
# starting points once you want them: SLOW_REQUEST_MS=500, SLOW_QUERY_MS=100.
# Neither log records anything identifying a person — route templates, not
# resolved paths, and never Prisma's query params. See
# docs/PERFORMANCE-BASELINE.md.
SLOW_REQUEST_MS=0
SLOW_QUERY_MS=0

# WhatsApp Business API. Optional — email notifications never depend on it —
# but three features are dark without it: rent reminders, previous-landlord
# reference requests, and listing a room over WhatsApp.
#
# WHATSAPP_APP_SECRET is the Meta App Secret (App Dashboard -> Settings ->
# Basic), and it is what signs every inbound delivery. It is NOT the verify
# token, which Meta echoes once during the GET handshake and which says
# nothing about any later POST. With no app secret the webhook refuses every
# delivery rather than trusting unsigned ones, so the feature is off rather
# than open — and it fails silently from the outside, which is why it is
# listed here rather than discovered later.
# ⚠️ The master switch, and OFF is the default. Anything but "true" means no
# Cloud API call is ever made, the webhook is refused, and phone sign-in
# answers 503 telling people to use email. Meta bills per message — about
# USD $0.0095 + VAT per sign-in code to a South African number, from the first
# one — so the channel stays off until that is a cost worth carrying. Nothing
# is deleted; flip this to true with the credentials below to bring it back.
# wa.me share links are unaffected and always have been.
WHATSAPP_ENABLED=false
WHATSAPP_API_VERSION=v19.0
WHATSAPP_PHONE_NUMBER_ID=
WHATSAPP_ACCESS_TOKEN=
WHATSAPP_VERIFY_TOKEN=
WHATSAPP_APP_SECRET=
# ⚠️ Credentials above with this left blank is the state that LOOKS configured
# and delivers nothing. Meta permits free-form text only inside the 24-hour
# customer service window, and a sign-in code goes to somebody who has not
# messaged us — always outside it, always rejected with 131047. Set this to the
# name of an APPROVED Authentication template (WhatsApp Manager -> Message
# templates), not a submitted one. The API logs a warning at boot while it is
# unset and credentials are present.
WHATSAPP_TEMPLATE_OTP=
# The language the template was approved under, not the reader's. Meta treats
# name+language as one identity, so en_US against a template approved as en
# fails with 132001 — which reads like a typo in the name and is not one.
WHATSAPP_TEMPLATE_LANG=en
# Leave blank. It exists so a drive can point a send at a stub and read what we
# actually put on the wire; it defaults to https://graph.facebook.com.
WHATSAPP_GRAPH_BASE_URL=
```

Nine variables above were missing from this list until v1.61.0, `SITE_URL`
among them — and the API refuses to start without that one, so anyone
following this guide deployed a backend that would not boot. The list is now
checked against what `backend/src` actually reads.

**Generate real secrets.** Reusing the development `JWT_SECRET` means anyone
who has seen your local `.env` can mint tokens for staging.

`FRONTEND_URL` and `API_URL` are circular — you will not know the Vercel URL
until step 4. Deploy the backend first, note its URL, then come back and set
`FRONTEND_URL` once Vercel is up.

---

### Migrations are manual on the free tier

Render's free tier rejects `preDeployCommand`, so nothing migrates the database
for you. **Run this before every deploy that changes the schema:**

```bash
export NEON_POOLED="..."   # pooled, host has -pooler
export NEON_DIRECT="..."   # unpooled
DATABASE_URL="$NEON_POOLED" DIRECT_URL="$NEON_DIRECT" npm run migrate:staging
```

It prints the host and database it is about to change, shows the pending
migrations, and asks before applying. Pass `CONFIRM=yes` for an unattended run.

**It refuses rather than guessing** when `DATABASE_URL` is unset or empty, when
it points at localhost, or when `DIRECT_URL` points at the pooled host. That is
not defensiveness for its own sake — the previous version of this step was:

```bash
DATABASE_URL="$NEON_POOLED" DIRECT_URL="$NEON_DIRECT" npx prisma migrate deploy
```

and `NEON_POOLED` is a placeholder you export by hand, defined nowhere in the
repository. Unexported, bash substitutes an empty string, Prisma falls back to
`backend/.env` — a **local** database — and prints:

```
No pending migrations to apply.
```

True, accurate, and about entirely the wrong database. It reads as "staging is
migrated". Staging is untouched. That happened on v1.81.0: the staging
deployment check failed three times while the migration was believed done, and
the only clue was a version mismatch.

This is still worse than automatic and worth naming as such: it can be
forgotten, and a forgotten migration means the API starts against a schema it
does not expect — usually surfacing as a 500 on one endpoint rather than a clear
failure.

Add `preDeployCommand: npx prisma migrate deploy` back to `render.yaml` the day
this moves to a paid instance.

## 4. Vercel — frontend

1. **Add New → Project** → import the repo
2. **Root Directory**: `frontend`
3. **Framework Preset**: Other (`vercel.json` sets `"framework": null`)
4. **Build Command**: from `vercel.json` — `npm run build:prod && node tools/vercel-build.mjs`
5. **Output Directory**: leave blank. `vercel.json` sets no `outputDirectory`,
   and adding one would override everything below.

### The deployment is described, not inferred

`frontend/tools/vercel-build.mjs` assembles Vercel's Build Output API v3:

```
frontend/.vercel/output/
  config.json              assets from the filesystem, every page → the function
  static/                  the browser bundle (hashed assets)
  functions/ssr.func/      server.mjs + browser/ + an entry Vercel imports
```

**Why not just point Vercel at the build?** Because neither value of that
setting is correct, and both were tried in production on 22 September 2026:

| Setting | What Vercel served | Result |
|---|---|---|
| `outputDirectory: dist/mastande-frontend/browser` | the client bundle only | Static. `server.mjs` built and discarded every deploy, so room pages were client-rendered and unknown URLs could not carry a status. Its SPA fallback pointed at `/index.html`, which `cleanUrls` makes unreachable, so `/auth/login`, the portals and **every room link answered 404**. |
| *(unset)* | `dist/mastande-frontend` | The Angular preset reads `outputPath` from `angular.json`. `index.html` is one directory further down, so **every URL on the site 404'd**, `/` included. |

The Angular preset does not understand the `browser/` + `server/` split that
Angular 17+ emits. The Build Output API does not have to: it names what to
publish and how to route it.

Every page goes to the function, including the prerendered ones — `server.ts`
serves those from disk itself, with the right `Cache-Control`. That is
deliberate: development, `node server.mjs` and production then run the same
code path, which is what makes the SSR behaviour in `src/server.ts` worth
testing locally at all.

`scripts/verify-build.sh` assembles the artefact, checks its shape and its
routes, **boots the function entry and asks it for three URLs**. A deployment
that cannot serve its own board fails the build before it reaches you.

### What a render will wait for

Eight seconds, and then it gives up: `serverTimeoutInterceptor` puts a ceiling
on every server-side request to our own API. Browser requests are untouched.

Two things depend on it.

The **build** depends on it. `@angular/build` aborts a prerendered route after
30 seconds, and it does not fail that route alone — the worker pool is torn
down and every route still rendering fails with "Terminating worker thread".
So one hanging request during prerender fails the entire production build, and
the error names six routes and none of the cause. That is not a scenario: it
is what happened on every CI run from v1.73.0 to v1.75.1, because
`api.umastande.co.za` resolves on a GitHub runner to something that accepts the
connection and never replies. A refused connection had always been fine; a
silent one had never been tried.

The **site** depends on it too. The API sleeps when idle on its current plan.
Under the ceiling a room page answers `503` with `Retry-After: 120` while the
API wakes — an honest answer that Google retries, and never `404`, which asks
it to drop a room that exists. Over the ceiling nothing answers at all and the
function times out.

The number is a compromise between those two limits and is documented where it
is set. If the API moves to a plan that does not sleep, it can come down.

### Which hostname is the site

`www.umastande.co.za`, and `siteUrl` names it.

The apex is a CNAME-shaped problem: `www` points at Vercel and works, while
`umastande.co.za` still resolves to the old cPanel host, which answers
`301 → https://www.umastande.co.za/`. A canonical must name the URL that
answers, not one that redirects to it — otherwise every page in the index
carries a hop through an origin we do not control.

Nothing in the code cares which of the two it is. `allowedHosts()` adds the
apex/www counterpart of whatever `siteUrl` names, and `isCanonicalHost()`
accepts both, so a visitor or crawler arriving on either gets the real
robots.txt and a rendered page rather than `Disallow: /`. `verify-build.sh`
asserts that for both hostnames.

**If the apex is later pointed at Vercel** (an `A` record at the value Vercel's
Domains screen shows), nothing here needs changing: set the apex to redirect to
www in the Vercel project, and `siteUrl` stays correct. Flipping it the other
way is also a one-line change — but then check the apex actually serves before
merging it, because a canonical pointing at a host that 301s is worse than one
pointing at a host that answers.

### Hostnames

`server.ts` allows the domain in its environment file, plus whatever Vercel
says this deployment answers on: `VERCEL_URL`, `VERCEL_BRANCH_URL` and
`VERCEL_PROJECT_PRODUCTION_URL`. Nothing to configure.

This matters more than it sounds. Angular 21 answers **400** to a request
whose `Host` it does not recognise — measured, not assumed: on a preview
hostname a production build returned `400` with a 67-byte body for
`/auth/login` while the prerendered pages kept working, because those are
served before the engine sees them. A site that is half 400 and half fine is
worse than one that is plainly broken. `NG_ALLOWED_HOSTS` still adds hosts by
hand for anything the platform does not name, such as a custom staging domain.

**`SITE_CANONICAL_HOSTS`** — optional, comma-separated hostnames, and **not for
a deployment**. It tells the server that a hostname outside its environment file
is this site rather than a copy of it. Leave it unset everywhere: production and
staging already know their own domains, and a preview deployment is a copy and
should keep answering `Disallow: /`.

It exists for one caller. The Lighthouse `budgets` job serves the **production**
bundle on `localhost:4000` and audits it; `localhost` is not
`www.umastande.co.za`, so `isCanonicalHost()` correctly treated it as a copy,
robots.txt said `Disallow: /`, and Lighthouse scored all four audited URLs
blocked from indexing — `is-crawlable` 0 and `categories:seo` 0.66 against a
budget of 1.0, on every run from the day that job was written until 21 October
2026. Setting it is how a local audit asks the same question the live site
answers. It adds hostnames and never removes one, and it changes nothing else:
the `X-Robots-Tag` header and the page's own `robots` meta tag still keep a copy
out of an index whatever its robots.txt invites.

**`GOOGLE_SITE_VERIFICATION`** — optional. Set it to the exact filename Google Search Console
offers for HTML-file verification (`google<hash>.html`); `server.ts` then
serves that path with the body Google expects, derived from the name. No
rebuild, no committed file. Used instead of the DNS TXT method because zone
edits are not currently reaching this domain's authoritative nameservers.

**`INDEXNOW_KEY`** — optional, and must be set on BOTH the API (Render) and the
frontend (Vercel) to the SAME value. When present the API pings IndexNow (Bing,
Yandex, Seznam, Naver — never Google) the moment a room is published, and
`server.ts` serves the proof file at `/{key}.txt`. The key is not a secret; it
is published at that URL by design. 8–128 characters of `[a-zA-Z0-9-]`; generate
one with `node -e "console.log(require('crypto').randomUUID().replace(/-/g,''))"`.
Unset on either side = dormant (no pings, no key file), which is the safe
default. Google ignores IndexNow entirely — Search Console is the lever there.


### Environment variable

```
API_URL=https://<your-render-url>
```

Angular bakes environment values at build time, so `environment.staging.ts`

**Staging's API is the Render backend directly.** `environment.staging.ts` sets
`apiUrl` to `https://mastande-api.onrender.com` (the Render `mastande-api`
service) — no custom API subdomain is needed for staging; production uses
`https://api.umastande.co.za`. If `apiUrl` is wrong, every API call from staging
fails and the site looks completely broken rather than partly broken, which at
least makes it easy to spot.

```ts
// frontend/src/environments/environment.staging.ts
apiUrl: 'https://mastande-api.onrender.com',
imagekitUrl: 'https://ik.imagekit.io/l4on8rrpx',
```

---

## 5. No GitHub secrets needed

Render deploys from `render.yaml` on push and Vercel deploys from its own
project settings. Neither needs a token in GitHub, which is one fewer secret to
rotate and one fewer thing to get wrong.

CI still runs on every push — audits, type check, tests and build — but it does
not deploy.

### One repository variable, though

`Verify deployment` checks that staging is healthy, is serving the commit that
was just pushed, has a reachable database and refuses crawlers. It needs to be
told where staging is:

**Settings → Secrets and variables → Actions → Variables → New variable**

| Name | Value |
|---|---|
| `STAGING_API_HOST` | the staging host, e.g. `rentboard-api.onrender.com` — hostname only, no scheme, no trailing slash |

A variable, not a secret: it is a public hostname and it is more useful in the
logs than masked out.

**Leaving it unset means the check skips rather than fails**, and says so in
its output. That is deliberate — a red check nobody can act on trains people
to ignore the only signal this repository has that a deploy happened. It used
to try to infer this from DNS and could not: every `*.onrender.com` name
resolves whether or not a service exists behind it, so the inference was dead
code and the check ran against a host that served nothing.

Point it at the custom domain once that is attached to the service.

## 6. Migrate and seed

The backend workflow runs `prisma migrate deploy` automatically. **Not
`migrate dev`** — that is the right call, since `dev` can prompt for a reset and
would destroy data.

Once the first deploy succeeds, seed the reference data:

```bash
cd backend
DATABASE_URL="$NEON_POOLED" DIRECT_URL="$NEON_DIRECT" npx ts-node prisma/seed.ts
```

That creates places and house ads. Add the admin:

```bash
cd backend
DATABASE_URL="$NEON_POOLED" DIRECT_URL="$NEON_DIRECT" \
  ADMIN_EMAIL=you@yourdomain.co.za ADMIN_PASSWORD='<strong>' \
  npx ts-node prisma/seed.ts
```

Seeding runs from your laptop against Neon. Render is not involved and does not
need to exist yet — proving the schema against cloud Postgres before any
hosting is set up is worth doing on its own.

**Do not seed demo ads or launch codes on staging** unless you want them there —
both are opt-in flags and staging is where you show people the product.

---

## 7. Resend

1. Add your domain, set the SPF, DKIM and DMARC records at your registrar
2. Wait for verification
3. Add the webhook: `https://<api-url>/api/notifications/webhook/resend`,
   subscribed to `email.delivered`, `email.bounced`, `email.complained`
4. Copy the signing secret into `RESEND_WEBHOOK_SECRET`

Start DMARC at `p=none` and watch the reports before tightening, or you risk
silently dropping your own mail.

---

## 8. Prove it works

```bash
API=https://<your-render-url> \
FRONTEND_URL=https://staging-rentboard-za1.vercel.app \
./scripts/smoke-test.sh
```

The script creates real accounts using timestamped emails, so it is safe to run
repeatedly against staging. **Never run it against production.**

Then check by hand the things a smoke test cannot see:

- Request a magic link and confirm the email arrives and signs you in. This is
  the one most likely to fail first, and it fails silently
- Upload a room photo — ImageKit from a different origin is a new code path
- Open the board on a phone on mobile data, not just a narrow desktop window
- Sign in as admin and confirm `/admin` loads

---

## 8b. A note on fonts

Angular's `optimization.fonts` inlines Google Fonts at **build** time by
downloading the stylesheet. That makes the build require internet and fail
outright when the request is slow, proxied or blocked:

```
An unhandled exception occurred: Inlining of fonts failed.
```

It is disabled in the production configuration. Fonts load normally at runtime
via the `<link>` in index.html, which is where they were coming from anyway.

**Done, 25 October 2026 (v1.167.0).** The two families are self-hosted from
`frontend/src/assets/fonts` — latin and latin-ext subsets, OFL 1.1, provenance
in `OFL.txt` beside them. No visitor makes a request to `fonts.googleapis.com`
any more, so the cookie notice's "no third-party trackers" is now unambiguous
rather than merely true-in-the-narrow-sense: nothing exposes a visitor's IP to
Google, and two DNS lookups and two TLS handshakes are off the critical path.

What actually forced it was layout shift, not privacy. `display=swap` paints in
the fallback and reflows when the files land; the live board measured
**CLS 0.071** with Lighthouse naming "Web font loaded" against the hero stats
and the trust strip. The faces declare `font-display: optional` now, which
decides the layout once — the face is used from first paint if the file is
there, and this page view keeps the fallback if it is not.

⚠️ The trade is real and deliberate: a first-time visitor on a bad connection
reads the board in Georgia and the system sans. They get the brand faces from
the second page view, out of cache.

### Render: leave Root Directory empty

`render.yaml` already sets `dockerContext: ./backend`. Setting **Root
Directory** to `backend` in the dashboard as well makes Render look for
`backend/backend` and fail at checkout, before any build output:

```
error: invalid local: resolve : lstat /opt/render/project/src/backend/backend
```

If the service was created by hand before the Blueprint, that field is likely
still set. Clear it.

## 9. What will probably break first

In roughly this order:

1. **CORS.** `FRONTEND_URL` must match the Vercel URL exactly, including
   `https://` and no trailing slash
2. **Emails not arriving.** Almost always DNS not yet propagated, or
   `RESEND_FROM` on an unverified domain
3. **Images 404.** `IMAGEKIT_URL_ENDPOINT` on the backend must match
   `imagekitUrl` in the frontend environment — this bit us on day one locally
4. **Prerendered pages showing stale or empty data.** The board is prerendered;
   anything fetched in `ngOnInit` at build time bakes in whatever the API
   returned then. Ad slots already use `afterNextRender` for exactly this reason
   takes several seconds, which reads as broken

---

## 10. Before production

Staging and production are separate environments with separate databases and
separate secrets. When you promote:

- `PAYFAST_SANDBOX=false` and live PayFast credentials
- A real domain, not the Vercel subdomain
- `SEED_DEMO_ADS` and `SEED_LAUNCH_CODES` deliberately off unless wanted
- The legal placeholders filled in and the pages reviewed
- The Information Regulator registration done

That last one is not a technical blocker but it is a legal one, and it takes
longer than any of the above.
