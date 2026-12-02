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

**Thief:** `WASD` move · mouse look · `Shift` sprint · `Ctrl` or `C` crouch · `F` flashlight · `E` pick up/drop loot · `Esc` release the mouse · `F9` shadows on/off (performance)

**Doors:** aim at a door, **hold the left mouse button** and move the mouse sideways. Faster than about 60°/s it creaks and the Overseer gets a noise ping. Locked doors rattle.

**Overseer:** click a door, light, breaker or camera on the map, then use the button in **SELECTED** (or press `Space`). The traps are **ALARM**, **GAS VENT** and **LOCKDOWN** (once per round).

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
- **Debugging.** In the browser console, `blindside.game` is the running Thief or Overseer object.

## Files

```
index.html      menu, HUD and Overseer markup, import map
style.css       UI styling
js/main.js      menu / role selection
js/net.js       PeerJS + BroadcastChannel transport, mic call, heartbeat
js/state.js     message types, tuning constants, helpers
js/world.js     layout data + 3D world builder + collision
js/thief.js     first-person controller, flashlight, doors, loot, panic
js/overseer.js  blueprint terminal, camera feeds, controls, win rules
js/postfx.js    bodycam shader (fish-eye, CA, night vision, grain, vignette)
js/audio.js     synthesized audio + mic intercept chain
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
| `hello` / `welcome` / `ping` | both | handshake, initial state, heartbeat |
