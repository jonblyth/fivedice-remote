# Henry Fivedice Duo

Henry Fivedice for two phones in different places: real dice rolls on screen, both phones update live, and an "It's Your Turn!" notification when the other player has played.

- `index.html` is the app (the scorecard, celebrations, sounds and match play from Henry Fivedice, plus dice). `sw.js` shows notifications.
- `python3 build.py` builds the Home Screen version into `docs/`, which GitHub Pages serves.
- `worker/` is the small Cloudflare service that stores each game, syncs the two phones and sends notifications.
  - Deploy: `cd worker && npx wrangler deploy`
  - The private notification key is a Cloudflare secret (`npx wrangler secret put VAPID_PRIVATE_JWK`), never committed. Locally it lives in `worker/.dev.vars`, which git ignores.
