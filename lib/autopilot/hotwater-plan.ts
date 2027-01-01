/** Hot water Autopilot's decisions: the plan from the tank as it is, when and how far to heat, and why. Pure.
 *  hotwater-controller.ts runs it, hotwater-texts.ts words it. */
import {SLOT_MS, slotOf} from './prices';
import {DayProfile, DayType, EVENING_FROM, HotwaterModel, KWH_PER_LITRE, LocalClock, MORNING_FROM, TankPoint, chargeMinutes, eveningEnd, lossAt, profileFor, showerChance, weekdayEvening} from './hotwater-learner';
import {DEFAULT_RESERVE_LITRES, MIN_CHARGE_KWH, Plan, SLOT_H, TankSpec, drawsFor, heatAt, plan, plannedHours, reserveKwh, tankHeat, tempOf} from './hotwater-planner';
import {MIX_C} from '../hotwater';
import {preheatAdders} from './orchestrator';
import {COMFORT_RULES, DEFAULT_HOTWATER_COMFORT, HotwaterComfort} from './hotwater-comfort';
import {CARE, Layers, layerPlan} from './hotwater-layers';
import {MAX_STARTS_PER_DAY} from './hotwater-lever';
import {Ceiling, CeilingObservation, DEFAULT_CEILING_C, learnCeiling, mergeObservations, targetCap} from './hotwater-ceiling';

/** Lowest and highest target the shadow plans with. The highest is a margin under
 *  where the compressor gives up, learned per pump (hotwater-ceiling.ts); MAX_C is the cap before
 *  anything is learned. On the S1155 the compressor stops near 58 °C (alarm 216 or 382) and the
 *  immersion heater finishes the rest at a third of the COP.
 *  Below that the learned rate (hotwater-learner.ts `chargeRate`) already makes the last degrees
 *  slow and dear. */
export const MIN_C = 45;
export const MAX_C = targetCap(DEFAULT_CEILING_C);
/** A plan needs at least two hours of known prices. */
export const MIN_HORIZON = 8;
/** Hours ahead each log line predicts the tank for. */
export const COAST_HOURS = 12;

/** The tank as the device reads it now. Any field can be missing (a capability not selected). */
export interface TankNow {
    litres?: number;
    top?: number;
    /** The charge sensor (BT6), °C: with the top, the tank's heat above the inlet (`tankHeat`). */
    charge?: number;
    /** Electricity the allocator gives hot water now, W: above 0 while the pump charges the tank. */
    powerW?: number;
    /** More hot water (697) is on: the charge ends at the Large stop. */
    more?: boolean;
    /** The stop of the demand mode in force (56), °C: where a charge the pump started ends. */
    stopC?: number;
    largeStopC?: number;
    /** Hot water heat produced, the kWh counter: what the tank widget reads the day's use from. */
    produced?: number;
}

export interface ShadowStepInput {
    /** The slot to plan from. */
    slot: number;
    /** Buy price per kWh, and spot: what an exported kWh earns, near enough. */
    prices: Map<number, {price: number; spot?: number}>;
    /** Expected export per slot, kW: the live reading for the next half hour, the forecast after. */
    surplus?: Map<number, number>;
    model?: HotwaterModel;
    now: TankNow;
    tank: TankSpec;
    clock: LocalClock;
    dayType?: DayType;
    /** The day type of each slot ahead, when it differs from `dayType` by day (the default
     *  days off); without it every slot is `dayType`. */
    dayTypeOf?: (ms: number) => DayType;
    reserveLitres?: number;
    /** The highest target, °C: under the learned ceiling (hotwater-ceiling.ts). MAX_C without one. */
    maxC?: number;
    /** Per kWh of heat below the floor, kr, and the planned day between the mean (0) and a busy
     *  day (1): the planner's defaults when undefined. */
    shortfallKrPerKwh?: number;
    drawBlend?: number;
    /** Below the minimum, heat for the use expected before the next planned heating, not to the
     *  plan's own target (Balanced). */
    rescueForUse?: boolean;
    /** Below the minimum, heat only when water is expected before the next planned heating (Balanced). */
    rescueOnlyIfNeeded?: boolean;
    /** Under this chance of a shower before the morning, tonight is planned with no use (the mode's
     *  `ComfortRule.likely`, `tonightDraws`); every hour's mean when undefined. */
    likely?: number;
    /** Water was used since the last slot while under the minimum: Balanced's wait ends. */
    usedWhileLow?: boolean;
    /** The litres read the slot before, for the start's reason. */
    previousLitres?: number;
    /** The owner's hot water mode (hotwater-comfort.ts): with `layers` what the plan weighs. */
    comfort?: HotwaterComfort;
    /** The tank as hot water over cold, planned on when both its sensors read (hotwater-layers.ts).
     *  Without it the plan counts one store of litres (hotwater-planner.ts). */
    layers?: Layers;
    /** Start of the charge the last slot's plan had next (ms): due once this slot reaches it. */
    dueAt?: number;
    /** No planned charge may start before this (ms): the day's planned starts are used up
     *  (`MAX_STARTS_PER_DAY`), so the plan, and the heating plan built on it, put the next one
     *  after the count resets at local midnight. The safety net (a rescue) still starts now. */
    noStartBefore?: number;
    /** The slots heating pre-heats in (orchestrator.ts `PumpRound.preheat`): a charge goes
     *  there only when it must. */
    preheat?: Set<number>;
    /** The last plan's runs still ahead, scored for the log alone (plan-change.ts). */
    before?: {at: number; targetC: number}[];
}

export interface ShadowEntry {
    slot: number;
    at: string;
    litres: number;
    top?: number;
    /** Heat in the tank above the inlet, kWh (`tankHeat`). */
    heat?: number;
    charging: boolean;
    horizon: number;
    /** What the planner would do in this slot. */
    action: 'rescue' | 'start' | 'running' | 'wait';
    /** The first charge it plans, now or later. */
    next?: {at: string; targetC: number; heat: number; cost: number};
    cost: number;
    shortfall: number;
    /** Litres predicted 1, 2, … COAST_HOURS h from `at` if nothing charges: the planned draws and
     *  standing loss alone. Logged to be scored against the litres read then, over stretches
     *  with no real charge. A plan's own
     *  charges cannot be scored in a test run, since the pump's charges are what happen. */
    coast?: number[];
    /** Hot water heat produced, the kWh counter: with the litres, the draws of a slot that charged. */
    produced?: number;
    /** What a replay needs to rebuild this slot's input. */
    ctx?: SlotContext;
    /** The layers the plan was made from, and the litres in them. */
    layers?: Layers & {litres: number};
}

/** The slot's input beyond the tank: day type, buy price, the owner's minimum, the target cap,
 *  the pump's charge state and the day's lever writes so far. */
export interface SlotContext {
    dt?: string;
    price?: number;
    reserve?: number;
    maxC?: number;
    powerW?: number;
    more?: boolean;
    stopC?: number;
    largeStopC?: number;
    starts?: number;
    stops?: number;
    tank?: TankSpec;
    /** The owner's hot water comfort when not the default (hotwater-comfort.ts). */
    comfort?: string;
}

/** A slot with no plan, and why: so a gap in the log is a reason, not a lost line. */
export interface ShadowSkip {
    slot: number;
    at: string;
    skip: string;
    litres?: number;
    top?: number;
    produced?: number;
    ctx?: SlotContext;
}

