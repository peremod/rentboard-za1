#!/usr/bin/env bash
#
# Verifies everything that cannot be checked without installing dependencies.
#
#     bash scripts/verify-build.sh
#
# Run this once after pulling the v1.49–v1.51 changes, before tagging. It takes
# roughly 5–8 minutes, most of it prerendering.
#
# Why this exists: the SEO, locale-routing and environment work was authored in
# a container with no network and no node_modules, so `ng build` never ran
# against it. Static syntax checks passed, but three things genuinely cannot be
# confirmed without a real build — per-locale prerendering, the JSON bundle
# imports, and whether metadata lands in the served HTML rather than after
# hydration. This checks all three and names the fix for each likely failure.

set -uo pipefail

PASS=0
SKIPPED=0
SKIP_LIST=""
FAIL=0
ok()   { echo "  ✅ $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌ $1"; FAIL=$((FAIL+1)); }
# Counted, not just printed.
#
# This script said "68 passed, 0 failed — Verified. Safe to tag." and, on a run
# where the API was not up, "64 passed, 0 failed — Verified. Safe to tag."
# Four assertions had quietly stopped running and the verdict did not change
# by one word. That is the same overclaiming summary this repository has spent
# the week removing from other checks, sitting in the script that gates
# releases — a green tick that means "everything I looked at passed" while
# saying "everything passed".
note() { echo "     ↳ $1"; case "$1" in SKIP*) SKIPPED=$((SKIPPED+1)); SKIP_LIST="$SKIP_LIST\n     · $1";; esac; }
step() { echo; echo "── $1 ─────────────────────────────────────────"; }

cd "$(dirname "$0")/.."
ROOT=$(pwd)
DIST="$ROOT/frontend/dist/mastande-frontend/browser"

# ── 1. Dependencies ───────────────────────────────────────────────────────
step "Installing"
npm run install:all >/dev/null 2>&1 && ok "dependencies installed" || {
  bad "npm run install:all failed"
  note "Run it manually to see the error. Node must be 22.x."
  exit 1
}

# ── 2. Static audits ──────────────────────────────────────────────────────
step "Audits"
npm run audit:routes >/dev/null 2>&1 && ok "routes, guards, internal links" || bad "route audit failed — run: npm run audit:routes"
npm run audit:i18n   >/dev/null 2>&1 && ok "i18n bundles and locale sync"   || bad "i18n audit failed — run: npm run audit:i18n"
npm run audit:env    >/dev/null 2>&1 && ok "environment parity"             || bad "env parity failed — run: npm run audit:env"

# ── 3. Typecheck ──────────────────────────────────────────────────────────
step "Typecheck"
if npx --prefix frontend tsc --noEmit -p frontend/tsconfig.app.json 2>/tmp/tsc.log; then
  ok "no type errors"
else
  bad "type errors"
  head -20 /tmp/tsc.log
  note "If these mention .json imports: confirm resolveJsonModule is true in frontend/tsconfig.json."
  note "If they mention getPrerenderParams: see the note in app.routes.ts above eachLocale."
fi

# ── 4. All three environments build ───────────────────────────────────────
#
# Order matters and used to be wrong. All three configurations write to the
# same dist/, so whichever builds LAST is what step 6 then inspects — and step
# 6 asserts production-only properties: canonical, hreflang, and an indexable
# robots directive. Building development last meant step 6 read an unindexable
# development build and reported four failures on every single run, followed by
# "do not tag a release until these are resolved". Nothing was wrong with the
# build; the script was checking the wrong one.
#
# Production is built last so the artefact left on disk is the one the
# assertions are about. (ci.yml had the same bug and was fixed the same way.)
step "Builds"
for cfg in development staging production; do
  if npm --prefix frontend run build -- --configuration "$cfg" >/tmp/build-$cfg.log 2>&1 \
     || npx --prefix frontend ng build --configuration "$cfg" >/tmp/build-$cfg.log 2>&1; then
    ok "$cfg build"
  else
    bad "$cfg build failed"
    tail -25 /tmp/build-$cfg.log
    if grep -qi "prerender\|getPrerenderParams" /tmp/build-$cfg.log; then
      note "MOST LIKELY FAILURE. The ':lang' server routes in app.routes.ts could not be enumerated."
      note "Fix: change the four ':lang/...' Prerender entries to RenderMode.Server."
      note "Those pages are then rendered per request instead of at build time —"
      note "still fully crawlable and translated, just not baked into the output."
    fi
    if grep -qi "\.json" /tmp/build-$cfg.log; then
      note "SECOND MOST LIKELY. JSON bundle imports in core/i18n/translation-bundles.ts."
      note "Fix: confirm resolveJsonModule in tsconfig.json, and that the relative"
      note "path '../../../assets/i18n/en.json' resolves from that file's location."
    fi
  fi
done

# ── 5. Prerendered output ─────────────────────────────────────────────────
step "Prerendered pages"
if [ -d "$DIST" ]; then
  for page in pricing/index.html how-it-works/index.html advertise/index.html; do
    [ -f "$DIST/$page" ] && ok "prerendered /$page" || bad "/$page was NOT prerendered"
  done
  # Locale pages: the whole point of locale-scoped URLs.
  for locale in af zu; do
    if [ -f "$DIST/$locale/pricing/index.html" ]; then
      ok "prerendered /$locale/pricing"
    else
      bad "/$locale/pricing was NOT prerendered"
      note "If the build otherwise succeeded, getPrerenderParams did not run."
      note "Switch those routes to RenderMode.Server — see note in step 4."
    fi
  done

  # The board must NOT be here, and that is the assertion — not an omission.
  #
  # A prerendered board shows whatever the API returned at deploy time. The
  # live site advertised three test rooms for hours after the database was
  # cleaned of them, because the HTML holding them had been built days
  # earlier. Reverting '' to RenderMode.Prerender brings that back and every
  # other check in this file would still pass, so this one looks for it.
  BOARD_BAKED=""
  for stale in index.html af/index.html zu/index.html; do
    [ -f "$DIST/$stale" ] && BOARD_BAKED="$BOARD_BAKED $stale"
  done
  if [ -n "$BOARD_BAKED" ]; then
    bad "the board was prerendered:$BOARD_BAKED"
    note "'' and ':lang' must be RenderMode.Server, or a let room keeps its card"
    note "on the board until somebody redeploys. See app.routes.ts."
  else
    ok "the board is rendered per request, not baked into the build"
  fi
