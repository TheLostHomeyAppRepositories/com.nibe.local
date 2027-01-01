/** The base offset: the bias that holds the thermostat at zero price shift. Pure.
 *
 *  `b` is K of fed BT1 (positive = fed colder = more heat). The feed is `b + shift` (live.ts
 *  `cycle`): the planner moves heat in time on top of it, and nothing else owns the base offset.
 *
 *  It learns from one thing, the indoor temperature as measured: colder than the thermostat over the
 *  last day, a little more heat; warmer, a little less. A ring keeps the last day of slots with the
 *  target in force (`noteSlot`) and, once history has recorded the slot, its indoor (`readSlots`; a
 *  slot is read only from its own record, never a neighbour's). The gap (`gapOf`) is the mean of
 *  target − indoor over the usable ones at the warmest temperature held for 6 h or more of it
 *  (`usableSlots`; half a day of them in all), within ±`MAX_GAP`, and each slot b moves by
 *
 *      gap · (H / lever) · hours · BASE_OFFSET_SPEED / τ
 *
 *  Whatever moved the day's mean is in it: price shifts, hot water, sun, guests. The planner moves heat
 *  within the day, so a day's mean is little moved by it, and gives back the heat of the hot water
 *  runs it knows (planner.ts `busy`); b carries what is left. Until 2026-12-26 b learned from a
 *  calculated indoor instead, the house without shifts, hot water and Away. On the S1155's own days,
 *  29 Nov – 23 Dec, the two held the thermostat equally well, and the calculation needed a correction
 *  for each thing it got wrong (docs/decisions.md).
 *
 *  Away does not teach it (`awayAt`), nor does a slot the feed could not act in, nor a reading further
 *  than `IMPLAUSIBLE_K` from its target (a sensor gone wrong). `MAX_GAP` keeps a disturbance short of
 *  a base offset error: a house coming back from Away or an outage, or a window left open, moves b by
 *  no more than half a kelvin off the thermostat does.
 *
 *  b is the bias for the home target (`homeTarget`): the setpoint in force most of the last
 *  `HOME_WINDOW` outside Away, the owner's normal. In a scheduled setback (a change that comes back
 *  within a day) and Away the base offset fed is b moved by the bias the target in force needs,
 *  `(target − home) · H / lever` (`fedBaseOffset`), and the planner holds the target in force from
 *  there. A setback's slots do not teach b: with one every night the hours at the thermostat average
 *  the thermostat, the morning's recovery included (within 0.1 K at 1–4 K setbacks, simulated
 *  2026-12-26; counting the night too left them 0.2–1.4 K cold). The price: b is high while the schedule
 *  runs, so after an owner stops it the house is warm for a week or more: up to 0.5 K after a usual
 *  night setback, up to 1 K after 4 K for 16 h a day. A new normal moves
 *  b at once (`retarget`), as does a curve offset change (`shiftBaseOffset`).
 *
 *  An expensive day's lower target (expensive-days.ts; `low`) is no normal either, however many come in
 *  a row: its slots do not count to the home target. They do teach b, which a winter of them would
 *  otherwise leave unlearned, but not in the first `LOW_SETTLE_SLOTS` after such days start or end: the
 *  house is on its way between the two targets then (`onTheWay`).
 *
 *  Before the house model there is no plan: the shift is `LEARN_KP` × the day's distance from
 *  the thermostat (`learningShift`), on top of b's own steps.
 *
 *  The whole state is stored, so a restart resumes it. */
import type {HouseParams} from './model';
import {envelopeTau} from './model';
import {comfortBias} from './trim';
import type {SupplyCurve} from './curve';

/** Slots kept: a day. */
export const BASE_OFFSET_WINDOW = 96;
/** Away off: the slots its thermostat may take to come back (`retarget`). */
export const AWAY_END_SLOTS = 4;
/** The home target is the setpoint in force for the most slots of this many, outside Away: a
 *  change becomes the new home target once it has held for a day, a nightly setback never does. */
export const HOME_WINDOW = 2 * 96;
/** Usable slots of the last day the gap needs, half a day: after an outage, or with a sensor gone wrong,
 *  fewer say more about that than about b. At least half of them at one temperature, 6 h: a schedule with a
 *  night and a workday setback has 8 h at the thermostat. */