/** A slot's plan: the log line, the first charge after any running one, with its reason, and
 *  the end of the known prices (ms). */
export type ShadowStep = {entry: ShadowEntry; next?: ChargeFacts; until: number; stored: number[]; charges: ChargeFacts[]; before?: Plan['before'];
    waits?: Plan['waits']} | {skip: string};

const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

type Planned = {slots: number[]; plan: Plan; charging: boolean; profile?: DayProfile; draws: number[]; weekday?: boolean};

/** When planned starts may go on: the next local midnight once the day's `MAX_STARTS_PER_DAY`
 *  are used, else undefined. Walked slot by slot, so a DST night still lands on midnight. Pure. */
export function startsResumeAt(count: {starts: number}, at: number, clock: LocalClock): number | undefined {
    if (count.starts < MAX_STARTS_PER_DAY) return undefined;
    const today = clock(at).date;
    let t = slotOf(at) * SLOT_MS;
    for (let k = 0; k < 100 && clock(t).date === today; k++) t += SLOT_MS;
    return t;
}

/** The planner inputs a hot water comfort sets: the minimum (0 without one), the planned day and
 *  Balanced's rescue for use. Prioritize comfort leaves the planner's defaults, so it is today's plan exactly. Pure. */
export function comfortInputs(comfort: HotwaterComfort, reserveLitres: number):
    Pick<ShadowStepInput, 'reserveLitres' | 'drawBlend' | 'rescueForUse' | 'rescueOnlyIfNeeded' | 'comfort' | 'likely'> {
    const rule = COMFORT_RULES[comfort];
    return {reserveLitres: rule.minimum ? reserveLitres : 0, comfort, ...rule.likely !== undefined ? {likely: rule.likely} : {},
        ...rule.drawBlend !== undefined ? {drawBlend: rule.drawBlend} : {}, ...rule.rescueForUse ? {rescueForUse: true} : {},
        ...rule.rescueOnlyIfNeeded ? {rescueOnlyIfNeeded: true} : {}};
}

/** The planner inputs of a mode with the layered tank: a usual day, and the minimum only as what the
 *  safety net's starts and the messages go by. What it weighs is its `CARE`. Pure. */
export function layerInputs(comfort: HotwaterComfort, reserveLitres: number, layers: Layers):
    Pick<ShadowStepInput, 'reserveLitres' | 'drawBlend' | 'comfort' | 'likely' | 'layers'> {
    const {reserveLitres: minimum, likely} = comfortInputs(comfort, reserveLitres);
    return {reserveLitres: minimum, comfort, drawBlend: 0, ...likely !== undefined ? {likely} : {}, layers};
}

/** Litres used in one slot that count as water used, not the estimate settling. */
export const USED_LITRES = 10;

/** Mean tank temperature a slot of use takes at least, K. Standing still a tank loses about 0.1. */
export const USED_K = 0.5;

/** Water used since the last slot while under the minimum: the litres fell by more than
 *  USED_LITRES from the slot just before and are now under `reserveLitres`, and the tank lost heat.
 *  Litres alone also fall to 0 as a full tank cools past 40 °C with no water drawn (measured:
 *  173 → 0 L; over four weeks such falls took 0.03 kWh and draws 2.7 or more).
 *  The litres decide when either heat is unknown. Pure. */
export function usedWhileLow(last: {slot: number; litres: number; heat?: number} | undefined, slot: number, litres: number | undefined,
    reserveLitres: number, tank: TankSpec, heat?: number): boolean {
    return last?.slot === slot - 1 && Number.isFinite(litres) && last.litres - litres! > USED_LITRES && litres! < reserveLitres
        && !(last.heat !== undefined && heat !== undefined && last.heat - heat < heatAt(tank, tank.inletC + USED_K));
}

type DayInput = Pick<ShadowStepInput, 'slot' | 'dayType' | 'dayTypeOf'>;

const awayNow = (input: DayInput) => (input.dayTypeOf ? input.dayTypeOf(input.slot * SLOT_MS) : input.dayType) === 'away';

/** The minimum in force now, litres: none while Away, when nobody is home to need it. Pure. */
export const minimumNow = (input: DayInput & Pick<ShadowStepInput, 'reserveLitres'>): number =>
    awayNow(input) ? 0 : input.reserveLitres ?? DEFAULT_RESERVE_LITRES;

/** How fast hot water stands and cools, K an hour: the median of 22 stretches with nothing drawn on
 *  a 175 L tank (0.23–0.61). A guess for other tanks, but every plan starts from
 *  the temperature read then, so the error shrinks as 40 °C comes near. */
export const COOLING_K_PER_H = 0.3;

/** Slots until the hottest water has cooled to 40 °C with nothing heating it: the litres are 0 from
 *  there. Undefined when it already is, or without a reading. Pure. */
export function coldAfter(now: Pick<TankNow, 'top' | 'charge'>): number | undefined {
    const hot = Math.max(now.top ?? NaN, Number.isFinite(now.charge) ? now.charge! : -Infinity);
    return hot > MIX_C ? Math.max(1, Math.ceil((hot - MIX_C) / COOLING_K_PER_H / SLOT_H)) : undefined;
}

/** Balanced, under the minimum: the next planned heating, what the forecast expects to be used
 *  before it and what the tank holds, both kWh. The plan is made without the minimum, which would
 *  otherwise force a charge now; its first charge is the heating the owner is told about
 *  (`until` undefined: none planned within the known prices). Undefined when the rule is off, the
 *  tank is not under the minimum, a charge runs or starts now, or there is no plan. Pure. */
export function rescueOutlook(input: ShadowStepInput): {until: number; need: number; stored: number; weekday?: boolean} | undefined {
    if (!input.rescueOnlyIfNeeded || !((input.now.litres ?? Infinity) < minimumNow(input))) return undefined;
    // Water being used: the wait is over, the minimum holds. An empty tank still waits when the
    // plan expects no use before its heating (docs/decisions.md): Balanced heats for
    // expected use, not for the litres. Under about 10 L the estimate cannot fall to show use.
    // After the evening's showers (none likely before the morning), water used now is the last of
    // them: the plan's night heating holds.
    if (input.usedWhileLow && !dryTonight(input)) return undefined;
    const out = freePlanOf(input);
    if ('skip' in out || out.charging) return undefined;
    // No planned heating within the known prices (a short horizon before the next day's prices):
    // nothing to wait for, so the minimum holds.
    const first = out.plan.charges[0];
    if (!first || first.start === 0) return undefined;
    let need = 0;
    for (let k = 0; k < first.start; k++) need += out.draws[k] ?? 0;
    return {until: out.slots[first.start] * SLOT_MS, need, stored: input.now.litres! * KWH_PER_LITRE, ...out.weekday ? {weekday: true} : {}};
}

/** Balanced may wait for its planned heating: the tank holds the forecast use before it. More use
 *  than the tank holds heats now (2026-12-08, the owner's rule; a shower's margin ran the tank dry
 *  on 1 Dec and made Balanced riskier than Prioritize savings). The weekday evening forecast keeps
 *  it from heating for showers that already came (`weekdayEvening`). */