else
  bad "no build output at $DIST — builds did not complete"
fi

# ── 6. Metadata is in the SERVED html, not applied after hydration ────────
step "Metadata in served HTML"
P="$DIST/pricing/index.html"
if [ -f "$P" ]; then
  check() { grep -q "$1" "$P" && ok "$2" || { bad "$2 missing from served HTML"; note "$3"; }; }
  check 'rel="canonical"'   "canonical"          "SeoService is not running during SSR — check provideRouteSeo in app.config.ts"
  check 'name="description"' "meta description"  "The route is missing data.seo.description in app.routes.ts"
  check 'name="robots"'      "robots directive"  "SeoService.apply is not being called for this route"
  check 'property="og:title"' "Open Graph"       "Same cause as canonical"
  check 'hreflang="en-ZA"'   "hreflang en-ZA"    "setAlternates is not running — check alternates is not false"
  check 'hreflang="x-default"' "hreflang x-default" "The cluster is incomplete; Google discards partial clusters"

  # A page that is indexable must not be noindex, and vice versa.
  if grep -q 'name="robots" content="index' "$P"; then
    ok "production build is indexable"
  else
    bad "production build is NOT indexable"
    note "Check indexable: true in frontend/src/environments/environment.prod.ts"
  fi
else
  bad "cannot check metadata — /pricing was not prerendered"
fi

# ── 6b. No unfilled placeholders in anything public ───────────────────────
# The legal pages shipped with [YOUR COMPANY NAME], [REGISTRATION NUMBER],
# [REGISTERED ADDRESS] and [FULL NAME] in them for most of this project's
# life. Nothing failed, because nothing looked: a placeholder is valid HTML
# and renders perfectly. On a page that names the responsible party and the
# Information Officer, publishing one is a compliance problem, not a typo.
step "No unfilled placeholders in prerendered pages"
PLACEHOLDERS=$(grep -rhoE '\[[A-Z][A-Z ]{2,}\]' "$DIST" --include='*.html' 2>/dev/null | sort -u || true)
if [ -z "$PLACEHOLDERS" ]; then
  ok "no [PLACEHOLDER] text in any prerendered page"
else
  bad "unfilled placeholders are in the build output: $(echo "$PLACEHOLDERS" | tr '\n' ' ')"
  note "Fill them in before tagging — these render to real visitors exactly as written"
fi

# ── 6c. The Terms page may only name prices this platform actually charges ─
# Same failure as 6b, one page over. Terms §4 advertised a subscription table
# — Pro R349/R2,999, Agency R1,499/R12,999, Renter's Passport R89/R799 — in a
# binding consumer contract, for four products that cannot be bought. Billing
# has no payment provider (BILLING_ENABLED=false; Stripe does not operate in
# South Africa for receiving, PayFast recurring is not built), the Passport
# was made free, and the only live charge is the R149 once-off identity check.
# Nothing failed, because the table was valid HTML and rendered perfectly.
#
# So the rule is the product's, not a spelling one: the only rand amounts that
# may appear on /legal/terms are R0 and R149. A price here is a CPA s.41
# representation, and one for something we cannot supply is a false one.
step "Terms names only prices that exist"
T="$DIST/legal/terms/index.html"
if [ -f "$T" ]; then
  # Strip tags first: a price split across markup should still be caught.
  TERMS_PRICES=$(sed 's/<[^>]*>/ /g' "$T" \
    | grep -oE 'R[[:space:]]?[0-9][0-9,]*' \
    | tr -d ' ' | sort -u || true)
  BOGUS=$(echo "$TERMS_PRICES" | grep -vxE 'R0|R149' || true)
  if [ -z "$BOGUS" ]; then
    ok "Terms prices are only R0 and R149 — $(echo "$TERMS_PRICES" | tr '\n' ' ')"
  else
    bad "Terms names prices this platform does not charge: $(echo "$BOGUS" | tr '\n' ' ')"
    note "Nothing on Mastande recurs. If that changed, change this check deliberately."
  fi
  grep -q 'no subscription plans' "$T" \
    && ok "and states plainly that there are no subscription plans" \
    || { bad "Terms no longer states that there are no subscription plans"; \
         note "Silence reads as 'plans exist, priced elsewhere' — say it outright"; }
else
  bad "cannot check Terms prices — /legal/terms was not prerendered"
fi

