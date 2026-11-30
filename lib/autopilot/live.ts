/** Autopilot heating, shift-only. Autopilot feeds BT1 (5217) colder or warmer than the real
 *  outdoor temperature by `level + shift`: the level (level.ts) holds the thermostat, the shift
 *  moves heat in time (more before expensive hours, less during them).
 *
 *  Shift-only: the planner takes the curve plus the level as holding the thermostat in force now,
 *  less the level's gap (planner.ts `heldAt`, level.ts `plannerGap`), and plans the shift. Comfort is
 *  the thermostat (the house's own 24 h mean without one): the band is setpoint ± range.
 *
 *  Switched by heating's Smart mode (smart-mode.ts): `test` plans and reports without writing,
 *  `autopilot` feeds. Design: docs/autopilot-plan.md §4.1, §7.2, §7.6, §10.0. */
import {ActuatorOutput, ClampReason, PumpThresholds, RAMP_K_PER_SLOT, fedValue} from './actuator';
import {HouseParams} from './model';
import {ForecastBias, OutdoorReading, realOutdoor} from './outdoor';
import {COP, Comfort, ForecastSlot, Plan, PumpCurve, planShift, pricesByCop, simulate} from './planner';
import {CopModel} from './cop';
import {SupplyCurve, curveInputFor} from './curve';
import {effectivePrice} from './solar-surplus';
import {Limits, PROFILE_WEIGHT, PresetId} from './presets';
import {SLOT_MS, slotOf} from './prices';
import {LevelGains, LevelState, biasPerK, fedLevel, handOver, gapOf, learningShift, levelGains, levelOf, noteIdle, noteSlot, plannerGap, readSlots, restartResponse, retarget, startLevel, stepLevel} from './level';

/** `test` plans and reports without writing; `live` feeds BT1. */
export type LiveMode = 'off' | 'test' | 'live';
/** Heating's Smart mode as a feed mode. */
export function liveMode(smartMode: unknown): LiveMode {
    return smartMode === 'autopilot' ? 'live' : smartMode === 'test' ? 'test' : 'off';
}

/** Save some money's limits: a small, symmetric shift (±3 K of fed outdoor, ~0.35 kW on the
 *  S1155), coasts of at most 3 h, and indoor within ±0.5 K of where the curve keeps it. No weather
 *  feed-forward (the sun term is part of what is unproven). */
export const LIVE_LIMITS: Limits = {
    lower: 0.5, upper: 0.5, margin: 0.39, forecastTrust: 0, maxCoastH: 3, preheatLeadTau: 0.3,
    maxBias: 3, maxCoastBias: 3, weight: 6,
};

/** The owner's profile is an indoor tolerance (maintainer, 2026-11-12): Comfort ±0.5 °C, Save
 *  ±3 °C, I'd rather freeze ±6 °C around the house's usual level. The outdoor shift, coast length
 *  and price spread follow from it, sized like Ngenic's ±10 K and beyond; the tolerance, not the
 *  shift, is the owner's promise. The weight (per K, planner.ts `comfortPenalty`) is what each
 *  profile trades: steadiness around the thermostat against price. Starting values, to tune. */
export const PROFILE_LIMITS: Record<PresetId, Limits> = {
    comfortable: {...LIVE_LIMITS, lower: 0.5, upper: 0.5, margin: 0.2, maxCoastH: 6, maxBias: 10, maxCoastBias: 10, weight: PROFILE_WEIGHT.comfortable},
    save_some: {...LIVE_LIMITS, lower: 3, upper: 3, margin: 0.1, maxCoastH: 12, maxBias: 15, maxCoastBias: 15, weight: PROFILE_WEIGHT.save_some},
    save_most: {...LIVE_LIMITS, lower: 6, upper: 6, margin: 0, maxCoastH: 24, maxBias: 20, maxCoastBias: 20, weight: PROFILE_WEIGHT.save_most},
};
export const DEFAULT_PROFILE: PresetId = 'comfortable';
export function profileLimits(profile: unknown): Limits {
    return PROFILE_LIMITS[profile as PresetId] ?? PROFILE_LIMITS[DEFAULT_PROFILE];
}

/** The ranges setup explains, in order. */
export const RANGE_IDS = ['comfortable', 'save_some', 'save_most'] as const;
/** What setup's range step says of each range, from the live limits themselves: how far indoor
 *  may move (°C), the comfort weight (per K, planner.ts `comfortPenalty`), and the longest
 *  ease-off (h). */
export function rangeFacts(): Record<typeof RANGE_IDS[number], {band: number; weight: number; coast: number}> {
    const of = (id: PresetId) => ({band: PROFILE_LIMITS[id].lower, weight: PROFILE_LIMITS[id].weight, coast: PROFILE_LIMITS[id].maxCoastH});
    return {comfortable: of('comfortable'), save_some: of('save_some'), save_most: of('save_most')};
}

/** The comfort range a device runs from its stored value. The Custom range is gone (2026-11-28,
 *  owner): a device that still has it stored runs Balanced, the range setup offers in its place.
 *  'off' and the three ranges pass through; anything else is the default. Pure. */
export function storedRange(stored: unknown): string {
    if (stored === 'custom') return 'save_some';
    return stored === 'off' || (RANGE_IDS as readonly unknown[]).includes(stored) ? stored as string : DEFAULT_PROFILE;
}

export const FEED_EVERY_MS = 30_000;
/** Input 1 must show the fed value within this many reads, this far apart (dev/probe-bt1.mjs). */
export const VERIFY_TRIES = 4;
export const VERIFY_GAP_MS = 750;
/** Failed feed cycles in a row before the feed stops (§7.2 `lever_error`). */
export const MAX_FAILED_CYCLES = 3;
/** After a start, no outdoor temperature is not warned about for this long (first sensor reading,
 *  first forecast). */
export const OUTDOOR_GRACE_MS = 5 * 60_000;
/** After a start the house model loads in about a minute: until it does, the feed holds on the
 *  level alone (learning). Within this long of the start it tries to plan every cycle, not at the
 *  next slot, so a restart costs a minute of pre-heating, not up to 15 (2026-11-21). */
export const STARTUP_REPLAN_MS = 15 * 60_000;
/** Smallest shift the pump can be seen to still hold after a restart, K: below it, input 1 is the
 *  wired sensor again and the difference is only the sensors disagreeing. */
export const HELD_MIN_K = 1;
/** A start within this many slots of the last plan carries on from it (`resume`): past that the
 *  plan's start has gone stale and a fresh search is as good. */
export const RESUME_SLOTS = 8;
/** For this long after the thermostat moves to a value it has not had in the last two days
 *  (level.ts `retarget` `changed`: a change that may be a new normal; not a recurring setback, not
 *  Away), slots, the plan weighs the distance from it as Comfortable does: it gets there first,
 *  then saves. */
export const TARGET_SETTLE_SLOTS = 96;
/** While the model learns, the feed waits once no slot has had an indoor reading for this long. */
export const INDOOR_WAIT_SLOTS = 12;

/** What a start resumes from: the plan in force, its first slot and biases, and the bias last fed. */
export interface FeedResume {
    slot: number;
    biases: number[];
    /** The bias last fed (level + shift): what the pump holds when the start comes before its write
     *  runs out (`adoptHeldBias`). */
    bias?: number;
}

/** A stored `FeedResume`, or undefined when it isn't one. */
export function readResume(raw: unknown): FeedResume | undefined {
    const r = raw as FeedResume | null | undefined;
    if (!r || !Number.isFinite(r.slot) || !Array.isArray(r.biases) || !r.biases.every(Number.isFinite)) return undefined;
    return {slot: r.slot, biases: r.biases, ...Number.isFinite(r.bias) ? {bias: r.bias} : {}};
}

/** Indoor readings outside this range are not a room's air temperature (a sensor fault). */
export const INDOOR_PLAUSIBLE: [number, number] = [5, 35];

/** The plan's indoor reference: the house's mean over the last 24 h, from slots that have one. */
export function indoorMean(values: number[]): number | undefined {
    const ok = values.filter((v) => Number.isFinite(v) && v >= INDOOR_PLAUSIBLE[0] && v <= INDOOR_PLAUSIBLE[1]);
    return ok.length >= 48 ? ok.reduce((a, b) => a + b, 0) / ok.length : undefined;
}

