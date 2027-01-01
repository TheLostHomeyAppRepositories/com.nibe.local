/** Hot water planner: when to heat and how hot, over the prices that are known. Pure.
 *
 *  The tank is hot water lying on cold, as its two sensors show it: a draw takes from the hot layer, and
 *  a run has to warm the cold one up to it before any of it is a shower. hotwater-planner.ts counts one
 *  store of litres and stays for a tank without both sensors. The plan is the cheapest of about a
 *  thousand tried out in that tank. Every mode plans the same way; they differ in what water missed costs (`CARE`).
 *  In a replay of December it cost 2–14 % less than each mode's rules before it, with less water missed
 *  (29 Dec 2026). */
import {MIX_C, TOP_COOLING_K_PER_H} from '../hotwater';
import {ChargeModel, KWH_PER_LITRE, TankPoint, runRate} from './hotwater-learner';
import {HotwaterComfort} from './hotwater-comfort';
import {BELOW_TARGET_K} from './hotwater-lever';
import {Plan, PlannedCharge, SLOT_H, TankSpec, heatAt} from './hotwater-planner';

/** `hot` litres at `hotC` over the rest of the tank at `coldC`. */
export interface Layers {hot: number; hotC: number; coldC: number}
/** A run: the slot from now it starts in, and where it ends. */
export interface Run {start: number; targetC: number}

/** What a mode trades: `missed`, what a litre missed costs, in times the price of heating it; `low`,
 *  what each litre under `LOW_LITRES` costs for every quarter hour it is so. With Comfort's `low` the
 *  December replay was over 20 L short 2.2 days a month, against 3.5 under its rules before it.
 *  Planning Comfort for a busier day cost more and missed as much. */
export const CARE: Record<HotwaterComfort, {missed: number; low: number}> = {
    comfort: {missed: 16, low: 0.5}, balanced: {missed: 2.5, low: 0}, save: {missed: 1.5, low: 0}};
/** Litres of 40 °C water under which hot water is low: enough to wash hands, not for a shower. */
export const LOW_LITRES = 40;

/** Standing water cools this fast, K an hour (hotwater-plan.ts COOLING_K_PER_H). */
const COOLING_K_PER_H = 0.3;
/** The lower sensor turns cold with this share of the tank under the hot layer (the crossings
 *  measured on a 175 L tank). */
const SENSOR_SHARE = 0.38;
/** Litres in the hot layer under which the top sensor falls too: it has no sharp lower edge. */
const EDGE_SHARE = 0.34;
/** Share of the way to the cold the top sensor has fallen as the hot layer runs out. */
const EDGE_FALL = 0.6;
/** Where runs may end, °C. Runs after the first are planned again before they start. */
const TARGETS = [45, 49, 55], LATER_C = 48;
/** The heat counter's rise between two readings that is a run, not noise, kWh. */
const RAN_KWH = 0.2;
/** What a start costs, in kWh at the mean price: only parts plans that are as good as each other. */
const START_KWH = 0.12;
/** Slots a typical run takes, for finding cheap stretches. */
const RUN_SLOTS = 5;
/** Slots from one start to the next, at least, and the stretch each later run is looked for in. */
const APART = 16, STRETCH = 32;
/** A run put off may miss this much more of the expected use, litres, and is checked this far ahead, slots. */
const SAME_LITRES = 2, WAIT_SLOTS = 64;
/** Runs in one plan, at most: about two a day over the known prices. */
const MAX_RUNS = 4;

/** The layers two sensors tell of. `heldC`: the top since the last run, cooled as standing water: a
 *  top under it means the hot layer is nearly out. With the lower sensor cold and the top still at
 *  it, the border is somewhere between them: taken halfway. Undefined without both sensors. */
export function layersOf(tank: TankSpec, top: number | undefined, lower: number | undefined, heldC?: number): Layers | undefined {
    if (!Number.isFinite(top) || !Number.isFinite(lower)) return undefined;
    const hotC = Math.max(top!, lower!, Number.isFinite(heldC) ? heldC! : -Infinity), span = hotC - tank.inletC;
    if (lower! >= hotC - 1) return {hot: tank.litres, hotC: Math.max(top!, lower!), coldC: Math.max(top!, lower!)};
    if (lower! > tank.inletC + span / 2)
        return {hot: tank.litres * (1 - 2 * SENSOR_SHARE * (hotC - lower!) / span), hotC, coldC: tank.inletC};
    const fallen = (hotC - top!) / (EDGE_FALL * Math.max(1, hotC - lower!)), edge = EDGE_SHARE * tank.litres;
    const between = (tank.litres * (1 - SENSOR_SHARE) + edge) / 2;
    return {hot: fallen > 0.02 ? Math.max(0, edge * (1 - fallen)) : between, hotC, coldC: lower!};
}