export const MIN_USABLE = 48;
/** After expensive days start or end, the slots that do not teach b: 12 h, about what a house takes to
 *  cool or warm the 2 K between the targets. */
export const LOW_SETTLE_SLOTS = 48;
/** The gap counts as at most this, K indoor: further off is a disturbance (back from Away, an outage),
 *  and at 2 K b ran the house 0.4 K warm for days after it (radiator, simulated 2026-12-26). */
export const MAX_GAP = 0.5;
/** A reading this far from its target is a sensor gone wrong, not a house: it does not count, K. */
export const IMPLAUSIBLE_K = 5;
/** Past this b is a model or sensor gone wrong, not a house, K. */
// Wide enough to carry the hand-over of a curve set several steps off (one
// moved 6 -> 2 -> 3 in a day: at 10 the clamp threw away what the curve no longer gave, and the
// base offset ended a curve's worth short). The fed value has its own limits (actuator.ts).
export const BASE_OFFSET_RANGE = 25;
/** The time constant used when the house's is unknown, and the range one is trusted in, hours. */
export const DEFAULT_TAU_H = 72;
export const TAU_RANGE_H = [12, 14 * 24] as const;
/** b closes a gap in about 1 / BASE_OFFSET_SPEED of the house's time constant. */
export const BASE_OFFSET_SPEED = 4;
/** K of bias per K indoor before the model knows its lever: the S1155's lever is ~0.45 H. */
export const DEFAULT_BIAS_PER_K = 2;
/** The learning shift, K of bias per K the house is under the target, and the usable slots it needs. */
export const LEARN_KP = 6;
export const LEARN_MIN = 8;

/** One slot as fed (`noteSlot`) and, once history has it, as measured (`readSlots`). */
export interface BaseOffsetSlot {
    slot: number;
    target: number;
    /** The feed was live and not clamped by the pump's thresholds. */
    usable: boolean;
    /** History has recorded the slot. */
    read?: true;
    /** Learned offset and actual total bias before the temperature was known. */
    level?: number;
    bias?: number;
    /** Indoor at the end of this slot, predicted when the plan started. */
    expected?: number;
    /** Before the first model, full warming (+1) or coasting (−1) actually fed. */
    limit?: 1 | -1;
    /** Compressor time lost to hot water and outdoor temperature, even during an indoor outage. */
    busy?: boolean;
    te?: number;
    /** Indoor measured over the slot; undefined without a reading. */
    ti?: number;
}

export interface SetpointRun {
    from: number;
    target?: number;
    /** The owner's own target meanwhile: `target` is an expensive day's lower one. */
    normal?: number;
}

export interface BaseOffsetState {
    b: number;
    ring: BaseOffsetSlot[];
    /** A non-responding indoor sensor. Hold until readings move again. */
    stuck?: number;
    /** Offset at the end of the first flat day, before allowing for coarse rounding. */
    flatLevel?: number;
    /** Mean total bias that held a steady target on a day with hot water. */
    held?: {target: number; bias: number};
    /** The slot b last stepped at: the next step counts the time since, at most an hour. */
    slot?: number;
    /** The target in force last seen. */
    target?: number;
    /** The owner's normal: the setpoint in force most of the last `HOME_WINDOW` outside Away
     *  (`retarget`). b is the bias for it. */
    homeTarget?: number;
    /** The setpoints of the last `HOME_WINDOW`, each from the slot it came in; none: Away.
     *  `normal`: an expensive day's lower target. */
    setpoints?: SetpointRun[];
    /** The slot the thermostat last moved to a value it has not had in the last `HOME_WINDOW`
     *  outside Away (not the first one seen): a change that may be a new normal, which the plan
     *  reaches first (live.ts `TARGET_SETTLE_SLOTS`). A recurring setback never is, after its first. */
    changed?: number;
    /** The house model and lever b last stepped on: a slot without the model's inputs, a restart's
     *  first minute included, steps on it (`baseOffsetGains`). */
    model?: {house: HouseParams; lever: number};
    /** Away is on (`retarget`). */
    away?: boolean;
    /** The slot Away last ended at, for `AWAY_END_SLOTS` after it (`retarget`). */
    returned?: number;
}

/** K of bias per K indoor and τ, as the step uses them; the defaults until the
 *  house model is known. */
