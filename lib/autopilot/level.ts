/** The level: the bias that holds the thermostat at zero price shift. Pure.
 *
 *  `b` is K of fed BT1 (positive = fed colder = more heat). The feed is `b + shift` (live.ts
 *  `cycle`): the planner moves heat in time on top of it, and nothing else owns the level.
 *
 *  It learns from the house as measured, not from a forecast. A ring keeps the last day of slots as
 *  fed (`noteSlot`: the target in force, the level and the shift, whether the feed was live and not
 *  clamped by the pump's own thresholds) and, once history has recorded the slot, as measured
 *  (`readSlots`: its indoor and whether hot water ran in it). A slot is read only from its own
 *  history record, never from a neighbour's. From the usable slots at the target in force (`gapOf`,
 *  at least half the day: read, an indoor reading, no hot water in it or the slot before):
 *
 *      e* = target − mean(ti_k − x_k) − γ·b        γ = lever / H, K indoor per K of bias
 *
 *  the indoor each slot would have had at the level in force now and no shift, against the target:
 *  the gap at zero shift, within ±`MAX_GAP`. `x_k` is what the bias fed explains of slot k's indoor
 *  (`biasResponse`): the ring's fed biases run through the house model from where the slots before
 *  the ring left it (`origin`, carried on as slots drop out and stored with the ring, so a week of
 *  nightly setbacks is in the mass as it was; without it, from the day before taken to be like the
 *  ring). A slot without a model input, a restart or a gap in the feed changes nothing. Without
 *  the model, `γ·(b_k + shift_k)`, `b_k` the level fed (a setback's included). A slot's target in force is kept for the sensor check: a slot further
 *  than `IMPLAUSIBLE_K` from its target does not count, and a day's mean that far is a sensor gone
 *  wrong: b holds. So does b while the latest reading is that far off: the slots before it still
 *  count, and would move b on a part of the day.
 *
 *  b moves by `e* · (H / lever) · hours · LEVEL_SPEED / τ` each slot: the gap as K of bias, closed in
 *  about τ / LEVEL_SPEED. The planner sizes its catch-up to the same e* (planner.ts `heldAt`), and
 *  acts on it within the day.
 *
 *  b is the bias for the home target (`homeTarget`): the setpoint in force most of the last
 *  `HOME_WINDOW` outside Away, the owner's normal. A scheduled setback (a change that comes back
 *  within a day) and Away leave b alone: the level fed is b moved by the bias the target in force
 *  needs, `(target − home) · H / lever` (`fedLevel`), and the planner holds the target in force
 *  from there. Only a new normal moves b (`retarget`), as a curve offset change does (`handOver`,
 *  which moves the ring's biases with b). The gap reads only slots at the home target.
 *
 *  After the house is disturbed (no slot fed or no reading for `GAP_SLOTS`) b holds and the
 *  planner's gap is 0 for one envelope time constant, at most `HOLD_MAX_H` (`holding`), and never
 *  more than `HOLD_WEEK_SLOTS` in any `WEEK_SLOTS`. After Away's end they hold until the day's mean
 *  is within `RECOVERED_K` of the target, at most `AWAY_HOLD_SLOTS`, outside that cap. Why a hold, not a better start for
 *  the bias response: e* reads the ring's oldest slot as steady, and after such a change the mass
 *  is still far from it for about τ. The ring is a day, the mass's own lag is days, so the
 *  response cannot be seeded from what the ring holds, and a seed from the model's mass estimate
 *  would bring the model's error into b instead. Read as level error that transient wound b to its
 *  clamp after a deep Away and 1.8 K off after a 2-day outage (resilience review, 2026-11-28).
 *  Nothing smaller arms it: a thermostat change is in the ring's levels fed and the bias
 *  response, and a short gap's slots are simply not usable. Armed by those, a nightly setback or a
 *  daily gap of a few hours held b at its start for good (re-review, 2026-11-28).
 *
 *  Before the house model there is no plan: the shift is `LEARN_KP` × (home target − the ring's mean
 *  indoor at it) (`learningShift`), recorded in the ring like any shift, so e* already counts it, and
 *  b steps at `LEARN_SPEED`: on the default gains the two together are damped (closed-loop test,
 *  2026-11-28: at LEVEL_SPEED and KP 2 a slab swung +0.69 / −0.40 K over the first 11 days).
 *
 *  The whole state (b, the ring, the slot b last stepped at, the target last seen, the setpoints of
 *  the last two days, the home target and when it last changed, the model b last stepped on) is
 *  stored, so a restart resumes it
 *  (docs/autopilot-control-loops.md). */
