// =============================================================================
// rules.js — round rules both sides agree on: loadout items and scoring.
//
// LOADOUTS: before each round each player picks 2 items.
// SCORING:  the winner gets 100 points plus style bonuses, so a win can be a
//           narrow one or a big one. The score screen lists every bonus.
// =============================================================================
import { CFG } from './state.js';

export const LOADOUT_PICKS = 2;

export const THIEF_ITEMS = [
  { id: 'bottles', name: 'BOTTLES ×3',       key: 'G', desc: 'Throw one to fake a noise. Glass breaking draws the guard and trips sound sensors.' },
  { id: 'jammer',  name: 'CAMERA JAMMER',    key: 'Q', desc: 'Aim at a camera and press Q: it shows NO SIGNAL for 10 s. Two charges.' },
  { id: 'pick',    name: 'FAST LOCKPICK',    key: 'E', desc: 'Two pins instead of three, and a wider sweet spot.' },
  { id: 'battery', name: 'SPARE NV BATTERY', key: '',  desc: 'A second full night-vision charge, swapped in when the first dies.' },
  { id: 'shoes',   name: 'SOFT SHOES',       key: '',  desc: 'Quieter footsteps. Sprinting carries half as far and glass barely crunches.' },
  { id: 'mirror',  name: 'BEAM MIRRORS ×2',  key: 'E',  desc: 'In night vision, aim at a tripwire and hold E for 3 s, standing still: the beam is bypassed for the rest of the round. The Overseer sees a faint flicker.' },
];

export const OVERSEER_ITEMS = [
  { id: 'tripwire', name: '+1 TRIPWIRE',    desc: 'One more free tripwire in prep, and one more allowed in total.' },
  { id: 'backup',   name: 'BACKUP GUARD',   desc: `Call a second guard for ${CFG.BACKUP_TIME} s, once per round.` },
  { id: 'sensor',   name: 'MOBILE SENSOR',  desc: 'A motion sensor you can move to any room (free in prep, ⚡10 later).' },
  { id: 'power',    name: 'FAST RECHARGE',  desc: 'Power recharges 40% faster.' },
];

export const DEFAULT_LOADOUT = { thief: ['bottles', 'pick'], overseer: ['tripwire', 'power'] };

/** Keep only known ids, at most LOADOUT_PICKS of them. */
export function cleanLoadout(role, items) {
  const known = (role === 'thief' ? THIEF_ITEMS : OVERSEER_ITEMS).map(i => i.id);
  const out = [...new Set((items || []).filter(i => known.includes(i)))].slice(0, LOADOUT_PICKS);
  return out.length ? out : DEFAULT_LOADOUT[role].slice();
}

// -----------------------------------------------------------------------------
// Scoring
// -----------------------------------------------------------------------------
export const WIN_POINTS = 100;

/**
 * @param winner 'thief' | 'overseer'
 * @param f      facts: { spotted, item ('gold'|'docs'), timeLeft (s), powerLeft, cause }
 *               cause: 'collapse' | 'guard' | 'gas' | 'sealed' | 'timer' | 'extract'
 * @returns { base, bonuses: [{id, label, pts, got}], total, tier }
 */
export function scoreRound(winner, f) {
  const bonuses = winner === 'thief' ? [
    { id: 'ghost', label: 'GHOST — never spotted', pts: 50, got: (f.spotted || 0) === 0 },
    { id: 'gold',  label: 'GOLD RUN — took the gold, not the documents', pts: 40, got: f.item === 'gold' },
    { id: 'quick', label: 'CLEAN GETAWAY — out with 2:00+ left', pts: 30, got: (f.timeLeft || 0) > 120 },
    // Partial outcomes: the job worked, but the police have something to go on.
    { id: 'ident', label: 'IDENTIFIED — face captured on camera', pts: -40, got: !!f.identified, penalty: true },
    { id: 'evidence', label: `EVIDENCE LEFT — ${(f.evidence || []).join(', ') || 'none'}`, pts: -10 * Math.min(2, (f.evidence || []).length), got: (f.evidence || []).length > 0, penalty: true },
  ] : [
    { id: 'power',    label: 'POWER TO SPARE — won with ⚡50+ left', pts: 30, got: (f.powerLeft || 0) >= 50 },
    { id: 'collapse', label: 'BROKEN — won by panic collapse, not the timer', pts: 50, got: f.cause === 'collapse' },
  ];
  const extra = bonuses.reduce((a, b) => a + (b.got ? b.pts : 0), 0);
  const max = bonuses.reduce((a, b) => a + (b.penalty ? 0 : b.pts), 0);
  const k = extra / max;
  const tier = k >= 1 ? (winner === 'thief' ? 'PERFECT HEIST' : 'TOTAL CONTROL')
    : k >= 0.5 ? 'BIG WIN' : k > 0 ? 'CLEAN WIN' : 'NARROW WIN';
  return { base: WIN_POINTS, bonuses, total: Math.max(WIN_POINTS / 2, WIN_POINTS + extra), tier };
}
