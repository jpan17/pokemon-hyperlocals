# pokemon-hyperlocals

A lightweight website for the Pokemon Hyperlocals Invitational.

## Run locally

The informational pages are static HTML and CSS. Account screens require
JavaScript, HTTP/HTTPS hosting, and the Cloudflare backend.

Install a current Node.js LTS release, then run `npm ci`. On Windows, Cloudflare's
local runtime also requires the Microsoft Visual C++ x64 Redistributable.

For local development:

1. Create an ignored `.dev.vars` file containing `AUTH_SECRET="<64 hex characters>"`.
   Generate a development-only value with
   `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
   Never reuse a development secret in production or commit it.
2. Run `npm run db:local` to create the local database.
3. Run `npm run dev:api` and `npm run dev:site` in separate terminals.
4. Visit `http://127.0.0.1:8080`. Local requests use `http://127.0.0.1:8787`.

Run `npm test` for Worker/D1 integration tests and `npm run build:api` to check
the production bundle. Stop development servers with Ctrl+C.

## Project structure

```text
assets/
  css/site.css        Shared theme and layouts
  images/             Site artwork and favicon
  js/app.js           Navigation, account forms, profiles, and registration UI
  js/api.js           API requests and error handling
  js/config.js        Public API endpoint
shared/
  accounts.js         Account helpers shared by the browser and Worker
backend/
  worker.js           Cloudflare API
  migrations/         D1 database migrations
tests/
  site.test.js        Page links, module references, and roster UI
  worker.test.js      Worker/D1 integration tests
*.html                Public pages (kept at the root to preserve their URLs)
```

Generated `node_modules/`, `.wrangler/`, and `.worker-build/` folders are ignored
by Git; they contain dependencies and local development/build state, not source.

## Pages

- `index.html`: main landing page (Home).
- `main-events.html`: main events page with VGC and TCG buttons.
- `vgc.html`: VGC registration, registered attendees, and event details placeholder.
- `tcg.html`: TCG registration, competitors, and a TBD tournament gimmick.
- `side-events.html`: side activities, participation details, prize rules, and Prize Wall redemption information.
- `faq.html`: collapsible answers about attendance, guests, food, gifts, and beginner support.
- `login.html`: name/favorite-Pokemon sign-in with a Sign Up link.
- `signup.html`: account creation with a required RSVP choice and a Sign In link.
- `profile.html`: signed-in guest profile with editable RSVP and removal-only Registered Events.
- `attendees.html`: registered guests' list of confirmed attendees.

All pages use `assets/css/site.css` and include the same navigation bar. When changing
navigation, update it in all HTML files. Replace the placeholder content
as event details become available.

The shared theme uses Whimsicott-inspired leafy greens and cream surfaces,
with black text and red accents. Palette colors are defined in `assets/css/site.css`.

Main-event registration requires signing in and RSVP Yes or Maybe. The registration
button remains available to signed-in guests; attempts with No or an unset RSVP
show an error directing them to update their RSVP to Yes or Maybe on Profile.
Event and attendee lists refresh automatically while visible; manual refresh
buttons and count labels are optional.
Changing between RSVP Yes and Maybe keeps registrations without confirmation.
Changing RSVP to No while registered prompts for confirmation on Profile.
Choosing Yes in the dialog saves RSVP No and removes all of that guest's
main-event registrations in one transaction; choosing No or dismissing the dialog
leaves both unchanged.
API clients must send `confirmRegistrationRemoval: true` with an RSVP No `/profile`
update when registrations exist, or the service returns 409 without changing them.

## Hosting

GitHub Pages publishes the frontend from `main` at
`https://jpan17.github.io/pokemon-hyperlocals/`. Changes must reach `main` to go live.

The backend uses Cloudflare Workers Free and D1:

The configured API is `https://hyperlocal-auth.jzpan17.workers.dev`.

1. Run `npx wrangler login` and select the intended Cloudflare account.
2. For a new account, run `npx wrangler d1 create hyperlocal-accounts` and update
   `database_id` in `wrangler.jsonc`. The checked-in ID identifies this site's
   existing database; do not create or replace it for routine deployments.
3. Run `npx wrangler d1 migrations apply hyperlocal-accounts --remote`.
4. Generate a production-only 32-byte random hex secret and set it using
   `npx wrangler secret put AUTH_SECRET`. Never commit it or place it in frontend
   configuration.
5. Run `npm run deploy:api`. Keep the Cloudflare account on the Free plan.
6. Set `API_BASE_URL` in `assets/js/config.js` to the resulting HTTPS `workers.dev` URL.
   It is a public endpoint, not a secret. Set `ALLOWED_ORIGIN` in `wrangler.jsonc`
   to the exact frontend origin, without the repository path.
7. Publish the frontend through `main`, then verify signup, sign-in, and sign-out.

For updates, apply migrations and deploy the API before publishing the frontend.
The RSVP migration is additive and preserves existing accounts and sessions.

Until an API URL is configured, production account screens explicitly report
that they are not connected and keep submission disabled. The site and account
creation are public; they do not enforce invitation-only access.
