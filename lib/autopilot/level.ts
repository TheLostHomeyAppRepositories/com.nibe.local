/** The level: the bias that holds the thermostat at zero price shift. Pure.
 *
 *  `b` is K of fed BT1 (positive = fed colder = more heat). The feed is `b + shift` (live.ts
 *  `cycle`): the planner moves heat in time on top of it, and nothing else owns the level.
 *
 *  It learns from the house as measured, not from a forecast. A ring keeps the last day of slots as
 *  fed (`noteSlot`: the target in force, the level and the shift, whether the feed was live and not
 *  clamped by the pump's own thresholds) and, once history has recorded the slot, as measured
 *  (`readSlots`: its indoor and whether hot water ran in it). A slot is read only from its own
 *  history record, never from a neighbour's. From the usable slots (`gapOf`, at least half the day:
 *  read, an indoor reading, no hot water in it or the slot before):
 *
 *      e* = target − mean(ti_k − x_k) − γ·b        γ = lever / H, K indoor per K of bias
 *
 *  the indoor each slot would have had at the level in force now and no shift, against the target:
 *  the gap at zero shift, within ±`MAX_GAP`. `x_k` is what the bias fed explains of slot k's indoor:
 *  the bias response (`stepResponse`), a running state of the model's curve, air and mass under the
 *  bias actually fed, stepped once a slot and stored with the level, so a restart resumes it
 *  exactly. Every slot steps it: a slot fed live, one fed while unusable (a clamp, Simulated, the
 *  warm-up for Away's return), one the feed idled in (bias 0: the pump on its own sensor) and one
 *  missed (the app not running: the bias last fed for its first slot, while the write lasts, then 0). So after Away, an outage or a gap the
 *  mass the house lost is in the response, and the gap reads the level, not the transient; no
 *  hold is needed. Without the model, `γ·(b_k + shift_k)`, `b_k` the level fed (a setback's
 *  included). A slot's target in force is kept for the sensor check: a slot further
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
 *  which moves the ring's biases and the response with b).
 *
 *  Before the house model there is no plan: the shift is `LEARN_KP` × (home target − the ring's mean
 *  indoor at it) (`learningShift`), recorded in the ring like any shift, so e* already counts it, and
 *  b steps at `LEARN_SPEED`: on the default gains the two together are damped (closed-loop test,
 *  2026-11-28: at LEVEL_SPEED and KP 2 a slab swung +0.69 / −0.40 K over the first 11 days).
 *
 *  The whole state (b, the ring, the bias response, the bias last fed, the slot b last stepped at,
 *  the target last seen, the setpoints of the last two days, the home target and when it last
 *  changed, the model b last stepped on) is stored, so a restart resumes it
 *  (docs/autopilot-control-loops.md). */
import type {HouseParams} from './model';
import {envelopeTau, stepHouse} from './model';
import {CURVE_TAU_H} from './actuator';
import {comfortBias} from './trim';
import type {SupplyCurve} from './curve';

/** Slots kept: a day. */
export const LEVEL_WINDOW = 96;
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
// Wide enough to carry the hand-over of a curve set several steps off (the maintainer's offset
// moved 6 -> 2 -> 3 on 28 Nov: at 10 the clamp threw away what the curve no longer gave, and the
// level ended a curve's worth short). The fed value has its own limits (actuator.ts).
export const LEVEL_RANGE = 25;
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
    /** The bias response's air at the end of the slot, K, once it has stepped through it. */
    x?: number;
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
    /** Away is on (`retarget`). */
    away?: boolean;
    /** The slot Away last ended at, for `AWAY_END_SLOTS` after it (`retarget`). */
    returned?: number;
    /** The bias response at the end of slot `slot` (`stepResponse`). */
    response?: Response;
    /** The bias the heat pump holds now, as last noted: a slot's bias when fed (`noteSlot`), 0 once
     *  the feed hands BT1 back (`noteIdle`). Slots no feed noted step the response with it. */
    fed?: number;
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
 *  fewer than `MIN_USABLE` usable slots. With the bias response, every slot it has stepped through
 *  counts (`x`), whatever its target: the level fed there carries the distance from the home
 *  target (`fedLevel`), so `ti − x` is the same house at no bias in a setback's slot as in the
 *  home's, and a new home target moves b by what it moves the target (`retarget`). Read on the
 *  home target's slots alone, a slab with a nightly 1 K setback learned b 0.25 K low: the daytime
 *  outdoor is warmer than the day's. Without the response, the steady form, on the home target's
 *  slots only: there a setback's slots are aimed elsewhere. */