export interface BaseOffsetGains {
    biasPerK?: number;
    tauHours?: number;
}

export interface Gap {
    /** The day's mean of target − indoor, K (positive: colder than the target), within ±MAX_GAP. */
    gap: number;
    /** Unclamped, and the usable slots it came from. */
    raw: number;
    n: number;
}

/** The slots that may teach the base offset: fed live and unclamped, outside Away, with a reading within
 *  `IMPLAUSIBLE_K` of the target. With at least `min` of them in the last day, those at the warmest target
 *  that has half of `min`; else none. The warmest: the hours at the thermostat are what an owner feels, a
 *  setback is to let the house cool. */
export function usableSlots(state: BaseOffsetState | undefined, min = MIN_USABLE): (BaseOffsetSlot & {ti: number})[] {
    const ok = (state?.ring ?? []).filter((s): s is BaseOffsetSlot & {ti: number} => s.usable && s.ti !== undefined
        && Math.abs(s.target - s.ti) <= IMPLAUSIBLE_K && !awayAt(state, s.slot) && !onTheWay(state, s.slot));
    if (ok.length < min) return [];
    const at = [...new Set(ok.map((s) => s.target))].sort((a, b) => b - a).map((t) => ok.filter((s) => s.target === t));
    return at.find((slots) => slots.length >= min / 2) ?? [];
}
const mean = (xs: number[]) => xs.reduce((a, v) => a + v, 0) / xs.length;

/** How far the house was from its thermostat over the last day (header), or undefined without
 *  `MIN_USABLE` slots to tell by. */
export function gapOf(state: BaseOffsetState | undefined): Gap | undefined {
    const ok = usableSlots(state);
    if (!ok.length) return undefined;
    const raw = mean(ok.map((s) => s.target - s.ti));
    return {gap: clamp(raw, MAX_GAP), raw, n: ok.length};
}

/** History's record of a slot: its indoor, if it had one. */
export type SlotRecord = (slot: number) => Pick<BaseOffsetSlot, 'ti' | 'te' | 'busy'> | undefined;

/** The slot being fed, as its first feed starts it: into the ring, the day before it dropped. Later
 *  feeds in the slot keep the first, and a slot older than the newest (the clock went back) is not
 *  noted: the newer slots stay. */
export function noteSlot(state: BaseOffsetState, fed: Pick<BaseOffsetSlot, 'slot' | 'target' | 'usable' | 'level' | 'bias' | 'expected' | 'limit'>): BaseOffsetState {
    if (state.ring.some((s) => s.slot >= fed.slot)) return state;
    return {...state, ring: [...state.ring.filter((s) => s.slot > fed.slot - BASE_OFFSET_WINDOW), {...fed}]};
}

/** The ring's slots before `slot` not yet read, read from their own history record (`indoor(s)`,
 *  undefined until history has recorded it). A slot history has not recorded yet is tried again next
 *  time. The same state when nothing new. A slot after `slot` (the clock went back) is closed without
 *  a reading: the record history makes for that slot number later is another pass's. */
export function readSlots(state: BaseOffsetState, slot: number, indoor: SlotRecord): BaseOffsetState {
    let changed = false;
    const ring = state.ring.map((s): BaseOffsetSlot => {
        if (s.read || s.slot === slot) return s;
        const v = s.slot > slot ? {} : indoor(s.slot);
        if (!v) return s;
        changed = true;
        return {...s, ...Number.isFinite(v.ti) ? {ti: v.ti} : {}, ...Number.isFinite(v.te) ? {te: v.te} : {},
            ...v.busy ? {busy: true} : {}, read: true};
    });
    return changed ? {...state, ring} : state;
}

/** A slow house and a coarse probe can both look flat. Require independent evidence:
 *  repeated missed changes in the first slot of successive plans, or sustained full
 *  correction before a model exists. Only recovery runs during Away. */