export function rescueWait(input: ShadowStepInput): {until: number} | undefined {
    const o = outlookOf(input);
    return o && o.need <= o.stored ? {until: o.until} : undefined;
}
/** rescueOutlook once per step input: the step, the start and the status line each ask in the same
 *  slot, and one plan answers all three. */
function outlookOf(input: ShadowStepInput): ReturnType<typeof rescueOutlook> {
    if (!outlooks.has(input)) outlooks.set(input, rescueOutlook(input));
    return outlooks.get(input);
}
const outlooks = new WeakMap<ShadowStepInput, ReturnType<typeof rescueOutlook>>();

/** Balanced's plan without the minimum (with tonight's weekday evening), once per step input. */
function freePlanOf(input: ShadowStepInput): Planned | {skip: string} {
    if (!freePlans.has(input)) freePlans.set(input, planFrom({...input, reserveLitres: 0}, true));
    return freePlans.get(input)!;
}
const freePlans = new WeakMap<ShadowStepInput, Planned | {skip: string}>();

/** Balanced, heating under the minimum: how far. When its plan without the minimum heats now, that
 *  run is already sized for the expected use at the best price; when it heats later but the use
 *  before then is more than the tank holds, enough for that use and the minimum (rescueForUseC).
 *  Water used while low, or no plan: the plan's own target. Never above it. Pure. */
export function balancedRescueC(input: ShadowStepInput, plannedC: number): number {
    const o = outlookOf(input);
    if (o) return rescueForUseC(input.tank, o.need, input.reserveLitres ?? DEFAULT_RESERVE_LITRES, plannedC);
    if (input.usedWhileLow) return plannedC;
    const free = freePlanOf(input);
    const first = 'skip' in free ? undefined : free.plan.charges[0];
    return first?.start === 0 ? Math.min(plannedC, Math.max(MIN_C, first.targetC)) : plannedC;
}

/** Balanced, heating under the minimum: the lowest whole degree that holds the use expected before
 *  the next planned heating and still the minimum when it comes, at least MIN_C and never above the
 *  plan's own target. The owner's rule (2026-12-10): Balanced heats for the expected use; a top-up
 *  to MIN_C alone could leave the evening short, since Balanced's plan keeps no floor. Pure. */
export function rescueForUseC(tank: TankSpec, needKwh: number, reserveLitres: number, plannedC: number): number {
    return Math.min(plannedC, Math.max(MIN_C, Math.ceil(tempOf(tank, needKwh + reserveKwh(reserveLitres)))));
}

/** Coming home from Away, the use of this many hours is hot before the return time. */
const RETURN_HOURS = 6;

/** The plan from `input.slot` over the contiguous run of known prices, or why there is none.
 *  `weekday`: tonight's evening from the same weekday's evenings, where enough are known (Balanced's
 *  check, `weekdayEvening`). */
export function planFrom(input: ShadowStepInput, weekday = false): Planned | {skip: string} {
    const {slot, now, model} = input;
    if (!model?.charge) return {skip: 'no model'};
    if (!Number.isFinite(now.litres)) return {skip: 'no reading'};
    const slots: number[] = [];
    for (let k = slot; Number.isFinite(input.prices.get(k)?.price); k++) slots.push(k);
    if (slots.length < MIN_HORIZON) return {skip: 'no prices'};
    const profile = profileFor(model, input.dayType);
    const times = slots.map((k) => input.clock(k * SLOT_MS));
    const draws = drawsFor(slots.map((k) => input.dayTypeOf ? profileFor(model, input.dayTypeOf(k * SLOT_MS)) : profile),
        times.map((c) => c.hour), input.drawBlend, times.map((c) => Math.floor((c.minute ?? 0) / 15)));
    const today = times[0], from = Math.max(today.hour, EVENING_FROM);
    const evening = weekday ? weekdayEvening(model, today.date, input.dayTypeOf ? input.dayTypeOf(slot * SLOT_MS) : input.dayType, from,
        from === today.hour ? Math.floor((today.minute ?? 0) / 15) : 0) : undefined;
    // The evening's hours as that day drew them, spread over the hour's slots like drawsFor does.
    if (evening) times.forEach((c, k) => {
        if (c.date !== today.date || c.hour < EVENING_FROM) return;
        const q = Math.floor((c.minute ?? 0) / 15);
        draws[k] = k === 0 ? evening[c.hour] * (4 - q) / 4 : q === 0 ? evening[c.hour] : 0;
    });
    tonightDraws(input, draws, times);
    const charging = (now.powerW ?? 0) > 0;
    if (input.layers) return {slots, plan: layeredPlan(input, input.layers, slots, draws, charging, times.map((c) => c.date)), charging, profile, draws};
    // Balanced keeps no floor in its plan: above the minimum it heats for expected use only, as
    // Prioritize savings does. The minimum only starts its check (rescueWait) once the tank is under
    // it (2026-12-08: as a floor it pre-heated before every evening, the same as Prioritize comfort).
    const minimum = input.reserveLitres ?? DEFAULT_RESERVE_LITRES;
    const floor = input.rescueOnlyIfNeeded && !(now.litres! < minimumNow(input)) ? 0 : minimum;
    const adders = preheatAdders(slots, slots.map((k) => input.prices.get(k)!.price), input.preheat);
    // Away ends within the plan: the first hours' use is in the tank when somebody is back.
    const back = input.dayTypeOf ? slots.findIndex((k, j) => j > 0 && input.dayTypeOf!(k * SLOT_MS) !== 'away'
        && input.dayTypeOf!(slots[j - 1] * SLOT_MS) === 'away') : -1;
    const cold = charging ? undefined : coldAfter(now);
    const ready = back < 0 ? 0 : reserveKwh(floor) + draws.slice(back, back + RETURN_HOURS * 4).reduce((a, b) => a + b, 0);
    const p = plan({
        slots: slots.map((k, j) => {
            const price = input.prices.get(k)!;
            return {price: price.price, draw: draws[j], surplusKw: input.surplus?.get(k), exportPrice: price.spot ?? 0,
                adder: adders[j] || undefined, ...j === back ? {ready: Math.min(ready, heatAt(input.tank, input.maxC ?? MAX_C))} : {},
                ...input.noStartBefore !== undefined && k * SLOT_MS < input.noStartBefore ? {reserved: true} : {}};
        }),
        stored: now.litres! * KWH_PER_LITRE, heat: tankHeat(input.tank, now.top, now.charge), charging, runningTargetC: now.more ? now.largeStopC : now.stopC,
        topC: now.top, tank: input.tank, charge: model.charge, loss: model.loss,
        reserve: reserveKwh(floor),
        // Nobody is home to need the minimum before the return.
        ...awayNow(input) ? {reserveFrom: back < 0 ? slots.length : back} : {},
        ...cold !== undefined && cold < slots.length ? {coldFrom: cold} : {}, minC: MIN_C, maxC: input.maxC ?? MAX_C,
        due: input.dueAt !== undefined && input.dueAt <= slot * SLOT_MS,
        ...(input.dayTypeOf ? input.dayTypeOf(slots[slots.length - 1] * SLOT_MS) : input.dayType) === 'away' ? {awayAtEnd: true} : {},
        ...input.shortfallKrPerKwh !== undefined ? {shortfallKrPerKwh: input.shortfallKrPerKwh} : {},
    });
    return {slots, plan: p, charging, profile, draws, ...evening ? {weekday: true} : {}};
}

