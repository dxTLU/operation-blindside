# Making the guards as realistic as possible — plan

Goal: a guard should feel like **a tired person working a shift**, not a patrol
script. The Thief should be able to *predict* them (habits, routines, sounds)
and the guard should still occasionally surprise (a bad night, a hunch).

Rule of thumb for every item: **a guard acts only on what it could have
perceived**, **shows what it is thinking** (posture, torch, radio, voice) so the
Thief can read it, and **forgets** gradually.

## Where we are (done)

| Area | In the game now |
| --- | --- |
| Senses | Central vs peripheral vision, torch beam, dark adaptation, dazzle, fatigue, crouching, hearing through doors/walls, noise by floor/speed/load |
| Suspicion | Gradual meter + **reaction grace window** (tunable), glimpse turns the head |
| Memory | Remembers noises/sightings (shapes patrol), checks hiding spots near a lost sighting, notices doors changed / loot gone / wet prints |
| Working a shift | Coffee / toilet / phone breaks, radio check-ins, 03:00 handover to a relief guard who doesn't know what happened, 04:00 delivery |
| Environment | **Puts lights back on** the Thief switched off, **switches off** desk radios left playing |
| Voice | Barks for every state change incl. "must be the pipes" (search give-up) |
| Tuning | `?tune=1` live sliders; `config.json` → `"tune"` |

## Tuning first (do this before building more)

Open the Overseer tab with `?tune=1` and play 3-4 rounds against a friend or two tabs.
Aim for these feelings, changing one slider at a time:

1. **Reaction grace** 0.6–1.2 s: guards stop feeling like laser tripwires.
2. **Search give-up** 12–18 s: long enough to make you sweat in a locker, short enough not to stall the round.
3. **Panic recovery**: spikes fast, drains slowly — raise it if hiding feels useless, lower it if it feels free.
4. **Suspicion rate / vision range**: the Thief should be *seen* about once per run in the open, and escape most of those.
5. **Radio delay**: 1.5 s squelch before a dispatched guard changes course (give the Thief a chance to hear it).
6. Read the debrief timeline: the Thief should feel hunted even when the Overseer lost them; the Overseer should feel blind even when the Thief is cornered. Export the JSON and commit it to `config.json`.

## Phase 1 — Posture and tells (read the guard)
*Why:* realism is as much legibility as intelligence.
- **Torch discipline**: beam narrow and low while patrolling, raised/swept when suspicious, flicks off when chatting; the beam is visible under doors and on walls (already a cone, add a sway and a "torch off in lit rooms" rule).
- **Radio habit**: hand to shoulder before talking, short stop-and-listen after a call (hook into `_radio` + guard `pause`).
- **Gait states**: relaxed amble → brisk (alert) → cautious (weapon-free "peek": slowed, hugging walls, stops at corners).
- **Sound signature**: keys jingle, boots per surface (footstep surface already exists), humming/coughing when bored — all positional and *quieter when the guard is trying to be quiet*.
Files: `guard.js` (pose/pause), `characters.js` (anim blending), `audio.js`.

## Phase 2 — Routine and habits (predictability)
- Each guard gets a **personality** at round start: `{ diligence, jumpiness, chatter, smoker, nightOwl }` (jumpiness scales grace + suspicion; diligence scales how often they check hiding spots; smoker takes a dock break).
- **Checklist rounds**: a fixed order of "checkpoints" (doors to test-handle, a clock-in station) with small random skips, so a watching Thief can learn the route but not the exact timing.
- **Doors**: test locked doors (rattle), close doors left ajar *when passing*, ignore one stuck door every night.
Files: `guard.js` (personality, route), `rules.js`, `overseer_extras.js`.

## Phase 3 — Investigation like a person
- **Cone of attention**: investigate a noise by walking *toward it with the torch on the spot*, pausing at the last 2 m to listen, then widening the search in a spiral (nearby hiding spots first).
- **Reasonable doubt**: first odd thing → "hm" and look; second within ~60 s → radio it in; third → alarm. (Counts decay over time — the Thief can wait it out.)
- **Evidence it can't ignore**: opened door the guard just closed, lights it just fixed, radio it just switched off → raises `alert`, so *messing with the environment has a cost*.
- **Hiding-spot checks** weighted by where you were last seen *and* by how loud your panic/breathing is when they pass (heartbeat coupling at ≥85% panic).
Files: `guard.js` (`searchAround`, counters), `security.js` (alert chain).

## Phase 4 — Two guards and a control room
- **Partner logic**: guards share a radio picture with delay; one holds a chokepoint while the other sweeps (never both converge on the same spot).
- **Backup**: second guard arrives from the *entrance* with the delivery route, not by teleport.
- **Control room**: Overseer orders get plausible refusals ("negative, I'm on the phone", ~1/6) when the guard is on a break — already modelled by `answerRadio()`, surface it in the UI.
Files: `overseer_extras.js`, `overseer_realism.js`, `security.js`.

## Phase 5 — Fairness and polish
- Never kill the Thief from a state the Thief couldn't perceive (always a cue ≥ 1 s before a catch: radio chirp, torch flick, footstep).
- Difficulty presets in `config.json` (`easy / normal / paranoid`) that just set the tuning values + personality ranges.
- Telemetry in the debrief: time seen, grace windows used, guard errands caused by the Thief (lights/radio) — so players learn *why* it went the way it did.

## Interactive environment (so guards have something to react to)

Done: **desk radios** (lure) and **light switches** (guards restore them).
Next candidates, all following the same pattern (object in `realism.js` → mesh in
`world.js` → Thief interaction in `thief_realism.js` → host handling in
`overseer_realism.js` → guard reaction in `guard.js` `_observe`):

| Object | Thief can… | Guard reaction |
| --- | --- | --- |
| Desk phone | knock the handset off the hook → off-hook alarm tone after ~20 s | goes to replace it |
| Wall clock / kettle | unplug a kettle, stop a clock (tiny, slow-burn tells) | "Hm, clock's wrong" only if vigilant |
| Fire exit bar | prop open (cold draught, an NPC notices) | closes and reports it |
| Filing cabinet / drawers | open drawers (documents) — leaves them open | tidies / reports open drawers |
| Windows & blinds | open for a lure draft; wind rattles blinds (already a false-alarm source) | investigates draft noises |
| Waste bin / chairs | knock over for a *controlled* noise distraction | investigates, then rights it |

## Testing approach
- Unit checks in `tests/interact.test.js` style: construct a `GuardBrain`, feed it a Thief, assert on `suspicion`/`state` (fast, deterministic).
- Browser tests only for wiring (messages, UI, E-interaction).
- Keep the human-factor numbers in `js/tune.js` so tests set them explicitly.