import type {HouseParams} from './model';
import {envelopeTau, stepHouse} from './model';
import {CURVE_TAU_H} from './actuator';
import {comfortBias} from './trim';
import type {SupplyCurve} from './curve';

/** Slots kept: a day. */
export const LEVEL_WINDOW = 96;
/** A slot further than this from the newest fed slot, or from the newest reading, is a gap in the
 *  feed or the readings: the house was disturbed (`holding`). Readings land a slot late. 12 h. */
export const GAP_SLOTS = 48;
/** The hold after a disturbance is the envelope time constant, at most this, hours. */
export const HOLD_MAX_H = 72;
/** b never holds more than `HOLD_WEEK_SLOTS` (3 days) in any `WEEK_SLOTS`: a week's holds count
 *  from the first (`held`). */
export const WEEK_SLOTS = 7 * 96;
export const HOLD_WEEK_SLOTS = 3 * 96;
/** After Away's end b holds until the day's mean is within `RECOVERED_K` of the target, at most
 *  `AWAY_HOLD_SLOTS`: a heavy house takes longer than 3 days to warm back up, and learning during
 *  that recovery reads the cold mass as a level error. */
export const RECOVERED_K = 1;
export const AWAY_HOLD_SLOTS = 7 * 96;
/** Away off: the slots its thermostat may take to come back (`retarget`). */
export const AWAY_END_SLOTS = 4;
/** The home target is the setpoint in force for the most slots of this many, outside Away: a
 *  change becomes the new home target once it has held for a day, a nightly setback never does. */
export const HOME_WINDOW = 2 * 96;
/** Usable slots of the last day the gap needs: half of it. */
export const MIN_USABLE = 48;
/** The gap counts as at most this, K indoor: a model or sensor gone wrong moves b no faster. */
export const MAX_GAP = 2;
/** A mean distance from the target beyond this is a sensor gone wrong, not a house: b holds, K. */
export const IMPLAUSIBLE_K = 5;
/** b closes a gap in about 1 / LEVEL_SPEED of the house's time constant; before the model, at a
 *  quarter of that pace (`learningShift`). */
export const LEVEL_SPEED = 4;
export const LEARN_SPEED = LEVEL_SPEED / 4;
/** Past this b is a model or sensor gone wrong, not a house, K. */
export const LEVEL_RANGE = 10;
/** The time constant used when the house's is unknown, and the range one is trusted in, hours. */
export const DEFAULT_TAU_H = 72;
export const TAU_RANGE_H = [12, 14 * 24] as const;
/** K of bias per K indoor before the model knows its lever: the S1155's lever is ~0.45 H. */
export const DEFAULT_BIAS_PER_K = 2;
/** The learning shift, K of bias per K the house is under the target, and the usable slots it needs. */
export const LEARN_KP = 6;
export const LEARN_MIN = 8;

/** One slot as fed (`noteSlot`) and, once history has it, as measured (`readSlots`). */
export interface LevelSlot {
    slot: number;
    target: number;
    b: number;
    shift: number;
    /** The feed was live and not clamped by the pump's thresholds. */
    usable: boolean;
    /** Indoor measured over the slot; undefined without a reading. */
    ti?: number;
    /** Hot water ran in the slot (history's record); undefined until the slot has been read. */
    busy?: boolean;
}

