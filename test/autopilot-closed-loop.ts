/** A closed loop for the heating feed: the real `HeatingFeed` (base offset, planner, actuator) steering a
 *  simulated house whose heat curve is short of the thermostat, slot by slot. The house is the
 *  planner's own 2R2C model and lever-shaped pump, so what is tested is the loop (the base offset's
 *  learning, hot water, target changes, restarts), not the model's fit.
 *
 *  The hooks behave as the collector's do (collector.ts `indoorAt`, `liveInputs`): a slot's reading
 *  is recorded by the first poll of the next slot, after the feed's first cycle there, so the feed
 *  runs two cycles a slot, 30 s apart, with the reading landing between them; the model's inputs
 *  take indoor from the last slot recorded and are missing when that slot had no reading or the
 *  forecast is stale; after a start the model takes a cycle or more to load. */
import {AWAY_LIMITS, FeedHooks, FeedResume, FeedWarning, HeatingFeed, PROFILE_LIMITS, PumpFacts, ShiftInput, AwayReturn} from '../lib/autopilot/live';
import {CURVE_TAU_H, curveInput} from '../lib/autopilot/actuator';
import {HouseParams, stepHouse} from '../lib/autopilot/model';
import {DESIGN_OUTDOOR, ForecastSlot} from '../lib/autopilot/planner';
import {newForecastBias} from '../lib/autopilot/outdoor';
import {SLOT_MS} from '../lib/autopilot/prices';
import {BaseOffsetState} from '../lib/autopilot/base-offset';
import {SupplyCurve, supplyAt} from '../lib/autopilot/curve';
import {PresetId} from '../lib/autopilot/presets';
import {SIM_START_SLOT} from './autopilot-house-sim';

/** The lever as a share of the heat loss: the S1155's (~0.45 H). */
export const LEVER_SHARE = 0.45;
/** The real curve's shortfall, K of bias: at no shift it holds the target less this × lever / H. */
export const SHORT_BIAS = 3;
/** The live horizon (shadow.ts `HORIZON`). */
const HORIZON = 96;

/** A day's prices: cheap nights, a morning and a dearer evening peak. */
export function price(slot: number): number {
    const h = Math.floor(((slot - SIM_START_SLOT) % 96) / 4);
    return h < 5 ? 0.7 : h >= 7 && h < 9 ? 1.8 : h >= 17 && h < 20 ? 2.2 : 1;
}
/** Outdoor: 0 °C, 3 K warmer mid-afternoon. */
export function outdoor(slot: number): number {
    const h = ((slot - SIM_START_SLOT) % 96) / 4;
    return 3 * Math.sin(2 * Math.PI * (h - 9) / 24);
}
/** Hot water at 05:00 for half an hour, every day. */
export function hotWater(slot: number): boolean {
    const k = (slot - SIM_START_SLOT) % 96;
    return k === 20 || k === 21;
}

export interface LoopOptions {
    house: HouseParams;
    profile: PresetId;
    target: number;
    /** The base offset the feed starts from (none stored: the model's estimate, 0 here). */
    baseOffset?: BaseOffsetState;
    /** The house's start: at what the real curve holds (default) or this indoor. */
    start?: {ti: number; tm: number; curve: number};
    /** Indoor as the sensor reports it (default: as it is). */
    sensor?: (ti: number, slot: number) => number;
    /** Slots whose indoor reading is missing (history records the slot without one). */
    noReading?: (slot: number) => boolean;
    /** Slots planned on a stale forecast: no model inputs. */
    stale?: (slot: number) => boolean;
    /** Slots before the house model exists (a new install learning it): no model inputs, none stored. */
    noModel?: (slot: number) => boolean;
    /** Cycles after each start before the model's inputs load (default 0). */
    loading?: number;
    /** The slots hot water has the compressor (default: `hotWater`), and how many slots ahead the plan
     *  knows them (default: all; 0, a run nobody planned). */
    water?: (slot: number) => boolean;
    waterKnown?: number;
    /** The pump as the S1155 is: back on its own sensor (the real outdoor) in a slot no write
     *  reached it (a write lasts ~5 min). Without it, it holds the last value written. */
    ownSensor?: boolean;
    /** The heat pump unreachable for this slot's cycle (0 or 1, 30 s apart): writes throw and
     *  input 1 reads nothing. */
    down?: (slot: number, cycle: number) => boolean;
    /** The heat pump answers this slot's write with a Modbus exception (reachable, refusing). */
    refuse?: (slot: number, cycle: number) => boolean;
    /** The pump on a learned heat curve: it heats by `heatPerSupplyK` per K of supply over the room
     *  (default: the lever's straight line, whatever the room is). The plan gets the same curve. */
    pump?: Pick<ShiftInput, 'cop'> & {supply: SupplyCurve; heatPerSupplyK: number};
    /** Slots of forecast (default a day): prices end at midnight, so a real one can be 10 h. */
    horizon?: number | ((slot: number) => number);
    /** Price and outdoor per slot, for the module's own. */
    price?: (slot: number) => number;
    outdoor?: (slot: number) => number;
    /** The target on an expensive day's slots, undefined on the rest (expensive-days.ts). */
    low?: (slot: number) => number | undefined;
    /** What the pump says in this slot's cycle, over the defaults (Manual, no thresholds). */
    facts?: (slot: number, cycle: number) => Partial<PumpFacts>;
}

