// =============================================================================
// barks.js — what the guard says. The HOST picks a line when the guard's
// behaviour changes and sends it as a BARK message; both clients speak it.
//
// Voice: the browser's speech synthesiser (no audio files), pitched down a
// little. On the Thief's side the volume falls off with distance and a
// positional radio squelch says where it came from; the Overseer hears every
// line over the radio. Every line is also subtitled (captions.js).
// =============================================================================
import { caption } from './captions.js';
import { settings } from './settings.js';

export const BARKS = {
  investigate: ['What was that?', 'Hello? Someone there?', 'I heard something.', 'Who’s there?', 'Hm. Better check that out.'],
  challenge:   ['Hey! Who’s that?', 'Hello? Hold on…', 'Hey — you there!', 'Who’s there?', 'What the…?'],
  chase:       ['Hey! Stop right there!', 'Intruder! I see you!', 'Freeze!', 'Got eyes on the intruder!', 'Don’t move!'],
  lost:        ['Where did you go?', 'Lost visual. Searching.', 'I know you’re in here.', 'You can’t hide forever.'],
  search:      ['On site. Checking the room.', 'Control, I’m here. Looking around.', 'Nothing yet. Keep looking.'],
  hunt:        ['Silent alarm! Moving now.', 'Copy that, control. On my way.', 'Something’s wrong. Heading over.'],
  sweep:       ['Sweeping the {room}. Checking the lockers.', 'Routine sweep, {room}.', 'Control, starting on the {room}.'],
  lightsoff:   ['Who turned the lights off?', 'Lights are out in here. Odd.', 'That switch again…'],
  radioon:     ['Who left the radio on?', 'Hello? Is someone in here?', 'That radio wasn’t on a minute ago.'],
  giveup:      ['Must be the pipes.', 'Nothing here. Probably nothing.', 'Hm. Nothing. Back to it.', 'Old building. Always creaking.'],
  idle:        ['All quiet.', 'Control, nothing to report.', 'Another long night…', 'Hate this place after dark.'],
  caught:      ['Got you!', 'Gotcha. Hands where I can see them!', 'Don’t you move!'],
  backup:      ['Backup on site. Where do you want me?', 'Second unit here.'],
  // Routines, radio and reports (realism update)
  checkin:     ['Control, all quiet my end.', 'Copy, control. Nothing to report.', 'Still here. Still bored.', 'Yeah, all good, control.'],
  sorry:       ['Sorry, control — was on the other line.', 'Yeah, yeah, I’m here. Sorry.', 'Copy, copy. Had my hands full.'],
  coffee:      ['Grabbing a coffee. Back in five.', 'Control, ten-minute break.', 'Kettle’s calling.'],
  toilet:      ['Control, two minutes. Nature calls.', 'Back in a sec.'],
  phone:       ['Hang on, my phone’s going.', 'Hi love… no, still at work.', 'Yeah? What now?'],
  report_door: ['Control, this door was shut earlier.', 'That door wasn’t like that before…', 'Control, somebody’s moved this door.'],
  report_loot: ['Control! The plinth is empty! It’s gone!', 'It’s gone — someone’s taken it!'],
  report_prints: ['Wet footprints. Fresh ones.', 'Control, there are footprints here. Not mine.', 'Someone’s tracked water through here.'],
  shiftout:    ['That’s me done. Shift change, control.', 'Clocking off. Relief’s on the way.'],
  shiftin:     ['Relief on site. Right, let’s have a look round.', 'Evening, control. Fresh pair of eyes.'],
  truck:       ['Copy, heading to the dock for the delivery.', 'Delivery? At this hour? On my way.'],
};

/** A random line for `event` ({room} is filled in). */
export function pickBark(event, vars = {}) {
  const list = BARKS[event];
  if (!list) return null;
  return list[(Math.random() * list.length) | 0].replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
}

let voice = null;
function chooseVoice() {
  if (voice || !window.speechSynthesis) return voice;
  const vs = speechSynthesis.getVoices();
  if (!vs.length) return null;
  // Prefer a male-sounding English voice; any English voice will do.
  voice = vs.find(v => /en[-_]/i.test(v.lang) && /male|david|daniel|alex|fred|guy|george|mark/i.test(v.name) && !/female/i.test(v.name))
    || vs.find(v => /^en/i.test(v.lang)) || vs[0];
  return voice;
}
if (window.speechSynthesis) speechSynthesis.onvoiceschanged = () => { voice = null; chooseVoice(); };

/**
 * Say a line out loud and subtitle it.
 * @param o { who, volume 0..1, radio (bool: a bit faster/flatter), dir }
 */
export function speak(text, { who = 'GUARD', volume = 1, radio = false, dir = null } = {}) {
  if (!text) return;
  caption(text, { who: who + (radio ? ' (radio)' : ''), dir });
  if (!window.speechSynthesis || volume <= 0.02 || settings.voices === false) return;
  try {
    const u = new SpeechSynthesisUtterance(text);
    const v = chooseVoice(); if (v) u.voice = v;
    u.pitch = radio ? 0.75 : 0.65;
    u.rate = radio ? 1.1 : 1.0;
    u.volume = Math.max(0, Math.min(1, volume * settings.volume));
    // Don't queue up a backlog: the newest line wins.
    if (speechSynthesis.speaking) speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch { /* speech not available */ }
}

/** Stop talking (round over, menu). */
export function hush() { try { window.speechSynthesis?.cancel(); } catch { /* ignore */ } }