/** The plan on the layered tank (hotwater-layers.ts), over `planFrom`'s slots and draws. */
function layeredPlan(input: ShadowStepInput, layers: Layers, slots: number[], draws: number[], charging: boolean, dates: string[]): Plan {
    const {now, tank} = input, charge = input.model!.charge!, kw = charge.kw ?? charge.heatPerHour / Math.max(1, charge.cop);
    const rows = slots.map((k) => input.prices.get(k)!), prices = rows.map((r) => r.price);
    // Surplus first, then the grid; what an exported kWh earns is what using it costs.
    const surplus = slots.map((k) => kw > 0 ? Math.min(1, Math.max(0, input.surplus?.get(k) ?? 0) / kw) : 0);
    const startFrom = input.noStartBefore === undefined ? 0 : slots.findIndex((k) => k * SLOT_MS >= input.noStartBefore!);
    const runPrices = rows.map((r, k) => surplus[k] * (r.spot ?? 0) + (1 - surplus[k]) * r.price);
    const rule = COMFORT_RULES[input.comfort ?? DEFAULT_HOTWATER_COMFORT].wait;
    return layerPlan({tank, now: layers, charge, prices, draws, surplus, maxC: input.maxC ?? MAX_C, runPrices,
        ...rule ? {wait: {expensive: expensiveSlots(input, slots, dates, runPrices), ...rule}} : {},
        adders: preheatAdders(slots, prices, input.preheat),
        care: CARE[input.comfort ?? DEFAULT_HOTWATER_COMFORT], startFrom: startFrom < 0 ? slots.length : startFrom,
        away: slots.map((k) => (input.dayTypeOf ? input.dayTypeOf(k * SLOT_MS) : input.dayType) === 'away'),
        ...charging ? {running: {targetC: now.more ? now.largeStopC : now.stopC}} : {},
        short: now.litres! < minimumNow(input), litres: now.litres,
        before: input.before?.map((r) => ({start: Math.round(r.at / SLOT_MS) - slots[0], targetC: r.targetC})).filter((r) => r.start >= 0 && r.start < slots.length)});
}

/** This much over the day's average electricity is expensive: on a fixed price it never is. */
const EXPENSIVE = 0.02;

/** The slots a run costs more in than that day's average price. */
function expensiveSlots(input: ShadowStepInput, slots: number[], dates: string[], runPrices: number[]): boolean[] {
    const days = new Map<string, number[]>();
    const add = (date: string, price: number) => days.set(date, [...days.get(date) ?? [], price]);
    slots.forEach((k, j) => add(dates[j], input.prices.get(k)!.price));
    // Today counts from midnight.
    for (let k = slots[0] - 1; input.prices.has(k) && input.clock(k * SLOT_MS).date === dates[0]; k--) add(dates[0], input.prices.get(k)!.price);
    const limit = new Map([...days].map(([date, ps]) => {
        const mean = ps.reduce((a, b) => a + b, 0) / ps.length;
        return [date, mean + EXPENSIVE * Math.abs(mean)];
    }));
    return runPrices.map((price, k) => price > limit.get(dates[k])!);
}

/** The home's evening is over (`eveningEnd`) and a shower is unlikely before the morning:
 *  `showerChance` from this slot under the mode's `likely`. Before that the chance says little: on a
 *  day off with half the evenings quiet it fell under `likely` at 15:00, and the plan had no use at
 *  all for an evening forecast at 110 L. */
export function dryTonight(input: ShadowStepInput): boolean {
    if (input.likely === undefined || !input.model) return false;
    const now = input.clock(input.slot * SLOT_MS), shower = BIG_DRAW_LITRES * KWH_PER_LITRE;
    const dayType = input.dayTypeOf ? input.dayTypeOf(input.slot * SLOT_MS) : input.dayType;
    if (now.hour >= MORNING_FROM && now.hour < eveningEnd(input.model, dayType, shower)) return false;
    const chance = showerChance(input.model, dayType, now.date, now.hour, Math.floor((now.minute ?? 0) / 15), shower);
    return chance !== undefined && chance < input.likely;
}

/** Tonight's slots (from now to MORNING_FROM) with no use when a shower is unlikely before the
 *  morning (`dryTonight`): late in the evening that is most homes'
 *  nights, so no mode heats at the evening price for a shower that seldom comes. In place. */
export function tonightDraws(input: ShadowStepInput, draws: number[], times: {date: string; hour: number; minute?: number}[]) {
    if (!dryTonight(input)) return;
    for (let k = 0; k < times.length && !(k > 0 && times[k].hour === MORNING_FROM && (times[k].minute ?? 0) === 0); k++) draws[k] = 0;
}

/** Litres at the end of each whole hour ahead with no charge: draws and standing loss only, and
 *  none from slot `cold` on, when the water has cooled to 40 °C (`coldAfter`). */
export function coastLitres(storedKwh: number, draws: number[], loss: HotwaterModel['loss'], hours = COAST_HOURS, cold = Infinity): number[] {
    const out: number[] = [];
    let kwh = Math.max(0, storedKwh);
    for (let k = 0; k < Math.min(draws.length, hours * 4); k++) {
        kwh = Math.max(0, kwh - draws[k] - lossAt(loss, kwh) * SLOT_H);
        if (k % 4 === 3) out.push(k + 1 >= cold ? 0 : round(kwh / KWH_PER_LITRE, 0));
    }
    return out;
}

/** The tank as the hot water log read it, every slot: the learner's draws on the clock. A draw
 *  in Insights' hourly means is booked half an hour late, as each bucket holds the mean over its
 *  hour: against a water meter, the log's readings put 16 L a working day in
 *  the 21:00 hour where the meter had 9 L and the hourly means 56 L, and halved the error per hour
 *  (13 → 7 L). Pure. */
export function pointsFromLog(entries: {at: string; litres?: number; produced?: number; top?: number}[]): TankPoint[] {
    return entries.filter((e) => Number.isFinite(e.litres) && Number.isFinite(e.produced))
        .map((e) => ({t: Date.parse(e.at), litres: e.litres!, produced: e.produced!, ...Number.isFinite(e.top) ? {top: e.top!} : {}}))
        .filter((p) => Number.isFinite(p.t)).sort((a, b) => a.t - b.t);
}

/** Insights' readings where the log has none, and the log's: an Insights bucket within an hour of a
 *  log reading is left out, since its mean blends hours the log already read. Sorted. Pure. */
export function withOwnReadings(insights: TankPoint[], own: TankPoint[]): TankPoint[] {
    const near = 60 * 60_000;
    let j = 0;
    const kept = insights.filter((p) => {
        while (j < own.length && own[j].t < p.t - near) j++;
        return !(j < own.length && own[j].t <= p.t + near);
    });
    return [...kept, ...own].sort((a, b) => a.t - b.t);
}

/** Insights readings until the first live one, then the live ones, from `since`. Pure. */
export function mergeHistory(insights: TankPoint[], live: TankPoint[], since: number): TankPoint[] {
    const firstLive = live.length ? live[0].t : Infinity;
    return [...insights.filter((p) => p.t < firstLive), ...live].filter((p) => p.t >= since).sort((a, b) => a.t - b.t);
}

/** Heat produced faster than this, kWh/h, between two readings is a charge running. */
const CHARGING_KWH_PER_HOUR = 1;
/** A span that ran at least this share of its time charges throughout. */
const FULL_SPAN = 0.9;