export interface LevelState {
    b: number;
    ring: LevelSlot[];
    /** The slot b last stepped at: the next step counts the time since, at most an hour. */
    slot?: number;
    /** The target in force last seen. */
    target?: number;
    /** The owner's normal: the setpoint in force most of the last `HOME_WINDOW` outside Away
     *  (`retarget`). b is the bias for it. */
    homeTarget?: number;
    /** The setpoints of the last `HOME_WINDOW`, each from the slot it came in; none: Away. */
    setpoints?: {from: number; target?: number}[];
    /** The slot the thermostat last moved to a value it has not had in the last `HOME_WINDOW`
     *  outside Away (not the first one seen): a change that may be a new normal, which the plan
     *  reaches first (live.ts `TARGET_SETTLE_SLOTS`). A recurring setback never is, after its first. */
    changed?: number;
    /** The house model and lever b last stepped on: a slot without the model's inputs, a restart's
     *  first minute included, steps on it (`levelGains`). */
    model?: {house: HouseParams; lever: number};
    /** Away is on (`retarget`): its end holds b until the house is back (`returned`). */
    away?: boolean;
    /** The bias response at the end of the slot before the ring's first (`noteSlot`). */
    origin?: BiasState & {slot: number};
    /** The slot the house was last disturbed at: b and the planner's gap hold from it (`holding`). */
    disturbed?: number;
    /** The first disturbance of the week in force: holds end `HOLD_WEEK_SLOTS` after it. */
    held?: number;
    /** The slot Away last ended at, until the house is back (`recovered`): b holds from it. */
    returned?: number;
}

/** K of bias per K indoor and τ, as the step uses them, and the model the bias response runs on. */
export interface LevelGains {
    biasPerK?: number;
    tauHours?: number;
    house?: HouseParams;
    /** kW of heat per K of bias. */
    lever?: number;
}

export interface Gap {
    /** The gap at zero shift, K indoor (positive: colder than the target), within ±MAX_GAP. */
    gap: number;
    /** Unclamped, and the usable slots it came from. */
    raw: number;
    n: number;
    /** The mean distance from the target is beyond `IMPLAUSIBLE_K`: b holds. */
    implausible: boolean;
}

const read = (s: LevelSlot): s is LevelSlot & {ti: number} => s.ti !== undefined && Number.isFinite(s.ti);
/** Slots with a reading the feed could act in: live, unclamped, no hot water in it or the slot before. */
function measured(ring: LevelSlot[]): (LevelSlot & {ti: number})[] {
    const busy = new Set(ring.filter((s) => s.busy === true).map((s) => s.slot));
    return ring.filter((s): s is LevelSlot & {ti: number} => s.usable && s.busy === false && !busy.has(s.slot - 1) && read(s));
}
/** The slots that may teach the level: measured, and within `IMPLAUSIBLE_K` of their target (a
 *  sensor stuck far off drops out at once, not when the day's mean gets there). */
export const usableSlots = (ring: LevelSlot[]) => measured(ring).filter((s) => Math.abs(s.target - s.ti) <= IMPLAUSIBLE_K);
const mean = (xs: number[]) => xs.reduce((a, v) => a + v, 0) / xs.length;

/** The gap at zero shift and today's level (header), `target` the home target, or undefined with
 *  fewer than `MIN_USABLE` usable slots at it. */
export function gapOf(state: LevelState | undefined, target: number | undefined, gains: LevelGains = {}): Gap | undefined {
    if (!state || target === undefined || !Number.isFinite(target)) return undefined;
    // Only slots at the home target: a setback's slots are aimed elsewhere, and across a new home
    // target the house is between two levels.
    const ok = usableSlots(state.ring).filter((s) => s.target === target);
    if (ok.length < MIN_USABLE) return undefined;
    const g = 1 / biasPerK(gains);
    const x = biasResponse(state.ring, gains, state.origin);
    const raw = target - mean(ok.map((s) => s.ti - (x?.get(s.slot) ?? g * (s.b + s.shift)))) - g * state.b;
    const seen = measured(state.ring);
    const implausible = Math.abs(mean(seen.map((s) => s.target - s.ti))) > IMPLAUSIBLE_K;
    return {gap: clamp(raw, MAX_GAP), raw, n: ok.length, implausible};
}

/** The planner's gap (`heldAt = target − r`): e* once there is one, else 0; 0 while b holds after
 *  a disturbance (`holding`), whose transient e* would read as the level's error. */
export function plannerGap(state: LevelState | undefined, target: number | undefined, gains: LevelGains = {}): number {
    if (state && holding(state, state.slot, gains)) return 0;
    const gap = gapOf(state, target, gains);
    return gap && !gap.implausible ? gap.gap : 0;
}