export interface ShiftInput {
    house: HouseParams;
    /** kW of heat per K of fed outdoor (HouseFit.lever). */
    lever: number;
    /** Indoor now, and the 24 h mean the shift is planned around. */
    ti: number;
    tm: number;
    mean: number;
    /** The curve's filtered view of BT1 and the bias in force. */
    curve: number;
    bias: number;
    forecast: ForecastSlot[];
    /** The previous plan from this slot on: the warm start. */
    previous?: number[];
    /** The learned heat curve and kW of heat per K of supply (house.ts `pumpFromHistory`): with
     *  both, a shift moves heat along the curve's real shape, not the lever's straight line. */
    supply?: SupplyCurve;
    heatPerSupplyK?: number;
    /** The setpoint per slot when it changes inside the horizon (Away ending, `setpointPath`);
     *  otherwise the plan aims at `mean` throughout. */
    comfort?: Comfort;
    /** The learned COP once trusted (cop.ts): heat priced at the supply each slot runs at. */
    cop?: CopModel;
    /** K the house falls short of `mean` at no shift (level.ts `plannerGap`): with it, no shift
     *  holds `mean − gap` for the whole horizon (planner.ts `heldAt`). */
    gap?: number;
}

/** When Away ends by itself: the time, and the setpoint the house is back at then. */
export interface AwayReturn {
    at: number;
    setpoint: number;
}

/** The longest warm-up looked for, slots: four days. A house that needs longer starts then. */
export const MAX_WARMUP_SLOTS = 4 * 96;

/** Slack on the warm-up estimate: the plan still picks cheap hours inside it, which a warm-up
 *  flat out from the first slot does not. */
export const WARMUP_MARGIN = 1.15;

/** Slots the house needs to warm from now to `target` with the most pre-heat the limits allow,
 *  ramped from the bias in force as the feed ramps, from the model; the last forecast slot's
 *  outdoor temperature is held past the horizon, without hot water or sun (held, a hot water slot
 *  at the horizon's end gave no heat for four days and started the warm-up 3.75 days early). The
 *  plan before the return aims at Away's setpoint, so the pre-heat alone has to lift it. With
 *  `WARMUP_MARGIN`; `MAX_WARMUP_SLOTS` when it never gets there. */
export function warmUpSlots(input: ShiftInput, limits: Limits, setpoint: number, target: number): number {
    if (input.ti >= target || !input.forecast.length) return 0;
    const end = input.forecast[input.forecast.length - 1];
    const last: ForecastSlot = {te: end.te, sun: 0, price: end.price};
    const forecast = Array.from({length: MAX_WARMUP_SLOTS}, (_, k) => input.forecast[k] ?? last);
    const biases = forecast.map((_, k) => Math.min(limits.maxBias, input.bias + RAMP_K_PER_SLOT * (k + 1)));
    const sim = simulate(input.house, setpoint, {ti: input.ti, tm: input.tm, curve: input.curve, bias: input.bias}, forecast,
        biases, livePump(input));
    const k = sim.ti.findIndex((t) => t >= target);
    return k < 0 ? MAX_WARMUP_SLOTS : Math.min(MAX_WARMUP_SLOTS, Math.ceil((k + 1) * WARMUP_MARGIN));
}

/** The setpoint per slot from `slot` on: `setpoint` (Away's) until the return, the home's from
 *  the first slot that ends at or after it, since the plan's indoor path is each slot's end.
 *
 *  One number while the return is beyond the horizon and further off than the warm-up needs
 *  (`lead`, slots, `warmUpSlots`). A slab house can need longer than the 24–36 h horizon: then the
 *  step is placed at the horizon's last slot, and the plan warms as hard as it may until the real
 *  return comes into view. */
export function setpointPath(setpoint: number, slot: number, n: number, back: AwayReturn | undefined, lead = 0): Comfort {
    if (!back || !Number.isFinite(back.at) || !Number.isFinite(back.setpoint) || n <= 0) return setpoint;
    let from = Math.max(0, Math.ceil(back.at / SLOT_MS) - slot - 1);
    if (from >= n) {
        if (from - lead > 0) return setpoint;
        from = n - 1;
    }
    // The owner gave the time: from it on, the setpoint is a promise (planner `FIRM_WEIGHT`).
    return {setpoints: Array.from({length: n}, (_, k) => (k >= from ? back.setpoint : setpoint)), firmFrom: from};
}

/** How far live plans trust forecast sun, per profile, once the sun term has earned it (house.ts
 *  `sunReady`): the same discount as the shadow's `limitsFor`. Before that, 0. */
export const SUN_TRUST: Record<PresetId, number> = {comfortable: 0.58, save_some: 0.74, save_most: 0.9};
export function sunTrust(profile: unknown): number {
    return SUN_TRUST[profile as PresetId] ?? SUN_TRUST[DEFAULT_PROFILE];
}

/** How the plan models the pump: along the learned curve once it and the emission exist, else
 *  the lever's straight line. */
export function livePump(input: ShiftInput): PumpCurve {
    const short = input.gap !== undefined && Number.isFinite(input.gap) ? {heldAt: input.mean - input.gap} : {};
    return input.supply && input.heatPerSupplyK! > 0
        ? {supply: input.supply, heatPerSupplyK: input.heatPerSupplyK, shiftOnly: true, ...(input.cop ? {cop: input.cop} : {}), ...short}
        : {lever: input.lever, ...short};
}

/** The deepest coast that still does something, K: where the learned curve's supply falls to the
 *  indoor temperature, the pump delivers nothing, so easing off further gains nothing. It comes
 *  from the owner's own curve, so no curve has to change (S1155, curve 5 offset +6: a fed 29 °C,
 *  where an 80 °C feed stopped the compressor on 2026-11-13). Only as far as the curve has been
 *  learned: past its last knot the shape is a guess, and a guessed shape mispredicts the cooling. */
export function curveCoastDepth(input: ShiftInput): number | undefined {
    if (!input.supply || !(input.heatPerSupplyK! > 0) || !input.forecast.length) return undefined;
    const stop = curveInputFor(input.supply, input.mean);
    if (stop === undefined) return undefined;
    const reach = Math.min(stop, input.supply.knots[input.supply.knots.length - 1]);
    return Math.floor(reach - input.forecast[0].te);
}

/** The profile's limits with the coast deepened to what the curve needs, never made shallower:
 *  the profile's indoor tolerance, which the planner holds, is the owner's promise, not the shift. */
export function liveLimits(limits: Limits, input: ShiftInput): Limits {
    const depth = curveCoastDepth(input);
    return depth !== undefined && depth > limits.maxCoastBias ? {...limits, maxCoastBias: depth} : limits;
}

/** What the plan aims at from `slot` on: the setpoint, stepping up to the home's at Away's end
 *  with the lead the house needs (`warmUpSlots`, `setpointPath`). `warming`: the warm-up for this
 *  return has started, and holds. Without that the lead shrinks as the house warms, the step
 *  leaves the horizon, the plan coasts, and the warm-up starts over: it arrived 0.4 K short.
 *  It is let go only when it plainly started too early: the house still more than `LATCH_K` under
 *  the home's setpoint and the return more than `LATCH_SLACK` times the lead away. A warm-up under
 *  way never meets that (it runs at most the lead with its margin), a wrong lead does. */
export function planComfort(input: ShiftInput, limits: Limits, setpoint: number, slot: number, back: AwayReturn | undefined,
    warming = false): Comfort {
    if (!back) return setpointPath(setpoint, slot, input.forecast.length, back);
    const lead = warmUpSlots(input, limits, setpoint, back.setpoint);
    const left = Math.ceil(back.at / SLOT_MS) - slot;
    const early = input.ti < back.setpoint - LATCH_K && left > LATCH_SLACK * lead;
    return setpointPath(setpoint, slot, input.forecast.length, back, warming && !early ? Infinity : lead);
}

/** A warm-up started this far ahead of the lead, with the house this far under the home's
 *  setpoint, started too early and waits (`planComfort`). */
export const LATCH_SLACK = 2;
export const LATCH_K = 1;

/** The limits while warming for Away's return: the pre-heat may go as far past the profile's as
 *  the level will move at the return (level.ts `retarget`, `lift` K of setpoint as bias). */
export function returnLimits(limits: Limits, lift: number, gains: LevelGains = {}): Limits {
    return lift > 0 && Number.isFinite(lift) ? {...limits, maxBias: limits.maxBias + Math.round(lift * biasPerK(gains))} : limits;
}

/** The catch-up in a plan: what the planner shifts with every price the same (the horizon's mean,
 *  `margin` 0), so for comfort alone: the level's gap, a new thermostat the house has yet to reach,
 *  a setback or an outage to recover from. The rest of the plan's shift is the price's
 *  (heating-status.ts `priceShift`). Away's return warm-up is not asked: it is all pre-heat.
 *  Warm-started from the last catch-up (`previous`): from cold it took 5–7 times the plan's own
 *  time in the closed-loop test. */
export function catchUpPlan(input: ShiftInput, limits: Limits, trust = 0): number[] {
    const prices = input.forecast.map((s) => s.price).filter(Number.isFinite);
    const mean = prices.length ? prices.reduce((a, v) => a + v, 0) / prices.length : 0;
    const flat = input.forecast.map((s) => ({...s, price: mean, ...s.spot !== undefined ? {spot: mean} : {}}));
    return planLive({...input, forecast: flat}, {...limits, margin: 0}, trust).biases;
}