/** The slots the tank was charging in since `since`: what the plan shows as done before the live
 *  record began (a restart, a fresh install). Insights keeps today in hourly buckets, so an hour
 *  that charged for part of it charged for that part, placed against its neighbour: at the start
 *  after a full hour, at the end before one (2026-11-15: a 10:15 start read as 09:30 when every
 *  hour that charged at all counted in full). The part is the hot water electricity over the
 *  charge's draw (`kw`): steady while it charges, where the heat a near-full tank takes falls to
 *  a third; the heat counter at `rate` (kWh/h) where the electricity is not logged. Readings more
 *  than an hour apart are left out. Pure. */
export function chargedSlots(points: TankPoint[], since: number, rate: number, kw?: number): number[] {
    type Span = {a: number; b: number; share: number};
    const spans: (Span | undefined)[] = [];
    for (let k = 1; k < points.length; k++) {
        const p = points[k - 1], q = points[k];
        const hours = (q.t - p.t) / 3_600_000;
        if (!(hours > 0 && hours <= 1.01)) { spans.push(undefined); continue; }
        const step = (field: 'used' | 'produced') => typeof p[field] === 'number' && typeof q[field] === 'number' ? q[field]! - p[field]! : NaN;
        const used = step('used'), produced = step('produced');
        const byPower = kw !== undefined && kw > 0 && used >= 0;
        const share = byPower ? used / (kw! * hours) : produced / (Math.max(rate, CHARGING_KWH_PER_HOUR) * hours);
        const charging = byPower ? share >= 0.1 : produced / hours >= CHARGING_KWH_PER_HOUR;
        spans.push(charging && Number.isFinite(share) ? {a: p.t, b: q.t, share: Math.min(1, share)} : undefined);
    }
    const full = (s?: Span) => s !== undefined && s.share >= FULL_SPAN;
    const out = new Set<number>();
    spans.forEach((s, k) => {
        if (!s || s.b <= since) return;
        let from = s.a, to = s.b;
        if (!full(s)) {
            const run = (s.b - s.a) * s.share;
            if (full(spans[k - 1]) && !full(spans[k + 1])) to = s.a + run;
            else if (full(spans[k + 1]) && !full(spans[k - 1])) from = s.b - run;
            else { from = (s.a + s.b - run) / 2; to = from + run; }
        }
        for (let slot = Math.round(Math.max(from, since) / SLOT_MS); slot * SLOT_MS < Math.round(to / SLOT_MS) * SLOT_MS; slot++) out.add(slot);
    });
    return [...out].sort((x, y) => x - y);
}

/** An extension must take the charge at least this much hotter, K, and save at least this much,
 *  kr, over the known prices: smaller gains are not worth a write to the pump. */
export const EXTEND_MIN_K = 1;
export const EXTEND_MIN_KR = 0.3;

/** A running More hot water charge (Autopilot's, to the Large stop) raised mid-charge: the plan
 *  made as if the charge could run past its stop, against the plan that ends it there. The pump
 *  follows a Large stop raised during a charge (S1155, 2026-11-15: 54 → 56 °C at 21:25, charged on
 *  to 56.1 °C, no immersion heater). Extend when that plan heats at least `EXTEND_MIN_K` hotter
 *  now, saves at least `EXTEND_MIN_KR` and leaves the tank no shorter; never above the highest
 *  target (`input.maxC`, under the learned ceiling). Pure. */
export function extendTarget(input: ShadowStepInput): {targetC: number; from: number; saves: number} | undefined {
    const now = input.now;
    if (!now.more || !((now.powerW ?? 0) > 0) || now.largeStopC === undefined) return undefined;
    const held = planFrom(input);
    const free = planFrom({...input, now: {...now, largeStopC: undefined}});
    if ('skip' in held || 'skip' in free) return undefined;
    const first = free.plan.charges[0];
    if (!first || first.start !== 0) return undefined;
    const targetC = Math.min(first.targetC, input.maxC ?? MAX_C);
    if (targetC < now.largeStopC + EXTEND_MIN_K) return undefined;
    const saves = held.plan.cost - free.plan.cost;
    if (saves < EXTEND_MIN_KR || free.plan.shortfall > held.plan.shortfall + 1e-6) return undefined;
    return {targetC, from: now.largeStopC, saves: round(saves)};
}

/** The charge to show as next: the one running now while the tank charges, else the first that
 *  has not started (a slot's grace, so one starting this slot still counts). Pure. */
export function nextCharge<C extends {at: number; minutes: number}>(charges: C[], now: number, charging: boolean): C | undefined {
    if (charging) {
        // A plan made mid-charge starts at the next slot: the tank charging now is that charge.
        const running = charges.find((c) => c.at <= now + SLOT_MS && now < c.at + c.minutes * 60_000);
        if (running) return running;
    }
    return charges.find((c) => c.at > now - SLOT_MS);
}

/** The charge running now that the plan did not have (`againstPlan` 'moved' or 'unplanned'), from
 *  the last start, or undefined. The widgets draw the plan, so without it a moved charge would run
 *  unseen while the card still named its planned time. `solar`: Autopilot started it for solar
 *  excess the plan did not expect, which the chart marks. Pure. */
export function offPlanCharge(last: ChargeEvent | undefined, charging: boolean, now: number):
    {at: number; minutes: number; reason: ChargeReason; surplusShare: number; targetC?: number; solar: boolean} | undefined {
    if (!charging || !last || last.shadow || (last.plan !== 'moved' && last.plan !== 'unplanned')) return undefined;
    // A charge outlasts its planned minutes when it is extended or the pump stops later: it holds
    // while it still runs, up to a day, so a stale event never stands in for a later charge.
    if (now < last.at || now - last.at > DAY_MS) return undefined;
    const minutes = Math.max(last.minutes ?? 0, Math.floor((now - last.at) / 60_000 / 15) * 15 + 15);
    return {at: last.at, minutes, reason: last.reason, surplusShare: last.surplusShare ?? 0, targetC: last.targetC,
        solar: last.by === 'autopilot' && last.plan === 'unplanned' && last.reason === 'surplus'};
}

/** The planned start a moved charge took the place of (`againstPlan` 'moved'), within the day, so
 *  the widgets stop naming it once the charge it moved to has started. Pure. */
export function movedFrom(last: ChargeEvent | undefined, now: number): number | undefined {
    return last && !last.shadow && last.plan === 'moved' && now - last.at < DAY_MS ? last.plannedAt : undefined;
}

/** Determine permission from the policy, independently of any message or Flow reason. */
function reserveStart(input: ShadowStepInput, out: Planned): boolean {
    return !out.charging && out.plan.charges[0]?.start === 0
        && (out.plan.rescue || (input.now.litres ?? Infinity) < minimumNow(input));
}

/** When Balanced defers, replace the entire rejected trajectory, including cost and occupancy. */
export function decisionPlan(input: ShadowStepInput): (Planned & {deferred?: true}) | {skip: string} {
    const out = planFrom(input);
    if ('skip' in out || !out.plan.startNow || !reserveStart(input, out) || !rescueWait(input)) return out;
    const free = freePlanOf(input);
    return 'skip' in free ? free : {...free, deferred: true};
}