/** Slots b holds for after a disturbance: the envelope time constant, at most `HOLD_MAX_H`. */
export function holdSlots(gains: LevelGains): number {
    return Math.round(Math.min(HOLD_MAX_H, tau(gains.tauHours)) * 4);
}

/** Whether b holds at `slot`: within `holdSlots` of the last disturbance and `HOLD_WEEK_SLOTS` of
 *  the week's first, or within `AWAY_HOLD_SLOTS` of Away's end until the house is back. */
export function holding(state: LevelState, slot: number | undefined, gains: LevelGains = {}): boolean {
    if (slot === undefined) return false;
    const d = state.disturbed;
    const gapped = d !== undefined && slot < d + holdSlots(gains) && slot < (state.held ?? d) + HOLD_WEEK_SLOTS;
    const r = state.returned;
    return gapped || (r !== undefined && slot < r + AWAY_HOLD_SLOTS && !recovered(state, state.homeTarget ?? state.target));
}

/** The house is back at `target` after Away: the day's usable slots at it (`MIN_USABLE` of them)
 *  are within `RECOVERED_K` of it on average. Not `usableSlots`: a slot still `IMPLAUSIBLE_K`
 *  cold is the recovery, and leaving it out would end the hold early. */
function recovered(state: LevelState, target: number | undefined): boolean {
    const ok = measured(state.ring).filter((s) => s.target === target);
    return ok.length >= MIN_USABLE && Math.abs(mean(ok.map((s) => target! - s.ti))) <= RECOVERED_K;
}

/** The house disturbed at `slot`: the hold re-armed, a new week's count started when the last
 *  one's first hold is a week old. */
function disturb(state: LevelState, slot: number): LevelState {
    const held = state.held !== undefined && slot - state.held < WEEK_SLOTS && slot >= state.held ? state.held : slot;
    return {...state, disturbed: slot, held};
}

/** K of indoor the bias fed explains at the end of each ring slot, with the model; undefined
 *  without it. The ring's fed biases (`b + shift`; none in a slot the ring lacks: the feed idled
 *  and handed BT1 back) through the curve's lag, the lever and the house's air and mass, as
 *  `stepHouse` runs them, no heat while hot water has the compressor (`biasRun`). */
export function biasResponse(ring: LevelSlot[], gains: LevelGains, origin?: LevelState['origin']): Map<number, number> | undefined {
    const {house, lever} = gains;
    if (!house || !(lever! > 0) || !ring.length) return undefined;
    const sorted = [...ring].sort((p, q) => p.slot - q.slot);
    const states = biasRun(sorted, house, lever!, origin);
    return new Map(sorted.map((s) => [s.slot, states.get(s.slot)!.air]));
}

/** The bias response's state at the end of each slot of the (sorted) ring. It starts from where
 *  the slots before the ring left it (`origin`, carried on as they drop out: `noteSlot`), so a
 *  week's nightly setbacks are in the mass as they were. Without it (before the model, after a gap
 *  or a curve offset change) the day before is taken to be like the ring: its shifts at its oldest
 *  level are run through once from steady there, and that end state starts the pass that counts. A
 *  steady start alone left the mass without the day's shifts (a gap rippling 0.4–0.8 K over the day
 *  in the closed-loop test, 0.25–0.5 K this way), and the day before alone read a nightly 4 K setback
 *  as 1.7 K short on a slab (2026-11-28): its mass carries days of them. */
function biasRun(sorted: LevelSlot[], house: HouseParams, lever: number, origin?: LevelState['origin']): Map<number, BiasState> {
    const first = sorted[0].slot, last = sorted[sorted.length - 1].slot;
    const run = (start: BiasState, level?: number) => {
        const out = new Map<number, BiasState>();
        let x = start, k = 0;
        for (let slot = first; slot <= last; slot++) {
            const s = sorted[k]?.slot === slot ? sorted[k++] : undefined;
            x = biasStep(x, s && (level === undefined ? s : {...s, b: level}), house, lever);
            out.set(slot, x);
        }
        return out;
    };
    if (origin && origin.slot === first - 1) return run(origin);
    const b0 = sorted[0].b;
    return run(run(biasSteady(b0, house, lever), b0).get(last)!);
}