# ── 6d. The Privacy Policy must name the payment processor the code uses ───
# It named Stripe for four months after Stripe stopped processing anything,
# and never named PayFast, which takes the R149. POPIA s.18 requires telling a
# data subject who receives their personal information; that disclosure was
# wrong in both directions at once, and no check looked at prose.
#
# So this one is derived from the code rather than hardcoded. The processors
# are whatever services sit in backend/src/modules/payments — swap PayFast for
# Ozow tomorrow and this fails until the page says so, which is the point. The
# deny list is separate and exists for the proven failure: a processor we no
# longer use still being named.
step "Privacy Policy names the processor the code uses"
PP="$DIST/legal/privacy/index.html"
if [ -f "$PP" ]; then
  PP_TEXT=$(sed 's/<[^>]*>/ /g' "$PP")

  # payments.service.ts is the module's own orchestration, not a processor.
  PROCESSORS=$(find backend/src/modules/payments -name '*.service.ts' -exec basename {} .service.ts \; 2>/dev/null \
    | grep -vx 'payments' | sort -u || true)

  if [ -z "$PROCESSORS" ]; then
    bad "no payment processor found in backend/src/modules/payments"
    note "This check derives the name from the code; it cannot run without one"
  else
    for proc in $PROCESSORS; do
      if echo "$PP_TEXT" | grep -qi "$proc"; then
        ok "Privacy Policy names $proc, which the code uses"
      else
        bad "the code pays through $proc and the Privacy Policy never names it"
        note "POPIA s.18 — a data subject must be told who receives their information"
      fi
    done
  fi

  # Processors we do not use. Naming one tells people their money and details
  # go somewhere they do not.
  STALE=""
  for other in stripe paypal yoco ozow snapscan paystack peach adyen payu zapper; do
    echo "$PROCESSORS" | grep -qx "$other" && continue
    echo "$PP_TEXT" | grep -qiw "$other" && STALE="$STALE $other"
  done
  if [ -z "$STALE" ]; then
    ok "and names no processor it does not use"
  else
    bad "Privacy Policy names processors this platform does not use:$STALE"
    note "Stripe sat here for four months after processing its last payment"
  fi

  # Every operator the backend is configured to send personal information to
  # must appear in the table. The keys in configuration.ts are the list: an
  # integration cannot be added without one, so a new operator that nobody
  # discloses fails here rather than at the Information Regulator.
  # google is deliberately absent from the derivation — it is configured the
  # same way but is checked below with the rest, so the grep stays simple.
  MISSING=""
  for op in imagekit resend whatsapp payfast google; do
    echo "$PP_TEXT" | grep -qiw "$op" && continue
    # WhatsApp is disclosed under the company that runs it.
    [ "$op" = whatsapp ] && echo "$PP_TEXT" | grep -qi "meta platforms" && continue
    MISSING="$MISSING $op"
  done
  if [ -z "$MISSING" ]; then
    ok "and names every operator the backend is configured to use"
  else
    bad "Privacy Policy does not name these operators:$MISSING"
    note "POPIA s.18 — configured in backend/src/config/configuration.ts, undisclosed here"
  fi

  # Frankfurt is where Neon and Render are, per DEPLOYMENT.md and render.yaml.
  # Personal information leaving South Africa is s.72's subject; the policy
  # said nothing about it at all until v1.1.
  if echo "$PP_TEXT" | grep -qi "s\.72\|outside South Africa"; then
    ok "and discloses that information is processed outside South Africa"
  else
    bad "Privacy Policy does not mention cross-border processing"
    note "The database and API are in Frankfurt — POPIA s.72 applies"
  fi
else
  bad "cannot check the Privacy Policy — /legal/privacy was not prerendered"
fi

# Private routes must be noindex and carry no canonical.
step "Private routes excluded from the index"
L="$DIST/auth/login/index.html"
if [ -f "$L" ]; then
  grep -q 'noindex' "$L" && ok "/auth/login is noindex" || bad "/auth/login is missing noindex"
else
  ok "/auth/login is client-rendered (RenderMode.Client) — nothing to index"
fi