/** The limits widened to the shifts a plan in force feeds, never narrowed. */
export function coverPlan(limits: Limits, biases: number[]): Limits {
    const most = Math.max(0, ...biases), least = Math.min(0, ...biases);
    return {...limits, maxBias: Math.max(limits.maxBias, most), maxCoastBias: Math.max(limits.maxCoastBias, -least)};
}

/** Whether a plan's comfort is warming for a return (a step in view). */
export function warmingUp(comfort: Comfort | undefined): boolean {
    return typeof comfort === 'object' && !Array.isArray(comfort);
}

/** The shift-only plan: the curve holds the house (no comfort bias). Forecast sun counts at
 *  `trust`, 0 until the sun term has proven itself on sunny days. */
export function planLive(input: ShiftInput, limits: Limits = LIVE_LIMITS, trust = 0): Plan {
    return planShift(input.house, input.comfort ?? input.mean, {ti: input.ti, tm: input.tm, curve: input.curve, bias: input.bias},
        trusted(input.forecast, trust), limits, livePump(input), input.previous);
}

function trusted(forecast: ForecastSlot[], trust: number): ForecastSlot[] {
    return forecast.map((s) => ({te: s.te, sun: s.sun * trust, sunE: (s.sunE ?? 0) * trust,
        sunW: (s.sunW ?? 0) * trust, price: s.price, busy: s.busy}));
}

/** Clamps that hold the feed off what was asked: a slot with one does not teach the level. */
export const LEVEL_BLOCKED: ClampReason[] = ['pass_through', 'stop_heating', 'add_heat', 'range'];

/** The forecast with the slots hot water has the compressor marked busy. */
export function withHotwater(forecast: ForecastSlot[], busy: boolean[] | undefined): ForecastSlot[] {
    return busy?.some(Boolean) ? forecast.map((s, k) => (busy[k] ? {...s, busy: true} : s)) : forecast;
}

/** The extra heat a pre-heat on surplus is sized for, K of shift: the electricity it takes is what
 *  the surplus has to cover for a slot to count as solar. */
export const SURPLUS_SHIFT_K = 2;

/** The forecast with each slot's price lowered by the solar surplus left for heating: the share of
 *  a pre-heat's extra draw the surplus covers is priced at what an export earns. Prices stay a
 *  number per slot, so the planner stays linear. */
export function surplusPrices(forecast: ForecastSlot[], from: number, surplus: Map<number, number> | undefined,
    leverKwPerK: number): ForecastSlot[] {
    if (!surplus) return forecast;
    const drawKw = leverKwPerK * SURPLUS_SHIFT_K / COP;
    return forecast.map((s, k) => {
        const kw = surplus.get(from + k);
        if (!kw || kw <= 0) return s;
        return {...s, price: effectivePrice(s.price, s.spot ?? 0, kw, drawKw).price};
    });
}

/** What the pump says, read when a slot is planned. */
export interface PumpFacts {
    /** 237: 0 Auto, 1 Manual, 2 immersion heater only. */
    mode?: number;
    thresholds: PumpThresholds;
    /** Smart price adaption on for heating: its master switch and its heating part both on. */
    spaHeating?: boolean;
    /** Room-sensor control for the zone (2978): any non-zero is on. */
    roomControl?: number;
    /** The immersion heater is running (1029). */
    addHeat?: boolean;
    /** The pump is cooling (priority 1028 = 60): heating has nothing to shift. */
    cooling?: boolean;
}

/** Why the feed is not feeding. `mode_off` and `feed_failed` (written, and input 1 did not
 *  follow) end it (the owner turns it on again, or re-verifies); the rest are waits it re-checks
 *  every slot (`no_outdoor` and `no_pump`, the heat pump not reachable, every cycle) and leaves by
 *  itself, the plan and level kept. */
export type StopReason = 'mode_off' | 'feed_failed' | 'no_model' | 'immersion_only' | 'spa_on' | 'room_control'
    | 'no_outdoor' | 'cooling' | 'no_pump';
/** What the device warning tells: a reason the feed is not feeding, or `no_indoor`, feeding the
 *  level alone without an indoor reading. */
export type FeedWarning = StopReason | 'no_indoor';
/** A heat pump unreachable for less than this is not told: a write lasts about 5 min on it. */
export const PUMP_GRACE_MS = 5 * 60_000;

/** A write the heat pump answered with a Modbus exception (connection.ts throws it with the
 *  exception's `code`): it is reachable and refuses the value, which is not a wait. */
export function pumpRefused(error: any): boolean {
    return typeof error?.code === 'number';
}

/** Reasons the feed must not run at all; undefined when it may. */
export function stopReason(facts: PumpFacts, haveModel: boolean): StopReason | undefined {
    if (!haveModel) return 'no_model';
    if (facts.mode === 2) return 'immersion_only';
    if (facts.cooling) return 'cooling';
    if (facts.spaHeating) return 'spa_on';
    if (facts.roomControl !== undefined && facts.roomControl !== 0) return 'room_control';
    return undefined;
}

/** The bias to feed this cycle: the plan's, never a pre-heat while the immersion heater runs
 *  (§7.2: pre-heating then only buys heat at COP 1). */
export function cycleBias(planned: number, addHeat: boolean | undefined): number {
    return addHeat && planned > 0 ? 0 : planned;
}

/** Everything the feed needs from the rest of the app, read when used. */
export interface FeedHooks {
    mode(): LiveMode;
    /** The owner's profile, read each slot. */
    limits(): Limits;
    /** How far forecast sun counts in the plan, read each slot: 0 until it has earned it. */
    sunTrust(): number;
    /** Comfort range Off: feed the real outdoor temperature, unshifted, and plan nothing. The
     *  pump stays on the sensor Autopilot uses rather than going back to its own BT1. */
    neutral(): boolean;
    /** The model and forecast for the slot about to start; undefined without them. */
    plan(slot: number): ShiftInput | undefined;
    /** The plan call just made, for the orchestrator shadow (orchestrator-shadow.ts): read only. */
    plannedWith?(call: {slot: number; input: ShiftInput; limits: Limits; trust: number}): void;
    /** Slot `slot`'s indoor, for the level (level.ts `readSlots`), and whether hot water ran in it:
     *  history's record of exactly that slot, for planned and unplanned runs alike (`ti` undefined:
     *  no reading in it). Undefined until history has recorded the slot. */
    indoor?(slot: number): {ti?: number; busy: boolean} | undefined;
    /** The thermostat setpoint the house is steered to, or undefined to leave the level to the
     *  curve. */
    setpoint?(): number | undefined;
    /** Away with an end time: when it ends and the setpoint it goes back to. */
    awayReturn?(): AwayReturn | undefined;
    /** Away is on: the level holds (`advanceLevel`). */
    away?(): boolean;
    /** The return whose warm-up has started, kept across restarts (`warmingFor`). */
    loadWarming?(): number | undefined;
    saveWarming?(at: number | undefined): void;
    /** The level's state, kept across restarts (level.ts `readLevel`). */
    loadLevel?(): LevelState | undefined;
    saveLevel?(state: LevelState): void;
    /** The level the heat curve in force needs, K, from the history at the offsets measured
     *  (curve-advice.ts `startRecommendation`): the estimate for a level nothing has learned yet.
     *  Preferred to the model's own (`startLevel`), whose supply curve is fitted on history at
     *  whatever offsets were in force and so does not know the one now. */
    estimateLevel?(): number | undefined;
    /** The plan in force, kept across restarts so a start carries on from it (`FeedResume`). */
    loadResume?(): FeedResume | undefined;
    saveResume?(resume: FeedResume): void;
    pump(): Promise<PumpFacts>;
    /** The outdoor sensor's live reading (already checked for freshness) and the corrected
     *  forecast for now; the feed never uses input 1, which shows its own value. */
    outdoor(): {sensor?: number; forecast?: number; localHour: number; bias: ForecastBias};
    /** Write 5217 (°C). */
    write(celsius: number): Promise<void>;
    /** Read input 1 (°C), or undefined. */
    readBack(): Promise<number | undefined>;
    /** The feed's state changed: tell the collector whether slots are now fed by us. */
    feeding(on: boolean): void;
    /** A device warning for a reason the feed stopped or waits, or undefined to clear it. */
    warn(reason?: FeedWarning): void;
    /** Something the owner sees changed: bias, plan, or the reason it is (not) feeding. */
    changed(): void;
    /** After each cycle (every 30 s while it runs): the plan's Flow triggers look at it here. */
    tick?(): void;
    log(...args: any[]): void;
    /** Pump-side readings for the hourly debug line (`logHour`): indoor now, supply, degree minutes. */
    debug?(): string;
    /** Yesterday's heating cost for the daily line, worded (Plan vs actual's ledger). */
    dayCost?(): string | undefined;
    /** One record per slot for the shadow log. */
    record(entry: LiveEntry): void;
    /** Each new plan: its first slot, the forecast it used (prices), the heat it plans per slot
     *  (kWh) and, when the plan priced that heat by the learned COP, the COP of each slot.
     *  Plan vs actual (cost-check.ts) keeps the day's first. */
    planned?(slot: number, forecast: ForecastSlot[], heat: number[], cop?: number[]): void;
    setTimeout(fn: () => void, ms: number): any;
    clearTimeout(timer: any): void;
    sleep(ms: number): Promise<void>;
    now(): number;
}

