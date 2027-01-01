/** Autopilot heating, shift-only. Autopilot feeds BT1 (5217) colder or warmer than the real
 *  outdoor temperature by `base offset + shift`: the base offset (base-offset.ts) holds the thermostat, the shift
 *  moves heat in time (more before expensive hours, less during them).
 *
 *  Shift-only: the planner takes the curve plus the base offset as holding the thermostat in force now
 *  (planner.ts `heldAt`) and plans the shift. Comfort is
 *  the thermostat (the house's own 24 h mean without one): the band is setpoint ± range.
 *
 *  Switched by heating's Smart mode (smart-mode.ts): `test` plans and reports without writing,
 *  `autopilot` feeds. */
import {ActuatorOutput, ClampReason, PumpThresholds, fedValue} from './actuator';
import {HouseParams, envelopeTau} from './model';
import {ForecastBias, OutdoorReading, realOutdoor} from './outdoor';
import {COP, DroppedPlan, ForecastSlot, Plan, PumpCurve, planShift, pricesByCop} from './planner';
import {CopModel} from './cop';
import {SupplyCurve, curveInputFor} from './curve';
import {effectivePrice} from './solar-surplus';
import {returnWarmUp, withWarmUp} from './return-warmup';
import {Limits, PROFILE_WEIGHT, PresetId} from './presets';
import {SLOT_MS, slotOf} from './prices';
import {HeatingPlanFacts, PlanChange, heatingChange} from './plan-change';
import {BaseOffsetGains, BaseOffsetState, biasPerK, checkIndoor, fallbackShift, fedBaseOffset, gapOf, rememberHeat, lowAt, MIN_USABLE, learningShift, baseOffsetGains, baseOffsetOf, noteSlot, readSlots, retarget, shiftBaseOffset, SlotRecord, startBaseOffset, stepBaseOffset} from './base-offset';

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

/** The owner's profile is an indoor tolerance around the target: Comfort ±0.5 °C, Balanced ±1.5 °C
 *  (2026-11-12, halved 2026-12-04). The outdoor shift (±10 / ±15 K) and coast length follow
 *  from it, and the tolerance, not the shift, is the owner's promise. Comfortable is the steadiest inside
 *  its range (weight 6, a price difference of at least 20 %, 2026-12-04). Balanced is the most
 *  saved at the same average, at any price difference (margin 0, weight 3). Prioritize savings is Balanced
 *  with a lower target on expensive days (expensive-days.ts, 2026-12-26). */
const BALANCED: Limits = {...LIVE_LIMITS, lower: 1.5, upper: 1.5, margin: 0, maxCoastH: 12, maxBias: 15, maxCoastBias: 15, weight: PROFILE_WEIGHT.balanced};
export const PROFILE_LIMITS: Record<PresetId, Limits> = {
    comfort: {...LIVE_LIMITS, lower: 0.5, upper: 0.5, margin: 0.2, maxCoastH: 6, maxBias: 10, maxCoastBias: 10, weight: PROFILE_WEIGHT.comfort},
    balanced: BALANCED,
    save: BALANCED,
};
/** Away: ±3 °C, with weight 0.4. Nobody is home to feel a cold hour, and
 *  the return warm-up needs the lighter weight: at 3 the house on radiators came back 0.30 K short
 *  in the closed-loop test, at 0.4 within 0.04 K (2026-12-04). */
export const AWAY_LIMITS: Limits = {...LIVE_LIMITS, lower: 3, upper: 3, margin: 0, maxCoastH: 24, maxBias: 20, maxCoastBias: 20, weight: 0.4};
export const DEFAULT_PROFILE: PresetId = 'comfort';
export function profileLimits(profile: unknown): Limits {
    return PROFILE_LIMITS[profile as PresetId] ?? PROFILE_LIMITS[DEFAULT_PROFILE];
}

/** The ranges setup explains, in order. */
export const RANGE_IDS = ['comfort', 'balanced', 'save'] as const;
/** What setup's range step says of each range, from the live limits themselves: how far indoor
 *  may move (°C), the comfort weight (per K, planner.ts `comfortPenalty`), and the longest
 *  ease-off (h). */
export function rangeFacts(): Record<typeof RANGE_IDS[number], {band: number; weight: number; coast: number}> {
    const of = (id: PresetId) => ({band: PROFILE_LIMITS[id].lower, weight: PROFILE_LIMITS[id].weight, coast: PROFILE_LIMITS[id].maxCoastH});
    return {comfort: of('comfort'), balanced: of('balanced'), save: of('save')};
}

/** The comfort range a device runs from its stored value. The Custom range is gone (2026-11-28,
 *  owner): a device that still has it stored runs Balanced, the range setup offers in its place.
 *  'off' and the three ranges pass through; anything else is the default. Pure. */
export function storedRange(stored: unknown): string {
    if (stored === 'custom') return 'balanced';
    return stored === 'off' || (RANGE_IDS as readonly unknown[]).includes(stored) ? stored as string : DEFAULT_PROFILE;
}

export const FEED_EVERY_MS = 30_000;
/** Input 1 must show the fed value within this many reads, this far apart. */
export const VERIFY_TRIES = 4;
export const VERIFY_GAP_MS = 750;
/** Failed feed cycles in a row before the feed stops (`lever_error`). */
export const MAX_FAILED_CYCLES = 3;
/** After a start, no outdoor temperature is not warned about for this long (first sensor reading,
 *  first forecast). */
export const OUTDOOR_GRACE_MS = 5 * 60_000;
/** After a start the house model loads in about a minute: until it does, the feed holds on the
 *  base offset alone (learning). Within this long of the start it tries to plan every cycle, not at the
 *  next slot, so a restart costs a minute of pre-heating, not up to 15 (2026-11-21). */
export const STARTUP_REPLAN_MS = 15 * 60_000;
/** Smallest shift the pump can be seen to still hold after a restart, K: below it, input 1 is the
 *  wired sensor again and the difference is only the sensors disagreeing. */
export const HELD_MIN_K = 1;
/** A start within this many slots of the last plan carries on from it (`resume`): past that the
 *  plan's start has gone stale and a fresh search is as good. */