/** One slot's plan. Pure. */
export function hotwaterShadowStep(input: ShadowStepInput): ShadowStep {
    const out = decisionPlan(input);
    if ('skip' in out) return out;
    const {slots, plan: p, charging, draws} = out;
    const {slot, now} = input, heat = tankHeat(input.tank, now.top, now.charge);
    const iso = (k: number) => new Date(slots[k] * SLOT_MS).toISOString();
    const first = p.charges.find((c) => !(charging && c.start === 0));
    const charges = chargesOf(input, out, Infinity).charges;
    const next = charges.find((c) => c.reason !== 'running');
    return {next, charges, until: (slots[slots.length - 1] + 1) * SLOT_MS, stored: p.stored, ...p.before ? {before: p.before} : {}, ...p.waits ? {waits: p.waits} : {}, entry: {
        slot, at: iso(0), litres: round(now.litres!, 1), top: now.top, ...heat !== undefined ? {heat: round(heat)} : {}, charging, horizon: slots.length,
        action: charging ? 'running' : !p.startNow ? 'wait' : p.rescue ? 'rescue' : 'start',
        next: first && {at: iso(first.start), targetC: first.targetC, heat: round(first.heat), cost: round(first.cost)},
        cost: round(p.cost), shortfall: round(p.shortfall),
        coast: coastLitres(input.now.litres! * KWH_PER_LITRE, draws, input.model!.loss, COAST_HOURS, charging ? undefined : coldAfter(now)),
    }};
}

/** How far ahead a start tells the expected use: 12 hours. */
const NEED_SLOTS = 48;
/** Litres expected to be used before the slot `until`. */
const needBefore = (out: Planned, until: number) => round(out.draws.slice(0, until).reduce((a, b) => a + b, 0) / KWH_PER_LITRE, 0);

/** Why a charge is where it is. One vocabulary for the morning plan, the charge message and the
 *  morning recap, so a charge reads alike in all three. `pump`: the pump started it itself
 *  (its start temperature, or More hot water). A charge that is not the cheapest it could be says
 *  why it is not earlier: `before_use` (no cheaper hours before it; it is ready for a use), `room`
 *  (cheaper hours before it, but the tank had no room for it then), `loss` (room then, but the
 *  heat would have waited too long). `legionella`: a run that goes on to the
 *  legionella temperature (legionella.ts). */
export type ChargeReason = 'running' | 'reserve' | 'surplus' | 'cheap' | 'before_use' | 'room' | 'loss' | 'pump' | 'legionella';
/** The analytics value: `room` and `loss` are kinds of `before_use` (not the cheapest of their
 *  window), so `charge_reason` keeps the cross-app taxonomy's four values. */
export const trackedReason = (r: ChargeReason) => r === 'room' || r === 'loss' ? 'before_use' : r;

/** One planned charge, with the facts its wording needs. */
export interface ChargeFacts {
    at: number;
    targetC: number;
    /** Run length, minutes. */
    minutes: number;
    /** Mean buy price over the run, per kWh. */
    price: number;
    surplusShare: number;
    cost: number;
    /** Electricity the run is planned to use, kWh. */
    kwh: number;
    reason: ChargeReason;
}

// One shower's worth in a local hour, independent of the owner's reserve setting.
const BIG_DRAW_LITRES = 40;

/** First substantial use after a top-up. Use the same hourly mean as the tank
 *  forecast, without the planner's extra margin for a busy day. Read-only, so
 *  even a saved plan can show this without changing the schedule. */
export function nextBigDrawAt(model: HotwaterModel, from: number, until: number, clock: LocalClock,
                              dayTypeOf: (ms: number) => DayType | undefined): number | undefined {
    const hours = new Map<DayProfile, number[]>();
    for (let at = Math.ceil(from / SLOT_MS) * SLOT_MS; at < until; at += SLOT_MS) {
        const {hour, minute} = clock(at);
        if (minute !== 0) continue;
        const profile = profileFor(model, dayTypeOf(at));
        if (!profile) continue;
        let expected = hours.get(profile);
        if (!expected) hours.set(profile, expected = plannedHours(profile, 0));
        if (expected[hour] >= BIG_DRAW_LITRES * KWH_PER_LITRE) return at;
    }
    return undefined;
}

/** The plan's charges starting before `before` (ms), each with its reason, and the mean buy
 *  price over the slots before it. Pure. */
function chargesOf(input: ShadowStepInput, out: Planned, before: number): {charges: ChargeFacts[]; meanPrice: number} {
    const {slots, plan: p, charging} = out;
    const buy = (k: number) => input.prices.get(slots[k])!.price;
    const day = slots.filter((k) => k * SLOT_MS < before);
    /** Mean price of the cheapest `n` slots in [from, to): the best the run could have bought. */
    const best = (from: number, to: number, n: number) => {
        const window = [];
        for (let k = from; k < to; k++) window.push(buy(k));
        window.sort((x, y) => x - y);
        const take = window.slice(0, Math.max(1, n));
        return take.reduce((x, y) => x + y, 0) / take.length;
    };
    // "Cheap" when the run bought about as well as any run of its length could have, between the
    // previous charge and the end of the next one (or of the known prices): hours the next charge
    // buys in were there to buy, so a run at a peak just before a use is never "cheap" because
    // the cheap hours after it belong to another charge (2026-11-15, with draws at the hour's start); a run that had to reach
    // into dearer hours to be ready for the use that follows says so instead. Up to 2026-11-14 the
    // window ended at the run's own end, so a charge starting now was always "cheap": one started
    // at the day's 16:00 peak read "Cheapest hours". A charge starting now with the tank under the
    // safety net is the safety net's, rescue or not (a hot top only spares it the rescue).
    const rescue = reserveStart(input, out);
    const full = heatAt(input.tank, input.maxC ?? MAX_C);
    /** Why a run that is not the cheapest of its window is where it is. Its start as cheap as any
     *  hour before it: it starts in time and reaches into dearer hours to be ready for a use
     *  ('before_use'). Cheaper hours before its start with the tank too full then for the
     *  smallest charge worth starting (under the highest target): 'room'. Room then: the plan judged heat made
     *  then and kept until used to cost more than the price saved ('loss'). The owner reads 'loss'
     *  as "Best time for your use": the plan weighs the whole day at once, so naming one cost
     *  term as the cause would be a guess. */
    const dearer = (c: Plan['charges'][number], from: number): ChargeReason => {
        const earlier: number[] = [];
        for (let k = from; k < c.start; k++) if (buy(k) * 1.02 < buy(c.start)) earlier.push(k);
        if (earlier.length === 0) return 'before_use';
        return earlier.every((k) => full - p.stored[k] < MIN_CHARGE_KWH) ? 'room' : 'loss';
    };
    const charges = p.charges.filter((c) => slots[c.start] * SLOT_MS < before).map((c, i, all) => {
        let sum = 0;
        for (let k = c.start; k < c.end; k++) sum += buy(Math.min(k, slots.length - 1));
        const price = sum / Math.max(1, c.end - c.start);
        const from = i ? all[i - 1].end : 0;
        const reason: ChargeReason = charging && c.start === 0 ? 'running'
            : i === 0 && rescue ? 'reserve' : c.surplusShare >= 0.5 ? 'surplus'
            : i === 0 && p.waits?.use ? 'before_use'
            : price <= 1.02 * best(from, i + 1 < all.length ? all[i + 1].end : slots.length, c.end - c.start) + 1e-9
                ? 'cheap' : dearer(c, from);
        return {at: slots[c.start] * SLOT_MS, targetC: c.targetC, minutes: (c.end - c.start) * SLOT_MS / 60_000,
            price: round(price), surplusShare: round(c.surplusShare), cost: round(c.cost), kwh: round(c.electricity), reason};
    });
    return {charges, meanPrice: round(day.reduce((sum, k) => sum + input.prices.get(k)!.price, 0) / Math.max(1, day.length))};
}

