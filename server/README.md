# Self-hosting Operation: Blindside

By default the game uses the free public PeerJS cloud for matchmaking and
Google/Twilio STUN for NAT traversal. That works for most players, but:

- the public PeerJS cloud is shared, rate-limited and sometimes down;
- players behind strict NATs (some mobile networks, corporate/university
  firewalls) can't connect peer-to-peer at all without a **TURN relay**;
- the **public lobby browser** needs a signalling server with peer discovery
  switched on, which the public cloud doesn't allow.

This folder runs all of it on one small Linux server (1 vCPU / 1 GB RAM is
plenty) with Docker:

| Service | What it does |
|---|---|
| **caddy** | Serves the game over HTTPS with an automatic Let's Encrypt certificate, and forwards `/blindside` to the signalling server |
| **peerjs** | PeerJS signalling server with peer discovery on |
| **coturn** | TURN relay for players who can't connect directly |

## Setup

1. Point a domain (e.g. `blindside.example.com`) at the server's IP address.
2. Open these ports in the server's firewall / cloud security group:
   `80/tcp`, `443/tcp`, `443/udp`, `3478/tcp`, `3478/udp`, `49160-49200/udp`.
3. On the server, clone the repository and run:

```bash
cd operation-blindside/server
cp .env.example .env      # then edit .env: DOMAIN, PUBLIC_IP, TURN_USER, TURN_PASS
./setup.sh                # writes generated/config.json + generated/turnserver.conf
docker compose up -d
```

4. Open `https://blindside.example.com`. The game reads `/config.json`,
   which points it at your signalling server and TURN relay, and turns on the
   lobby browser. Players need nothing but the link.

To update the game later: `git pull` (Caddy serves the folder directly, so no
restart is needed). After editing `.env`, run `./setup.sh` again, then
`docker compose restart`.

## Pieces on their own

- **Only a signalling server:** `npx peer --port 9000 --host 0.0.0.0 --path /blindside --allow_discovery`
  (or `npm run peer` from the repo root), then put it in the game's `config.json`:
  `{ "peerServer": { "host": "your.host", "port": 9000, "path": "/blindside", "secure": false }, "lobby": true }`.
  Browsers need HTTPS for the microphone, so put it behind a TLS proxy for real use.
- **Only TURN:** add your relay to `config.json`'s `"turn"` list, or to
  `TURN_SERVERS` in `js/state.js`.
- **Without editing anything:** URL parameters still work:
  `?peerserver=host:port/path&turn=turn:host:3478&turnuser=U&turnpass=P`.

## Checking it works

- `https://YOUR_DOMAIN/blindside/peerjs/id` should return a random id.
- With discovery on, `https://YOUR_DOMAIN/blindside/peerjs/peers` lists who's connected.
- Test TURN with the [Trickle ICE page](https://webrtc.github.io/samples/src/content/peerconnection/trickle-ice/):
  add `turn:YOUR_DOMAIN:3478` with your user/password and look for `relay` candidates.

## Notes

- The TURN username/password end up in the public `config.json`, so they
  only stop casual abuse. If your relay gets misused, change them, or switch
  coturn to time-limited credentials (`use-auth-secret`) behind a small
  token endpoint.
- coturn uses host networking because it needs a wide UDP port range.
  The config refuses to relay into private address ranges.
