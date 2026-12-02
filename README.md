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

**Thief:** `WASD` move · mouse look · `Shift` sprint · `Ctrl` toggle crouch (or hold `C`) · `F` flashlight · `N` night vision / colour · `E` interact (loot, keycard, hide, pick a lock) · `G` throw a bottle · `SPACE` set a pin while picking · `O` settings · `Esc` release the mouse (the pause screen has a SETTINGS button) · `F9` shadows on/off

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

A match is **best of 3 rounds**. Each round lasts at most **6:00**.

**The Thief wins** by carrying any loot (the gold bar or the documents) into the green **EXIT** zone.

**The Overseer wins** if:

- the **guard** touches the Thief,
- the Thief stays in a **gassed room** for about 4.6 s of the gas,
- the Thief is **sealed** in a room (every door locked, not the entry) for **12 s**,
- the Thief's **panic** (shown as STRESS on the Overseer's screen) stays at max for **7 s** and they collapse, or
- the **security timer** runs out while the Thief is still inside.

### The Thief

- **Randomised vault:** each round the loot spawns in one of three rooms (vault, server room or security office), behind a door with a **red keycard reader**. The **keycard** is hidden in another room. Using the card turns the reader green, and the Overseer is told.
- **Panic is your health.** It goes up with alarms (+30%, plus ringing ears), lights dying in your room (+20%), a door locking behind you (+30%), being shoved by a locking door (+25%), gas (+30%/s), the guard (seeing it +10–18%/s, being chased +35%/s), cameras on you and exhaustion. It comes down slowly, faster when you're still or crouched in the dark, and fastest when hiding. While something is scaring you, it won't calm.
- **Hiding:** press `E` at a locker or the security desk. You can't move and only look out through the slits, but panic drains fast and cameras and motion sensors can't see you. The guard can, if it watched you go in.
- **Lockpicking:** press `E` at a locked door. A needle sweeps across a bar; press `SPACE` or click in the green zone to set each of the 3 pins (about 5–8 s in total). A miss makes a loud scrape the Overseer hears, and a pin slips. Keycard readers can't be picked.
- **Bottles (`G`):** you have 3. A thrown bottle smashes where it lands, and the Overseer hears glass breaking there. It also trips sound sensors and draws the guard. Use it as bait.
- **The gold bar** takes two hands: no flashlight, no sprinting, 60% speed, and dropping it is loud.

### The Overseer

The Overseer has one **POWER** meter (max 100, starting at 40, refilling at about 2.2 per second). Every action costs power:

| Action | Cost | Notes |
|---|---|---|
| Light on/off | 5 | Click the room |
| Lock a door | 10 | The same door can't be re-locked for 4 s. A locking door **shoves** the Thief out of the doorway. Unlocking is free |
| Send the guard | 10 | Click a room |
| Circuit breaker | 15 | Kills or restores a group of lights |
| Tripwire | 15 | Up to 3. Click TRIPWIRE, then a corridor. The beam is infrared, so the Thief sees it clearly only through night vision |
| Ping | 20 | Radar sweep of a room. Shows contact if the Thief is moving or panicking there |
| Alarm | 25 | |
| Gas a room | 40 | 3 s of warning hiss (the Thief hears it), then 5 s of gas |
| Lockdown | 60 | Once per round. Every door is sealed for 15 s |

Turning cameras and switching on SWEEP are free.

- **Cameras** can be turned (◀ ▶) or set to **SWEEP**. **Night-vision cameras** (Corridor B and the vault) see in the dark up to 6 m, and they see the Thief's **infrared lamp** at full range. That's the counter to night vision.
- **The guard** is your avatar. It patrols, investigates noises (creaks, bottles, sprinting, picking a lock), and once it's suspicious enough it chases at a run. It sees farther in lit rooms and when the Thief's flashlight is on, and less far when they're crouched in the dark. It opens doors, even locked ones (it has keys). Its bodycam is the 4th feed.
- **Fog of war:** the Thief appears on the map only when a camera or the guard sees them. Pings, sensors, tripwires, noise and the AUDIO INTERCEPT give you the rest.