export interface LiveEntry {
    slot: number;
    bias: number;
    /** The level inside `bias`, and the setpoint it holds. */
    level?: number;
    setpoint?: number;
    fed?: number;
    real?: number;
    source?: string;
    clamped: string[];
    planned: number[];
    reason?: string;
    stopped?: StopReason;
}

/** What the owner-facing status reads: the plan from this slot on, and its forecast. */
export interface FeedSnapshot {
    mode: LiveMode;
    bias: number;
    target: number;
    /** The part of the bias that holds the setpoint (the level), and that setpoint. */
    level?: number;
    setpoint?: number;
    fed?: number;
    real?: number;
    /** Why it is not feeding (a wait or an end), undefined while it feeds or test-runs. */
    stopped?: StopReason;
    /** The slot `plan` starts at, the biases planned from it on, and that slot's forecast. */
    slot?: number;
    biases?: number[];
    forecast?: ForecastSlot[];
    /** Why the plan shifts nothing, when it does not (planner `Plan.reason`). */
    planReason?: string;
    /** The indoor temperature the plan expects at the end of each of its slots. */
    indoor?: number[];
    /** Comfort range Off: fed unshifted. */
    neutral?: boolean;
    /** The plan counts forecast sun (the sun term has earned it). */
    sunTrusted?: boolean;
    /** Away ends at this time inside the plan, and the plan warms the house for it. */
    back?: number;
    /** K of bias in each slot's planned shift that is catch-up (`catchUpPlan`); the rest is the
     *  price's. */
    catchUp?: number[];
    /** No plan yet (the model learning): it feeds the level alone, to hold the setpoint. */
    learning?: boolean;
    /** Just started and waiting for the first outdoor temperature: starting, not paused. */
    startingUp?: boolean;
    /** No model inputs and no plan in force: it feeds the level alone (`feedLevel`). */
    levelOnly?: boolean;
    /** ...because indoor is what is missing (no reading in the latest slots recorded): said from
     *  the level alone's first slot, and the owner is warned. */
    noIndoor?: boolean;
    /** This run has planned, or started more than `STARTUP_REPLAN_MS` ago: the level alone is no
     *  longer the start's wait for the model. */
    started?: boolean;
}

/** The 30 s BT1 feed and the 15-min shift planner, on the Heating device. */
export class HeatingFeed {
    private timer: any;
    private work: Promise<void> | null = null;
    private stopped = true;
    private bias = 0;
    private target = 0;
    /** The last plan (or the resumed one) and its first slot: the next plan's warm start, taken
     *  from the slot it plans (`warmFrom`), so a replan within a slot is not a slot off. */
    private warm?: {slot: number; biases: number[]};
    private plannedSlot?: number;
    private failures = 0;
    private startedAt?: number;
    private degradedSince?: number;
    private real?: OutdoorReading;
    private facts: PumpFacts = {thresholds: {}};
    private lastFed?: ActuatorOutput;
    private stopState?: StopReason = 'mode_off';
    /** The bias in force when the slot began: the ramp (2 K per slot) counts from here. Set once a
     *  slot (`rampFrom`): a replan within the slot (an owner's change, the minutes after a start)
     *  would otherwise let the ramp step again. */
    private slotBias = 0;
    private slotBiasAt?: number;
    /** The warning this feed set, so it clears only its own and sets each once. */
    private warnedFor?: FeedWarning;
    /** No model inputs and no plan in force: the level alone, and whether indoor is missing too. */
    private levelOnly = false;
    private noIndoor = false;
    /** When the heat pump stopped taking writes (`no_pump`). */
    private pumpLostAt?: number;
    /** Whether the pump holds a value we wrote, so going idle or stopping hands it back. */
    private holding = false;
    private limits: Limits = LIVE_LIMITS;
    private plan?: {slot: number; biases: number[]; forecast: ForecastSlot[]; reason?: string; indoor?: number[]; back?: number; catchUp?: number[]};
    private neutral = false;
    /** The level in force (level.ts `b`, to 0.1 K), the setpoint it holds, and its stored state. */
    private level = 0;
    private setpoint?: number;
    private levelState?: LevelState;
    /** An unlearned level waiting for the heat curve's estimate (`ensureLevel`): held, never learned on. */
    private estimatePending = false;
    /** The level's gains, from the plan's model (defaults while it learns). */
    private gains: LevelGains = {};
    /** The hour slot last logged (`logHour`). */
    private loggedSlot?: number;
    /** The plan stored at the start (`resume`): fed on while the model inputs are still loading. */
    private resumed?: FeedResume;
    /** The bias the stored resume holds (`saveResume`). */
    private savedBias?: number;
    /** This slot feeds the plan in force without the model's inputs (`feedPlanInForce`). */
    private planOnly = false;
    /** Feeding the level alone while the model learns (`replan`). */
    private learning = false;
    /** The return (Away's end, ms) whose warm-up has started: it holds until that return, and
     *  across a restart, where the warmer house would otherwise get a shorter lead and coast. */
    private warmingFor?: number;
    private warmingLoaded = false;
    /** Just started: the first plan begins from the shift the pump still holds, if any. */
    private adoptHeld = false;
    /** This run has made a plan (`started`). */
    private planned = false;
    /** The held shift was just adopted: the ramp counts from it, whatever the slot. */
    private adoptedNow = false;
    private warming(): number | undefined {
        if (!this.warmingLoaded) {
            this.warmingLoaded = true;
            this.warmingFor ??= this.hooks.loadWarming?.();
        }
        return this.warmingFor;
    }

    constructor(private readonly hooks: FeedHooks) {}

    get running() { return !this.stopped; }
    /** The stop the owner sees: an unreachable heat pump only once it is told (`PUMP_GRACE_MS`);
     *  until then the status stays as it was. */
    private get shownStop(): StopReason | undefined {
        return this.stopState === 'no_pump' && this.warnedFor !== 'no_pump' ? undefined : this.stopState;
    }
    get state(): FeedSnapshot {
        return {mode: this.stopped ? 'off' : this.hooks.mode(), bias: this.bias, target: this.target, fed: this.lastFed?.fed,
            real: this.real?.value, stopped: this.shownStop, slot: this.plan?.slot, biases: this.plan?.biases,
            forecast: this.plan?.forecast, planReason: this.plan?.reason, indoor: this.plan?.indoor, neutral: this.neutral || undefined,
            sunTrusted: this.hooks.sunTrust() > 0 || undefined, level: this.level || undefined, setpoint: this.setpoint,
            back: this.plan?.back, catchUp: this.plan?.catchUp, learning: this.learning || undefined, startingUp: this.startingUp || undefined,
            levelOnly: this.levelOnly || undefined, noIndoor: this.noIndoor || undefined,
            started: this.planned || this.hooks.now() - (this.startedAt ?? -Infinity) > STARTUP_REPLAN_MS || undefined};
    }

    start() {
        if (!this.stopped) return;
        this.stopped = false;
        this.stopState = undefined;
        this.failures = 0;
        this.startedAt = this.hooks.now();
        this.adoptHeld = true;
        this.planned = false;
        this.resume();
        // Replan (and so re-check every guard) before the first write, even within a slot.
        this.plannedSlot = undefined;
        this.warn(undefined);
        this.hooks.log('Autopilot heating: started.');
        this.schedule(0);
    }

    /** Plan again shortly rather than at the next slot: an owner's change (Comfort range,
     *  thermostat, Away) should show in the plan and the widget now. Delayed so Homey has stored
     *  the new value before the plan reads it. During a cycle the next one (30 s) replans. */
    replanSoon(ms = 2000) {
        if (this.stopped) return;
        this.plannedSlot = undefined;
        if (this.work) return;
        if (this.timer) this.hooks.clearTimeout(this.timer);
        this.schedule(ms);
    }