export function gapOf(state: LevelState | undefined, target: number | undefined, gains: LevelGains = {}): Gap | undefined {
    if (!state || target === undefined || !Number.isFinite(target)) return undefined;
    const run = state.response !== undefined && gains.house !== undefined;
    const ok = usableSlots(state.ring).filter((s) => (run ? s.x !== undefined : s.target === target));
    if (ok.length < MIN_USABLE) return undefined;
    const g = 1 / biasPerK(gains);
    const raw = target - mean(ok.map((s) => s.ti - (run ? s.x! : g * (s.b + s.shift)))) - g * state.b;
    const seen = measured(state.ring);
    const implausible = Math.abs(mean(seen.map((s) => s.target - s.ti))) > IMPLAUSIBLE_K;
    return {gap: clamp(raw, MAX_GAP), raw, n: ok.length, implausible};
}

/** The planner's gap (`heldAt = target − r`): e* once there is one, else 0. */
export function plannerGap(state: LevelState | undefined, target: number | undefined, gains: LevelGains = {}): number {
    const gap = gapOf(state, target, gains);
    return gap && !gap.implausible ? gap.gap : 0;
}

/** A ring slot not read this many slots on is stepped through as read without hot water: its
 *  history record is not coming. */
export const READ_WAIT_SLOTS = 4;
/** No slot noted for this long: the response has settled at bias 0 (the pump on its own sensor). */
const SETTLE_SLOTS = 14 * 96;

/** The bias response (header) stepped on through the slots before `slot`: each ring slot with its
 *  bias (`b + shift`; no heat while hot water had the compressor), each slot the ring lacks with the
 *  bias last fed for its first slot (the slot before's, or `fed` after the newest), then 0. A ring slot is stepped once
 *  history has read it (its hot water known), or `READ_WAIT_SLOTS` before `now`; the response
 *  waits for it meanwhile, a slot or two. Its first start, when the model comes, is the ring's mean
 *  bias held long. The same state without the model or nothing to step. */
export function stepResponse(state: LevelState, slot: number, gains: LevelGains, now = slot): LevelState {
    const {house, lever} = gains;
    const sorted = [...state.ring].sort((p, q) => p.slot - q.slot);
    if (!house || !(lever! > 0) || (!state.response && !sorted.length)) return state;
    const bias = (s: LevelSlot) => s.b + s.shift;
    // Slots dropped from the ring before the model could step them (it was learning): unknown, so
    // the response starts again as the ring's mean bias held long.
    const lost = !state.response || state.response.slot < sorted[0]?.slot - 1;
    const start = lost ? mean(sorted.map(bias)) : undefined;
    let r: Response = lost ? {slot: sorted[0].slot - 1, bias: start!, ...biasSteady(start!, house, lever!)} : state.response!;
    const bySlot = new Map(sorted.map((s) => [s.slot, s]));
    const newest = sorted[sorted.length - 1]?.slot ?? -Infinity;
    const x = new Map<number, number>();
    while (r.slot < slot - 1) {
        const k = r.slot + 1;
        const s = bySlot.get(k);
        if (s) {
            if (s.busy === undefined && k > now - 1 - READ_WAIT_SLOTS) break;
            r = {slot: k, bias: bias(s), ...biasStep(r, bias(s), s.busy === true, house, lever!)};
            x.set(k, r.air);
            continue;
        }
        // Not noted: the app was not running. A write lasts about 5 min on the pump, so the bias last
        // fed covers this first missed slot only; after it the pump runs on its own sensor (bias 0)
        // until the next noted slot. Holding the last bias through the gap credited heat the house
        // never got, and b climbed 1-3 K after a few hours down (review of 99bb32d, 2026-11-28).
        const next = sorted.find((p) => p.slot > k)?.slot ?? slot;
        const first = k > newest ? state.fed ?? r.bias : r.bias;
        const to = Math.min(next, slot) - 1;
        r = {slot: k, bias: first, ...biasStep(r, first, false, house, lever!)};
        if (to > k) {
            if (to - k > SETTLE_SLOTS) r = {slot: to, bias: 0, ...biasSteady(0, house, lever!)};
            else for (let j = k + 1; j <= to; j++) r = {slot: j, bias: 0, ...biasStep(r, 0, false, house, lever!)};
        }
    }
    if (r === state.response) return state;
    return {...state, response: r, ring: state.ring.map((s) => (x.has(s.slot) ? {...s, x: x.get(s.slot)} : s))};
}

