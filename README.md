# Operation: Blindside — browser prototype

An asymmetric 2-player horror/stealth game that runs in the browser.

- **Thief:** first-person bodycam with white-phosphor night vision. You break in, open doors by hand, steal the loot and get out.
- **Overseer:** a top-down blueprint terminal. You can't see the Thief. You only get camera feeds, sensor pings and a live bug on their microphone. You control the lights, door locks and traps.

It's plain HTML and JavaScript ES modules with no build step. Three.js and PeerJS load from a CDN.

## Run locally

Browsers only allow the microphone and mouse lock on `https://` or `localhost`, so serve the folder rather than double-clicking `index.html`:

```bash
python3 -m http.server 8000
```

Then open <http://localhost:8000> in desktop Chrome or Edge.

### Ways to play

| Button | What it does |
|---|---|
| **HOST (OVERSEER)** | Opens a room and shows a 5-character code. |
| **JOIN (THIEF)** | Type the code and join. The browser asks for your microphone. |
| **SOLO PRACTICE** | Thief only, offline. Use it to try the look, doors, loot and extraction. |
| **LOCAL TEST: OVERSEER TAB / THIEF TAB** | Two tabs in the *same* browser talk over `BroadcastChannel`. It needs no internet and sends no voice; the Overseer hears simulated breathing instead. |

To test online play on one machine, open two windows (not two tabs of one window, because background tabs get throttled). Click **Host** in one and **Join** with the code in the other. **Wear headphones**, or the Thief's mic will pick up the Overseer's speakers.

## Controls

**Thief:** `WASD` move · mouse look · `Shift` sprint · `Ctrl` toggle crouch (or hold `C`) · `F` flashlight · `N` night vision / colour · `E` pick up/drop loot · `O` settings · `Esc` release the mouse (the pause screen has a SETTINGS button) · `F9` shadows on/off

**Doors:** aim at a door, **hold the left mouse button** and move the mouse sideways. Faster than about 60°/s it creaks and the Overseer gets a noise ping. Locked doors rattle.

**Overseer:** click a door, light, breaker or camera on the map, then use the button in **SELECTED** (or press `Space`). The traps are **ALARM**, **GAS VENT** and **LOCKDOWN** (once per round).

Crouch is a *toggle* on `Ctrl` so you never hold Ctrl while pressing W, which would close the tab. The page also asks before closing during a round.

## Vision modes

Press `N` to switch the bodycam between two modes.

| | **Night vision** | **Colour** |
|---|---|---|
| Look | White-phosphor, fish-eye, scanlines, heavy grain | Realistic colour, mild wide-angle lens, sensor noise that grows in the dark |
| Seeing in the dark | An invisible IR illuminator lights the scene, so you can turn the flashlight off and stay hidden from cameras | Auto-exposure adapts slowly, faster towards bright than towards dark. Without the flashlight, dark rooms stay murky and noisy |
| Battery | Drains: a full charge lasts 90 s. At 0% it cuts to colour with a burst of static | Recharges in 150 s. You can't switch back to NV below 12% |

Both modes have slight motion blur when you turn quickly (it can be turned off in Settings). The flashlight throws a realistic beam: hotspot, spill, reflector ring and lens smudges. It needs shadows, so it's not shown on LOW quality.

## Audio

- **3D positional (HRTF):** door creaks, locks, rattles, the alarm, the gas vent, light relays, a dropped gold bar and distant metal noises come from where they happen. **Use headphones.**
- **Per-room reverb:** corridors echo, the vault booms, the server room is dead and the small rooms are tight. The reverb crossfades as you walk between rooms.

## Settings

The SETTINGS button is in the menu, on the Thief's pause screen (or `O`) and in the Overseer's header. It covers mouse sensitivity, invert Y, master volume, field of view, graphics quality (LOW / MEDIUM / HIGH) and motion blur. Settings are saved in the browser.

## Multiplayer

- **Invite link:** the Overseer's **COPY INVITE LINK** button gives a URL (`?join=CODE`) that pre-fills the code for the Thief.
- **Drops:** if the link drops, the Thief freezes and rejoins the same room on their own (up to 20 attempts). The Overseer keeps the round running. On rejoin, door locks, lights, loot and the mic bug are restored.
- **Rematch:** at the end of a round the Overseer clicks **NEW ROUND**, and both players reset in the same room without reloading. A Thief who was offline during the reset catches up when they rejoin.
- **One Thief per room:** a second player who tries to join is turned away, and the first one stays connected.
- **Smooth movement:** the Overseer shows the Thief about 100 ms in the past, blending between the 15 Hz position updates, so the map marker and camera feeds move smoothly instead of stepping. Doors glide too.
- **Heartbeat:** both sides ping every 2 s. After 10 s of silence the game shows "connection lost".