    /** Stop and hand BT1 back: one last feed of the real outdoor temperature, so the pump does
     *  not hold a shifted value for the ~5 min a write lasts. */
    /** End the feed. `handBack` (an owner's stop): one last feed of the real outdoor temperature,
     *  and no plan to resume. Without it (the app stopping) the pump keeps the shift in force until
     *  its write runs out, and a start soon after carries on from it. */
    async stop(reason: StopReason = 'mode_off', handBack = true) {
        if (this.stopped && this.stopState) return;
        this.stopped = true;
        this.stopState = reason;
        this.learning = false;
        this.planOnly = false;
        this.levelOnly = false;
        this.noIndoor = false;
        if (this.timer) this.hooks.clearTimeout(this.timer);
        this.timer = undefined;
        if (this.work) await this.work.catch(() => undefined);
        if (handBack) {
            // From here the pump is on its own sensor: the level's bias response steps on with none.
            // Without the hand-back (the app closing) it holds what it was fed: the bias last known.
            this.idleSlot(slotOf(this.hooks.now()));
            await this.handBack();
            // An owner's stop is not a plan to carry on from.
            this.hooks.saveResume?.({slot: slotOf(this.hooks.now()), biases: []});
        } else this.hooks.feeding(false);
        this.bias = 0;
        this.target = 0;
        this.plan = undefined;
        this.hooks.log(`Autopilot heating: stopped (${reason}).`);
        this.hooks.changed();
    }

    /** Feed the real outdoor once if the pump holds our value, and stop counting slots as fed. */
    private async handBack() {
        this.hooks.feeding(false);
        if (!this.holding) return;
        this.holding = false;
        if (this.real?.value === undefined) return;
        await Promise.race([this.hooks.write(this.real.value), this.hooks.sleep(5000)])
            .catch((error: any) => this.hooks.log('Autopilot heating: the last neutral feed failed:', error?.message ?? error));
    }

    private schedule(ms: number) {
        if (this.stopped) return;
        this.timer = this.hooks.setTimeout(() => {
            if (this.work) { this.schedule(FEED_EVERY_MS); return; }
            this.work = this.cycle()
                .catch((error: any) => this.hooks.log('Autopilot heating:', error?.message ?? error))
                .finally(() => {
                    this.work = null;
                    try { this.hooks.tick?.(); } catch (error: any) { this.hooks.log('Autopilot heating:', error?.message ?? error); }
                    this.schedule(FEED_EVERY_MS);
                });
        }, ms);
    }

    /** One 30 s cycle: replan when a new slot started, then feed and verify (live) or only work
     *  out what it would feed (test). */
    async cycle() {
        if (this.stopped) return;
        const mode = this.hooks.mode();
        if (mode === 'off') return this.halt('mode_off');
        const now = this.hooks.now();
        const slot = slotOf(now);
        const neutral = this.hooks.neutral();
        if (neutral !== this.neutral) {
            this.neutral = neutral;
            // Into Off: drop the plan. Out of it: plan now rather than at the next slot.
            this.plannedSlot = undefined;
            this.target = 0;
            this.slotBias = 0;
            this.slotBiasAt = slot;
            this.plan = undefined;
            this.hooks.changed();
        }
        if (neutral) {
            // No plan: the real outdoor temperature, fed as it is. The pump's guards still hold
            // (SPA, room control, immersion only), re-checked each slot; learning does not stop it.
            if (slot !== this.plannedSlot) {
                this.plannedSlot = slot;
                this.facts = await this.hooks.pump();
                const wait = stopReason(this.facts, true);
                if (wait) return this.idle(wait);
            } else if (this.stopState && this.stopState !== 'no_outdoor') {
                return;
            }
        } else if (slot !== this.plannedSlot || this.stopState === 'no_model'
            || ((this.learning || this.planOnly) && now - (this.startedAt ?? -Infinity) < STARTUP_REPLAN_MS)
            || (this.adoptHeld && this.stopState === 'no_outdoor')) {
            // Without a model, retry each cycle: the first fit and the weather land minutes after a
            // start. The same while learning just after a start, when the model is only loading.
            this.plannedSlot = slot;
            const wait = await this.replan(slot);
            if (wait) return this.idle(wait);
        } else if (this.stopState === 'no_pump' && mode === 'live') {
            // Back from an unreachable heat pump: its facts as they are now before the first write,
            // or the stop-heating and immersion clamps would use the ones from before it went.
            this.facts = await this.hooks.pump();
            const wait = stopReason(this.facts, true);
            if (wait) return this.idle(wait);
        } else if (this.stopState && this.stopState !== 'no_outdoor') {
            return; // waiting for the next slot's re-check
        }

        const o = this.hooks.outdoor();
        this.real = realOutdoor({now, feeding: true, sensor: o.sensor, forecast: o.forecast, localHour: o.localHour,
            bias: o.bias, degradedSince: this.degradedSince});
        this.degradedSince = this.real.degradedSince;
        if (this.real.value === undefined || this.real.goNeutral) return this.idle('no_outdoor');

        // The level holds the setpoint and is never a pre-heat to drop: the immersion rule is the shift's.
        const level = this.neutral ? 0 : this.level;
        const want = cycleBias(this.target, this.facts.addHeat) + level;
        const out = fedValue({real: this.real.value, bias: want, comfortBias: level, previousBias: this.slotBias, maxBias: this.limits.maxBias,
            maxCoastBias: this.limits.maxCoastBias, auto: this.facts.mode === 0, thresholds: this.facts.thresholds});
        const was = {bias: this.bias, stopped: this.stopState};
        if (mode === 'test') {
            if (this.holding) await this.handBack();
            this.settle(out);
            this.noteFed(slot, out);
            this.logHour(slot);
        } else {
            const fed = await this.feed(out.fed);
            if (fed === 'ok') {
                this.holding = true;
                this.failures = 0;
                this.pumpLostAt = undefined;
                this.hooks.feeding(true);
                this.settle(out);
                // What the pump now holds, for a start before the write runs out: saved when it moves.
                if (this.bias !== this.savedBias) this.saveResume();
                this.noteFed(slot, out);
                this.logHour(slot);
            } else if (fed === 'unreachable') {
                return this.waitForPump(slot);
            } else if (++this.failures >= MAX_FAILED_CYCLES) {
                return this.halt('feed_failed');
            }
        }
        if (was.bias !== this.bias || was.stopped !== this.stopState) this.hooks.changed();
    }

    /** A start carries on from the plan in force, shifted to now, as its warm start. Without it a
     *  restart searched from zero, which the ramp makes shallower (3 K off in the test). */
    private resume() {
        const r = this.hooks.loadResume?.();
        if (!r) return;
        const slot = slotOf(this.hooks.now());
        const gap = slot - r.slot;
        if (gap < 0 || gap > RESUME_SLOTS || r.biases.length <= gap) return;
        this.warm ??= {slot: r.slot, biases: r.biases};
        this.resumed = r;
    }

    private saveResume() {
        if (!this.hooks.saveResume) return;
        // While a start feeds the stored plan on (the model still loading), that plan is still the
        // one in force: a second restart carries on from it too.
        const plan = this.plan ?? this.resumed;
        this.savedBias = this.holding ? this.bias : undefined;
        this.hooks.saveResume({slot: plan?.slot ?? slotOf(this.hooks.now()), biases: plan?.biases ?? [],
            ...this.savedBias !== undefined ? {bias: this.savedBias} : {}});
    }

    /** One debug line an hour with what the feed is made of, so a drift can be read from the log
     *  alone: the level and its miss, the price shift, the total bias (positive warms), the
     *  outdoor it starts from and what it fed. At local midnight, yesterday's line first. */
    private logHour(slot: number) {
        if (slot % 4 !== 0 || this.loggedSlot === slot) return;
        this.loggedSlot = slot;
        if (this.hooks.outdoor().localHour === 0) this.logDay(slot);
        const k = (v: number | undefined, d = 1) => v === undefined || !Number.isFinite(v) ? '-' : v.toFixed(d);
        const level = this.neutral ? 0 : this.level;
        const state = this.neutral ? 'neutral' : this.learning ? 'learning' : this.plan?.reason ?? 'shifting';
        const gap = gapOf(this.levelState, this.levelState?.homeTarget ?? this.setpoint, this.gains);
        const extra = this.hooks.debug?.();
        // Fed = outdoor − bias, so a positive bias warms (the Insights shift is fed − outdoor, its negative).
        this.hooks.log(`Autopilot heating hour: ${state}; setpoint ${k(this.setpoint)}; `
            + `bias ${k(this.bias)} K = level ${k(level)} + shift ${k(this.bias - level)}; `
            + `level b ${k(this.levelState?.b, 2)} at home ${k(this.levelState?.homeTarget)}, gap ${k(gap?.raw, 2)} K (${gap?.n ?? 0} usable slots${gap?.implausible ? ', implausible' : ''}), `
            + `w ${k(this.limits.weight)}; `
            + `fed ${k(this.lastFed?.fed)} = outdoor ${k(this.real?.value)} (${this.real?.source ?? '-'}) − bias${extra ? `; ${extra}` : ''}`
            + `${this.planLine(slot)}.`);
    }