/** One slot of the bias response at `bias`, hot water taking the heat if it ran (`busy`): the
 *  curve's lag, the lever and the house's air and mass, as `stepHouse` runs them. */
function biasStep(x: BiasState, bias: number, busy: boolean, house: HouseParams, lever: number): BiasState {
    const curve = bias + (x.curve - bias) * Math.exp(-0.25 / CURVE_TAU_H);
    const q = busy ? 0 : lever * curve * 0.25;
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

/** The bias response at the end of `slot`, and the bias it last stepped with. */
export type Response = BiasState & {slot: number; bias: number};

/** The bias response held at `bias` for long. */
function biasSteady(bias: number, house: HouseParams, lever: number): BiasState {
    const air = lever * bias / house.heatLoss;
    return {curve: bias, air, mass: air + house.f * lever * bias * house.rim};
}

/** The slot being fed, as its first feed starts it, with the bias it feeds (`b + shift`; a slot the
 *  feed idled in is noted with no bias): into the ring, the day before it dropped, the bias
 *  response stepped through those first (with the model, `gains`): a day of idle slots, b not
 *  stepping, loses none of them. Later feeds in the slot keep the first, and a slot older than the
 *  newest (the clock went back) is not noted: the newer slots stay. */
export function noteSlot(state: LevelState, fed: {slot: number; target: number; b: number; shift: number; usable: boolean},
    gains: LevelGains = {}): LevelState {
    if (state.ring.some((s) => s.slot >= fed.slot)) return state;
    if (state.ring.some((s) => s.slot <= fed.slot - LEVEL_WINDOW)) state = stepResponse(state, fed.slot - LEVEL_WINDOW + 1, gains, fed.slot);
    const ring = state.ring.filter((s) => s.slot > fed.slot - LEVEL_WINDOW && s.slot < fed.slot);
    // The first slot ever fed, with the model: before it the pump ran on its own sensor, no bias held.
    const first = !state.response && !state.ring.length && gains.house && gains.lever! > 0
        ? {response: {slot: fed.slot - 1, bias: 0, curve: 0, air: 0, mass: 0}} : {};
    return {...state, ...first, ring: [...ring, {...fed}], fed: fed.b + fed.shift};
}

/** The feed handed BT1 back (stopped, idle, the pump out of reach): the pump on its own sensor,
 *  no bias, until a slot is fed again. */
export function noteIdle(state: LevelState): LevelState {
    return state.fed === 0 ? state : {...state, fed: 0};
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

/** b's step for `slot` (header), `target` the home target: once a slot, the bias response stepped
 *  first; b holds while it may not learn (Simulated, Away), the gap is unknown or a sensor is
 *  implausible. */
export function stepLevel(state: LevelState, slot: number, target: number, integrate: boolean, gains: LevelGains = {}): LevelState {
    if (state.slot === slot) return state;
    const hours = state.slot === undefined ? 0 : Math.min(1, Math.max(0, (slot - state.slot) * 0.25));
    const stepped = stepResponse(state, slot, gains);
    const next: LevelState = {...stepped, slot};
    if (next.returned !== undefined && slot - next.returned >= AWAY_END_SLOTS) delete next.returned;
    const latest = [...state.ring].sort((p, q) => p.slot - q.slot).filter(read).pop();
    const off = latest !== undefined && Math.abs(latest.target - latest.ti) > IMPLAUSIBLE_K;
    const gap = integrate && !off ? gapOf(stepped, target, gains) : undefined;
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
 *  recurs, so only its first night is. Away's end is kept for `AWAY_END_SLOTS` (`returned`): the
 *  thermostat coming back from Away's temperature then is no move. */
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

/** Away was in force at `slot`, by the setpoints kept (`noteSetpoint`): false for a slot older
 *  than they reach. */
export function awayAt(state: LevelState | undefined, slot: number): boolean {
    const runs = state?.setpoints ?? [];
    for (let k = runs.length - 1; k >= 0; k--) if (runs[k].from <= slot) return runs[k].target === undefined;
    return false;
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

/** An outside estimate of b (the heat curve's, device.ts `curveLevelEstimate`) as a level:
 *  within `LEVEL_RANGE`, to 0.1 K. */
export function levelOf(k: number): number {
    return clamp(Math.round(k * 10) / 10, LEVEL_RANGE);
}

/** b moved by `deltaK`, the ring as it is: a new home target (`retarget`), whose slots before it do
 *  not count. */
export function shiftLevel(state: LevelState, deltaK: number): LevelState {
    return Number.isFinite(deltaK) ? {...state, b: clamp(state.b + deltaK, LEVEL_RANGE)} : state;
}

/** An estimate replaced b (live.ts `ensureLevel`): the bias response starts again from no bias at
 *  `slot`, as at a first feed. The response kept from before measured the house against the old b
 *  and any hand-over made on it; carried past the estimate it credited the house with heat it never
 *  got or lost (the maintainer's −4.4 K of cooling after a −14 K hand-over was undone, 29 Nov).
 *  Without a response (no model yet) only the ring's read-outs go. */
export function restartResponse(state: LevelState, slot: number): LevelState {
    const {response, ...rest} = state;
    const ring = state.ring.map(({x, ...s}) => s);
    return response ? {...rest, ring, response: {slot: slot - 1, bias: 0, curve: 0, air: 0, mass: 0}} : {...rest, ring};
}

/** The heat curve offset moved (curve-advice.ts `trimShiftFor`): the curve now gives `−deltaK` of
 *  bias itself, so b moves by `deltaK` and the ring's levels with it, as if that heat had always
 *  come from the curve. The house's heat is unchanged, and so is the gap: the bias response moves
 *  with b as if the move had always been held. */
export function handOver(state: LevelState, deltaK: number, gains: LevelGains = {}): LevelState {
    if (!Number.isFinite(deltaK)) return state;
    const b = clamp(state.b + deltaK, LEVEL_RANGE);
    const d = b - state.b;
    // The bias response moves with it, as if held at `d` for long (`biasSteady`), on the model b last
    // stepped on when none is given (the feed stopped); without any it is let go, and starts again
    // when the model is back.
    const {response, ...rest} = state;
    const {house, lever} = gains.house ? gains : state.model ? levelGains(state.model.house, state.model.lever) : gains;
    const moved = response && house && lever! > 0 ? biasSteady(d, house, lever!) : undefined;
    const fed = state.fed === undefined ? {} : {fed: state.fed + d};
    if (!moved) return {...rest, ...fed, b, ring: state.ring.map(({x, ...s}) => ({...s, b: s.b + d}))};
    return {...rest, ...fed, b, ring: state.ring.map((s) => ({...s, b: s.b + d, ...s.x !== undefined ? {x: s.x + moved.air} : {}})),
        response: {slot: response!.slot, bias: response!.bias + d, curve: response!.curve + moved.curve, air: response!.air + moved.air,
            mass: response!.mass + moved.mass}};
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
        usable: s.usable === true, ...s.ti !== undefined ? {ti: s.ti} : {}, ...typeof s.busy === 'boolean' ? {busy: s.busy} : {},
        ...ok(s.x) ? {x: s.x} : {}})) : [];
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
        ...r.away === true || kept ? {away: true} : {}, ...ok(r.returned) ? {returned: r.returned} : {}, ...ok(r.fed) ? {fed: r.fed} : {},
        ...r.response && RESPONSE_KEYS.every((k) => ok(r.response![k])) ? {response: pick(r.response, RESPONSE_KEYS)}
            : fromOrigin(raw, ring, ok) ?? {}};
}