export const RESUME_SLOTS = 8;
/** For this long after the thermostat moves to a value it has not had in the last two days
 *  (base-offset.ts `retarget` `changed`: a change that may be a new normal; not a recurring setback, not
 *  Away), slots, the plan weighs the distance from it as Comfortable does: it gets there first,
 *  then saves. */
export const TARGET_SETTLE_SLOTS = 96;
/** While the model learns, the feed waits once no slot has had an indoor reading for this long. */
export const INDOOR_WAIT_SLOTS = 12;

/** What a start resumes from: the plan in force, its first slot and biases, and the bias last fed. */
export interface FeedResume {
    slot: number;
    biases: number[];
    /** Separate catching up from price preheats when sharing a resumed plan with hot water. */
    catchUp?: number[];
    /** The bias last fed (base offset + shift): what the pump holds when the start comes before its write
     *  runs out (`adoptHeldBias`). */
    bias?: number;
    /** The bias in force when that slot began (`slotBias`): a start within the slot ramps from it. */
    began?: {slot: number; bias: number};
}

/** A stored `FeedResume`, or undefined when it isn't one. */
export function readResume(raw: unknown): FeedResume | undefined {
    const r = raw as FeedResume | null | undefined;
    if (!r || !Number.isFinite(r.slot) || !Array.isArray(r.biases) || !r.biases.every(Number.isFinite)) return undefined;
    const catchUp = Array.isArray(r.catchUp) && r.catchUp.length <= r.biases.length && r.catchUp.every(Number.isFinite);
    return {slot: r.slot, biases: r.biases, ...catchUp ? {catchUp: r.catchUp} : {}, ...Number.isFinite(r.bias) ? {bias: r.bias} : {},
        ...Number.isFinite(r.began?.slot) && Number.isFinite(r.began?.bias) ? {began: {slot: r.began!.slot, bias: r.began!.bias}} : {}};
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
    /** The learned COP once trusted (cop.ts): heat priced at the supply each slot runs at. */
    cop?: CopModel;
    /** The target in force is not the home's: the base offset fed for it (the plan's shift is on top
     *  of it), the home's own, and the home target (planner.ts `PumpCurve.home`). */
    base?: {fed: number; home: number; target: number};
    /** The target of each slot, where an expensive day is inside the horizon (`mean` is the one in force),
     *  and how much the base offset moves with it (planner.ts `PumpCurve.lift`). */
    targets?: number[];
    lift?: number[];
}

/** When Away ends by itself: the time, and the setpoint the house is back at then. */
export interface AwayReturn {
    at: number;
    setpoint: number;
}

/** How far live plans trust forecast sun, per profile, once the sun term has earned it (house.ts
 *  `sunReady`). Before that, 0. */
export const SUN_TRUST: Record<PresetId, number> = {comfort: 0.58, balanced: 0.74, save: 0.74};
export const AWAY_SUN_TRUST = 0.9;
export function sunTrust(profile: unknown): number {
    return SUN_TRUST[profile as PresetId] ?? SUN_TRUST[DEFAULT_PROFILE];
}

/** How the plan models the pump: along the learned curve once it and the emission exist, else
 *  the lever's straight line. */