    /** The daily line, for the day of slots before `slot` the level's ring has read: the day's mean
     *  distance from the setpoint, its indoor spread and what heating cost. */
    private logDay(slot: number) {
        const day = (this.levelState?.ring ?? []).filter((d): d is typeof d & {ti: number} => d.slot < slot && d.slot >= slot - 96
            && d.ti !== undefined);
        if (!day.length) return;
        const error = day.reduce((a, d) => a + d.ti - d.target, 0) / day.length;
        const indoor = day.map((d) => d.ti);
        const cost = this.hooks.dayCost?.();
        this.hooks.log(`Autopilot heating day: mean error ${error.toFixed(2)} K, indoor spread ${(Math.max(...indoor) - Math.min(...indoor)).toFixed(2)} K `
            + `(${day.length} slots)${cost ? `, heating cost ${cost}` : ''}.`);
    }

    /** What the plan in force expects, for the hour's line: indoor 3, 6 and 12 h on, and the hot
     *  water hours it plans around. Without it a plan could not be checked against what happened
     *  (2026-11-27: the afternoon pre-heat a rebuild made and the live plan did not). */
    private planLine(slot: number): string {
        const plan = this.plan;
        if (!plan?.indoor) return '';
        const at = (h: number) => plan.indoor![slot - plan.slot + h * 4 - 1];
        const indoor = [3, 6, 12].map((h) => `${h} h ${at(h)?.toFixed(1) ?? '-'}`).join(', ');
        const busy = plan.forecast.slice(slot - plan.slot, slot - plan.slot + 48).map((f) => f.busy === true);
        const first = busy.indexOf(true);
        const water = first < 0 ? 'none' : `from +${(first / 4).toFixed(2)} h for ${(busy.filter(Boolean).length / 4).toFixed(2)} h`;
        return `; plan expects indoor ${indoor}; hot water in the next 12 h ${water}`;
    }

    private settle(out: ActuatorOutput) {
        this.bias = out.bias;
        this.lastFed = out;
        this.stopState = undefined;
        this.warn(this.noIndoor ? 'no_indoor' : undefined);
    }

    /** Write and check that input 1 follows. Never throws. `unreachable`: the write could not reach
     *  the heat pump (no connection, no answer), or input 1 could not be read back at all;
     *  `not_followed`: the pump answered the write with a Modbus exception (`pumpRefused`), or input
     *  1 read back another value. Only the second is the pump refusing the feed. */
    private async feed(celsius: number): Promise<'ok' | 'unreachable' | 'not_followed'> {
        try {
            await this.hooks.write(celsius);
            let read = false;
            for (let i = 0; i < VERIFY_TRIES; i++) {
                await this.hooks.sleep(VERIFY_GAP_MS);
                const seen = await this.hooks.readBack().catch(() => undefined);
                if (seen !== undefined && Math.abs(seen - celsius) < 0.05) return 'ok';
                read ||= seen !== undefined;
            }
            return read ? 'not_followed' : 'unreachable';
        } catch (error: any) {
            if (this.pumpLostAt === undefined) this.hooks.log('Autopilot heating: feed failed:', error?.message ?? error);
            return pumpRefused(error) ? 'not_followed' : 'unreachable';
        }
    }

    /** The heat pump took no write: a wait, retried every cycle, the plan and level kept. It goes
     *  back to its own sensor about 5 min after the last write, so the slots are not ours meanwhile
     *  and the bias in force is 0: the first write after it ramps up from there, never a step back
     *  to the bias it left (14 K in one write in the resilience re-review). Told after
     *  `PUMP_GRACE_MS`, so a minute's blip is not. */
    private waitForPump(slot: number) {
        this.idleSlot(slot);
        const now = this.hooks.now();
        this.pumpLostAt ??= now;
        if (this.stopState !== 'no_pump') {
            this.stopState = 'no_pump';
            this.bias = 0;
            this.slotBias = 0;
            this.slotBiasAt = slot;
            this.holding = false;
            this.saveResume();
            this.hooks.feeding(false);
            this.hooks.log('Autopilot heating: waiting (no_pump).');
            this.hooks.changed();
        }
        if (now - this.pumpLostAt >= PUMP_GRACE_MS && this.warnedFor !== 'no_pump') { this.warn('no_pump'); this.hooks.changed(); }
    }

    /** Plan the slot; returns why it must wait instead, if it must. Without the model's inputs for
     *  this slot (a stale forecast, an indoor reading late, the model still loading after a start)
     *  the plan in force is fed on (`planInForce`); only without one does the feed learn. */
    private async replan(slot: number): Promise<StopReason | undefined> {
        this.facts = await this.hooks.pump();
        const input = this.hooks.plan(slot);
        const held = input ? undefined : this.planInForce(slot);
        // No inputs and no plan in force, once the level has stepped on the model: the level alone
        // until they come back (an indoor sensor offline, a forecast gone stale, a restart's model
        // loading late). Only a house never modelled learns.
        const alone = !input && !held && (this.levelState ?? this.hooks.loadLevel?.())?.model !== undefined;
        this.planOnly = held !== undefined || alone;
        this.levelOnly = alone;
        // The level alone for want of indoor says so from its first slot: the plan in force has
        // already run on for its hours by then (the latest recorded slot is what the model takes).
        this.noIndoor = alone && !this.indoorLately(slot, 2);
        if (!input && !held && !alone) {
            this.noIndoor = false;
            this.limits = this.hooks.limits();
            return this.learn(slot);
        }
        // Without the inputs, the profile's limits as far as the plan in force went (it was made
        // within its own, the curve's deeper coast included): the held shift and the feed's clamp
        // use them, and the defaults cut a restart's coast short (7 K off in the closed-loop test).
        this.limits = input ? liveLimits(this.hooks.limits(), input) : coverPlan(this.hooks.limits(), held ?? []);
        this.learning = false;
        const wait = stopReason(this.facts, true);
        if (wait) return wait;
        if (this.adoptHeld) await this.adoptHeldBias();
        this.rampFrom(slot);
        const setpoint = this.readSetpoint();
        // The level first: the slots history has recorded read, a target change, b's step (on the
        // model last known when this slot has none: never on the learning defaults).
        if (setpoint !== undefined) this.advanceLevel(slot, setpoint, input, false);
        if (!input) return held ? this.feedPlanInForce(slot, held) : this.feedLevel(slot);
        // The planner aims at the thermostat in force: its band is setpoint ± range and its expected
        // path heads there. It plans the shift on the level fed, which is b moved to the setpoint in
        // force (a setback, Away: level.ts `fedLevel`), so with the home target's gap it holds
        // `setpoint − gap`: the curve's view and the bias in force are the shift's alone, since
        // `heldAt` carries the level.
        const gap = setpoint === undefined ? undefined : plannerGap(this.levelState, this.levelState?.homeTarget ?? setpoint, this.gains);
        const aimed: ShiftInput = {...input, mean: setpoint ?? input.mean, gap, curve: input.curve + this.level, bias: this.bias - this.level};
        // Away with an end time: the setpoint steps back up there, and the plan warms ahead of it.
        // No shift holds Away's setpoint, so the warm-up's pre-heat counts from the level the home
        // setpoint needs (`returnLimits`): within the profile's own, Comfort's 10 K could not
        // even hold a home 5 K warmer (2.7 K short at the return in the closed-loop test).
        const back = setpoint === undefined ? undefined : this.hooks.awayReturn?.();
        const lifted = back === undefined ? this.limits : returnLimits(this.limits, back.setpoint - setpoint!, this.gains);
        const comfort = setpoint === undefined ? undefined
            : planComfort(aimed, lifted, setpoint, slot, back, back !== undefined && this.warming() === back.at);
        if (warmingUp(comfort)) this.limits = lifted;
        const warming = warmingUp(comfort) ? back!.at : undefined;
        if (warming !== this.warmingFor) this.hooks.saveWarming?.(warming);
        this.warmingFor = warming;
        // After the owner's target change the plan gets there first, then saves (`TARGET_SETTLE_SLOTS`).
        const changed = this.levelState?.changed;
        if (changed !== undefined && slot - changed < TARGET_SETTLE_SLOTS)
            this.limits = {...this.limits, weight: Math.max(this.limits.weight, PROFILE_WEIGHT.comfortable)};
        const call = {slot, input: {...aimed, comfort, previous: this.warmFrom(slot)}, limits: this.limits, trust: this.hooks.sunTrust()};
        const plan = planLive(call.input, call.limits, call.trust);
        // The orchestrator shadow reads the exact call (orchestrator-shadow.ts); it changes nothing
        // here, and a failure in it never stops this plan.
        try {
            this.hooks.plannedWith?.(call);
        } catch (e) {
            this.hooks.log(`Autopilot orchestrator shadow: could not take heating's plan (${(e as Error)?.message ?? e}).`);
        }
        // What of it is catch-up, for the status and hot water; none while warming for Away's return.
        // Only labels: a failure leaves the plan as it is, labelled by its price alone.
        let catchUp: number[] | undefined;
        if (!warmingUp(comfort) && plan.reason !== 'no_room') {
            try {
                catchUp = catchUpPlan({...aimed, comfort, previous: this.plan?.catchUp && slot >= this.plan.slot
                    ? this.plan.catchUp.slice(slot - this.plan.slot) : undefined}, this.limits, this.hooks.sunTrust());
            } catch (e) {
                this.hooks.log(`Autopilot heating: the catch-up split failed, statuses name the price only (${(e as Error)?.message ?? e}).`);
            }
        }
        const reason = plan.reason;
        this.planned = true;
        this.target = plan.biases[0];
        this.warm = {slot, biases: plan.biases};
        this.resumed = undefined;
        this.plan = {slot, biases: plan.biases, forecast: input.forecast, reason, indoor: plan.plan.ti,
            back: warmingUp(comfort) ? back!.at : undefined, catchUp};
        this.saveResume();
        this.hooks.record({slot, bias: this.bias, level: this.level, setpoint: this.setpoint, fed: this.lastFed?.fed, real: this.real?.value,
            source: this.real?.source, clamped: this.lastFed?.clamped ?? [], planned: plan.biases.slice(0, 8), reason});
        this.hooks.planned?.(slot, input.forecast, plan.plan.heat, pricesByCop(livePump(input)) ? plan.plan.cop : undefined);
        this.hooks.changed();
        return undefined;
    }