/** Slots without a feed after which the bias response is taken to be gone (`noteSlot`). */
const ORIGIN_FADE_SLOTS = 14 * 96;

/** One slot of the bias response: `s` fed (none: no bias), hot water taking the heat if it ran. */
function biasStep(x: BiasState, s: LevelSlot | undefined, house: HouseParams, lever: number): BiasState {
    const bias = s ? s.b + s.shift : 0;
    const curve = bias + (x.curve - bias) * Math.exp(-0.25 / CURVE_TAU_H);
    const q = s?.busy === true ? 0 : lever * curve * 0.25;
    const [air, mass] = stepHouse({...house, gains: 0}, x.air, x.mass, {te: 0, q, sun: 0});
    return {curve, air, mass};
}

/** The bias response: the bias as the curve sees it, and the air and mass it holds above what no
 *  bias would (K). */
export interface BiasState {
    curve: number;
    air: number;
    mass: number;
}

/** The bias response held at `bias` for long. */
function biasSteady(bias: number, house: HouseParams, lever: number): BiasState {
    const air = lever * bias / house.heatLoss;
    return {curve: bias, air, mass: air + house.f * lever * bias * house.rim};
}

/** The slot being fed, as its first feed starts it: into the ring, the day before it dropped.
 *  Later feeds in the slot keep the first, and a slot older than the newest (the clock went back)
 *  is not noted: the newer slots stay. With the model (`gains`), the bias response is carried on
 *  through the slots that drop (`origin`), and through slots not fed as no bias (after
 *  `ORIGIN_FADE_SLOTS` of them, none is left); without the model it is let go. */
export function noteSlot(state: LevelState, fed: {slot: number; target: number; b: number; shift: number; usable: boolean},
    gains: LevelGains = {}): LevelState {
    if (state.ring.some((s) => s.slot >= fed.slot)) return state;
    const ring = state.ring.filter((s) => s.slot > fed.slot - LEVEL_WINDOW && s.slot < fed.slot);
    const next: LevelState = {...state, ring: [...ring, {...fed}]};
    if (ring.length === state.ring.length) return next;
    delete next.origin;
    const {house, lever} = gains;
    if (!house || !(lever! > 0)) return next;
    const sorted = [...state.ring].sort((p, q) => p.slot - q.slot);
    const to = next.ring[0].slot - 1;
    const states = biasRun(sorted, house, lever!, state.origin);
    let at = sorted.filter((s) => s.slot <= to).pop()!.slot;
    let x = states.get(at)!;
    // Slots between the last dropped and the ring's first were not fed: no bias. After two weeks of
    // that, none is left.
    if (to - at > ORIGIN_FADE_SLOTS) return {...next, origin: {slot: to, curve: 0, air: 0, mass: 0}};
    for (; at < to; at++) x = biasStep(x, undefined, house, lever!);
    return {...next, origin: {slot: to, ...x}};
}

/** The ring's slots before `slot` not yet read, read from their own history record (`indoor(s)`:
 *  that slot's indoor, if it had one, and its hot water; undefined until history has recorded it).
 *  A slot history has not recorded yet is tried again next time. The same state when nothing new.
 *  A slot after `slot` (the clock went back) is closed without a reading: the record history makes
 *  for that slot number later is another pass's. */
export function readSlots(state: LevelState, slot: number,
    indoor: (slot: number) => {ti?: number; busy: boolean} | undefined): LevelState {
    let changed = false;
    const ring = state.ring.map((s) => {
        if (s.busy !== undefined || s.slot === slot) return s;
        if (s.slot > slot) { changed = true; return {...s, busy: false}; }
        const v = indoor(s.slot);
        if (!v) return s;
        changed = true;
        const ti = v.ti !== undefined && Number.isFinite(v.ti) ? v.ti : undefined;
        return {...s, ...ti !== undefined ? {ti} : {}, busy: v.busy === true};
    });
    return changed ? {...state, ring} : state;
}

/** b's step for `slot` (header), `target` the home target: once a slot, holding while it may not learn (Simulated, Away), the gap
 *  is unknown, a sensor is implausible, or within the hold after a disturbance. A gap of more than
 *  `GAP_SLOTS` since the newest slot fed or the newest reading dates a disturbance here. */