export function livePump(input: ShiftInput): PumpCurve {
    const {base} = input;
    const lift = input.lift ? {lift: input.lift} : {};
    if (base && input.supply && input.heatPerSupplyK! > 0) {
        return {supply: input.supply, heatPerSupplyK: input.heatPerSupplyK, shiftOnly: true, ...(input.cop ? {cop: input.cop} : {}),
            home: {ti: base.target, offset: base.home - base.fed}, ...lift};
    }
    // No shift holds the target in force now, whatever the plan aims at later (Away's return).
    const held = {heldAt: input.mean, ...lift};
    return input.supply && input.heatPerSupplyK! > 0
        ? {supply: input.supply, heatPerSupplyK: input.heatPerSupplyK, shiftOnly: true, ...(input.cop ? {cop: input.cop} : {}), ...held}
        : {lever: input.lever, ...held};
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

/** The limits while warming for Away's return: the pre-heat may go as far past the profile's as
 *  the base offset will move at the return (base-offset.ts `retarget`, `lift` K of setpoint as bias),
 *  and as far as the heat curve has been learned: the harder it warms the later it can start, and on
 *  the S1155 the shorter warm-up took less electricity, its lower COP included (43 against 54 kWh). */
export function returnLimits(limits: Limits, lift: number, gains: BaseOffsetGains = {}, input?: ShiftInput): Limits {
    if (!(lift > 0) || !Number.isFinite(lift)) return limits;
    const curve = input?.base && input.supply && input.forecast.length ? Math.floor(input.forecast[0].te - input.supply.knots[0]) : 0;
    return {...limits, maxBias: Math.max(limits.maxBias + Math.round(lift * biasPerK(gains)), curve)};
}

/** The catch-up in a plan: what the planner shifts with every price the same (the horizon's mean,
 *  `margin` 0), so for comfort alone: a new thermostat the house has yet to reach,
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

/** The shift-only plan: the curve holds the house (no comfort bias). Forecast sun counts at
 *  `trust`, 0 until the sun term has proven itself on sunny days. */
export function planLive(input: ShiftInput, limits: Limits = LIVE_LIMITS, trust = 0): Plan {
    return planShift(input.house, input.targets ?? input.mean, {ti: input.ti, tm: input.tm, curve: input.curve, bias: input.bias},
        trusted(input.forecast, trust), limits, livePump(input), input.previous);
}

function trusted(forecast: ForecastSlot[], trust: number): ForecastSlot[] {
    return forecast.map((s) => ({te: s.te, sun: s.sun * trust, sunE: (s.sunE ?? 0) * trust,
        sunW: (s.sunW ?? 0) * trust, price: s.price, busy: s.busy, gains: s.gains}));
}

/** Clamps that hold the feed off what was asked: a slot with one does not teach the base offset. */
export const BASE_OFFSET_BLOCKED: ClampReason[] = ['range'];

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
 *  itself, the plan and base offset kept. */
export type StopReason = 'mode_off' | 'feed_failed' | 'no_model' | 'immersion_only' | 'spa_on' | 'room_control'
    | 'no_outdoor' | 'cooling' | 'no_pump';
/** What the device warning tells: a reason the feed is not feeding, or `no_indoor`, feeding the
 *  usual level without a reliable indoor reading, or `sensor_lost`, feeding from the forecast because
 *  the chosen outdoor sensor is gone. */
export type FeedWarning = StopReason | 'no_indoor' | 'sensor_lost';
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
 *  (pre-heating then only buys heat at COP 1). */
export function cycleBias(planned: number, addHeat: boolean | undefined): number {
    return addHeat && planned > 0 ? 0 : planned;
}

/** Everything the feed needs from the rest of the app, read when used. */
export interface FeedHooks {
    mode(): LiveMode;
    /** The owner's profile, read each slot. */
    limits(home?: boolean): Limits;
    /** How far forecast sun counts in the plan, read each slot: 0 until it has earned it. */
    sunTrust(home?: boolean): number;
    /** Comfort range Off: feed the real outdoor temperature, unshifted, and plan nothing. The
     *  pump stays on the sensor Autopilot uses rather than going back to its own BT1. */
    neutral(): boolean;
    /** The model and forecast for the slot about to start; undefined without them. */
    plan(slot: number): ShiftInput | undefined;
    /** Slot `slot`'s indoor and outdoor, for the base offset (base-offset.ts `readSlots`), and whether hot water ran in it:
     *  history's record of exactly that slot, for planned and unplanned runs alike (`ti` undefined:
     *  no reading in it). Undefined until history has recorded the slot. */
    indoor?: SlotRecord;
    /** The thermostat setpoint the house is steered to, or undefined to leave the base offset to the
     *  curve. */
    setpoint?(): number | undefined;
    /** Outside Away, the target of each of `n` slots from `slot`: the setpoint, or an expensive day's. */
    targets?(slot: number, n: number): number[] | undefined;
    /** The owner's normal thermostat while an expensive day's target is in force in its place. */
    normal?(): number | undefined;
    /** Away with an end time: when it ends and the setpoint it goes back to. */
    awayReturn?(): AwayReturn | undefined;
    /** Away is on: the base offset holds (`advanceBaseOffset`). */
    away?(): boolean;
    /** The return whose warm-up has started, kept across restarts (`warmingFor`). */
    loadWarming?(): number | undefined;
    saveWarming?(at: number | undefined): void;
    /** When the warm-up for a return is to start, kept across restarts (`warmUpStart`). */
    loadWarmUpStart?(): WarmUpStart | undefined;
    saveWarmUpStart?(start: WarmUpStart | undefined): void;
    /** The base offset's state, kept across restarts (base-offset.ts `readBaseOffset`). */
    loadBaseOffset?(): BaseOffsetState | undefined;
    saveBaseOffset?(state: BaseOffsetState): void;
    /** The base offset the heat curve in force needs, K, from the history at the offsets measured
     *  (curve-advice.ts `startRecommendation`): the estimate for a base offset nothing has learned yet.
     *  Preferred to the model's own (`startBaseOffset`), whose supply curve is fitted on history at
     *  whatever offsets were in force and so does not know the one now. */
    estimateBaseOffset?(): number | undefined;
    /** The plan in force, kept across restarts so a start carries on from it (`FeedResume`). */
    loadResume?(): FeedResume | undefined;
    saveResume?(resume: FeedResume): void;
    pump(): Promise<PumpFacts>;
    /** The outdoor sensor's live reading (already checked for freshness) and the corrected
     *  forecast for now; the feed never uses input 1, which shows its own value. `sensorLost`: one
     *  is chosen and has given nothing usable for a while. */
    outdoor(): {sensor?: number; sensorLost?: boolean; forecast?: number; localHour: number; bias: ForecastBias};
    /** Write 5217 (°C). */
    write(celsius: number, stopping?: boolean): Promise<void>;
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
    /** A plan that differs from the one before it (plan-change.ts). */
    planChanged?(change: PlanChange): void;
    /** A line for the plan log (plan-log.ts). `hourly`: the state, at most once an hour. */
    note?(text: string, hourly?: true): void;
    /** A plan was made; `dropped` when the one the search found was not used. */
    planMade?(dropped?: DroppedPlan['why']): void;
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
    /** First planned slot, including the split that separates price from catch-up. */
    phase?: 'preheating' | 'holding' | 'easing_off';
    expected?: number;
    /** The price's part of the shift that slot (heating-status.ts `priceShift`), and whether it warmed
     *  for Away's return. The rest of the shift is catch-up. */
    shift?: number;
    back?: boolean;
    slot: number;
    bias: number;
    /** The base offset inside `bias`, and the setpoint it holds. Stored as `level` (the live log). */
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
/** The slot a warm-up starts, for the return at `at` (ms). */
export interface WarmUpStart {
    at: number;
    slot: number;
}

export interface FeedSnapshot {
    mode: LiveMode;
    bias: number;
    target: number;
    /** The part of the bias that holds the setpoint (the base offset), and that setpoint. */
    baseOffset?: number;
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
    /** The target of each slot, where an expensive day is inside the plan, and whether it is one now. */
    targets?: number[];
    expensive?: boolean;
    /** Comfort range Off: fed unshifted. */
    neutral?: boolean;
    /** The plan counts forecast sun (the sun term has earned it). */
    sunTrusted?: boolean;
    /** Away ends at this time inside the plan, and the plan warms the house for it. */
    back?: number;
    /** That warm-up's slots, `from` up to `to`, also while it is still to come. */
    warmUp?: {from: number; to: number};
    /** K of bias in each slot's planned shift that is catch-up (`catchUpPlan`); the rest is the
     *  price's. */
    catchUp?: number[];
    /** No plan yet (the model learning): it feeds the base offset alone, to hold the setpoint. */
    learning?: boolean;
    /** Just started and waiting for the first outdoor temperature: starting, not paused. */
    startingUp?: boolean;
    /** No model inputs and no plan in force: it holds the usual level (`feedBaseOffset`). */
    baseOffsetOnly?: boolean;
    /** ...because indoor is what is missing (no reading in the latest slots recorded): said from
     *  the first fallback slot, and the owner is warned. */
    noIndoor?: boolean;
    /** This run has planned, or started more than `STARTUP_REPLAN_MS` ago: the base offset alone is no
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
    private sensorLost = false;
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
    /** No model inputs and no plan in force: the usual level, and whether indoor is missing too. */
    private baseOffsetOnly = false;
    private noIndoor = false;
    /** When the heat pump stopped taking writes (`no_pump`). */
    private pumpLostAt?: number;
    /** Whether the pump holds a value we wrote, so going idle or stopping hands it back. */
    private holding = false;
    private limits: Limits = LIVE_LIMITS;
    private plan?: {slot: number; biases: number[]; forecast: ForecastSlot[]; reason?: string; indoor?: number[]; back?: number; warmUp?: {from: number; to: number}; catchUp?: number[]; targets?: number[]};
    /** The last plan and what it was made on, for the log of what changed (`notePlan`). */
    private lastFacts?: HeatingPlanFacts;
    private neutral = false;
    /** The base offset in force (base-offset.ts `b`, to 0.1 K), the setpoint it holds, and its stored state. */
    private baseOffset = 0;
    private setpoint?: number;
    private baseOffsetState?: BaseOffsetState;
    /** An unlearned base offset waiting for the heat curve's estimate (`ensureBaseOffset`): held, never learned on. */
    private estimatePending = false;
    /** The base offset's gains, from the plan's model (defaults while it learns). */
    private gains: BaseOffsetGains = {};
    /** The hour slot last logged (`logHour`). */
    private loggedSlot?: number;
    /** The plan stored at the start (`resume`): fed on while the model inputs are still loading. */
    private resumed?: FeedResume;
    /** The bias the stored resume holds (`saveResume`). */
    private savedBias?: number;
    /** This slot feeds the plan in force without the model's inputs (`feedPlanInForce`). */
    private planOnly = false;
    /** Feeding the base offset alone while the model learns (`replan`). */
    private learning = false;
    /** The return (Away's end, ms) whose warm-up has started: it holds until that return, and
     *  across a restart, where the warmer house would otherwise get a shorter lead and coast. */
    private warmingFor?: number;
    private warmingLoaded = false;
    /** The start decided for the return `at`: held unless another is clearly cheaper (return-warmup.ts
     *  `KEEP_SHARE`), so the time the owner sees does not move with every plan. */
    private warmUpStart?: WarmUpStart;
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
            this.warmUpStart ??= this.hooks.loadWarmUpStart?.();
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
        const active = this.plan ?? (this.planOnly && !this.neutral && !this.stopped && !this.stopState ? this.resumed : undefined);
        return {mode: this.stopped ? 'off' : this.hooks.mode(), bias: this.bias, target: this.target, fed: this.lastFed?.fed,
            real: this.real?.value, stopped: this.shownStop, slot: active?.slot, biases: active?.biases,
            forecast: this.plan?.forecast, planReason: this.plan?.reason, indoor: this.plan?.indoor, neutral: this.neutral || undefined,
            sunTrusted: this.hooks.sunTrust() > 0 || undefined, baseOffset: this.baseOffset || undefined, setpoint: this.setpoint,
            back: this.plan?.back, warmUp: this.plan?.warmUp, catchUp: active?.catchUp, targets: this.plan?.targets,
            expensive: this.hooks.normal?.() !== undefined || undefined, learning: this.learning || undefined, startingUp: this.startingUp || undefined,
            baseOffsetOnly: this.baseOffsetOnly || undefined, noIndoor: this.noIndoor || undefined,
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
        this.baseOffsetOnly = false;
        this.noIndoor = false;
        if (this.timer) this.hooks.clearTimeout(this.timer);
        this.timer = undefined;
        if (this.work) await this.work.catch(() => undefined);
        if (handBack) {
            // From here the pump is on its own sensor: this slot does not teach the base offset.
            this.noteSlot(slotOf(this.hooks.now()), false);
            await this.handBack();
            // Its warnings are about a feed that no longer runs; `feed_failed` says why it does not.
            if (reason !== 'feed_failed') this.warn(undefined);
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
        await Promise.race([this.hooks.write(this.real.value, this.stopped), this.hooks.sleep(5000)])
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
        this.sensorLost = o.sensorLost === true;
        this.real = realOutdoor({feeding: true, sensor: o.sensor, forecast: o.forecast, localHour: o.localHour, bias: o.bias});
        if (this.real.value === undefined) return this.idle('no_outdoor');

        // The base offset holds the setpoint and is never a pre-heat to drop: the immersion rule is the shift's.
        const baseOffset = this.neutral ? 0 : this.baseOffset;
        const want = cycleBias(this.target, this.facts.addHeat) + baseOffset;
        const out = fedValue({real: this.real.value, bias: want, comfortBias: baseOffset, previousBias: this.slotBias, maxBias: this.limits.maxBias,
            maxCoastBias: this.limits.maxCoastBias});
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
        this.hooks.saveResume({slot: plan?.slot ?? slotOf(this.hooks.now()), biases: plan?.biases ?? [], ...plan?.catchUp ? {catchUp: plan.catchUp} : {},
            ...this.savedBias !== undefined ? {bias: this.savedBias} : {},
            ...this.savedBias !== undefined && this.slotBiasAt !== undefined ? {began: {slot: this.slotBiasAt, bias: this.slotBias}} : {}});
    }

    /** One debug line an hour with what the feed is made of, so a drift can be read from the log
     *  alone: the base offset and its miss, the price shift, the total bias (positive warms), the
     *  outdoor it starts from and what it fed. At local midnight, yesterday's line first. */
    private logHour(slot: number) {
        if (slot % 4 !== 0 || this.loggedSlot === slot) return;
        this.loggedSlot = slot;
        if (this.hooks.outdoor().localHour === 0) this.logDay(slot);
        const k = (v: number | undefined, d = 1) => v === undefined || !Number.isFinite(v) ? '-' : v.toFixed(d);
        const baseOffset = this.neutral ? 0 : this.baseOffset;
        const state = this.neutral ? 'neutral' : this.learning ? 'learning' : this.plan?.reason ?? 'shifting';
        const gap = gapOf(this.baseOffsetState);
        const extra = this.hooks.debug?.();
        // Fed = outdoor − bias, so a positive bias warms (the Insights shift is fed − outdoor, its negative).
        this.hooks.log(`Autopilot heating hour: ${state}; setpoint ${k(this.setpoint)}; `
            + `bias ${k(this.bias)} K = fed base offset ${k(baseOffset)} + shift ${k(this.bias - baseOffset)}; `
            + `base offset ${k(this.baseOffsetState?.b, 2)} at home ${k(this.baseOffsetState?.homeTarget)}, gap ${k(gap?.raw, 2)} K (${gap ? `${gap.n} usable slots` : `needs ${MIN_USABLE} usable slots`}), `
            + `w ${k(this.limits.weight)}; `
            + `fed ${k(this.lastFed?.fed)} = outdoor ${k(this.real?.value)} (${this.real?.source ?? '-'}) − bias${extra ? `; ${extra}` : ''}`
            + `${this.planLine(slot)}.`);
        const now = this.plan?.forecast[slot - this.plan.slot];
        this.hooks.note?.(`${state}: indoor ${k(this.lastFacts?.ti)}, target ${k(this.setpoint)}, shift ${k(this.bias - baseOffset)}, `
            + `base offset ${k(baseOffset)}, outdoor ${k(this.real?.value)}, price ${k(now?.price, 2)}${now?.busy ? ', hot water has the heat pump' : ''}`, true);
    }

    /** The daily line, for the day of slots before `slot` the base offset's ring has read: the day's mean
     *  distance from the setpoint, its indoor spread and what heating cost. */
    private logDay(slot: number) {
        const day = (this.baseOffsetState?.ring ?? []).filter((d): d is typeof d & {ti: number} => d.slot < slot && d.slot >= slot - 96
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
        this.warn(this.noIndoor ? 'no_indoor' : this.sensorLost ? 'sensor_lost' : undefined);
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

    /** The heat pump took no write: a wait, retried every cycle, the plan and base offset kept. It goes
     *  back to its own sensor about 5 min after the last write, so the slots are not ours meanwhile
     *  and the bias in force is 0: the first write after it ramps up from there, never a step back
     *  to the bias it left (14 K in one write in the resilience re-review). Told after
     *  `PUMP_GRACE_MS`, so a minute's blip is not. */
    private waitForPump(slot: number) {
        this.noteSlot(slot, false);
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
            this.hooks.note?.('waiting: no_pump');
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
        // No inputs and no plan in force, once the base offset has stepped on the model: the usual level
        // until they come back (an indoor sensor offline, a forecast gone stale, a restart's model
        // loading late). Only a house never modelled learns.
        const alone = !input && !held && (this.baseOffsetState ?? this.hooks.loadBaseOffset?.())?.model !== undefined;
        this.planOnly = held !== undefined || alone;
        this.baseOffsetOnly = alone;
        // Holding the usual level for want of indoor says so from its first slot: the plan in force has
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
        if (this.adoptHeld) await this.adoptHeldBias(slot);
        this.rampFrom(slot);
        const setpoint = this.readSetpoint();
        // The base offset first: the slots history has recorded read, a target change, b's step (on the
        // model last known when this slot has none: never on the learning defaults).
        if (setpoint !== undefined) this.advanceBaseOffset(slot, setpoint, input, false);
        if (this.baseOffsetState?.stuck !== undefined) {
            this.noIndoor = true;
            this.baseOffsetOnly = true;
            return this.feedBaseOffset(slot);
        }
        if (!input) return held ? this.feedPlanInForce(slot, held) : this.feedBaseOffset(slot);
        // The planner aims at the thermostat in force: its band is setpoint ± range and its expected
        // path heads there. It plans the shift on the base offset fed, which is b moved to the setpoint in
        // force (a setback, Away: base-offset.ts `fedBaseOffset`) and holds the setpoint at no shift: the
        // curve's view and the bias in force are the shift's alone, since `heldAt` carries the base offset.
        // That bias is the one the slot began with, as in `fedValue`: from the one fed, each replan within
        // the slot planned another step.
        const home = this.baseOffsetState?.homeTarget;
        const moved = setpoint !== undefined && home !== undefined && setpoint !== home;
        const away = this.hooks.away?.() === true;
        const aimed: ShiftInput = {...input, ...setpoint !== undefined && !away ? this.pathFrom(slot, input.forecast.length, setpoint) : {},
            mean: setpoint ?? input.mean, curve: input.curve + this.baseOffset, bias: this.slotBias - this.baseOffset,
            // Off the home target the curve is read where it is really fed, the base offset included.
            ...moved && input.supply ? {supply: {...input.supply, knots: input.supply.knots.map((k) => k + this.baseOffset)},
                base: {fed: this.baseOffset, home: this.baseOffsetState!.b, target: home}} : {}};
        // After the owner's target change the plan gets there first, then saves (`TARGET_SETTLE_SLOTS`).
        const changed = this.baseOffsetState?.changed;
        if (changed !== undefined && slot - changed < TARGET_SETTLE_SLOTS)
            this.limits = {...this.limits, weight: Math.max(this.limits.weight, PROFILE_WEIGHT.comfort)};
        const call = {slot, input: {...aimed, previous: this.warmFrom(slot)}, limits: this.limits, trust: this.hooks.sunTrust()};
        const own = planLive(call.input, call.limits, call.trust);
        // Away with an end time: that plan until the warm-up has to start (return-warmup.ts). Its
        // pre-heat counts from the base offset the home setpoint needs (`returnLimits`): within the
        // profile's own it could not even hold a home 5 K warmer (2.7 K short in the closed-loop test).
        const back = setpoint === undefined ? undefined : this.hooks.awayReturn?.();
        const lifted = back && returnLimits(this.limits, back.setpoint - setpoint!, this.gains, aimed);
        const under = this.warming();
        const planned = !back ? undefined : under === back.at ? 0
            : this.warmUpStart?.at === back.at ? Math.max(0, this.warmUpStart.slot - slot) : undefined;
        const warmUp = back && returnWarmUp(aimed.house, aimed.mean, back.setpoint, {ti: aimed.ti, tm: aimed.tm, curve: aimed.curve, bias: aimed.bias},
            trusted(aimed.forecast, call.trust), Math.ceil(back.at / SLOT_MS) - slot, own.biases, lifted!, livePump(aimed), planned);
        // From the return on the home's plan, from where the warm-up leaves the house. Its shift counts
        // from the base offset fed then.
        const left = warmUp ? warmUp.biases.length : 0;
        let after: {input: ShiftInput; limits: Limits; trust: number; plan: Plan} | undefined;
        if (warmUp && left < input.forecast.length) {
            const drop = this.baseOffset - fedBaseOffset(this.baseOffsetState!, back!.setpoint, this.gains);
            const then: ShiftInput = {...input, ...this.pathFrom(slot + left, input.forecast.length - left, back!.setpoint), mean: back!.setpoint, forecast: input.forecast.slice(left), previous: undefined,
                ti: warmUp.plan.ti[left - 1], tm: warmUp.plan.tm[left - 1], curve: warmUp.plan.curveEnd + drop, bias: warmUp.biases[left - 1] + drop};
            const limits = liveLimits(this.hooks.limits(true), then), trust = this.hooks.sunTrust(true);
            after = {input: then, limits, trust, plan: planLive(then, limits, trust)};
        }
        const plan = warmUp ? withWarmUp(own, warmUp, aimed.forecast.length, after?.plan) : own;
        if (warmUp?.start === 0) this.limits = lifted!;
        const warming = warmUp?.start === 0 ? back!.at : undefined;
        if (warming !== this.warmingFor) this.hooks.saveWarming?.(warming);
        this.warmingFor = warming;
        const start = warmUp && {at: back!.at, slot: warmUp.start === 0 && this.warmUpStart?.at === back!.at ? Math.min(slot, this.warmUpStart.slot) : slot + warmUp.start};
        if (start?.at !== this.warmUpStart?.at || start?.slot !== this.warmUpStart?.slot) this.hooks.saveWarmUpStart?.(start);
        this.warmUpStart = start;
        // What of it is catch-up, for the status and hot water; none in the warm-up for Away's return.
        // Only labels: a failure leaves the plan as it is, labelled by its price alone.
        let catchUp: number[] | undefined;
        if (plan.reason !== 'no_room') {
            try {
                const now = warming !== undefined ? [] : catchUpPlan({...aimed, previous: this.plan?.catchUp && slot >= this.plan.slot
                    ? this.plan.catchUp.slice(slot - this.plan.slot) : undefined}, this.limits, this.hooks.sunTrust());
                catchUp = !warmUp ? now : [...Array.from({length: left}, (_, k) => (k < warmUp.start ? now[k] ?? 0 : 0)),
                    ...after ? catchUpPlan(after.input, after.limits, after.trust) : []];
            } catch (e) {
                this.hooks.log(`Autopilot heating: the catch-up split failed, statuses name the price only (${(e as Error)?.message ?? e}).`);
            }
        }
        const reason = plan.reason;
        this.planned = true;
        this.target = plan.biases[0];
        // The next search starts from Away's own plan: the warm-up in it is not the search's to undo.
        this.warm = {slot, biases: own.biases};
        this.resumed = undefined;
        this.plan = {slot, biases: plan.biases, forecast: input.forecast, reason, indoor: plan.plan.ti,
            back: warming, warmUp: warmUp && {from: slot + warmUp.start, to: Math.ceil(back!.at / SLOT_MS)}, catchUp, targets: aimed.targets};
        this.saveResume();
        this.hooks.record({slot, bias: this.bias, level: this.baseOffset, setpoint: this.setpoint, fed: this.lastFed?.fed, real: this.real?.value,
            source: this.real?.source, clamped: this.lastFed?.clamped ?? [], planned: plan.biases.slice(0, 8), reason});
        this.notePlan(slot, aimed, plan);
        this.hooks.planned?.(slot, input.forecast, plan.plan.heat, pricesByCop(livePump(input)) ? plan.plan.cop : undefined);
        this.hooks.changed();
        return undefined;
    }

    /** Log what changed since the last plan. A failure here never touches the plan. */
    private notePlan(slot: number, input: ShiftInput, plan: Plan) {
        this.hooks.planMade?.(plan.dropped?.why);
        if (!this.hooks.planChanged) return;
        try {
            const {house, forecast} = input;
            const now: HeatingPlanFacts = {slot, biases: plan.biases, reason: plan.reason, dropped: plan.dropped, cost: plan.fairCost,
                flat: plan.baselineFairCost, expected: plan.plan.ti, ti: input.ti, target: input.mean, held: input.bias, baseOffset: this.baseOffset,
                tau: envelopeTau(house), heatLoss: house.heatLoss * 1000,
                prices: forecast.map((s) => s.price), te: forecast.map((s) => s.te), busy: forecast.map((s) => s.busy === true)};
            const change = heatingChange(this.lastFacts, now);
            this.lastFacts = now;
            if (change) this.hooks.planChanged(change);
        } catch (e) {
            this.hooks.log(`Autopilot heating: the plan's change was not logged (${(e as Error)?.message ?? e}).`);
        }
    }

    /** The targets from `slot` on and what they do to the base offset fed, where an expensive day's differs
     *  from `target`, the one at `slot`. */
    private pathFrom(slot: number, n: number, target: number): Pick<ShiftInput, 'targets' | 'lift'> {
        const targets = this.hooks.targets?.(slot, n);
        const state = this.baseOffsetState;
        if (!targets || targets.length < n || !state || targets.every((t) => t === target)) return {};
        const now = fedBaseOffset(state, target, this.gains);
        return {targets, lift: targets.map((t) => fedBaseOffset(state, t, this.gains) - now)};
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
        this.hooks.record({slot, bias: this.bias, level: this.baseOffset, setpoint: this.setpoint, fed: this.lastFed?.fed, real: this.real?.value,
            source: this.real?.source, clamped: this.lastFed?.clamped ?? [], planned: biases.slice(0, 8), reason: this.plan?.reason});
        this.hooks.changed();
        return undefined;
    }

    /** No price plan. While indoor is unavailable, cover only observed hot water losses
     *  within the usual daily feed. The missing-sensor warning remains on. */
    private feedBaseOffset(slot: number): undefined {
        this.target = this.noIndoor && this.setpoint !== undefined && this.baseOffsetState ? fallbackShift(this.baseOffsetState, slot, this.gains) : 0;
        this.warm = undefined;
        this.plan = undefined;
        this.resumed = undefined;
        this.hooks.record({slot, bias: this.bias, level: this.baseOffset, setpoint: this.setpoint, fed: this.lastFed?.fed, real: this.real?.value,
            source: this.real?.source, clamped: this.lastFed?.clamped ?? [], planned: [this.target], reason: this.noIndoor ? 'no_indoor' : 'level'}); // "level": the base offset alone, as stored
        this.hooks.changed();
        return undefined;
    }

    /** Right after a start: a write lasts about 5 min on the pump, so after a quick restart it
     *  still holds the shift from before. Planning from 0 instead dropped it and ramped back at
     *  2 K a slot (2026-11-26: +10 K before a restart, 0 after). Input 1 shows the value held; once
     *  the write has run out it shows the wired sensor, and the small difference left is ignored.
     *  Needs the outdoor temperature, so it waits for it while starting up. */
    private async adoptHeldBias(slot: number) {
        if (this.hooks.now() - (this.startedAt ?? -Infinity) > OUTDOOR_GRACE_MS) { this.adoptHeld = false; return; }
        const o = this.hooks.outdoor();
        const real = realOutdoor({feeding: true, sensor: o.sensor, forecast: o.forecast,
            localHour: o.localHour, bias: o.bias}).value;
        if (real === undefined) return;
        const seen = await this.hooks.readBack().catch(() => undefined);
        this.adoptHeld = false;
        if (seen === undefined) return;
        // The pump holds base offset plus shift; the limits are the shift's. The bias last fed, when the
        // pump shows it (less the outdoor's drift since): the same feed as before, to the 0.1 K.
        const stored = this.baseOffsetState ?? this.hooks.loadBaseOffset?.();
        const baseOffset = stored ? fedBaseOffset(stored, this.hooks.setpoint?.(), stored.model ? baseOffsetGains(stored.model.house, stored.model.lever) : {}) : 0;
        const saved = this.resumed ?? this.hooks.loadResume?.();
        const last = saved?.bias;
        const same = last !== undefined && Math.abs(real - seen - last) < HELD_MIN_K;
        const held = same ? last
            : baseOffset + Math.max(-this.limits.maxCoastBias, Math.min(this.limits.maxBias, real - seen - baseOffset));
        // The slot this start falls in has had its step already: ramp from where it began, not from the
        // step's end (a restart moved the shift 2 K further within the slot, 2027-01-01).
        const began = same && saved?.began?.slot === slot ? saved.began.bias : undefined;
        if (began === undefined && Math.abs(held) < HELD_MIN_K) return;
        this.bias = held;
        if (began !== undefined) {
            this.slotBias = began;
            this.slotBiasAt = slot;
        } else this.adoptedNow = true;
        this.hooks.log(`Autopilot heating: the pump still holds a ${held.toFixed(1)} K shift from before the start; planning on from it.`);
    }

    /** The heat curve offset moved (curve-advice.ts `trimShiftFor`): the curve now gives part of
     *  what the base offset gave, so the base offset moves by `deltaK` at once (base-offset.ts
     *  `shiftBaseOffset`). Saved, and used from the next slot. */
    shiftBaseOffset(deltaK: number) {
        if (!Number.isFinite(deltaK) || deltaK === 0) return;
        const state = this.baseOffsetState ?? this.hooks.loadBaseOffset?.() ?? {b: 0, ring: []};
        this.baseOffsetState = shiftBaseOffset(state, deltaK);
        this.baseOffset = fedBaseOffset(this.baseOffsetState, this.setpoint, this.gains);
        this.hooks.saveBaseOffset?.(this.baseOffsetState);
        this.hooks.log(`Autopilot heating: the heat curve offset moved, the base offset by ${deltaK.toFixed(2)} K.`);
    }

    /** The base offset set outright, K (Heating setup's start curve, device.ts `applyStartCurve`).
     *  Saved, and used from the next slot. */
    setBaseOffset(b: number) {
        if (!Number.isFinite(b)) return;
        const state = this.baseOffsetState ?? this.hooks.loadBaseOffset?.() ?? {b: 0, ring: []};
        this.baseOffsetState = shiftBaseOffset(state, b - state.b);
        this.baseOffset = fedBaseOffset(this.baseOffsetState, this.setpoint, this.gains);
        this.hooks.saveBaseOffset?.(this.baseOffsetState);
        this.hooks.log(`Autopilot heating: the base offset set to ${this.baseOffsetState.b.toFixed(2)} K.`);
    }

    /** The base offset's b, K of fed outdoor (positive warms): the bias for the home target, what the
     *  curve check samples. */
    get learnedBaseOffset(): number {
        return (this.baseOffsetState ?? this.hooks.loadBaseOffset?.())?.b ?? 0;
    }

    /** The base offset's gap now, K indoor (base-offset.ts `gapOf`), what the curve check reads to tell a base offset
     *  still catching up; undefined without one, or with a setback in the last day: b then carries the
     *  morning's recovery too, which is no fault of the heat curve's. */
    get baseOffsetGap(): number | undefined {
        const s = this.baseOffsetState;
        return s?.ring.some((d) => d.target !== s.homeTarget && !lowAt(s, d.slot)) ? undefined : gapOf(s)?.raw;
    }

    /** The owner's normal thermostat (base-offset.ts `homeTarget`), once one has been seen. */
    get homeTarget(): number | undefined {
        return (this.baseOffsetState ?? this.hooks.loadBaseOffset?.())?.homeTarget;
    }

    /** No plan yet: the model is learning. Room-sensor control is off from the day Autopilot is
     *  chosen, so the base offset holds the setpoint from then, with a proportional shift on top
     *  (base-offset.ts `learningShift`) and no price shift: otherwise the owner's curve, never set while
     *  that control held the house, would hold it alone for the days of learning. The pump's guards
     *  hold as with a plan. Waits without a setpoint, or with no indoor reading for 3 h. */
    private async learn(slot: number): Promise<StopReason | undefined> {
        this.learning = false;
        const wait = stopReason(this.facts, true);
        if (wait) return wait;
        const setpoint = this.readSetpoint();
        if (setpoint === undefined || !this.indoorLately(slot)) { this.baseOffset = 0; return 'no_model'; }
        this.rampFrom(slot);
        this.advanceBaseOffset(slot, setpoint, undefined, true);
        this.learning = true;
        this.noIndoor = this.baseOffsetState?.stuck !== undefined;
        this.target = this.noIndoor ? 0 : learningShift(this.baseOffsetState, this.limits);
        this.warm = undefined;
        this.plan = undefined;
        this.resumed = undefined;
        this.hooks.record({slot, bias: this.bias, level: this.baseOffset, setpoint: this.setpoint, fed: this.lastFed?.fed, real: this.real?.value,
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
        if (this.setpoint === undefined) this.baseOffset = 0;
        return this.setpoint;
    }

    /** The base offset in force before anything is planned on it: the stored one, or a first one, the
     *  house model's estimate at the coming day's mean outdoor temperature, else 0 (base-offset.ts
     *  `startBaseOffset`). */
    private ensureBaseOffset(input: ShiftInput | undefined, setpoint: number): BaseOffsetState {
        if (this.baseOffsetState && !this.estimatePending) return this.baseOffsetState;
        const stored = this.baseOffsetState ?? this.hooks.loadBaseOffset?.();
        // A base offset nothing has learned yet (no usable slot in its ring) is only an estimate: made
        // again at the curve in force, not carried over from a curve since moved. The heat curve's
        // estimate (`estimateBaseOffset`) needs the house fit, which a start may not have yet: until it
        // does, the stored base offset is held and nothing learns on it (`estimatePending`), so the first
        // slots do not make a wrong base offset look learned.
        this.estimatePending = false;
        if (stored?.stuck !== undefined || stored?.ring.some((s) => s.usable)) this.baseOffsetState = stored;
        else if (this.hooks.estimateBaseOffset) {
            const estimate = this.hooks.estimateBaseOffset();
            if (estimate !== undefined && Number.isFinite(estimate)) {
                this.baseOffsetState = {...stored ?? {ring: []}, b: baseOffsetOf(estimate)};
            }
            else {
                this.estimatePending = true;
                this.baseOffsetState = stored ?? {ring: [], b: 0};
            }
        } else {
            const day = input?.forecast.slice(0, 96).map((f) => f.te);
            const te = day?.length ? day.reduce((a, b) => a + b, 0) / day.length : undefined;
            this.baseOffsetState = stored && !input?.house
                ? stored : {...stored ?? {ring: []}, b: startBaseOffset(input?.house, input?.supply, input?.heatPerSupplyK, setpoint, te)};
        }
        return this.baseOffsetState;
    }

    /** The base offset for the slot about to be planned (base-offset.ts): the ring's slots read from history, the
     *  target in force noted (a new home target moving b at once), b's step on the day's
     *  gap, and the base offset fed at the target in force. The gains come from the model's inputs, else
     *  from the model stored with the base offset (a slot without them, a restart before the model loads);
     *  without either b steps only while learning (`learning`, the defaults). Live learns; Simulated
     *  and Away hold it. Saved every slot: a restart resumes it. */
    private advanceBaseOffset(slot: number, setpoint: number, input: ShiftInput | undefined, learning: boolean) {
        const normal = this.hooks.normal?.();
        let state = this.ensureBaseOffset(input, normal ?? setpoint);
        if (input) state = {...state, model: {house: input.house, lever: input.lever}};
        this.gains = state.model ? baseOffsetGains(state.model.house, state.model.lever) : {};
        const step = learning || state.model !== undefined;
        state = readSlots(state, slot, (s) => this.hooks.indoor?.(s));
        state = retarget(state, setpoint, slot, this.gains, this.hooks.away?.() === true, normal);
        // Away holds b: it is the bias for the home target, and the base offset fed follows Away's own
        // temperature (`fedBaseOffset`).
        const live = this.hooks.mode() === 'live';
        if (live && (state.slot === undefined || state.slot < slot)) {
            state = checkIndoor(state, slot);
            if (!state.away && input && state.stuck === undefined) state = rememberHeat(state, slot);
        }
        if (step) state = stepBaseOffset(state, slot, live && !state.away, this.gains);
        this.baseOffsetState = state;
        this.baseOffset = fedBaseOffset(state, setpoint, this.gains);
        this.hooks.saveBaseOffset?.(state);
    }

    /** The slot's first feed puts it in the base offset's ring: the target in force, and whether it may
     *  learn (live, not clamped by the pump's own thresholds: where those held the feed the base
     *  offset could not act, so it does not learn there; not warming for Away's return, a plan aimed at
     *  another target than the one in force). */
    private noteFed(slot: number, out: ActuatorOutput) {
        this.noteSlot(slot, this.hooks.mode() === 'live' && !this.neutral && !this.estimatePending && this.warmingFor === undefined
            && !out.clamped.some((c) => BASE_OFFSET_BLOCKED.includes(c)));
    }

    private noteSlot(slot: number, usable: boolean) {
        const state = this.baseOffsetState ?? this.hooks.loadBaseOffset?.();
        const target = this.setpoint ?? state?.target;
        if (!state || target === undefined) return;
        const shift = this.bias - this.baseOffset;
        const limit = shift >= this.limits.maxBias - 0.05 ? 1 : shift <= -this.limits.maxCoastBias + 0.05 ? -1 : undefined;
        const next = noteSlot(state, {slot, target, usable, level: state.b,
            ...usable && this.learning && limit ? {limit} : {},
            ...usable && this.plan?.slot === slot ? {bias: this.bias, expected: this.plan.indoor?.[0]} : {}});
        if (next === state) return;
        this.baseOffsetState = next;
        this.hooks.saveBaseOffset?.(next);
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
        this.noteSlot(slotOf(this.hooks.now()), false);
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
        this.baseOffsetOnly = false;
        this.noIndoor = false;
        this.bias = 0;
        this.target = 0;
        this.plan = undefined;
        this.hooks.record({slot: slotOf(this.hooks.now()), bias: 0, clamped: [], planned: [], stopped: reason});
        // Right after a start the outdoor sensor's first reading and the forecast are still on their
        // way: no outdoor temperature then is waiting, not a problem to tell the owner about.
        if (reason !== 'no_outdoor' || graceOver) this.warn(reason);
        if (first || this.holding) {
            this.hooks.log(`Autopilot heating: waiting (${reason}).`);
            this.hooks.note?.(`waiting: ${reason}`);
        }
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