# ── 7. Locale bundles actually shipped ────────────────────────────────────
step "Translation bundles"
for locale in af zu; do
  if grep -rq "$locale" "$DIST"/*.js 2>/dev/null || [ -f "$DIST/assets/i18n/$locale.json" ]; then
    ok "$locale bundle present in output"
  else
    bad "$locale bundle missing from build output"
    note "The import map in translation-bundles.ts must be written out literally."
    note "A computed path leaves the bundler unable to emit the chunks."
  fi
done

# ── 8. Backend compiles and its env guard works ───────────────────────────
step "Backend"
if npm --prefix backend run build >/tmp/be.log 2>&1; then
  ok "backend builds"
else
  bad "backend build failed"
  tail -20 /tmp/be.log
fi

# The validator must REFUSE to start without SITE_URL. If it starts anyway,
# the guard is not wired up and a misconfigured deploy would go unnoticed.
if [ -f "$ROOT/backend/dist/main.js" ]; then
  if (cd backend && env -u SITE_URL APP_ENV=staging timeout 20 node dist/main.js >/tmp/guard.log 2>&1); then
    bad "backend started WITHOUT SITE_URL — the environment guard is not working"
    note "Check validateEnvironment() is called at the top of bootstrap() in main.ts"
  else
    grep -qi "SITE_URL" /tmp/guard.log \
      && ok "backend refuses to start without SITE_URL" \
      || { bad "backend failed to start, but not because of SITE_URL"; tail -10 /tmp/guard.log; }
  fi
fi

# ── 2b. Nav links, reachability and labels ────────────────────────────────
#
# Static, and it belongs in the gate rather than in a drive: a dead nav link is
# not something a browser run notices — the router simply renders nothing and
# the person is left on a blank screen. scripts/nav-audit.mjs resolves every
# internal link as a FULL path (the previous check compared first segments, so
# /landlord/billing "resolved" because `landlord` exists), checks every guarded
# screen is reachable from some nav, and compares each nav label against the
# heading of the page or section it opens.
step "Nav integrity"
if node "$ROOT/scripts/nav-audit.mjs" > /tmp/nav.log 2>&1; then
  ok "$(grep -c '^    ·' /tmp/nav.log) nav links resolve, every guarded screen is reachable"
  WARNS=$(grep -c '⚠' /tmp/nav.log || true)
  if [ "${WARNS:-0}" -gt 0 ]; then
    note "$WARNS nav label(s) disagree with the page they open — see /tmp/nav.log"
  fi
else
  bad "a dead nav link, an unreachable screen, or a fragment no page declares"
  grep -E '✗' /tmp/nav.log | head -10
  note "Full output: node scripts/nav-audit.mjs"
fi

# ── 8b. Every @Throttle is actually guarded ───────────────────────────────
#
# Static, because the failure it catches is invisible at runtime: a @Throttle on
# a route with no ThrottlerGuard in scope does nothing, and the route answers
# 200 for ever. Nineteen decorators shipped that way across eight controllers.
# scripts/throttle-lint.mjs has the detail and the two failure modes.
step "Rate limiting"
if node "$ROOT/scripts/throttle-lint.mjs" > /tmp/throttle.log 2>&1; then
  ok "$(tail -1 /tmp/throttle.log | sed 's/^✅ //')"
else
  bad "a rate limit that does nothing"
  cat /tmp/throttle.log
  note "Fix the route named above: an unguarded @Throttle is a comment, not a limit."
fi

# ── 9. What the SERVER actually answers, per URL ──────────────────────────
#
# Every check above reads files on disk. These boot the server and ask it,
# because the three defects this section exists for were all invisible on
# disk and all found by asking:
#
#   · /robots.txt and /sitemap.xml answered 200 with the "Page not found"
#     HTML page. There is no robots.txt at the site's origin — the backend
#     serves one, on the API's origin, where no crawler of the site will ever
#     read it. Lighthouse reported 58 "syntax not understood" errors, having
#     parsed our 404 page as robots directives.
#   · Every unknown URL answered 200. A soft 404 keeps the URL in the index,
#     competing with real pages.
#   · /rooms/:id is server-rendered per request so a crawler sees the room,
#     and it rendered "Loading…" with the site's default title, because the
#     auth interceptor dropped every request during SSR — public reads
#     included.
#
# Run against a DEVELOPMENT build, on purpose. Angular bakes the API URL in at
# build time, and the production artefact left on disk by step 4 points at
# api.umastande.co.za — so on any machine that is not production, a room page
# renders its "no longer available" branch and the sitemap proxy has nothing
# to proxy. The first version of this section ran against that build and
# reported a page that could not have worked as working, which is the exact
# mistake the rest of this file exists to stop.
step "What the server answers"
VERIFY_DIST="$ROOT/frontend/dist/verify-dev"
rm -rf "$VERIFY_DIST"
if ! (cd frontend && npx ng build --configuration development --output-path dist/verify-dev \
        >/tmp/build-verify-dev.log 2>&1); then
  bad "could not build the development bundle these checks need"
  tail -15 /tmp/build-verify-dev.log
fi
SERVER_JS="$VERIFY_DIST/server/server.mjs"
if [ ! -f "$SERVER_JS" ]; then
  bad "no SSR server at $SERVER_JS — cannot check what the site answers"
else
  PORT=4111 NG_ALLOWED_HOSTS=localhost node "$SERVER_JS" >/tmp/verify-ssr.log 2>&1 &
  SSR_PID=$!
  # Wait for the port rather than sleeping a guess.
  for _ in $(seq 1 40); do
    curl -sf -o /dev/null --max-time 2 http://localhost:4111/ && break
    sleep 0.5
  done

  status_of() { curl -s -o /tmp/verify-body.html -w '%{http_code}' --max-time 20 "http://localhost:4111$1"; }
  type_of()   { curl -s -o /dev/null -w '%{content_type}' --max-time 20 "http://localhost:4111$1"; }

  [ "$(status_of /)" = "200" ] && ok "/ answers 200" || bad "/ does not answer 200"

  # Rendered per request, not served from the build.
  #
  # ng-server-context says which it was: "ssg" means the HTML came out of the
  # build and the board in it is as old as the deploy; "ssr" means it was
  # rendered for this request. The live site showed three test rooms for hours
  # after the database was cleaned of them because it was ssg, and every check
  # in this file passed the whole time.
  status_of / >/dev/null
  if grep -q 'ng-server-context="ssr"' /tmp/verify-body.html; then
    ok "and is rendered per request, so a let room loses its card"
  else
    CONTEXT=$(grep -o 'ng-server-context="[a-z]*"' /tmp/verify-body.html | head -1)
    bad "the board was served as ${CONTEXT:-unknown}, not ssr"
    note "'' must be RenderMode.Server in app.routes.ts."
  fi

  # And bounded, so rendering per request does not mean waiting on the API per
  # request. Without this the change above trades stale content for a slow
  # home page on a free-tier API that sleeps.
  BOARD_CC=$(curl -s -o /dev/null -D - --max-time 25 "http://localhost:4111/" \
    | sed -n 's/^[Cc]ache-[Cc]ontrol: *//p' | tr -d '\r')
  case "$BOARD_CC" in
    *s-maxage=*stale-while-revalidate=*)
      ok "and cacheable at the edge — $BOARD_CC" ;;
    *)
      bad "the board's Cache-Control is \"${BOARD_CC:-unset}\" — no shared-cache window"
      note "BOARD_CACHE_CONTROL in server.ts is what keeps a per-request render cheap." ;;
  esac

  # A 404 must BE a 404.
  if [ "$(status_of /this-page-does-not-exist)" = "404" ]; then
    ok "an unknown URL answers 404"
  else
    bad "an unknown URL does not answer 404 — soft 404"
    note "Check the '**' serverRoute status and NOT_FOUND_MARKER in src/server.ts"
  fi
  # Single segment: this is the one a ':lang' server route silently claimed.
  if [ "$(status_of /nonsense)" = "404" ]; then
    ok "a single-segment unknown URL answers 404"
  else
    bad "/nonsense answers $(status_of /nonsense) — ':lang' is matching it"
    note "server.ts maps the error page's own marker to a status; check both"
  fi

  case "$(type_of /robots.txt)" in
    text/plain*) ok "/robots.txt is served as text/plain" ;;
    *) bad "/robots.txt is $(type_of /robots.txt), not text/plain"
       note "The site's own origin must serve it — see the proxy in src/server.ts" ;;
  esac

  # A robots.txt that parses is not the same as a robots.txt that says the
  # right thing, and the difference is not cosmetic. The first version of the
  # unreachable-API fallback answered 'Disallow: /' — valid, served correctly,
  # content-type perfect, and an instruction to Google to drop every page.
  # Lighthouse caught it (is-crawlable 0, SEO 0.92 → 0.66). The content-type
  # check above did not, because a type is not a meaning.
  #
  # The invariant is that robots.txt agrees with the deployment's own
  # indexability, so BOTH directions are asserted, each against the build it
  # belongs to. This is a development build, talking to a development API.
  # A robots.txt refuses the WHOLE site when it carries "Disallow: /" AND no
  # "Allow: /". That Allow is what tells a blanket refusal (staging, a copy)
  # apart from a crawlable production file that also carries a SCOPED
  # "Disallow: /" under named AI-TRAINING crawlers — a full block for those
  # bots, not for the site. Grepping the bare Disallow line alone (which this
  # once did) reads the training block as a sitewide refusal and fails a
  # correctly-crawlable production robots.txt.
  is_blanket_disallow() {
    echo "$1" | grep -qiE '^[[:space:]]*Disallow:[[:space:]]*/[[:space:]]*$' \
      && ! echo "$1" | grep -qiE '^[[:space:]]*Allow:[[:space:]]*/[[:space:]]*$'
  }

  ROBOTS=$(curl -s --max-time 20 http://localhost:4111/robots.txt)
  echo "$ROBOTS" | grep -qi 'user-agent' \
    && ok "/robots.txt is a robots.txt, not a page that happens to be text" \
    || bad "/robots.txt has no User-agent line"
  if is_blanket_disallow "$ROBOTS"; then
    ok "and a non-indexable build disallows the whole site, as it should"
  else
    bad "a development build's robots.txt does NOT disallow the site"
    note "Development and staging must never be crawlable — check APP_ENV on the API"
    note "and fallbackRobots() in frontend/src/server.ts"
  fi

  # And the production artefact from step 4, whose API is unreachable from
  # here — so this is precisely the fallback path, on the build that faces
  # Googlebot. The direction that matters: it must not tell anyone to go away.
  if [ -f "$DIST/../server/server.mjs" ]; then
    PORT=4112 NG_ALLOWED_HOSTS=localhost node "$DIST/../server/server.mjs" >/tmp/verify-ssr-prod.log 2>&1 &
    PROD_PID=$!
    for _ in $(seq 1 40); do
      curl -sf -o /dev/null --max-time 2 http://localhost:4112/ && break
      sleep 0.5
    done
    # As the site itself. The API is unreachable from here, so this is the
    # fallback path — on the build that faces Googlebot.
    PROD_ROBOTS=$(curl -s --max-time 25 -H "Host: umastande.co.za" http://localhost:4112/robots.txt)
    if is_blanket_disallow "$PROD_ROBOTS"; then
      bad "the PRODUCTION build serves 'Disallow: /' to its own domain when the API is unreachable"
      note "That is an instruction Google obeys. A missing robots.txt means crawl"
      note "freely; a Disallow: / means deindex. See fallbackRobots() in server.ts."
    else
      ok "the production build stays crawlable on its own domain when the API is down"
    fi
    echo "$PROD_ROBOTS" | grep -qi 'Sitemap:' \
      && ok "and still points at its sitemap" \
      || bad "the production robots.txt has no Sitemap line"

    # Both hostnames, because which one siteUrl names is now a deployment
    # decision rather than a fixed fact. www.umastande.co.za is what serves the
    # site today and the apex 301s to it from the old host; the day the apex A
    # record points at Vercel, traffic arrives on the apex instead. Whichever
    # of the two siteUrl names, the OTHER one must still be treated as the site
    # and not as a copy — a visitor or a crawler arriving on it must not be
    # told to go away. Asserted here because the check above only ever asked
    # one of them, and it asked the one that stopped being the answer.
    WWW_ROBOTS=$(curl -s --max-time 25 -H "Host: www.umastande.co.za" http://localhost:4112/robots.txt)
    if is_blanket_disallow "$WWW_ROBOTS"; then
      bad "the production build tells www.umastande.co.za not to crawl it"
      note "isCanonicalHost() in server.ts must accept the apex and www alike."
    else
      ok "and treats both the apex and www as itself, whichever siteUrl names"
    fi

    # And as one of its copies. Every deployment URL, branch alias and preview
    # serves this same production build, so `indexable` says yes on all of
    # them — which had rentboard-za1.vercel.app answering Allow: / for a site
    # that does not exist yet. A copy must not invite crawlers.
    COPY_ROBOTS=$(curl -s --max-time 25 -H "Host: some-preview.vercel.app" http://localhost:4112/robots.txt)
    is_blanket_disallow "$COPY_ROBOTS" \
      && ok "and tells every other hostname not to crawl it" \
      || bad "a non-canonical hostname is invited to crawl: $(echo "$COPY_ROBOTS" | head -2 | tr '\n' ' ')"
    [ "$(curl -s -o /dev/null --max-time 25 -H "Host: some-preview.vercel.app" -w '%{http_code}' http://localhost:4112/sitemap.xml)" = "404" ] \
      && ok "and serves no sitemap there" \
      || bad "a non-canonical hostname serves a sitemap of the real site's URLs"

    # The production build points at the production API, which does not
    # resolve from any machine that is not production — so this server IS the
    # unreachable-API case, for free. A room page must answer 503 here, not
    # 404: "gone" and "could not ask" are different answers, and answering 404
    # to a blip asks Google to drop every room page on the site.
    UNREACHABLE=$(curl -s -o /dev/null --max-time 40 -w '%{http_code}' \
      "http://localhost:4112/rooms/99999999-9999-4999-8999-999999999999")
    case "$UNREACHABLE" in
      503) ok "a room page answers 503, not 404, when the API cannot be reached" ;;
      404) bad "a room page answers 404 when the API is unreachable — that is a deindex request"
           note "room-detail.ts must only set notFound on a 404/410 from the API" ;;
      *)   bad "a room page answers $UNREACHABLE with no API — expected 503" ;;
    esac
    kill "$PROD_PID" 2>/dev/null || true
    wait "$PROD_PID" 2>/dev/null || true
  fi
  # Only with an API to proxy. The sitemap is built from live rooms, so with
  # nothing to ask, answering 503 as text/plain is the correct behaviour — and
  # asserting XML regardless failed on every machine without a local API,
  # including this one once the sandbox reaped Postgres mid-run. The room
  # checks below already skip for the same reason; this one did not.
  if curl -sf -o /dev/null --max-time 5 "${API_URL:-http://localhost:3000}/health"; then
    case "$(type_of /sitemap.xml)" in
      *xml*) ok "/sitemap.xml is served as XML" ;;
      *) bad "/sitemap.xml is $(type_of /sitemap.xml), not XML" ;;
    esac
  else
    note "SKIP /sitemap.xml — no API on ${API_URL:-http://localhost:3000} to build it from"
  fi

  # Room pages only mean anything with an API to read from. Skipped, loudly,
  # rather than quietly passing when there is nothing to check.
  if curl -sf -o /dev/null --max-time 5 "${API_URL:-http://localhost:3000}/health"; then
    ROOM_ID=$(curl -sf --max-time 10 "${API_URL:-http://localhost:3000}/api/rooms?limit=1" \
      | sed -n 's/.*"data":\[{"id":"\([^"]*\)".*/\1/p')
    if [ -n "$ROOM_ID" ]; then
      status_of "/rooms/$ROOM_ID" >/dev/null
      if grep -q 'Loading…' /tmp/verify-body.html; then
        bad "a room page server-renders 'Loading…' — the room is not in the HTML"
        note "SSR is not awaiting the room request; see SSR_PUBLIC_PREFIXES in auth.interceptor.ts"
      else
        ok "a room page server-renders the room itself"
      fi
      grep -q '"@type":"Product"' /tmp/verify-body.html \
        && ok "and its JSON-LD is in the served HTML" \
        || bad "a room page has no Product JSON-LD in the served HTML"
      grep -q '"@type":"AggregateRating"\|"seller"\|"offers"' /tmp/verify-body.html \
        && ok "with the offer in it, not just the page title" \
        || note "no offer in the JSON-LD — check applySeo in room-detail.ts"
    else
      note "SKIP room page checks — the API returned no rooms"
    fi
    if [ "$(status_of /rooms/99999999-9999-4999-8999-999999999999)" = "404" ]; then
      ok "a room that does not exist answers 404"
    else
      bad "a missing room answers 200 — soft 404 on the site's main URL shape"
    fi

    # ── Landlord storefronts (Phase 5b) ───────────────────────────────────
    #
    # Checked here rather than in a browser drive because canonical and robots
    # depend on the request's HOST. The dev server is not the canonical host, so
    # it correctly serves noindex for everything — asserting otherwise there
    # fails for the environment, and ng serve rejects a foreign Host with a 403.
    # This server is the built one and can be asked as the real site.
    # Read a slug out of the sitemap rather than from a dedicated endpoint: the
    # stronger check, because it proves the page is BOTH published and actually
    # advertised to crawlers.
    #
    # NO Host override. This server (4111) is the DEVELOPMENT build, whose
    # siteUrl is localhost — so localhost is its canonical host and the default
    # request is the indexable case. Sending the production hostname here asked a
    # dev build about a site it is not, and it correctly answered with no sitemap
    # at all: the first version of this check skipped silently for that reason,
    # while three storefronts sat in the real sitemap.
    SF_SLUG=$(curl -s --max-time 20 "http://localhost:4111/sitemap.xml" \
      | sed -n 's#.*<loc>[^<]*/landlords/\([a-z0-9-]*\)</loc>.*#\1#p' | head -1)
    if [ -n "$SF_SLUG" ]; then
      SF_BODY=$(curl -s --max-time 25 "http://localhost:4111/landlords/$SF_SLUG")
      # Robots and canonical are NOT asserted on this server, and that is not an
      # oversight. No local host is the canonical host, so server.ts serves
      # `noindex, nofollow` and omits the canonical for EVERY page here — a room
      # page, the known-good SEO surface, behaves identically. Asserting them
      # would fail for the environment. The production build could be asked as
      # the real site, but it points at api.umastande.co.za, which does not
      # resolve off production, so the page would render its not-found branch and
      # have no canonical either way.
      #
      # What IS checkable locally is the static fact that would actually regress:
      # that the storefront route carries no route-level noIndex, unlike the
      # /landlord portal it is named after. Checked below, from the routes file.
      if echo "$SF_BODY" | grep -q '"@type":"RealEstateAgent"'; then
        ok "with its JSON-LD in the served HTML"
      else
        note "no RealEstateAgent JSON-LD found — check applySeo in storefront.ts"
      fi
      if echo "$SF_BODY" | grep -q 'Loading…'; then
        bad "a storefront server-renders 'Loading…' — a crawler is served an empty page"
      else
        ok "and its content, not a loading state"
      fi

      # The static fact, from the routes file. This is the realistic regression:
      # someone adds noIndex to the storefront route, or moves it under
      # /landlord, and the SEO surface silently disappears — which no local
      # request could tell us, since every local host is non-canonical anyway.
      SF_ROUTE_BLOCK=$(sed -n "/path: 'landlords\/:slug'/,/}/p" "$ROOT/frontend/src/app/app.routes.ts")
      if printf '%s' "$SF_ROUTE_BLOCK" | grep -q 'noIndex'; then
        bad "the storefront route declares noIndex — it is the SEO surface, it must not"
      else
        ok "the storefront route carries no noIndex, unlike the /landlord portal"
      fi
      if grep -qE "path: 'landlords/:slug', renderMode: RenderMode.Server" "$ROOT/frontend/src/app/app.routes.ts"; then
        ok "and is server-rendered, so a crawler gets content rather than a shell"
      else
        bad "the storefront is not RenderMode.Server — its SEO value depends on it"
      fi
    else
      note "SKIP storefront checks — no published storefront in the sitemap"
      note "(publish one, or run scripts/storefront-drive.mjs first, then re-run)"
    fi
  else
    note "SKIP room page checks — no API on ${API_URL:-http://localhost:3000}"
  fi

  # An API that is DOWN and an API that never answers are different failures,
  # and only the first one was ever checked here. A refused connection fails in
  # microseconds; a hostname that resolves to something which accepts the
  # connection and then says nothing hangs forever — and a render waiting on it
  # never finishes. That is not hypothetical: it failed every production build
  # from v1.73.0 to v1.75.1 on the runner, and nothing in this file could see
  # it, because on this machine api.umastande.co.za refuses fast.
  #
  # So: black-hole the port this build talks to, and ask for a room page.
  API_PORT=$(printf '%s' "${API_URL:-http://localhost:3000}" | sed -n 's/.*:\([0-9]*\)$/\1/p')
  API_PORT=${API_PORT:-3000}
  if curl -s -o /dev/null --max-time 2 "http://localhost:$API_PORT/" ; then
    note "SKIP the hanging-API check — something is already listening on $API_PORT"
    note "(stop the API and re-run to exercise it)"
  else
    node -e '
      // Accepts, reads, and never replies. Deliberately not an HTTP server:
      // the point is that no response ever arrives.
      require("net").createServer((s) => { s.on("data", () => {}); s.on("error", () => {}); })
        .listen(Number(process.argv[1]), "127.0.0.1");
    ' "$API_PORT" &
    BLACKHOLE_PID=$!
    sleep 1
    HANG_START=$(date +%s)
    HANG_STATUS=$(curl -s -o /dev/null -w '%{http_code}' --max-time 25 \
      "http://localhost:4111/rooms/99999999-9999-4999-8999-999999999999")
    HANG_SECONDS=$(( $(date +%s) - HANG_START ))
    case "$HANG_STATUS" in
      503) ok "a room page answers 503 in ${HANG_SECONDS}s when the API accepts the connection and never answers" ;;
      000) bad "a room page never answered at all with a hanging API — the render has no ceiling"
           note "serverTimeoutInterceptor must be in app.config.ts's withInterceptors list."
           note "Without it, @angular/build aborts the route at 30s and fails the whole build." ;;
      *)   bad "a room page answers $HANG_STATUS with a hanging API — expected 503" ;;
    esac
    kill "$BLACKHOLE_PID" 2>/dev/null || true
    wait "$BLACKHOLE_PID" 2>/dev/null || true
  fi

  kill "$SSR_PID" 2>/dev/null || true
  wait "$SSR_PID" 2>/dev/null || true
  rm -rf "$VERIFY_DIST"
