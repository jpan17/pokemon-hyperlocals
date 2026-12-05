# pokemon-hyperlocals

A lightweight website for the Pokemon Hyperlocal Invitational.

## Run locally

Open `index.html` in your browser. No dependencies or build step are required.

Alternatively, from the repository root, run `python -m http.server 8000`
and visit `http://localhost:8000`. Stop the server with Ctrl+C.

## Pages

- `index.html`: main landing page (Home).
- `main-events.html`: main events page with VGC and TCG buttons.
- `vgc.html`: VGC event placeholder.
- `tcg.html`: TCG event placeholder.
- `side-events.html`: side events placeholder.
- `faq.html`: frequently asked questions placeholder.
- `prize-wall.html`: prize wall placeholder.

All pages use `styles.css` and include the same navigation bar. When changing
navigation, update it in all seven HTML files. Replace the placeholder content
as event details become available.

## Hosting

Publish the files to any static web host, such as GitHub Pages. No server-side
application is needed. The site does not enforce invitation-only access;
use a host with access controls if the content needs to remain private.