/** The morning message's facts: what goes into the day's plan and what comes out. Pure data,
 *  so it can be logged, tested and worded in any language. */
export interface DailyPlan {
    /** Local date the message is for. */
    date: string;
    dayType?: DayType;
    /** Expected use, litres of 40 °C water: the learned day's mean and its 80th percentile. */
    useLitres?: number;
    useLitresP80?: number;
    nowLitres: number;
    top?: number;
    reserveLitres: number;
    /** Charges starting within the next 24 h (or the known prices, if shorter). */
    charges: ChargeFacts[];
    /** Mean buy price over the planned hours, per kWh. */
    meanPrice: number;
    cost: number;
    /** End of the known prices, ms. */
    until: number;
    /** The local dates of each charge and of the prices' last slot, to say "tomorrow". */
    chargeDates: string[];
    untilDate: string;
}

export const DAY_MS = 24 * 3_600_000;

/** The morning plan. Pure. */
export function dailyPlan(input: ShadowStepInput): DailyPlan | {skip: string} {
    const out = decisionPlan(input);
    if ('skip' in out) return out;
    const {slots, profile} = out;
    const start = slots[0] * SLOT_MS;
    const {charges, meanPrice} = chargesOf(input, out, start + DAY_MS);
    return {
        date: input.clock(start).date, dayType: input.dayType,
        useLitres: profile && round(profile.daily / KWH_PER_LITRE, 0),
        useLitresP80: profile && round(profile.dailyP80 / KWH_PER_LITRE, 0),
        nowLitres: round(input.now.litres!, 0), top: input.now.top,
        reserveLitres: input.reserveLitres ?? DEFAULT_RESERVE_LITRES,
        charges, meanPrice,
        cost: round(charges.reduce((sum, c) => sum + c.cost, 0)),
        until: (slots[slots.length - 1] + 1) * SLOT_MS,
        chargeDates: charges.map((c) => input.clock(c.at).date),
        untilDate: input.clock(slots[slots.length - 1] * SLOT_MS).date,
    };
}

/** A charge starting: one Autopilot starts (or, in shadow, would start), or one the pump starts
 *  itself. What the charge message and the morning recap are worded from. */
export interface ChargeEvent {
    at: number;
    by: 'autopilot' | 'pump';
    reason: ChargeReason;
    /** Where the charge ends, °C: the planned target, or the stop the pump runs to. */
    targetC?: number;
    minutes?: number;
    price?: number;
    meanPrice?: number;
    surplusShare?: number;
    litres?: number;
    top?: number;
    reserveLitres: number;
    /** Evidence at the decision, kept with the request even if the forecast changes. */
    balance?: {trigger: 'fall' | 'shortage' | 'scheduled' | 'fallback'; previousLitres?: number;
        expectedLitres?: number; until?: number};
    /** More hot water (697) is on. */
    more?: boolean;
    /** Autopilot's own More hot water, still on when the heat pump got to it: nobody else asked. */
    asked?: true;
    /** Against the morning plan: a planned charge within 45 min, one the prices moved within 3 h, or
     *  none. Missing when there was no morning plan to compare with. */
    plan?: 'as_planned' | 'moved' | 'unplanned';
    plannedAt?: number;
    /** Off plan, and the planned charge it took the place of: later the same day, and gone from the
     *  plan once this one runs. For the messages only: they say it moved. */
    replaces?: number;
    /** Off plan with a planned charge still to come, or every one due already run: the tank ran
     *  low sooner than the plan expected. */
    early?: true;
    /** Litres expected to be used before the next run, and when that is: said when it is more than is left. */
    need?: {litres: number; until: number};
    /** More hot water was used today than usual, and it started without a plan for it or earlier than planned. */
    moreUsed?: true;
    /** It would have started then, at that price, and waited: only when the wait made it cheaper. */
    waited?: {at: number; price: number};
    /** The legionella run's heating began later than Autopilot asked for it, so not in the hours it chose. */
    late?: true;
    /** A test run's would-be start: nothing was written. */
    shadow?: boolean;
    /** The immersion heater came on during this charge: when, the charge sensor then (°C), and
     *  the highest target Autopilot plans with after learning from it. */
    immersion?: {at: number; c: number; capC: number};
}

/** How near a planned charge has to be to count as this one, and how far a replanned one may
 *  have moved. */
const AS_PLANNED_MS = 45 * 60_000;
const MOVED_MS = 3 * 3_600_000;

/** This start against the morning plan. Pure. Only a start the prices moved can be the planned
 *  one moved: a safety-net start comes on top of the plan, and the pump's own is not the plan's.
 *  `ran` is the starts since the plan's morning, which tell a planned charge that ran from one
 *  that did not. */
export function againstPlan(at: number, morning?: DailyPlan, canMove = true, ran: ChargeEvent[] = []): Pick<ChargeEvent, 'plan' | 'plannedAt' | 'early'> {
    if (!morning) return {};
    const planned = morning.charges.filter((c) => c.reason !== 'running');
    const nearest = planned
        .reduce<ChargeFacts | undefined>((best, c) => !best || Math.abs(c.at - at) < Math.abs(best.at - at) ? c : best, undefined);
    const off = nearest ? Math.abs(nearest.at - at) : Infinity;
    if (off <= AS_PLANNED_MS) return {plan: 'as_planned'};
    if (canMove && off <= MOVED_MS) return {plan: 'moved', plannedAt: nearest!.at};
    // Early: a planned charge was still to come, or every one due has run. A start after a
    // planned one that did not run, with nothing planned later, is not the tank running low sooner.
    const didRun = (c: ChargeFacts) => ran.some((e) => e.plannedAt === c.at || Math.abs(e.at - c.at) <= AS_PLANNED_MS);
    const early = planned.some((c) => c.at > at) || planned.every((c) => c.at > at || didRun(c));
    return early ? {plan: 'unplanned', early: true} : {plan: 'unplanned'};
}

/** The planned charge an off-plan start at `at` takes the place of: the next one planned that local
 *  day, when the plan made with this start (`later`, its charges after it) has none within 3 h of
 *  it. Undefined when the planned one still stands, so the start comes on top of the plan. One an
 *  earlier start (`ran`) already stood in for is not replaced twice. Pure. */
export function replacedCharge(at: number, morning: DailyPlan | undefined, later: readonly {at: number}[], clock: LocalClock,
                               ran: readonly ChargeEvent[] = []): number | undefined {
    const gone = (c: ChargeFacts) => ran.some((e) => e.replaces === c.at || e.plannedAt === c.at);
    const next = Math.min(...(morning?.charges ?? []).filter((c) => c.reason !== 'running' && c.at > at && !gone(c)).map((c) => c.at));
    if (!Number.isFinite(next) || clock(next).date !== clock(at).date) return undefined;
    return later.some((c) => Math.abs(c.at - next) <= MOVED_MS) ? undefined : next;
}