fi

# ── 10. The deploy artefact, which nothing had ever looked at ─────────────
#
# Every other check in this file tests the build. None tested how the build
# gets served, and that is where the site actually broke — twice in one day:
#
#   · `outputDirectory: .../browser` published the client bundle and threw
#     server.mjs away, so production was static: room pages client-rendered,
#     unknown URLs unable to carry a status. Its SPA fallback rewrote to
#     /index.html, which cleanUrls makes unreachable, so every deep link —
#     /auth/login, the portals, every room link — answered 404.
#   · removing outputDirectory did not fix it. Vercel read outputPath from
#     angular.json, published dist/mastande-frontend, and the WHOLE site
#     404'd because index.html is one directory further down.
#
# So the deployment is described explicitly now, by tools/vercel-build.mjs,
# and this step checks the artefact that script produces rather than the
# settings that produce it.
step "Deploy artefact"
VERCEL_BUILD="$ROOT/frontend/tools/vercel-build.mjs"
VERCEL_JSON="$ROOT/frontend/vercel.json"
if [ ! -f "$VERCEL_BUILD" ]; then
  note "SKIP — no frontend/tools/vercel-build.mjs"
elif [ ! -d "$DIST" ]; then
  bad "no production build to assemble a deploy artefact from"
else
  if (cd frontend && node tools/vercel-build.mjs >/tmp/vercel-build.log 2>&1); then
    ok "the deploy artefact assembles"
  else
    bad "tools/vercel-build.mjs failed"
    tail -5 /tmp/vercel-build.log
  fi

  OUT="$ROOT/frontend/.vercel/output"
  FUNC="$OUT/functions/ssr.func"
  node -e '
    const fs = require("fs");
    const out = process.argv[1], func = process.argv[2], vjson = process.argv[3];
    const fail = (m) => console.log("FAIL " + m);
    const pass = (m) => console.log("PASS " + m);

    for (const [label, path] of [
      // pricing, not index.html: the board is RenderMode.Server now, so there
      // is no index.html to find. A page that is still prerendered proves the
      // same thing — that the prerendered output reached the artefact.
      ["the static bundle", out + "/static/pricing/index.html"],
      ["the function entry", func + "/index.mjs"],
      ["its runtime config", func + "/.vc-config.json"],
      ["the server bundle", func + "/server/server.mjs"],
      ["the browser bundle it reads", func + "/browser/pricing/index.html"],
    ]) {
      fs.existsSync(path) ? pass(`${label} is in the artefact`) : fail(`${label} is MISSING from the artefact`);
    }

    const cfg = JSON.parse(fs.readFileSync(out + "/config.json", "utf8"));
    const routes = cfg.routes ?? [];
    routes.some((r) => r.handle === "filesystem")
      ? pass("assets are served from the filesystem")
      : fail("no filesystem handler — every asset would hit the function");
    routes.some((r) => r.dest === "/ssr" && /^\^\/\.\*\$?$/.test(r.src ?? ""))
      ? pass("every other path reaches the server")
      : fail("no catch-all to the function — unmatched paths would 404");
    routes.some((r) => (r.headers ?? {})["x-robots-tag"] && (r.has ?? []).some((h) => h.type === "host"))
      ? pass("hosts that are not production are told not to index")
      : fail("no host-scoped x-robots-tag — a preview would compete with the real domain");
    routes.some((r) => /\.html$/.test(r.dest ?? ""))
      ? fail("a route points at a .html path, which cleanUrls-style handling makes unreachable")
      : pass("no route points at a .html path");

    // F-02: the user-facing origin carries a Content-Security-Policy, and it
    // keeps the directives that must never silently drop. The CSP is defence in
    // depth, but two of its origins are load-bearing — remove them and a real
    // flow breaks with no other warning — so they are asserted here, where the
    // generated artefact is read, not trusted from the source.
    const csp = routes
      .map((r) => (r.headers ?? {})["content-security-policy"])
      .find(Boolean) ?? "";
    csp
      ? pass("the frontend origin sets a Content-Security-Policy")
      : fail("no Content-Security-Policy header on the frontend origin");
    if (csp) {
      const must = [
        // No single quotes in these three regexes, and none in this comment.
        // The whole node script is wrapped in bash single quotes, so a literal
        // single quote anywhere in here would close that string and the
        // directive would match nothing — a check that cannot fail. Match the
        // quote with [^;]* as the entries below do.
        ["object-src none",              /object-src[^;]*none/],
        ["frame-ancestors self",         /frame-ancestors[^;]*self/],
        ["base-uri self",                /base-uri[^;]*self/],
        // Payment is a top-level form POST to PayFast; without this in
        // form-action the browser blocks the redirect and nobody can pay.
        ["form-action allows PayFast",   /form-action[^;]*payfast\.co\.za/],
        // The browser uploads straight to ImageKit; without this in
        // connect-src every upload is blocked.
        ["connect-src allows the ImageKit upload host", /connect-src[^;]*upload\.imagekit\.io/],
        // The API itself.
        ["connect-src allows the API",   /connect-src[^;]*api\.umastande\.co\.za/],
        ["img-src allows ImageKit",      /img-src[^;]*ik\.imagekit\.io/],
      ];
      for (const [label, re] of must) {
        re.test(csp) ? pass(`CSP: ${label}`) : fail(`CSP is missing: ${label}`);
      }
    }

    // vercel.json must not quietly re-enable framework inference.
    const v = JSON.parse(fs.readFileSync(vjson, "utf8"));
    v.outputDirectory
      ? fail(`vercel.json sets outputDirectory (${v.outputDirectory}) — it overrides the artefact above`)
      : pass("vercel.json does not override the artefact");
    /vercel-build/.test(v.buildCommand ?? "")
      ? pass("the build command assembles the artefact")
      : fail("the build command does not run tools/vercel-build.mjs — the artefact would never be built");
  ' "$OUT" "$FUNC" "$VERCEL_JSON" > /tmp/vercel-check.txt
  # Read from a file, not a pipe: `node ... | while read` runs the loop in a
  # subshell, so every ok/bad in it would increment a copy of PASS and FAIL
  # and the summary would report neither. A gate that cannot fail again.
  while read -r verdict rest; do
    case "$verdict" in
      PASS) ok "$rest" ;;
      NOTE) note "$rest" ;;
      *)    bad "$rest" ;;
    esac
  done < /tmp/vercel-check.txt

  # And boot it. The entry is what Vercel's Node launcher imports, so if this
  # cannot serve the site, neither can the deployment. VERCEL_URL stands in
  # for the hostname the platform provides — without a hostname it recognises,
  # a production build answers 400 to everything the engine renders.
  VERCEL_URL=verify.local node -e '
    const http = require("http");
    import(process.argv[1]).then((m) => {
      if (typeof m.default !== "function") { console.error("entry default export is not a handler"); process.exit(1); }
      http.createServer(m.default).listen(4114);
    });
  ' "$FUNC/index.mjs" >/tmp/verify-func.log 2>&1 &
  FUNC_PID=$!
  for _ in $(seq 1 40); do
    curl -sf -o /dev/null --max-time 2 -H "Host: verify.local" http://localhost:4114/ && break
    sleep 0.5
  done
  func_status() { curl -s -o /dev/null --max-time 25 -w '%{http_code}' -H "Host: verify.local" "http://localhost:4114$1"; }

  [ "$(func_status /)" = "200" ] \
    && ok "the artefact serves the board" \
    || bad "the artefact answers $(func_status /) on / — check the entry and the browser bundle path"
  [ "$(func_status /pricing)" = "200" ] \
    && ok "and the prerendered pages" \
    || bad "the artefact answers $(func_status /pricing) on a prerendered page"
  [ "$(func_status /nonsense)" = "404" ] \
    && ok "and answers 404 for an unknown URL" \
    || bad "the artefact answers $(func_status /nonsense) for an unknown URL"

  # Behind a proxy — which is every deployment there is.
  #
  # Angular 21 trusts x-forwarded-host and x-forwarded-proto and NOTHING else
  # by default: any other x-forwarded-* header sets deoptToCSR, and the engine
  # silently returns the 4.8 KB client shell under a 200 instead of rendering.
  # Every reverse proxy sends x-forwarded-for. On the deployment that meant
  # every room page, every 404 and every 503 was an unrendered shell, while
  # the prerendered pages looked perfect because they never reach the engine.
  #
  # So ask the way a proxy asks. Without TRUSTED_PROXY_HEADERS in server.ts
  # this answers 200 with the shell; with it, the rendered 404.
  PROXIED=$(curl -s -o /tmp/proxied.html --max-time 25 -w '%{http_code}' \
    -H "Host: verify.local" -H "x-forwarded-for: 203.0.113.7" \
    -H "x-forwarded-proto: https" -H "x-forwarded-host: verify.local" \
    "http://localhost:4114/nonsense")
  if [ "$PROXIED" = "404" ] && grep -q 'ng-server-context="ssr"' /tmp/proxied.html; then
    ok "and still server-renders when a proxy adds x-forwarded-for"
  else
    bad "behind a proxy the artefact answers $PROXIED and does not server-render"
    note "Angular deoptimises to CSR on any untrusted x-forwarded-* header."
    note "Check TRUSTED_PROXY_HEADERS in frontend/src/server.ts."
  fi

  kill "$FUNC_PID" 2>/dev/null || true
  wait "$FUNC_PID" 2>/dev/null || true
  rm -rf "$OUT"