export function checkIndoor(state: BaseOffsetState, slot: number): BaseOffsetState {
    const recent = state.ring.filter(s => s.slot < slot && s.slot >= slot - BASE_OFFSET_WINDOW && s.ti !== undefined);
    const latest = recent[recent.length - 1];
    if (!latest || latest.slot < slot - 2) return state;
    const stuck = state.stuck;
    if (stuck !== undefined) {
        const back = recent.slice(-2);
        if (back.length < 2 || back[0].slot !== latest.slot - 1 || back.some(s => Math.abs(s.ti! - stuck) < 0.2)) return state;
        return {...state, stuck: undefined, ring: state.ring.map(s => ({...s, usable: false}))};
    }
    if (state.away) return state;
    const last = recent.slice(-MIN_USABLE);
    if (last.length < MIN_USABLE || last[0].slot !== latest.slot - MIN_USABLE + 1 || last[0].level === undefined ||
        last.some(s => !s.usable || s.target !== latest.target || awayAt(state, s.slot))) return state;
    const values = last.map(s => s.ti!);
    const indoor = mean(values);
    if (Math.max(...values) - Math.min(...values) > 0.2 + 1e-6 || Math.abs(indoor - latest.target) <= MAX_GAP) return state;
    // A single plan can be overtaken by the next one. Count only its first quarter hour,
    // and only if it expected more movement towards the target than the entire observed span.
    const direction = Math.sign(latest.target - indoor);
    const missed = last.filter(s => s.expected !== undefined ? (s.expected - s.ti!) * direction > 0.2 : s.limit === direction);
    if (missed.length < MIN_USABLE * 0.75) return state;
    return {...state, stuck: indoor, b: last[0].level};
}

/** Remember the bias actually delivered over a full day at one target, including the planner's
 *  compensation. Exclude transitions, suspect readings and fallback operation. */
export function rememberHeat(state: BaseOffsetState, slot: number): BaseOffsetState {
    const day = state.ring.filter(s => s.slot >= slot - BASE_OFFSET_WINDOW && s.slot < slot && s.read);
    if (day.length < BASE_OFFSET_WINDOW - 2 || day.some(s => !s.usable || s.bias === undefined || s.ti === undefined ||
        s.target !== state.homeTarget || awayAt(state, s.slot) || lowAt(state, s.slot))) return state;
    const target = day[0].target;
    if (Math.abs(mean(day.map(s => s.ti!)) - target) > MAX_GAP) return state;
    return {...state, held: day.some(s => s.busy) ? {target, bias: mean(day.map(s => s.bias!))} : undefined};
}

/** No planner: supply only the part of the observed daily bias missing from b. Bound it by
 *  the heat lost to actual hot water in the last day, scaled by the house's own heat loss
 *  and lever. As hot water stops or the weather warms, the allowance shrinks to zero. */
export function fallbackShift(state: BaseOffsetState, slot: number, gains: BaseOffsetGains): number {
    const held = state.held;
    if (!held || state.away || held.target !== state.target || held.target !== state.homeTarget) return 0;
    const day = state.ring.filter(s => s.slot >= slot - BASE_OFFSET_WINDOW && s.slot < slot && s.te !== undefined);
    const busy = day.filter(s => s.busy).length;
    if (day.length < MIN_USABLE || !busy || busy === day.length) return 0;
    const loss = (held.target - mean(day.map(s => s.te!))) * biasPerK(gains) * busy / (day.length - busy);
    return Math.max(0, Math.min(held.bias - state.b, loss));
}

/** b's step for `slot` (header), once a slot; b holds while it may not learn (Simulated, Away) or the
 *  gap is unknown. */
export function stepBaseOffset(state: BaseOffsetState, slot: number, integrate: boolean, gains: BaseOffsetGains = {}): BaseOffsetState {
    // Never integrate a second pass over the same measurements after a clock correction.
    if (state.slot !== undefined && slot <= state.slot) return state;
    const hours = state.slot === undefined ? 0 : Math.min(1, Math.max(0, (slot - state.slot) * 0.25));
    const next: BaseOffsetState = {...state, slot};
    if (next.returned !== undefined && slot - next.returned >= AWAY_END_SLOTS) delete next.returned;
    const gap = integrate && state.stuck === undefined ? gapOf(state) : undefined;
    if (!gap) return next;
    // A whole-degree sensor can still be reporting yesterday's number while the room warms.
    // After a flat day allow at most one more sensor step of correction, and none for small
    // errors. Keep the anchor through restarts so a flat reading cannot wind up the offset.
    const seen = state.ring.filter(s => s.usable && s.ti !== undefined).map(s => s.ti!);
    const perK = biasPerK(gains);
    let change = gap.gap * perK * hours * BASE_OFFSET_SPEED / tau(gains.tauHours);
    if (seen.length >= BASE_OFFSET_WINDOW - 2 && Math.max(...seen) - Math.min(...seen) <= 0.1 + 1e-6) {
        next.flatLevel ??= state.b;
        if (Math.abs(gap.raw) < MAX_GAP) return next;
        const remaining = perK - (state.b - next.flatLevel) * Math.sign(change);
        change = clamp(change, Math.max(0, remaining));
    } else delete next.flatLevel;
    return {...next, b: clamp(state.b + change, BASE_OFFSET_RANGE)};
}