/** The charge Autopilot starts in `input.slot`, or why there is none. Pure. */
export function autopilotCharge(input: ShadowStepInput, morning?: DailyPlan, ran: ChargeEvent[] = []): ChargeEvent | {skip: string} {
    const decision = chargeDecision(input, morning, ran);
    return 'skip' in decision ? decision : decision.event;
}

/** Explain the branch that actually ran. A fall bypasses the weekday comparison,
 * so quote the normal forecast for the rest of this hour, never a later replan. */
function balanceEvidence(input: ShadowStepInput, out: Planned): ChargeEvent['balance'] {
    if (input.usedWhileLow) {
        const quarter = Math.floor((input.clock(input.slot * SLOT_MS).minute ?? 0) / 15);
        return {trigger: 'fall', previousLitres: input.previousLitres,
            ...out.profile ? {expectedLitres: Math.round(out.draws[0] / KWH_PER_LITRE) || (out.draws[0] > 0 ? 1 : 0),
                until: (input.slot + 4 - quarter) * SLOT_MS} : {}};
    }
    const o = outlookOf(input);
    if (o && o.need > o.stored) return {trigger: 'shortage', expectedLitres: Math.ceil(o.need / KWH_PER_LITRE), until: o.until};
    const free = freePlanOf(input);
    return {trigger: !('skip' in free) && free.plan.charges[0]?.start === 0 ? 'scheduled' : 'fallback'};
}

export function chargeDecision(input: ShadowStepInput, morning?: DailyPlan, ran: ChargeEvent[] = []):
    {event: ChargeEvent; rescue: boolean; next?: ChargeFacts} | {skip: string} {
    const out = decisionPlan(input);
    if ('skip' in out) return out;
    if (out.deferred) return {skip: 'waiting for planned heating'};
    if (out.charging || !out.plan.startNow) return {skip: 'no start'};
    const at = out.slots[0] * SLOT_MS;
    const {charges, meanPrice} = chargesOf(input, out, at + DAY_MS);
    const c = charges[0];
    const rescue = reserveStart(input, out);
    const next = chargesOf(input, out, Infinity).charges[1];
    // Balanced: below the minimum, heat for the expected use (balancedRescueC), not to the plan's
    // own target. Only the start is set here: a raise while it runs (extendTarget) still follows the plan.
    const targetC = input.rescueForUse === true && rescue ? balancedRescueC(input, c.targetC) : c.targetC;
    const from = Math.max(input.now.litres! * KWH_PER_LITRE, tankHeat(input.tank, input.now.top, input.now.charge) ?? 0);
    const minutes = targetC !== c.targetC ? Math.max(15, Math.ceil(chargeMinutes(input.model!.charge!, from, heatAt(input.tank, targetC)) / 15) * 15) : c.minutes;
    const against = againstPlan(at, morning, !rescue, ran);
    // Told with a clock time, so never so far ahead that it reads as another day's.
    const after = Math.min(out.plan.charges[1]?.start ?? out.slots.length, NEED_SLOTS), need = needBefore(out, after);
    const replaces = against.plan === 'unplanned' ? replacedCharge(at, morning, charges.slice(1), input.clock, ran) : undefined;
    return {rescue, ...next ? {next} : {}, event: {at, by: 'autopilot', reason: c.reason, targetC, minutes, price: c.price, meanPrice,
        surplusShare: c.surplusShare, litres: round(input.now.litres!, 0), top: input.now.top,
        ...rescue && input.rescueOnlyIfNeeded ? {balance: balanceEvidence(input, out)} : {},
        ...need > input.now.litres! ? {need: {litres: need, until: at + after * SLOT_MS}} : {},
        reserveLitres: input.reserveLitres ?? DEFAULT_RESERVE_LITRES, ...against, ...replaces ? {replaces} : {}}};
}

/** A charge the pump started itself. Pure. */
export function pumpCharge(at: number, now: TankNow, reserveLitres: number, morning?: DailyPlan, ran: ChargeEvent[] = []): ChargeEvent {
    return {at, by: 'pump', reason: 'pump', targetC: now.more ? now.largeStopC : now.stopC, more: now.more,
        litres: now.litres === undefined ? undefined : round(now.litres, 0), top: now.top, reserveLitres,
        ...againstPlan(at, morning, false, ran)};
}

/** The immersion heater came on at `onset.c` °C during the charge `e`: the event with it recorded,
 *  the ceiling observation it adds and the ceiling after. An Autopilot charge's onset counts at
 *  most at its own target: the compressor did not reach the target, so the ceiling goes under it
 *  and the next charge plans cooler. The charge is not stopped: 697 = 0 does not end a running
 *  charge. Pure. */
export function immersionInCharge(e: ChargeEvent, onset: {at: number; c: number}, observations: readonly CeilingObservation[],
                                  now: number): {event: ChargeEvent; observations: CeilingObservation[]; ceiling: Ceiling} {
    const c = e.by === 'autopilot' && Number.isFinite(e.targetC) ? Math.min(onset.c, e.targetC!) : onset.c;
    const merged = mergeObservations(observations, [{at: onset.at, c, kind: 'onset', source: 'live'}], now);
    const ceiling = learnCeiling(merged, now);
    return {event: {...e, immersion: {at: onset.at, c: round(onset.c, 1), capC: ceiling.maxC}}, observations: merged, ceiling};
}

/** A charge the plan gained, lost, moved or resized between two plans. */
export interface PlanChange {
    kind: 'added' | 'dropped' | 'moved' | 'resized';
    was?: ChargeFacts;
    now?: ChargeFacts;
}

/** A target change this small is the replan's noise, not news. */
const RESIZE_K = 3;

/** What changed from `before` to `after` for the charges still ahead (`from`, ms). A charge is
 *  the same one within 45 min, moved within 3 h, else dropped and another added. Pure. */
export function planChanges(before: DailyPlan, after: DailyPlan, from: number): PlanChange[] {
    const old = before.charges.filter((c) => c.at >= from && c.reason !== 'running');
    const fresh = after.charges.filter((c) => c.reason !== 'running');
    const used = new Set<ChargeFacts>();
    const match = new Map<ChargeFacts, ChargeFacts>();
    // Same-time pairs first, so a charge that only moved cannot take another's partner.
    for (const within of [AS_PLANNED_MS, MOVED_MS]) for (const was of old) {
        if (match.has(was)) continue;
        const now = fresh.filter((c) => !used.has(c) && Math.abs(c.at - was.at) <= within)
            .sort((x, y) => Math.abs(x.at - was.at) - Math.abs(y.at - was.at))[0];
        if (now) { used.add(now); match.set(was, now); }
    }
    const changes: PlanChange[] = [];
    for (const was of old) {
        const now = match.get(was);
        if (!now) changes.push({kind: 'dropped', was});
        else if (Math.abs(now.at - was.at) > AS_PLANNED_MS) changes.push({kind: 'moved', was, now});
        else if (Math.abs(now.targetC - was.targetC) >= RESIZE_K) changes.push({kind: 'resized', was, now});
    }
    for (const now of fresh) if (!used.has(now)) changes.push({kind: 'added', now});
    return changes.sort((x, y) => (x.now ?? x.was)!.at - (y.now ?? y.was)!.at);
}