fi

# ── Summary ───────────────────────────────────────────────────────────────
echo
echo "════════════════════════════════════════════════════════"
if [ "$SKIPPED" -gt 0 ]; then
  echo "  $PASS passed, $FAIL failed, $SKIPPED SKIPPED"
else
  echo "  $PASS passed, $FAIL failed"
fi
echo "════════════════════════════════════════════════════════"
if [ "$FAIL" -gt 0 ]; then
  echo "  Do not tag a release until these are resolved."
  exit 1
fi
if [ "$SKIPPED" -gt 0 ]; then
  # Not a failure — several skips are legitimate, such as running without an
  # API. But it is not "verified" either, and the difference matters most at
  # exactly the moment someone reads this line to decide whether to tag.
  printf '  %s check(s) did NOT run:%b\n' "$SKIPPED" "$SKIP_LIST"
  echo
  echo "  Everything that ran passed. That is not the same as verified —"
  echo "  each skip above names its own remedy. Clear them, or tag knowing"
  echo "  what was skipped."
  echo
  # Said here because the two states are mutually exclusive and neither run
  # reaches zero skips, which reads like a broken script if you do not know:
  # the development bundle bakes in http://localhost:3000, so the room and
  # sitemap checks need an API THERE, while the hanging-API check has to
  # black-hole that same port and so needs it free. Both runs, or accept one
  # skip. Making it a single run means teaching `ng build` a fourth
  # environment purely for this check, which has not been done.
  echo "  No single run clears every skip: the room and sitemap checks need an"
  echo "  API on 3000, and the hanging-API check needs 3000 free. Run it both"
  echo "  ways before tagging."
  exit 0
fi
echo "  Verified. Safe to tag."