/** The target in force at `slot`, `away`: Away is on. Outside Away it is noted with the last
 *  `HOME_WINDOW`'s setpoints, and the home target is the one in force for the most of those slots
 *  (`homeOf`): the first target seen, then a change that holds for about a day. A new home target
 *  moves b at once by the bias it needs, `Δhome · H / lever`; a setback that comes back sooner, and
 *  Away, leave b and the home target as they are (the base offset fed follows the target in force,
 *  `fedBaseOffset`). A move to a value not had in that window is dated (`changed`): a scheduled setback
 *  recurs, so only its first night is. Away's end is kept for `AWAY_END_SLOTS` (`returned`): the
 *  thermostat coming back from Away's temperature then is no move.
 *
 *  `normal`: the target is an expensive day's, in place of the owner's normal thermostat, this one. It
 *  leaves b and the home target as they are too, and is no move. */
export function retarget(state: BaseOffsetState, target: number, slot: number, gains: BaseOffsetGains = {}, away = false,
    normal?: number): BaseOffsetState {
    if (!Number.isFinite(target)) return state;
    const before = state.setpoints ?? [];
    const setpoints = noteSetpoint(before, away ? undefined : target, slot, away ? undefined : normal);
    const next: BaseOffsetState = {...state, target, setpoints};
    if (away) return {...next, away: true};
    if (state.away) {
        delete next.away;
        next.returned = slot;
    }
    if (normal !== undefined) return {...next, homeTarget: state.homeTarget ?? normal};
    // Away off before the thermostat comes back (Homey's order): Away's temperature then is no move.
    if (next.returned !== undefined && slot - next.returned < AWAY_END_SLOTS && target !== state.homeTarget) return next;
    if (state.homeTarget !== undefined && target !== state.homeTarget && !homeSlots(before, slot - 1).some((r) => r.target === target && r.n > 0)) next.changed = slot;
    // Until the window is full the home target is the one in force, as if each change were a new
    // normal: a first night's setback is not taken for the owner's normal.
    const full = homeSlots(setpoints, slot).reduce((a, r) => a + r.n, 0) >= HOME_WINDOW;
    const home = full ? homeOf(setpoints, slot, state.homeTarget) : target;
    if (state.homeTarget === undefined || home === state.homeTarget) return {...next, homeTarget: home ?? target};
    return {...shiftBaseOffset(next, (home! - state.homeTarget) * biasPerK(gains)), homeTarget: home};
}

/** The setpoints with `target` in force from `slot` (undefined: Away; `normal`: an expensive day's), only the runs the last
 *  `HOME_WINDOW` slots outside Away reach kept. A slot before the newest run's (the clock went back)
 *  changes nothing. */
function noteSetpoint(runs: SetpointRun[], target: number | undefined, slot: number, normal: number | undefined): SetpointRun[] {
    const last = runs[runs.length - 1];
    if (last && slot < last.from) return runs;
    const next = last && last.target === target && last.normal === normal ? runs
        : [...runs, {from: slot, ...target !== undefined ? {target} : {}, ...normal !== undefined ? {normal} : {}}];
    return next.slice(next.length - homeSlots(next, slot).length);
}

/** The runs the last `HOME_WINDOW` slots outside Away up to `slot` reach, newest first, each with
 *  its slots inside them (Away's and an expensive day's: 0, not counted against the window). */