### Your own signalling server or TURN (optional)

The free public PeerJS cloud is used by default. To use your own server instead:

```bash
npx peer --port 9000
```

Then open the game with `?peerserver=HOST:9000`, for example `http://localhost:8000/?peerserver=127.0.0.1:9000`. Both players must use the same parameter (the invite link carries it over). You can also set `PEER_SERVER` in `js/state.js`.

For strict networks, add a TURN relay with `?turn=turn:HOST:3478&turnuser=USER&turnpass=PASS`, or in `TURN_SERVERS` in `js/state.js`.

## Rules

- **The Thief wins** by carrying any loot (gold bar or documents, both in the VAULT) into the green **EXIT** zone.
- **The Overseer wins** if the Thief:
  - stays in the **VENT ROOM** for 6 s while the gas is on, or
  - spends 20 s in a room (not the entry) whose doors are all locked.
- The gold bar takes two hands: no flashlight, no sprinting, 60% speed, and dropping it makes a loud noise.
- **Panic** rises when your flashlight is in view of a camera, when a trap fires, when you run out of stamina, when a door locks behind you and when the lights die. More panic means more grain, a tighter vignette, a heartbeat, heavier breathing and a **louder mic for the Overseer**.

## Deploy to GitHub Pages

1. Push these files to a GitHub repo, with `index.html` at the root.
2. In the repo, go to **Settings → Pages → Build and deployment → Deploy from a branch**, and pick `main` and `/ (root)`.
3. Open `https://<user>.github.io/<repo>/` in two desktop browsers. One player clicks **Host (Overseer)**; the other enters the code and clicks **Join (Thief)**.

All paths are relative (`./js/main.js`), so the game works from a sub-path.

## Troubleshooting

- **"Room not found" or the connection times out.** Some networks (corporate, university, some mobile carriers) block peer-to-peer WebRTC. Try another network, or add a TURN server to `TURN_SERVERS` in `js/state.js`.
- **No mic.** The game carries on without voice. The Overseer still hears your synthesized breathing through the bug.
- **Low FPS.** Press `F9` to turn off flashlight shadows. The pixel ratio is already capped at 1.5.
- **Debugging.** In the browser console, `blindside.game` is the running Thief or Overseer, and `blindside.net` is the connection.

## Files

```
index.html      menu, HUD and Overseer markup, import map
style.css       UI styling
js/main.js      menu / role selection
js/net.js       PeerJS + BroadcastChannel transport, mic call, heartbeat
js/state.js     message types, tuning constants, helpers
js/world.js     layout data + 3D world builder + collision
js/thief.js     first-person controller, vision modes, battery, flashlight, doors, loot, panic
js/hands.js     visible first-person hands (flashlight / documents / gold bar)
js/settings.js  settings menu + saved preferences
js/overseer.js  blueprint terminal, camera feeds, controls, win rules
js/postfx.js    bodycam shaders: night vision + colour, auto-exposure, motion blur
js/audio.js     synthesized audio, HRTF 3D sound, room reverb, mic intercept
```

## Network messages

All messages are JSON `{ t, ...payload }`. The Overseer is the host and decides when the Thief is caught.

| Type | Direction | Payload |
|---|---|---|
| `pos` | T → O (15/s) | `x,y,z,yaw,moving,sprinting,panic,fl` |
| `door` | T → O (≤10/s) | `id, angle` |
| `lockDoor` | O → T | `id, locked` |
| `light` | O → T | `id, on` |
| `trap` | O → T | `id` (`alarm`/`gas`/`lockdown`) |
| `loot` | T → O | `id, state` (`held`/`dropped`/`stolen`) |
| `extract` | T → O | – |
| `caught` | O → T | – |
| `sensor` | T → O | `id` (sensor), or `id, kind:"noise", x, z` for creaks/drops/footsteps |
| `hello` / `welcome` | T → O / O → T | handshake; `welcome` carries `round, lights, locks, over` |
| `restart` | O → T | `round` — new round in the same room |
| `full` | O → T | room already has a Thief |
| `ping` | both | heartbeat every 2 s |
