# FORZA MOBILE: JAPAN — online relay

Small Node.js WebSocket relay for online rooms (`ws` only, no database, no secrets).
Players join by room code (4–6 letters/digits, max 10 players), exchange car state,
chat, race/emote events and ping. Rooms live in memory.

- `server.js` — the relay (HTTP `/health`, `/`, WebSocket on any path).
- `test-relay.mjs` — self-test (39 checks): `npm test`.
- `render.yaml` — Render Blueprint (free Node web service).
- `deploy-render.mjs` — one-command Render deploy (`RENDER_API_KEY=... node deploy-render.mjs`).
- Protocol + hosting notes: `../docs/RELAY.md`.

Run locally: `npm install && npm start` (default port 8080, or `PORT=...`).