function homeSlots(runs: SetpointRun[], slot: number): {target?: number; n: number}[] {
    const out: {target?: number; n: number}[] = [];
    let left = HOME_WINDOW;
    for (let k = runs.length - 1; k >= 0 && left > 0; k--) {
        const r = runs[k];
        const n = r.target === undefined || r.normal !== undefined ? 0 : Math.min(left, Math.max(0, Math.min(runs[k + 1]?.from ?? slot + 1, slot + 1) - r.from));
        left -= n;
        out.push({...r.target !== undefined ? {target: r.target} : {}, n});
    }
    return out;
}

/** An expensive day's target was in force at `slot`. */
export function lowAt(state: BaseOffsetState | undefined, slot: number): boolean {
    const runs = state?.setpoints ?? [];
    for (let k = runs.length - 1; k >= 0; k--) if (runs[k].from <= slot) return runs[k].normal !== undefined;
    return false;
}

/** `slot` is within `LOW_SETTLE_SLOTS` of expensive days starting or ending. */
export function onTheWay(state: BaseOffsetState | undefined, slot: number): boolean {
    const runs = state?.setpoints ?? [];
    let k = runs.length - 1;
    while (k >= 0 && runs[k].from > slot) k--;
    if (k < 0 || runs[k].target === undefined) return false;
    const low = runs[k].normal !== undefined;
    while (k > 0 && runs[k - 1].target !== undefined && (runs[k - 1].normal !== undefined) === low) k--;
    return (low || (k > 0 && runs[k - 1].target !== undefined)) && slot - runs[k].from < LOW_SETTLE_SLOTS;
}

/** Away was in force at `slot`, by the setpoints kept (`noteSetpoint`): false for a slot older
 *  than they reach. */
export function awayAt(state: BaseOffsetState | undefined, slot: number): boolean {
    const runs = state?.setpoints ?? [];
    for (let k = runs.length - 1; k >= 0; k--) if (runs[k].from <= slot) return runs[k].target === undefined;
    return false;
}

/** The target in force for the most of the last `HOME_WINDOW` slots outside Away up to `slot`; a
 *  tie keeps `current`. Undefined without any. */
export function homeOf(runs: SetpointRun[], slot: number, current?: number): number | undefined {
    const count = new Map<number, number>();
    for (const r of homeSlots(runs, slot)) if (r.target !== undefined && r.n > 0) count.set(r.target, (count.get(r.target) ?? 0) + r.n);
    let best = current;
    for (const [t, n] of count) if (n > (best === undefined ? 0 : count.get(best) ?? 0)) best = t;
    return best;
}

/** The shift while the model learns: `LEARN_KP` × the usable slots' mean of target − indoor, within the
 *  profile's limits; 0 before `LEARN_MIN` of them. */
export function learningShift(state: BaseOffsetState | undefined, limits: {maxBias: number; maxCoastBias: number}): number {
    const ok = usableSlots(state, LEARN_MIN);
    if (!ok.length) return 0;
    const shift = LEARN_KP * mean(ok.map((s) => s.target - s.ti));
    return Math.round(Math.max(-limits.maxCoastBias, Math.min(limits.maxBias, shift)) * 10) / 10;
}

/** K of bias per K indoor and τ from the house model: `H / lever`, the steady heat a K indoor needs
 *  against what a K of bias gives. */
export function baseOffsetGains(house: HouseParams | undefined, lever: number | undefined): BaseOffsetGains {
    if (!house) return {};
    return {...lever! > 0 ? {biasPerK: house.heatLoss / lever!} : {}, tauHours: envelopeTau(house)};
}

/** b at a first start with nothing stored: the house model's estimate of the bias that holds the
 *  setpoint at the coming day's outdoor mean (trim.ts `comfortBias`, with the learned curve),
 *  else 0. */
export function startBaseOffset(house: HouseParams | undefined, supply: SupplyCurve | undefined, heatPerSupplyK: number | undefined,
    setpoint: number, te: number | undefined): number {
    if (!house || !supply || te === undefined) return 0;
    return clamp(Math.round(comfortBias(house, {supply, heatPerSupplyK}, setpoint, te) * 10) / 10, BASE_OFFSET_RANGE);
}

/** An outside estimate of b (the heat curve's, device.ts `curveBaseOffsetEstimate`) as a base offset:
 *  within `BASE_OFFSET_RANGE`, to 0.1 K. */
export function baseOffsetOf(k: number): number {
    return clamp(Math.round(k * 10) / 10, BASE_OFFSET_RANGE);
}