export function stepLevel(state: LevelState, slot: number, target: number, integrate: boolean, gains: LevelGains = {}): LevelState {
    if (state.slot === slot) return state;
    const hours = state.slot === undefined ? 0 : Math.min(1, Math.max(0, (slot - state.slot) * 0.25));
    const sorted = [...state.ring].sort((p, q) => p.slot - q.slot);
    const latest = sorted.filter(read).pop();
    const newest = sorted[sorted.length - 1];
    const gapped = (newest !== undefined && slot - newest.slot > GAP_SLOTS) || (latest !== undefined && slot - latest.slot > GAP_SLOTS + 1);
    const disturbed = gapped ? disturb(state, slot) : state;
    // The Away hold ends for good once the house is back, or a week on: a later cold day is not Away.
    const back = disturbed.returned !== undefined && (slot >= disturbed.returned + AWAY_HOLD_SLOTS || recovered(disturbed, target));
    const next = {...disturbed, slot, returned: back ? undefined : disturbed.returned};
    if (next.returned === undefined) delete next.returned;
    const off = latest !== undefined && Math.abs(latest.target - latest.ti) > IMPLAUSIBLE_K;
    const gap = integrate && !off && !holding(next, slot, gains) ? gapOf(state, target, gains) : undefined;
    // Before the model, slower: with the learning shift on top it is damped (`LEARN_SPEED`).
    const speed = gains.house ? LEVEL_SPEED : LEARN_SPEED;
    const b = gap && !gap.implausible
        ? clamp(state.b + gap.gap * biasPerK(gains) * hours * speed / tau(gains.tauHours), LEVEL_RANGE) : state.b;
    return {...next, b};
}

/** The target in force at `slot`, `away`: Away is on. Outside Away it is noted with the last
 *  `HOME_WINDOW`'s setpoints, and the home target is the one in force for the most of those slots
 *  (`homeOf`): the first target seen, then a change that holds for about a day. A new home target
 *  moves b at once by the bias it needs, `Δhome · H / lever`; a setback that comes back sooner, and
 *  Away, leave b and the home target as they are (the level fed follows the target in force,
 *  `fedLevel`). A move to a value not had in that window is dated (`changed`): a scheduled setback
 *  recurs, so only its first night is. Away's end holds b until the house is back (`returned`): the
 *  days at Away's temperature are in the mass. */
export function retarget(state: LevelState, target: number, slot: number, gains: LevelGains = {}, away = false): LevelState {
    if (!Number.isFinite(target)) return state;
    const before = state.setpoints ?? [];
    const setpoints = noteSetpoint(before, away ? undefined : target, slot);
    const next: LevelState = {...state, target, setpoints};
    if (away) return {...next, away: true};
    if (state.away) { delete next.away; next.returned = slot; }
    // Away off before the thermostat comes back (Homey's order): Away's temperature then is no move.
    if (next.returned !== undefined && slot - next.returned < AWAY_END_SLOTS && target !== state.homeTarget) return next;
    if (state.homeTarget !== undefined && !homeSlots(before, slot - 1).some((r) => r.target === target && r.n > 0)) next.changed = slot;
    // Until the window is full the home target is the one in force, as if each change were a new
    // normal: a first night's setback is not taken for the owner's normal.
    const full = homeSlots(setpoints, slot).reduce((a, r) => a + r.n, 0) >= HOME_WINDOW;
    const home = full ? homeOf(setpoints, slot, state.homeTarget) : target;
    if (state.homeTarget === undefined || home === state.homeTarget) return {...next, homeTarget: home ?? target};
    return {...shiftLevel(next, (home! - state.homeTarget) * biasPerK(gains)), homeTarget: home};
}

/** The setpoints with `target` in force from `slot` (undefined: Away), only the runs the last
 *  `HOME_WINDOW` slots outside Away reach kept. A slot before the newest run's (the clock went back)
 *  changes nothing. */
function noteSetpoint(runs: {from: number; target?: number}[], target: number | undefined, slot: number): {from: number; target?: number}[] {
    const last = runs[runs.length - 1];
    if (last && slot < last.from) return runs;
    const next = last && last.target === target ? runs : [...runs, {from: slot, ...target !== undefined ? {target} : {}}];
    return next.slice(next.length - homeSlots(next, slot).length);
}