/** What the plant and the feed's store hold: enough to restart either. */
export interface LoopState {
    slot: number;
    ti: number;
    tm: number;
    curve: number;
    /** Measured indoor per slot (history). */
    history: Map<number, {ti: number}>;
    baseOffset?: BaseOffsetState;
    resume?: FeedResume;
    warming?: number;
    warmUpStart?: {at: number; slot: number};
    input1?: number;
    target: number;
    away?: boolean;
    back?: AwayReturn;
    /** The last slot's reading, recorded by the next slot's first poll. */
    pending?: {slot: number; ti: number};
}

/** The indoor the real curve holds at no shift, for `target`. */
export function curveHolds(house: HouseParams, target: number): number {
    return target - SHORT_BIAS * LEVER_SHARE;
}

/** Air and mass where the real curve plus a bias `bias` hold the house, at the mean outdoor. */
export function steady(house: HouseParams, held: number, bias: number): {ti: number; tm: number; curve: number} {
    const ti = held + bias * LEVER_SHARE;
    const P = house.heatLoss * (ti - 0) - house.gains;
    return {ti, tm: ti + house.f * P * house.rim, curve: -bias};
}

export class Loop {
    readonly state: LoopState;
    feed!: HeatingFeed;
    /** Per slot: the measured indoor, the target, the bias fed, the base offset. */
    readonly log: {slot: number; ti: number; target: number; bias: number; fed: number; b: number;
        /** Outdoor, the curve's input, and the heat given, kWh. */
        te: number; curve: number; heat: number}[] = [];
    /** Every device warning the feed set or cleared (undefined), in order. */
    readonly warnings: (FeedWarning | undefined)[] = [];
    /** A write reached the pump in this slot. */
    private wrote = false;
    private held: number;
    /** Cycles since this feed started, and since the slot began (30 s apart). */
    private cycles = 0;
    private inSlot = 0;

    constructor(readonly o: LoopOptions, from?: LoopState) {
        this.held = curveHolds(o.house, o.target);
        const start = o.start ?? steady(o.house, this.held, 0);
        this.state = from ? {...from, history: new Map(from.history), baseOffset: from.baseOffset && clone(from.baseOffset),
            resume: from.resume && clone(from.resume), pending: from.pending && {...from.pending}}
            : {slot: SIM_START_SLOT, ...start, history: new Map(), baseOffset: o.baseOffset && clone(o.baseOffset), target: o.target};
        // A day of history before the start, at the start's indoor.
        for (let k = 1; k <= 96 && !from; k++) this.state.history.set(this.state.slot - k, {ti: start.ti});
        this.start();
    }