/** The top as the last run left it, cooled as fast as an idle tank's top may: `layersOf`'s
 *  `heldC`. Slower, and standing loss reads as hot water running out. A rising heat counter
 *  is a run, which mixes the tank, so the top starts again from its own reading. From the readings, so a
 *  restart changes nothing. */
export function heldTop(points: TankPoint[]): number | undefined {
    let held: number | undefined, last: TankPoint | undefined;
    for (const p of points) {
        if (!Number.isFinite(p.top)) continue;
        const ran = last && Number.isFinite(p.produced) && Number.isFinite(last.produced) && p.produced! - last.produced! > RAN_KWH;
        held = held === undefined || !last || ran ? p.top! : Math.max(p.top!, held - TOP_COOLING_K_PER_H * (p.t - last.t) / 3_600_000);
        last = p;
    }
    return held;
}

/** What the lower sensor reads over these layers while the border is near it: `layersOf` the other way. */
export function lowerC(tank: TankSpec, w: Layers): number {
    return Math.max(w.coldC, w.hotC - (1 - w.hot / tank.litres) * (w.hotC - tank.inletC) / (2 * SENSOR_SHARE));
}

/** Litres at 40 °C the layers give. */
export function layerLitres(tank: TankSpec, w: Layers): number {
    return w.hotC < MIX_C ? 0 : w.hot * (w.hotC - tank.inletC) / (MIX_C - tank.inletC);
}

/** Take `litres` (40 °C) out; returns those the tank could not give. */
function draw(tank: TankSpec, w: Layers, litres: number): number {
    if (!(litres > 0)) return 0;
    if (w.hotC < MIX_C) return litres;
    const perLitre = (w.hotC - tank.inletC) / (MIX_C - tank.inletC), want = litres / perLitre, got = Math.min(want, w.hot);
    const cold = tank.litres - w.hot;
    w.hot -= got;
    if (cold + got > 0) w.coldC = (w.coldC * cold + tank.inletC * got) / (cold + got);
    if (w.hot < 1) { w.hot = tank.litres; w.hotC = w.coldC; }
    return (want - got) * perLitre;
}

/** Heat with `kwh` toward `targetC`: the cold layer up to the hot one, then all of it. Returns the
 *  share of `kwh` it took to get there. */
function heat(tank: TankSpec, w: Layers, kwh: number, targetC: number): number {
    const perK = heatAt(tank, tank.inletC + 1), cold = tank.litres - w.hot;
    const toMeet = perK * cold / tank.litres * Math.max(0, w.hotC - w.coldC);
    if (kwh < toMeet) { w.coldC += kwh / (perK * cold / tank.litres); return 1; }
    const needed = toMeet + perK * Math.max(0, targetC - w.hotC), used = Math.min(kwh, needed);
    w.hotC += (used - toMeet) / perK;
    w.hot = tank.litres;
    w.coldC = w.hotC;
    return kwh > 0 ? used / kwh : 0;
}

export interface LayerInput {
    tank: TankSpec;
    now: Layers;
    charge: ChargeModel;
    /** Buy price per kWh and per slot from now, to the end of the known prices. */
    prices: number[];
    /** What a kWh of a run costs per slot where that is not the buy price: solar surplus. */
    runPrices?: number[];
    /** Added to a kWh of a run per slot: it moves the plan, never the costs it reports. */
    adders?: number[];
    /** Share of a run's electricity from surplus, per slot. */
    surplus?: number[];
    /** Heat drawn per slot, kWh. */
    draws: number[];
    maxC: number;
    care: {missed: number; low: number};
    /** Slots nobody is home in: water being low costs nothing there. */
    away?: boolean[];
    /** A run is on now, to `targetC` (planned where unknown). */
    running?: {targetC?: number};
    /** The tank is under the mode's minimum: a run now is the safety net's. */
    short?: boolean;
    /** No other run starts before this slot: the day's starts are used. */
    startFrom?: number;
    /** Litres the app shows now: the plan's litres start there. */
    litres?: number;
    /** The slots electricity is expensive in: a first run planned in one is put off while at least `litres`
     *  are left, as late as the expected use allows, or with `hope` until it is cheaper. */
    wait?: {expensive: boolean[]; litres: number; hope?: true};
    /** The earlier plan's runs still ahead, to score for the log. They never change the plan. */
    before?: Run[];
}