    /** The warm start for a plan at `slot`: the last plan from that slot on. */
    private warmFrom(slot: number): number[] | undefined {
        const w = this.warm;
        const k = w ? slot - w.slot : -1;
        return w && k >= 0 && k < w.biases.length ? w.biases.slice(k) : undefined;
    }

    /** The plan in force from `slot` on, made at most `RESUME_SLOTS` ago: this run's, or the one
     *  stored before the start. Undefined without one. */
    private planInForce(slot: number): number[] | undefined {
        const p = this.plan ?? this.resumed;
        const k = p ? slot - p.slot : -1;
        return p && k >= 0 && k <= RESUME_SLOTS && k < p.biases.length ? p.biases.slice(k) : undefined;
    }

    /** A slot without the model's inputs: the plan in force goes on as planned, its warm start kept. */
    private feedPlanInForce(slot: number, biases: number[]): undefined {
        this.target = biases[0];
        this.hooks.record({slot, bias: this.bias, level: this.level, setpoint: this.setpoint, fed: this.lastFed?.fed, real: this.real?.value,
            source: this.real?.source, clamped: this.lastFed?.clamped ?? [], planned: biases.slice(0, 8), reason: this.plan?.reason});
        this.hooks.changed();
        return undefined;
    }

    /** A slot with neither the model's inputs nor a plan in force: the level alone, no shift. b does
     *  not learn without readings (level.ts `stepLevel`) and the owner is told when indoor is what
     *  is missing (`noIndoor`). */
    private feedLevel(slot: number): undefined {
        this.target = 0;
        this.warm = undefined;
        this.plan = undefined;
        this.resumed = undefined;
        this.hooks.record({slot, bias: this.bias, level: this.level, setpoint: this.setpoint, fed: this.lastFed?.fed, real: this.real?.value,
            source: this.real?.source, clamped: this.lastFed?.clamped ?? [], planned: [0], reason: this.noIndoor ? 'no_indoor' : 'level'});
        this.hooks.changed();
        return undefined;
    }

    /** Right after a start: a write lasts about 5 min on the pump, so after a quick restart it
     *  still holds the shift from before. Planning from 0 instead dropped it and ramped back at
     *  2 K a slot (2026-11-26: +10 K before a restart, 0 after). Input 1 shows the value held; once
     *  the write has run out it shows the wired sensor, and the small difference left is ignored.
     *  Needs the outdoor temperature, so it waits for it while starting up. */
    private async adoptHeldBias() {
        if (this.hooks.now() - (this.startedAt ?? -Infinity) > OUTDOOR_GRACE_MS) { this.adoptHeld = false; return; }
        const o = this.hooks.outdoor();
        const real = realOutdoor({now: this.hooks.now(), feeding: true, sensor: o.sensor, forecast: o.forecast,
            localHour: o.localHour, bias: o.bias, degradedSince: this.degradedSince}).value;
        if (real === undefined) return;
        const seen = await this.hooks.readBack().catch(() => undefined);
        this.adoptHeld = false;
        if (seen === undefined) return;
        // The pump holds level plus shift; the limits are the shift's. The bias last fed, when the
        // pump shows it (less the outdoor's drift since): the same feed as before, to the 0.1 K.
        const stored = this.levelState ?? this.hooks.loadLevel?.();
        const level = stored ? fedLevel(stored, this.hooks.setpoint?.(), stored.model ? levelGains(stored.model.house, stored.model.lever) : {}) : 0;
        const last = this.resumed?.bias ?? this.hooks.loadResume?.()?.bias;
        const held = last !== undefined && Math.abs(real - seen - last) < HELD_MIN_K ? last
            : level + Math.max(-this.limits.maxCoastBias, Math.min(this.limits.maxBias, real - seen - level));
        if (Math.abs(held) < HELD_MIN_K) return;
        this.bias = held;
        this.adoptedNow = true;
        this.hooks.log(`Autopilot heating: the pump still holds a ${held.toFixed(1)} K shift from before the start; planning on from it.`);
    }

    /** The heat curve offset moved (curve-advice.ts `trimShiftFor`): the curve now gives part of
     *  what the level gave, so the level and the ring's levels move by `deltaK` at once (level.ts
     *  `handOver`). Saved, and used from the next slot. */
    shiftLevel(deltaK: number) {
        if (!Number.isFinite(deltaK) || deltaK === 0) return;
        const state = this.levelState ?? this.hooks.loadLevel?.() ?? {b: 0, ring: []};
        this.levelState = handOver(state, deltaK, this.gains);
        this.level = fedLevel(this.levelState, this.setpoint, this.gains);
        this.hooks.saveLevel?.(this.levelState);
        this.hooks.log(`Autopilot heating: the heat curve offset moved, the level by ${deltaK.toFixed(2)} K.`);
    }

    /** The level set outright, K (Heating setup's start curve, device.ts `applyStartCurve`): b and
     *  the ring's levels move together (level.ts `handOver`), so the gap is unchanged and does not
     *  take it back. Saved, and used from the next slot. */
    setLevel(b: number) {
        if (!Number.isFinite(b)) return;
        const state = this.levelState ?? this.hooks.loadLevel?.() ?? {b: 0, ring: []};
        this.levelState = handOver(state, b - state.b, this.gains);
        this.level = fedLevel(this.levelState, this.setpoint, this.gains);
        this.hooks.saveLevel?.(this.levelState);
        this.hooks.log(`Autopilot heating: the level set to ${this.levelState.b.toFixed(2)} K.`);
    }

    /** The level's b, K of fed outdoor (positive warms): the bias for the home target, what the
     *  curve check samples. */
    get learnedLevel(): number {
        return (this.levelState ?? this.hooks.loadLevel?.())?.b ?? 0;
    }

    /** The owner's normal thermostat (level.ts `homeTarget`), once one has been seen. */
    get homeTarget(): number | undefined {
        return (this.levelState ?? this.hooks.loadLevel?.())?.homeTarget;
    }

    /** No plan yet: the model is learning. Room-sensor control is off from the day Autopilot is
     *  chosen, so the level holds the setpoint from then, with a proportional shift on top
     *  (level.ts `learningShift`) and no price shift: otherwise the owner's curve, never set while
     *  that control held the house, would hold it alone for the days of learning. The pump's guards
     *  hold as with a plan. Waits without a setpoint, or with no indoor reading for 3 h. */
    private async learn(slot: number): Promise<StopReason | undefined> {
        this.learning = false;
        const wait = stopReason(this.facts, true);
        if (wait) return wait;
        const setpoint = this.readSetpoint();
        if (setpoint === undefined || !this.indoorLately(slot)) { this.level = 0; return 'no_model'; }
        this.rampFrom(slot);
        this.advanceLevel(slot, setpoint, undefined, true);
        this.learning = true;
        this.target = learningShift(this.levelState, this.levelState?.homeTarget ?? setpoint, this.limits);
        this.warm = undefined;
        this.plan = undefined;
        this.resumed = undefined;
        this.hooks.record({slot, bias: this.bias, level: this.level, setpoint: this.setpoint, fed: this.lastFed?.fed, real: this.real?.value,
            source: this.real?.source, clamped: this.lastFed?.clamped ?? [], planned: [this.target], reason: 'learning'});
        this.hooks.changed();
        return undefined;
    }