### Feel and feedback

- **Thief:**
  - The heartbeat jolts the camera, and the vignette pulses.
  - After an alarm your ears ring and your hearing is muffled.
  - Footsteps sound different on concrete, metal grating and tile.
  - The bodycam glitches when a camera locks onto you.
  - At max panic the view closes into a tunnel and BREATHE flashes on screen.
- **Overseer:**
  - Camera feeds zoom in and show TRACKING on a spotted Thief.
  - A big **INTRUDER CONFIRMED** banner appears with a klaxon.
  - The UI frame changes with the alert state: CALM, SUSPICIOUS (amber), INTRUDER (red).
  - Log lines type themselves out.
- **Both:** a score screen after every round (time, noise made, times spotted, power spent, locks picked, peak panic) with an animated **replay** of the Thief's path on the blueprint.

### Rounds, lobby and role swap

- **Briefing:** each role gets a short (~20 s) briefing the first time you play it; skip it with `ENTER`.
- **Lobby:** after a round, both players click **READY**. The host decides **SWAP ROLES**, which is on by default.
- **Without a swap,** the next round starts in the same room straight away.
- **With a swap,** both pages reload into the other role: the old Thief opens a new room and the old Overseer joins it automatically. Each player clicks CONTINUE once (the browser needs a click to start audio and capture the mouse).
- **Match score:** the best-of-3 score carries over between rounds. Once someone has won 2 rounds, READY starts a new match.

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
js/thief_extras.js  hiding, bottles, keycard, lockpicking, guard view, tripwires, gas, timer, collapse
js/guard.js     guard AI (nav grid + A*, patrol/investigate/chase) and its 3D model
js/lockpick.js  lockpicking mini-game
js/match.js     best-of-3 match state, briefings, score screen + replay, lobby
js/hands.js     visible first-person hands (flashlight / documents / gold bar)
js/settings.js  settings menu + saved preferences
js/overseer.js  blueprint terminal, power, camera feeds, guard, controls, win rules
js/postfx.js    bodycam shaders: night vision + colour, auto-exposure, motion blur
js/audio.js     synthesized audio, HRTF 3D sound, room reverb, mic intercept
```

## Network messages

All messages are JSON `{ t, ...payload }`. The Overseer is the host and decides when the Thief is caught.

| Type | Direction | Payload |
|---|---|---|
| `pos` | T → O (15/s) | `x,y,z,yaw,moving,sprinting,panic,fl,h(hidden),ir(NV lamp)` |
| `door` | T → O (≤10/s) | `id, angle` |
| `lockDoor` | O → T | `id, locked` |
| `light` | O → T | `id, on` |
| `trap` | O → T | `id` (`alarm`/`lockdown`) |
| `loot` | T → O | `id, state` (`held`/`dropped`/`stolen`) |
| `extract` | T → O | – |
| `caught` | O → T | – (legacy; rounds now end with `end`) |
| `sensor` | T → O | `id` (sensor), or `id, kind:"noise", x, z` for creaks/drops/footsteps |
| `hello` / `welcome` | T → O / O → T | handshake; `welcome` carries `round, lights, locks, over` |
| `restart` | O → T | `round` — new round in the same room |
| `full` | O → T | room already has a Thief |
| `ping` | both | heartbeat every 2 s |
| `pick` / `keycard` | T → O | `id` — lock picked open / keycard used on a door |
| `cam` | O → T | `id, yaw, on` — camera turned, swept or switched |
| `trip` | O → T | `id, x0,z0,x1,z1` or `id, remove` — tripwires |
| `guard` / `gdoor` | O → T | guard pose `x,z,yaw,st,m` (10 Hz) / the guard opens a door |
| `gas` | O → T | `room, phase` (`warn` / `on` / `off`) |
| `sonar` | O → T | `room` — ping sweep (the Thief hears it) |
| `timer` | O → T | `left` — seconds until security arrives |
| `end` | O → T | `winner, reason, stats, path, events, match` |
| `lobby` / `ready` / `next` | both | ready-up, role swap, and the hand-off code for the next round |