/** b moved by `deltaK`: a new home target (`retarget`), or a heat curve offset that now gives `−deltaK`
 *  of bias itself (curve-advice.ts `trimShiftFor`). */
export function shiftBaseOffset(state: BaseOffsetState, deltaK: number): BaseOffsetState {
    if (!Number.isFinite(deltaK)) return state;
    const shifted = {...state, b: clamp(state.b + deltaK, BASE_OFFSET_RANGE)};
    delete shifted.held;
    delete shifted.flatLevel;
    shifted.ring = state.ring.map(s => s.level === undefined ? s : {...s, level: clamp(s.level + deltaK, BASE_OFFSET_RANGE), bias: undefined});
    return shifted;
}

/** The base offset fed at `target` (the target in force): b moved by the bias the distance from the home
 *  target needs, `(target − home) · H / lever` (a setback, Away), within `BASE_OFFSET_RANGE`, to 0.1 K. */
export function fedBaseOffset(state: BaseOffsetState, target = state.target, gains: BaseOffsetGains = {}): number {
    const home = state.homeTarget;
    const away = target !== undefined && home !== undefined && Number.isFinite(target) ? (target - home) * biasPerK(gains) : 0;
    return Math.round(clamp(state.b + away, BASE_OFFSET_RANGE) * 10) / 10;
}

/** A stored base offset, or undefined when it is not one. */
export function readBaseOffset(raw: unknown): BaseOffsetState | undefined {
    const r = raw as Partial<BaseOffsetState> | null | undefined;
    if (!r || !Number.isFinite(r.b)) return undefined;
    const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
    const ring = Array.isArray(r.ring) ? r.ring.filter((s) => s && ok(s.slot) && ok(s.target) && (s.ti === undefined || ok(s.ti)))
        .map((s): BaseOffsetSlot => ({slot: s.slot, target: s.target, usable: s.usable === true, ...s.read === true ? {read: true} : {},
            ...ok(s.level) ? {level: clamp(s.level, BASE_OFFSET_RANGE)} : {}, ...ok(s.bias) ? {bias: s.bias} : {},
            ...ok(s.expected) ? {expected: s.expected} : {}, ...s.limit === 1 || s.limit === -1 ? {limit: s.limit} : {},
            ...s.read && ok(s.te) ? {te: s.te} : {}, ...s.read && s.busy === true ? {busy: true} : {},
            ...s.ti !== undefined ? {ti: s.ti} : {}})) : [];
    const m = r.model;
    const house = m?.house && HOUSE_KEYS.every((k) => ok(m.house[k])) ? m.house : undefined;
    const setpoints = Array.isArray(r.setpoints) ? r.setpoints.filter((p) => p && ok(p.from) && (p.target === undefined || ok(p.target)))
        .map((p): SetpointRun => ({from: p.from, ...p.target !== undefined ? {target: p.target} : {}, ...ok(p.normal) ? {normal: p.normal} : {}})) : [];
    return {b: clamp(r.b!, BASE_OFFSET_RANGE), ring, ...ok(r.slot) ? {slot: r.slot} : {},
        ...ok(r.stuck) ? {stuck: r.stuck} : {}, ...ok(r.flatLevel) ? {flatLevel: clamp(r.flatLevel, BASE_OFFSET_RANGE)} : {},
        ...r.held && ok(r.held.target) && ok(r.held.bias) ? {held: {target: r.held.target, bias: r.held.bias}} : {},
        ...ok(r.target) ? {target: r.target} : {}, ...ok(r.homeTarget) ? {homeTarget: r.homeTarget} : {},
        ...setpoints.length ? {setpoints} : {}, ...ok(r.changed) ? {changed: r.changed} : {},
        ...house && ok(m!.lever) && m!.lever > 0 ? {model: {house: {...house}, lever: m!.lever}} : {},
        ...r.away === true ? {away: true} : {}, ...ok(r.returned) ? {returned: r.returned} : {}};
}

const HOUSE_KEYS: (keyof HouseParams)[] = ['heatLoss', 'ci', 'cm', 'rim', 'f', 'sun', 'sunE', 'sunW', 'gains'];

/** K of bias per K indoor: the model's `H / lever`, else `DEFAULT_BIAS_PER_K`. */
export function biasPerK(gains: BaseOffsetGains): number {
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