/** A level stored before the running response kept the response at the slot before its ring
 *  (`origin`): it carries on from there, so the first start of this build keeps the bias history
 *  instead of starting again from the ring's mean held long (review of 99bb32d). */
function fromOrigin(raw: unknown, ring: LevelSlot[], ok: (v: unknown) => v is number): {response: Response} | undefined {
    const o = (raw as {origin?: Partial<BiasState> & {slot?: unknown}}).origin;
    const first = ring.reduce((m, s) => Math.min(m, s.slot), Infinity);
    if (!o || !ok(o.slot) || !ok(o.curve) || !ok(o.air) || !ok(o.mass) || o.slot !== first - 1) return undefined;
    const head = ring.find((s) => s.slot === first)!;
    return {response: {slot: o.slot, bias: head.b + head.shift, curve: o.curve, air: o.air, mass: o.mass}};
}

const HOUSE_KEYS: (keyof HouseParams)[] = ['heatLoss', 'ci', 'cm', 'rim', 'f', 'sun', 'sunE', 'sunW', 'gains'];
const RESPONSE_KEYS: (keyof Response)[] = ['slot', 'bias', 'curve', 'air', 'mass'];
const pick = <T, K extends keyof T>(v: T, keys: K[]) => Object.fromEntries(keys.map((k) => [k, v[k]])) as Pick<T, K>;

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