/** The runs the last `HOME_WINDOW` slots outside Away up to `slot` reach, newest first, each with
 *  its slots inside them (Away's: 0, not counted against the window). */
function homeSlots(runs: {from: number; target?: number}[], slot: number): {target?: number; n: number}[] {
    const out: {target?: number; n: number}[] = [];
    let left = HOME_WINDOW;
    for (let k = runs.length - 1; k >= 0 && left > 0; k--) {
        const r = runs[k];
        const n = r.target === undefined ? 0 : Math.min(left, Math.max(0, Math.min(runs[k + 1]?.from ?? slot + 1, slot + 1) - r.from));
        left -= n;
        out.push({...r.target !== undefined ? {target: r.target} : {}, n});
    }
    return out;
}

/** The target in force for the most of the last `HOME_WINDOW` slots outside Away up to `slot`; a
 *  tie keeps `current`. Undefined without any. */
export function homeOf(runs: {from: number; target?: number}[], slot: number, current?: number): number | undefined {
    const count = new Map<number, number>();
    for (const r of homeSlots(runs, slot)) if (r.target !== undefined && r.n > 0) count.set(r.target, (count.get(r.target) ?? 0) + r.n);
    let best = current;
    for (const [t, n] of count) if (n > (best === undefined ? 0 : count.get(best) ?? 0)) best = t;
    return best;
}

/** The shift while the model learns: `LEARN_KP` × (the home target − the ring's mean usable indoor
 *  at it), within the profile's limits; 0 before `LEARN_MIN` usable slots. */
export function learningShift(state: LevelState | undefined, target: number, limits: {maxBias: number; maxCoastBias: number}): number {
    const ok = state ? usableSlots(state.ring).filter((s) => s.target === target) : [];
    if (ok.length < LEARN_MIN || !Number.isFinite(target)) return 0;
    const shift = LEARN_KP * (target - mean(ok.map((s) => s.ti)));
    return Math.round(Math.max(-limits.maxCoastBias, Math.min(limits.maxBias, shift)) * 10) / 10;
}

/** K of bias per K indoor and τ from the house model: `H / lever`, the steady heat a K indoor needs
 *  against what a K of bias gives. */
export function levelGains(house: HouseParams | undefined, lever: number | undefined): LevelGains {
    if (!house) return {};
    return {...lever! > 0 ? {biasPerK: house.heatLoss / lever!, house, lever} : {}, tauHours: envelopeTau(house)};
}

/** b at a first start with nothing stored: the house model's estimate of the bias that holds the
 *  setpoint at the coming day's outdoor mean (trim.ts `comfortBias`, with the learned curve),
 *  else 0. */
export function startLevel(house: HouseParams | undefined, supply: SupplyCurve | undefined, heatPerSupplyK: number | undefined,
    setpoint: number, te: number | undefined): number {
    if (!house || !supply || te === undefined) return 0;
    return clamp(Math.round(comfortBias(house, {supply, heatPerSupplyK}, setpoint, te) * 10) / 10, LEVEL_RANGE);
}

/** b moved by `deltaK`, the ring as it is: a new home target (`retarget`), whose slots before it do
 *  not count. */
export function shiftLevel(state: LevelState, deltaK: number): LevelState {
    return Number.isFinite(deltaK) ? {...state, b: clamp(state.b + deltaK, LEVEL_RANGE)} : state;
}

/** The heat curve offset moved (curve-advice.ts `trimShiftFor`): the curve now gives `−deltaK` of
 *  bias itself, so b moves by `deltaK` and the ring's levels with it, as if that heat had always
 *  come from the curve. The house's heat is unchanged, and so is the gap: the bias response is
 *  worked out from the ring, so it needs no model to move. */
export function handOver(state: LevelState, deltaK: number, gains: LevelGains = {}): LevelState {
    if (!Number.isFinite(deltaK)) return state;
    const b = clamp(state.b + deltaK, LEVEL_RANGE);
    const d = b - state.b;
    // The bias before the ring moves with it, held long (`biasSteady`); without the model it is let go.
    const {origin, ...rest} = state;
    const {house, lever} = gains;
    const moved = origin && house && lever! > 0 ? biasSteady(d, house, lever!) : undefined;
    return {...rest, b, ring: state.ring.map((s) => ({...s, b: s.b + d})),
        ...origin && moved ? {origin: {slot: origin.slot, curve: origin.curve + moved.curve, air: origin.air + moved.air, mass: origin.mass + moved.mass}} : {}};
}

