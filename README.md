# pokemon-hyperlocals

A lightweight website for the Pokemon Hyperlocal Invitational.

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

## Pages

- `index.html`: main landing page (Home).
- `main-events.html`: main events page with VGC and TCG buttons.
- `vgc.html`: VGC registration, registered attendees, and event details placeholder.
- `tcg.html`: TCG registration, registered attendees, and event details placeholder.
- `side-events.html`: side events placeholder.
- `faq.html`: collapsible questions with placeholder answers.
- `login.html`: name/favorite-Pokemon sign-in with a Sign Up link.
- `signup.html`: account creation with a required RSVP choice and a Sign In link.
- `profile.html`: signed-in guest profile with editable RSVP and removal-only Registered Events.
- `attendees.html`: registered guests' list of confirmed attendees.

All pages use `styles.css` and include the same navigation bar. When changing
navigation, update it in all ten HTML files. Replace the placeholder content
as event details become available.

## Accounts

Accounts are for casual event identification, not organizer access or sensitive
information. A favorite Pokemon is easy to guess: do not reuse a real password.
Names are unique after Unicode normalization, trimming, whitespace collapsing,
and lowercasing. Favorite Pokemon answers ignore capitalization and extra spaces;
they are not restricted to a particular Pokemon list.

Sign Up requires an RSVP: Yes, Maybe, or No. D1 stores
these as `yes`, `maybe`, or `no` on the user record and returns them with account
sessions. Existing accounts retain an unset (`NULL`) RSVP. For deployment
compatibility, older signup clients that omit the field also remain unset;
provided values outside the three choices are rejected. Signed-in guests get a
Profile button beside Sign Out and can save a new RSVP on their profile. Updates
use the authenticated session's account ID, never an ID supplied by the browser.
Signed-out visitors see a sign-in prompt instead of the profile form.

The Attendees tab appears only after sign-in. Its API also requires a valid
session and returns only the names of guests whose current RSVP is `yes`, sorted
by normalized name. Guests with Maybe, No, or unset RSVPs can still view the list
but are not listed. The list reads directly from D1 on each request, refreshes
every 30 seconds while visible and when returning to the page, and includes a
manual refresh button. Responses are not cached; no guest names are embedded in
the public HTML or repository. Like Profile, the static page shell is public,
but the attendee data is available only to signed-in registered guests.

Signed-in guests can register for VGC and TCG from the respective event pages.
Registered players see "You are registered!" and a "Remove registration" button
that cancels their entry. Event rosters show all registered players' names,
independently of their overall RSVP. Changing RSVP does not cancel event entries.
Profile's Registered Events section lists only the signed-in guest's entries and
allows removal, never registration. Registration lists refresh every 30 seconds
while visible, when returning to the page, and on manual refresh.

D1 stores unique `(user_id, event)` entries in `event_registrations`; repeated
registration or removal is safe. All registration and event roster endpoints
require a valid session, scope changes to that account, and return no credentials.
Apply `0003_event_registrations.sql` before deploying this API update.

The browser derives a 256-bit key using PBKDF2-SHA256 with 600,000 iterations and a
random 32-byte account salt. This keeps slow hashing out of Workers Free's 10 ms CPU
budget. The Worker stores a separate random salt and an HMAC-SHA256 verifier keyed
by the private `AUTH_SECRET`. D1 never stores the Pokemon answer or the derived key.
That derived key is password-equivalent in transit: it must only travel over HTTPS.
This browser-assisted flow is custom authentication, not a passwordless or
zero-knowledge protocol. Public salts and hashing do not prevent online guessing.

Sessions use random 256-bit bearer tokens. Only their SHA-256 hashes are stored
in D1; the browser keeps the token in `sessionStorage`, not a cookie or URL.
Sessions expire after 24 hours, are scoped to the browser tab, and are revoked
by Sign Out. Browser session restoration can retain a token until it expires.
Scripts on the same origin can read session storage;
do not add untrusted scripts to the site.

The API permits only the configured website origin. Rate limits allow 60 signups
per IP per hour, 120 salt requests and 60 login attempts per IP per 15-minute
window, 20 login attempts per normalized name per 15-minute window, and 60 profile
update attempts and 60 event registration change attempts per signed-in account
per hour. Limits
include successful requests. Hourly cleanup removes expired sessions and buckets.
There is no account recovery, email verification, or invitation enforcement yet.
Keep `AUTH_SECRET` stable; losing or rotating it invalidates credential verifiers.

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
6. Set `API_BASE_URL` in `auth-config.js` to the resulting HTTPS `workers.dev` URL.
   It is a public endpoint, not a secret. Set `ALLOWED_ORIGIN` in `wrangler.jsonc`
   to the exact frontend origin, without the repository path.
7. Publish the frontend through `main`, then verify signup, sign-in, and sign-out.

For updates, apply migrations and deploy the API before publishing the frontend.
The RSVP migration is additive and preserves existing accounts and sessions.

Until an API URL is configured, production account screens explicitly report
that they are not connected and keep submission disabled. The site and account
creation are public; they do not enforce invitation-only access.
