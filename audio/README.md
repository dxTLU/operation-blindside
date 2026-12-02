# Recorded sounds (optional)

The game synthesizes every sound itself, so this folder can stay empty.
To swap in real recordings, put audio files here and list them in
`manifest.json`. Any key you leave out keeps its synthesized version, and a
file that fails to load falls back too (a warning is printed in the console).

```json
{
  "_comment": "keys starting with _ are ignored",
  "footstep_concrete": ["steps/concrete_1.ogg", "steps/concrete_2.ogg", "steps/concrete_3.ogg"],
  "door_creak": "doors/creak_loop.ogg",
  "music_tension": "music/tension_loop.ogg"
}
```

A key can take one file or a list. With a list, a random file is picked each
time it plays, so 3–6 variations of footsteps and impacts sound much more
natural. Pitch is also nudged by ±6 % on each play.

**Format:** `.ogg` (Opus/Vorbis) or `.mp3`, mono for anything positional
(stereo files can't be placed in 3D). 44.1 or 48 kHz. Trim the silence at the start.
Loops (`*_loop`, `music_*`, `door_creak`, `bodycam_hum`) must loop seamlessly.

## Keys

| Key | What | Notes |
|---|---|---|
| `footstep_concrete` / `_metal` / `_tile` / `_carpet` | one footstep on that floor | several variations each |
| `door_creak` | hinge creak, **loop** | pitch/volume follow how fast the door swings |
| `door_thud` | door shutting / bumping | |
| `drop_heavy` | something heavy hitting the floor | |
| `lock_rattle` | trying a locked handle | |
| `lock_click` | tiny tick while picking | |
| `pick_set` / `pick_fail` | pin sets / pick slips | |
| `glass_shatter` | thrown bottle breaking | |
| `glass_crunch` | stepping on broken glass | |
| `metal_clank` | stepping on a metal plate / trap | |
| `alarm_loop` | alarm bell, **loop** | |
| `gas_hiss` | gas vent, **loop** | |
| `radio_squelch` | guard radio click + static before a line | |
| `keycard_ok` / `keycard_no` | reader accept / deny beep | |
| `breath_calm` / `breath_panic` | one breath (in + out) | played once per breath cycle |
| `heartbeat` | one lub-dub | |
| `cough` | one cough (gas) | |
| `ambience_loop` | building room tone, **loop** | replaces the synth drone |
| `distant_metal` | far-off metallic bang / creak | |
| `bodycam_hum` | electrical headset hum, **loop** | very quiet in the mix |
| `music_calm` / `music_tension` / `music_chase` | music stems, **loops**, same tempo and length | crossfaded by tension/danger |
| `sting_spotted` / `sting_caught` | one-shot music stingers | |

## Where to find sounds

Use sounds whose licence allows redistribution, since this folder is shipped
with the game. Good CC0 (public domain) sources:

- [freesound.org](https://freesound.org): filter by *Creative Commons 0*
- [Sonniss GDC bundles](https://sonniss.com/gameaudiogdc): royalty-free, free to use in games
- [Kenney audio packs](https://kenney.nl/assets?q=audio): CC0
- [OpenGameArt](https://opengameart.org): check each file's licence

Add credits for anything that asks for attribution to `assets/CREDITS.md`.