/** The level fed at `target` (the target in force): b moved by the bias the distance from the home
 *  target needs, `(target − home) · H / lever` (a setback, Away), within `LEVEL_RANGE`, to 0.1 K. */
export function fedLevel(state: LevelState, target = state.target, gains: LevelGains = {}): number {
    const home = state.homeTarget;
    const away = target !== undefined && home !== undefined && Number.isFinite(target) ? (target - home) * biasPerK(gains) : 0;
    return Math.round(clamp(state.b + away, LEVEL_RANGE) * 10) / 10;
}

/** A stored level, or undefined when it is not one. */
export function readLevel(raw: unknown): LevelState | undefined {
    const r = raw as Partial<LevelState> | null | undefined;
    if (!r || !Number.isFinite(r.b)) return undefined;
    const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
    const ring = Array.isArray(r.ring) ? r.ring.filter((s) => s && ok(s.slot) && ok(s.target) && ok(s.b) && ok(s.shift)
        && (s.ti === undefined || ok(s.ti))).map((s): LevelSlot => ({slot: s.slot, target: s.target, b: s.b, shift: s.shift,
        usable: s.usable === true, ...s.ti !== undefined ? {ti: s.ti} : {}, ...typeof s.busy === 'boolean' ? {busy: s.busy} : {}})) : [];
    const m = r.model;
    const house = m?.house && HOUSE_KEYS.every((k) => ok(m.house[k])) ? m.house : undefined;
    // Before the home target, Away kept the home's b and target aside (`home`): they are b and it.
    const old = (raw as {home?: {b?: unknown; target?: unknown}}).home;
    const kept = old && ok(old.b) && ok(old.target) ? {b: old.b, target: old.target} : undefined;
    const setpoints = Array.isArray(r.setpoints) ? r.setpoints.filter((p) => p && ok(p.from) && (p.target === undefined || ok(p.target)))
        .map((p) => ({from: p.from, ...p.target !== undefined ? {target: p.target} : {}})) : [];
    const homeTarget = kept?.target ?? r.homeTarget;
    return {b: clamp(kept?.b ?? r.b!, LEVEL_RANGE), ring, ...ok(r.slot) ? {slot: r.slot} : {},
        ...ok(r.target) ? {target: r.target} : {}, ...ok(homeTarget) ? {homeTarget} : {},
        ...setpoints.length ? {setpoints} : {}, ...ok(r.changed) ? {changed: r.changed} : {},
        ...house && ok(m!.lever) && m!.lever > 0 ? {model: {house: {...house}, lever: m!.lever}} : {},
        ...r.away === true || kept ? {away: true} : {}, ...ok(r.disturbed) ? {disturbed: r.disturbed} : {}, ...ok(r.held) ? {held: r.held} : {},
        ...ok(r.returned) ? {returned: r.returned} : {},
        ...r.origin && ['slot', 'curve', 'air', 'mass'].every((k) => ok((r.origin as any)[k]))
            ? {origin: {slot: r.origin.slot, curve: r.origin.curve, air: r.origin.air, mass: r.origin.mass}} : {}};
}

const HOUSE_KEYS: (keyof HouseParams)[] = ['heatLoss', 'ci', 'cm', 'rim', 'f', 'sun', 'sunE', 'sunW', 'gains'];

/** K of bias per K indoor: the model's `H / lever`, else `DEFAULT_BIAS_PER_K`. */
export function biasPerK(gains: LevelGains): number {
    const v = gains.biasPerK;
    return v !== undefined && v > 0 && Number.isFinite(v) ? v : DEFAULT_BIAS_PER_K;
}

function tau(hours: number | undefined): number {
    if (hours === undefined || !Number.isFinite(hours)) return DEFAULT_TAU_H;
    return Math.min(TAU_RANGE_H[1], Math.max(TAU_RANGE_H[0], hours));
}

function clamp(v: number, range: number): number {
    return Math.min(range, Math.max(-range, v));
}