    private rampFrom(slot: number) {
        if (this.slotBiasAt === slot && !this.adoptedNow) return;
        this.slotBiasAt = slot;
        this.adoptedNow = false;
        this.slotBias = this.bias;
    }

    /** Whether any of the last `slots` slots had an indoor reading. */
    private indoorLately(slot: number, slots = INDOOR_WAIT_SLOTS): boolean {
        for (let s = slot - slots; s < slot; s++) {
            const ti = this.hooks.indoor?.(s)?.ti;
            if (ti !== undefined && Number.isFinite(ti)) return true;
        }
        return false;
    }

    private readSetpoint(): number | undefined {
        const setpoint = this.hooks.setpoint?.();
        this.setpoint = setpoint !== undefined && Number.isFinite(setpoint) ? setpoint : undefined;
        if (this.setpoint === undefined) this.level = 0;
        return this.setpoint;
    }

    /** The level in force before anything is planned on it: the stored one, or a first one, the
     *  house model's estimate at the coming day's mean outdoor temperature, else 0 (level.ts
     *  `startLevel`). */
    private ensureLevel(input: ShiftInput | undefined, setpoint: number): LevelState {
        if (this.levelState && !this.estimatePending) return this.levelState;
        const stored = this.levelState ?? this.hooks.loadLevel?.();
        // A level nothing has learned yet (no usable slot in its ring) is only an estimate: made
        // again at the curve in force, not carried over from a curve since moved. The heat curve's
        // estimate (`estimateLevel`) needs the house fit, which a start may not have yet: until it
        // does, the stored level is held and nothing learns on it (`estimatePending`), so the first
        // slots do not make a wrong level look learned (the maintainer's −13 K, 28 Nov).
        this.estimatePending = false;
        if (stored?.ring.some((s) => s.usable)) this.levelState = stored;
        else if (this.hooks.estimateLevel) {
            const estimate = this.hooks.estimateLevel();
            if (estimate !== undefined && Number.isFinite(estimate)) {
                const b = levelOf(estimate);
                // A b moved by half a kelvin or more restarts the bias response: the old one measured the
                // house against another b (a hand-over made on a wrong estimate). A re-estimate that only
                // rounds differently keeps the history the house really had.
                this.levelState = stored && Math.abs(stored.b - b) >= 0.5
                    ? {...restartResponse(stored, slotOf(this.hooks.now())), b} : {...stored ?? {ring: []}, b};
            }
            else {
                this.estimatePending = true;
                this.levelState = stored ?? {ring: [], b: 0};
            }
        } else {
            const day = input?.forecast.slice(0, 96).map((f) => f.te);
            const te = day?.length ? day.reduce((a, b) => a + b, 0) / day.length : undefined;
            this.levelState = stored && !input?.house
                ? stored : {...stored ?? {ring: []}, b: startLevel(input?.house, input?.supply, input?.heatPerSupplyK, setpoint, te)};
        }
        return this.levelState;
    }

    /** The level for the slot about to be planned (level.ts): the ring's slots read from history, the
     *  target in force noted (a new home target moving b at once), b's step on the home target's
     *  gap, and the level fed at the target in force. The gains come from the model's inputs, else
     *  from the model stored with the level (a slot without them, a restart before the model loads);
     *  without either b steps only while learning (`learning`, the defaults). Live learns; Simulated
     *  and Away hold it. Saved every slot: a restart resumes it. */
    private advanceLevel(slot: number, setpoint: number, input: ShiftInput | undefined, learning: boolean) {
        let state = this.ensureLevel(input, setpoint);
        if (input) state = {...state, model: {house: input.house, lever: input.lever}};
        this.gains = state.model ? levelGains(state.model.house, state.model.lever) : {};
        const step = learning || state.model !== undefined;
        state = readSlots(state, slot, (s) => this.hooks.indoor?.(s));
        state = retarget(state, setpoint, slot, this.gains, this.hooks.away?.() === true);
        // Away holds b: it is the bias for the home target, and the level fed follows Away's own
        // temperature (`fedLevel`). Learnt on the days the house cools to Away's temperature and
        // warms for the return, it came back 1.6 K off (radiator) and the house ran warm for days.
        const home = state.homeTarget ?? setpoint;
        if (step) state = stepLevel(state, slot, home, this.hooks.mode() === 'live' && this.hooks.away?.() !== true, this.gains);
        this.levelState = state;
        this.level = fedLevel(state, setpoint, this.gains);
        this.hooks.saveLevel?.(state);
    }

    /** The slot's first feed puts it in the level's ring: the target, level and shift in force, and
     *  whether it may learn (live, not clamped by the pump's own thresholds: where those held the
     *  feed the level could not act, so it does not learn there; not warming for Away's return, a
     *  plan aimed at another target than the one in force, whose gap read +4 K). The shift is what
     *  the pump got: a test run and the comfort range Off feed it none, so the level's bias
     *  response steps on what the house had (level.ts `stepResponse`). */
    private noteFed(slot: number, out: ActuatorOutput) {
        const live = this.hooks.mode() === 'live';
        const usable = live && !this.neutral && !this.estimatePending && this.warmingFor === undefined && !out.clamped.some((c) => LEVEL_BLOCKED.includes(c));
        this.noteBias(slot, live ? out.bias : 0, usable);
    }

    /** A slot the feed idles in (a wait, the heat pump out of reach, a stop that hands BT1 back): no
     *  bias, the pump on its own sensor, from this slot on (`fed`), however the slot was noted. */
    private idleSlot(slot: number) {
        this.noteBias(slot, 0, false);
        const state = this.levelState ?? this.hooks.loadLevel?.();
        if (!state || state.fed === 0) return;
        this.levelState = noteIdle(state);
        this.hooks.saveLevel?.(this.levelState);
    }

    private noteBias(slot: number, bias: number, usable: boolean) {
        const state = this.levelState ?? this.hooks.loadLevel?.();
        const target = this.setpoint ?? state?.target;
        if (!state || target === undefined) return;
        const gains = this.gains.house ? this.gains : state.model ? levelGains(state.model.house, state.model.lever) : {};
        const next = noteSlot(state, {slot, target, b: this.level, shift: Math.round((bias - this.level) * 10) / 10, usable}, gains);
        if (next === state) return;
        this.levelState = next;
        this.hooks.saveLevel?.(next);
    }

    private warn(reason?: FeedWarning) {
        if (reason === this.warnedFor) return;
        this.warnedFor = reason;
        this.hooks.warn(reason);
    }

    /** Not feeding for a reason that clears by itself: hand BT1 back, keep checking. */
    /** Waiting for the first outdoor temperature after a start: not a pause to tell anyone about. */
    get startingUp(): boolean {
        return this.stopState === 'no_outdoor' && this.hooks.now() - (this.startedAt ?? -Infinity) <= OUTDOOR_GRACE_MS;
    }

    private async idle(reason: StopReason) {
        this.idleSlot(slotOf(this.hooks.now()));
        const graceOver = this.hooks.now() - (this.startedAt ?? -Infinity) > OUTDOOR_GRACE_MS;
        if (this.stopState === reason) {
            // Still none once the start-up minutes are over: now it is worth telling, and the
            // status turns from Starting to Paused.
            if (reason === 'no_outdoor' && this.warnedFor === undefined && graceOver) { this.warn(reason); this.hooks.changed(); }
            return;
        }
        const first = this.stopState === undefined;
        this.stopState = reason;
        this.learning = false;
        this.planOnly = false;
        this.levelOnly = false;
        this.noIndoor = false;
        this.bias = 0;
        this.target = 0;
        this.plan = undefined;
        this.hooks.record({slot: slotOf(this.hooks.now()), bias: 0, clamped: [], planned: [], stopped: reason});
        // Right after a start the outdoor sensor's first reading and the forecast are still on their
        // way: no outdoor temperature then is waiting, not a problem to tell the owner about.
        if (reason !== 'no_outdoor' || graceOver) this.warn(reason);
        if (first || this.holding) this.hooks.log(`Autopilot heating: waiting (${reason}).`);
        await this.handBack();
        this.hooks.changed();
    }

    /** End the feed: the setting turned off, or the pump stopped taking the value. */
    private async halt(reason: StopReason) {
        if (this.stopped) return;
        this.hooks.record({slot: slotOf(this.hooks.now()), bias: this.bias, clamped: [], planned: [], stopped: reason});
        if (reason === 'feed_failed') this.warn(reason);
        // Not awaited inside the cycle that is itself `work`: stop() waits for `work`.
        const stopping = this.stop(reason);
        if (!this.work) await stopping;
    }
}