/** The cheapest plan from now. */
export function layerPlan(input: LayerInput): Plan {
    const {tank, charge, prices, draws, care} = input, n = prices.length, cop = Math.max(1, charge.cop);
    const kw = charge.kw ?? charge.heatPerHour / cop, perK = heatAt(tank, tank.inletC + 1);
    const pays = (k: number) => input.runPrices?.[k] ?? prices[k], adds = (k: number) => input.adders?.[k] ?? 0;
    const stored = (w: Layers) => perK * (w.hot * (w.hotC - tank.inletC) + (tank.litres - w.hot) * (w.coldC - tank.inletC)) / tank.litres;
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
    // Hot water is worth having on a day of free or negative prices too.
    const worth = Math.max(mean(prices), mean(prices.map(Math.abs)) / 4, 1e-3);
    const cheap = mean([...prices].sort((a, b) => a - b).slice(0, 8)), end = input.away?.[n - 1] ? 0 : Math.max(0, (mean(prices) + cheap) / 2);
    const missedKr = KWH_PER_LITRE / cop * worth * care.missed, lowKr = KWH_PER_LITRE / cop * worth * care.low;

    /** The tank through the known prices with these runs: what it costs, and into `trace` how it goes. */
    const cost = (runs: Run[], trace?: {litres: number[]; charges: PlannedCharge[]; missed: number[]}) => {
        const w = {...input.now};
        let to: number | undefined, sum = 0, next = 0, open: PlannedCharge | undefined;
        for (let k = 0; k < n; k++) {
            trace?.litres.push(layerLitres(tank, w));
            if (runs[next]?.start === k) {
                to = runs[next++].targetC;
                if (!(input.running && k === 0)) {
                    // It would be refused (leverDecision): the lower sensor is there already.
                    if (lowerC(tank, w) > to - BELOW_TARGET_K) return Infinity;
                    sum += START_KWH * worth;
                }
                if (trace) trace.charges.push(open = {start: k, end: k, targetC: to, heat: 0, electricity: 0, cost: 0, surplusShare: 0});
            }
            const missed = draw(tank, w, draws[k] / KWH_PER_LITRE);
            sum += missed * missedKr;
            trace?.missed.push(missed);
            if (to !== undefined) {
                const kwh = runRate(charge, stored(w)) * SLOT_H, share = heat(tank, w, kwh, to), el = share * kw * SLOT_H;
                sum += el * (pays(k) + adds(k));
                if (open) {
                    open.end = k + 1;
                    open.heat += share * kwh;
                    if (el > 0) open.surplusShare = (open.surplusShare * open.electricity + (input.surplus?.[k] ?? 0) * el) / (open.electricity + el);
                    open.electricity += el;
                    open.cost += el * pays(k);
                }
                if (w.hot >= tank.litres && w.hotC >= to - 1e-6) { to = undefined; open = undefined; }
            }
            w.hotC -= COOLING_K_PER_H * SLOT_H;
            w.coldC = Math.min(w.coldC, w.hotC);
            if (lowKr && !input.away?.[k]) sum += lowKr * Math.max(0, LOW_LITRES - layerLitres(tank, w));
        }
        trace?.litres.push(layerLitres(tank, w));
        return sum - Math.max(0, stored(w)) / cop * end;
    };
    const allowed = (k: number) => k >= (input.startFrom ?? 0) || (k === 0 && input.short === true);
    /** The start of the cheapest stretch a run long within [from, to). */
    const cheapest = (from: number, to: number) => {
        let at = -1, best = Infinity;
        for (let k = from; k + RUN_SLOTS <= to; k++) {
            if (!allowed(k)) continue;
            let sum = 0;
            for (let j = 0; j < RUN_SLOTS; j++) sum += pays(k + j) + adds(k + j);
            if (sum < best - 1e-9) { best = sum; at = k; }
        }
        return at;
    };
    /** The cheapest stretches a run after one at `start` could be in. */
    const later = (start: number) => {
        const out: number[] = [];
        for (let from = start + APART; from < n - RUN_SLOTS; from += STRETCH) {
            const at = cheapest(from, Math.min(n, from + STRETCH));
            if (at >= 0) out.push(at);
        }
        return out;
    };
    // A run under way whose stop is not known goes on past what the tank already is.
    const ahead = input.running ? TARGETS.filter((c) => c > input.now.hotC) : TARGETS;
    const targets = [...new Set((ahead.length ? ahead : [input.now.hotC]).map((c) => Math.min(c, input.maxC)))], laterC = Math.min(LATER_C, input.maxC);
    const starts = new Set<number>([0]);
    // Every slot: with one an hour, counted from now, the plan had other starts to choose from each quarter
    // and its next run jumped an hour or more 17 times a day.
    if (!input.running) for (let k = 1; k < n - 2; k++) starts.add(k);
    let runs: Run[] = [], best = input.running ? Infinity : cost(runs);
    const tried: {c: number; plan: Run[]}[] = [];
    const consider = (plan: Run[]) => {
        const c = cost(plan);
        if (Number.isFinite(c)) tried.push({c, plan});
        if (c < best - 1e-9) { best = c; runs = plan; }
    };
    for (const start of starts) {
        if (start < 0 || (!input.running && !allowed(start))) continue;
        const after = later(start);
        for (const targetC of input.running?.targetC !== undefined ? [input.running.targetC] : targets) {
            consider([{start, targetC}]);
            for (const second of after) consider([{start, targetC}, {start: second, targetC: laterC}]);
        }
    }
    const waits = input.wait && !input.running && runs.length && input.wait.expensive[runs[0].start] ? putOff(input.wait) : undefined;
    // Scored here: from here on the plan only gets the runs after the first two.
    const old = input.running ? undefined : input.before?.slice(0, 2), oldCost = old?.length ? cost(old) : undefined;
    const before = oldCost === undefined ? undefined
        : {...Number.isFinite(oldCost) ? {costsMore: oldCost - best} : {}};
    /** Puts a first run in expensive hours off: to the cheapest plan from a cheaper hour if the use until
     *  then is covered as well (with `hope` whatever the use), else to the last moment it is. Never past
     *  where fewer than `litres` are left: the wait ends there. */
    function putOff({expensive, litres, hope}: NonNullable<LayerInput['wait']>): Plan['waits'] {
        const first = runs[0].start, now = first === 0 ? {now: true as const} : {};
        const end = Math.min(n, runs[1]?.start ?? n, first + WAIT_SLOTS);
        const missed = (plan: Run[]) => {
            const trace = {litres: [], charges: [], missed: [] as number[]};
            return Number.isFinite(cost(plan, trace)) ? trace.missed.slice(0, end).reduce((a, b) => a + b, 0) : Infinity;
        };
        const unheated = {litres: [] as number[], charges: [], missed: []};
        cost([], unheated);
        const under = shown(unheated.litres, [], input.litres).slice(0, n).findIndex((l) => l < litres), low = under < 0 ? n : under;
        if (low <= first) return undefined;
        const most = missed(runs) + SAME_LITRES, covers = (plan: Run[]) => hope || missed(plan) <= most;
        const set = (plan: Run[]) => { runs = plan; best = cost(plan); };
        const later = tried.filter(({plan}) => plan[0].start > first && plan[0].start <= low);
        const cheaper = later.filter(({plan}) => !expensive[plan[0].start]).sort((a, b) => a.c - b.c).find(({plan}) => covers(plan));
        if (cheaper || (hope && low === n)) {
            set(cheaper?.plan ?? []);
            return now;
        }
        const plan = later.sort((a, b) => b.plan[0].start - a.plan[0].start || a.c - b.c).find(({plan}) => covers(plan))?.plan;
        if (!plan) return {use: true};
        set(plan);
        return {...now, use: true};
    }
    // The rest of the known prices: only to show and to leave room for, the first run is settled.
    for (let size = 2; runs.length === size && size < MAX_RUNS; size++) {
        const held = runs;
        for (const at of later(held[size - 1].start)) consider([...held, {start: at, targetC: laterC}]);
    }
    const trace = {litres: [] as number[], charges: [] as PlannedCharge[], missed: [] as number[]};
    cost(runs, trace);
    const first = trace.charges[0], startNow = !input.running && first?.start === 0;
    return {charges: trace.charges, stored: shown(trace.litres, trace.charges, input.litres).map((l) => l * KWH_PER_LITRE),
        cost: trace.charges.reduce((sum, c) => sum + c.cost, 0), shortfall: trace.missed.reduce((a, b) => a + b, 0) * KWH_PER_LITRE,
        startNow, rescue: startNow && input.short === true, ...before ? {before} : {}, ...waits ? {waits} : {}};
}

/** The plan's litres as the app counts them: from what it shows now until the first run ends, and rising through a
 *  run, where the layers have a jump as the cold water gets warm. */
function shown(litres: number[], charges: PlannedCharge[], now?: number): number[] {
    const out = [...litres], until = charges[0]?.start ?? litres.length - 1;
    if (now !== undefined) for (let k = 0; k <= until; k++)
        out[k] = litres[0] > 0 ? litres[k] * now / litres[0] : Math.max(0, now - (litres[0] - litres[k]));
    for (const c of charges) for (let k = c.start + 1; k < c.end; k++)
        out[k] = out[c.start] + (litres[c.end] - out[c.start]) * (k - c.start) / (c.end - c.start);
    return out;
}