    /** A new feed on the stored state: a start, or a restart. */
    start() {
        const s = this.state;
        const lever = LEVER_SHARE * this.o.house.heatLoss;
        const hooks: FeedHooks = {
            mode: () => 'live',
            // Away plans with Save most's range, as the device does (device.ts `heatingLimits`).
            limits: (home) => (s.away && !home ? AWAY_LIMITS : PROFILE_LIMITS[this.o.profile]),
            neutral: () => false,
            sunTrust: () => 0,
            plan: (slot): ShiftInput | undefined => {
                if (this.cycles < (this.o.loading ?? 0) || this.o.stale?.(slot) || this.o.noModel?.(slot)) return undefined;
                const last = Math.max(...s.history.keys());
                const now = s.history.get(last)!.ti;
                if (!Number.isFinite(now)) return undefined;
                const forecast: ForecastSlot[] = Array.from({length: typeof this.o.horizon === 'function' ? this.o.horizon(slot) : this.o.horizon ?? HORIZON},
                    (_, k) => ({te: (this.o.outdoor ?? outdoor)(slot + k), sun: 0, price: (this.o.price ?? price)(slot + k),
                    ...(this.o.water ?? hotWater)(slot + k) && k < (this.o.waterKnown ?? Infinity) ? {busy: true} : {}}));
                const day = Array.from({length: 96}, (_, k) => s.history.get(slot - 1 - k)?.ti).filter((v): v is number => Number.isFinite(v));
                return {house: this.o.house, lever, ti: now, tm: s.tm, mean: day.reduce((a, b) => a + b, 0) / day.length,
                    curve: s.curve, bias: 0, forecast, ...this.o.pump};
            },
            indoor: (slot) => {
                const h = s.history.get(slot);
                return h && {...Number.isFinite(h.ti) ? {ti: h.ti} : {}, te: (this.o.outdoor ?? outdoor)(slot),
                    busy: (this.o.water ?? hotWater)(slot)};
            },
            setpoint: () => (s.away ? s.target : this.targetAt(s.slot)),
            targets: this.o.low && ((slot, n) => Array.from({length: n}, (_, k) => this.targetAt(slot + k))),
            normal: () => (!s.away && this.targetAt(s.slot) < s.target ? s.target : undefined),
            awayReturn: () => s.back,
            away: () => s.away === true,
            loadWarming: () => s.warming,
            saveWarming: (at) => { s.warming = at; },
            loadWarmUpStart: () => s.warmUpStart && {...s.warmUpStart},
            saveWarmUpStart: (start) => { s.warmUpStart = start; },
            loadBaseOffset: () => s.baseOffset && clone(s.baseOffset),
            saveBaseOffset: (l) => { s.baseOffset = clone(l); },
            loadResume: () => s.resume && clone(s.resume),
            saveResume: (r) => { s.resume = clone(r); },
            pump: async () => ({mode: 1, thresholds: {}, spaHeating: false, roomControl: 0, ...this.o.facts?.(s.slot, this.inSlot)}),
            outdoor: () => ({sensor: (this.o.outdoor ?? outdoor)(s.slot), localHour: Math.floor(((s.slot - SIM_START_SLOT) % 96) / 4), bias: newForecastBias()}),
            write: async (c) => {
                if (this.o.down?.(s.slot, this.inSlot)) throw new Error('Not connected to your heat pump');
                if (this.o.refuse?.(s.slot, this.inSlot)) throw Object.assign(new Error('Modbus exception 2: Illegal Data Address'), {code: 2});
                s.input1 = c;
                this.wrote = true;
            },
            readBack: async () => (this.o.down?.(s.slot, this.inSlot) ? undefined : s.input1),
            feeding: () => undefined,
            warn: (w) => { this.warnings.push(w); },
            changed: () => undefined,
            log: () => undefined,
            record: () => undefined,
            setTimeout: () => 1,
            clearTimeout: () => undefined,
            sleep: async () => undefined,
            now: () => s.slot * SLOT_MS + 1000 + this.inSlot * 30_000,
        };
        this.cycles = 0;
        this.feed = new HeatingFeed(hooks);
        this.feed.start();
    }

    /** The target at `slot` outside Away: the thermostat, or an expensive day's lower one. */
    private targetAt(slot: number): number {
        return Math.min(this.state.target, this.o.low?.(slot) ?? Infinity);
    }

    /** One slot: the feed's first cycle, the last slot's reading recorded, a second cycle, then the
     *  house over the slot with what it fed. */
    async step() {
        const s = this.state;
        this.inSlot = 0;
        this.wrote = false;
        await this.feed.cycle();
        this.cycles++;
        if (s.pending) {
            const {slot, ti} = s.pending;
            s.history.set(slot, {ti: this.o.noReading?.(slot) ? NaN : ti});
            s.history.delete(slot - 2 * 96);
            s.pending = undefined;
        }
        this.inSlot = 1;
        await this.feed.cycle();
        this.cycles++;
        this.inSlot = 0;
        const te = (this.o.outdoor ?? outdoor)(s.slot);
        const fed = this.o.ownSensor && !this.wrote ? te : s.input1 ?? te;
        const bias = te - fed;
        const busy = (this.o.water ?? hotWater)(s.slot);
        s.curve = curveInput(s.curve, fed, 0.25, CURVE_TAU_H);
        const H = this.o.house.heatLoss;
        const {pump} = this.o;
        const P = pump ? pump.heatPerSupplyK * (supplyAt(pump.supply, s.curve) - s.ti)
            : H * (this.held - te) - this.o.house.gains + LEVER_SHARE * H * (te - s.curve);
        const q = busy ? 0 : Math.min(H * (this.held - DESIGN_OUTDOOR), Math.max(0, P)) * 0.25;
        [s.ti, s.tm] = stepHouse(this.o.house, s.ti, s.tm, {te, q, sun: 0});
        const sensor = this.o.sensor ?? ((ti: number) => ti);
        s.pending = {slot: s.slot, ti: sensor(s.ti, s.slot)};
        this.log.push({slot: s.slot, ti: s.ti, target: s.away ? s.target : this.targetAt(s.slot), bias, fed, b: s.baseOffset?.b ?? 0,
            te, curve: s.curve, heat: q});
        s.slot++;
    }

    async run(slots: number) {
        for (let k = 0; k < slots; k++) await this.step();
    }

    /** The thermostat moved. The real curve does not know it: it holds what it held. */
    setTarget(target: number, away?: {back?: AwayReturn}) {
        this.state.target = target;
        this.state.away = away !== undefined;
        this.state.back = away?.back;
        this.feed.replanSoon();
    }

    /** The real indoor's mean over the 96 slots ending at `slot` (exclusive). */
    dayMean(slot: number): number {
        const day = this.log.filter((l) => l.slot >= slot - 96 && l.slot < slot);
        return day.reduce((a, l) => a + l.ti, 0) / day.length;
    }
}

function clone<T>(v: T): T {
    return JSON.parse(JSON.stringify(v));
}
