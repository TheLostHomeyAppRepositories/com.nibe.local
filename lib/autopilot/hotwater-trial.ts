/** TEMP(hw trial): the hot water trial on the maintainer's house (tasks/todo.md). Alternate days,
 *  working day with working day and day off with day off, B ("night heating plus top-ups",
 *  hotwater-strategies.ts) decides the hot water charges instead of Autopilot's planner (A). B
 *  goes through the same lever, start budget, rescues and orchestrator as A; only the decision
 *  differs. The days are scored offline (dev/trial-hot-water.mts) against the house water meter.
 *  Remove with the other TEMP code before release. Pure. */
import {DayType, HotwaterModel, LocalClock, profileFor} from './hotwater-learner';
import {DRAW_QUANTILE_BLEND, TankSpec, plannedHours} from './hotwater-planner';
import {Policy, SimCharge, SimSlot, nightTopUpPolicy, nightWindow, simulate} from './hotwater-strategies';
import {SLOT_MS} from './prices';

/** App setting: the local date the trial runs from. Absent (every install but the maintainer's,
 *  who sets it by hand with `homey api apps set-app-setting`): no trial, A every day. */
export const TRIAL_SETTING = 'autopilotHotwaterTrial';
/** The first day of the trial on the maintainer's house, for the offline scoring. */
export const TRIAL_FROM = '2026-12-01';
/** B plans this far ahead: a day and a half covers tonight's block and tomorrow's top-up, and keeps
 *  the forward roll cheap on the Homey. */
export const B_HORIZON_SLOTS = 144;

export type Arm = 'A' | 'B';

/** The arm for `date`: counting the days of the same day type from `from`, the 1st, 3rd, … are A
 *  and the 2nd, 4th, … B, so working days pair with working days and days off with days off. */
export function trialArm(from: string | undefined, date: string, dayTypeOf: (date: string) => DayType): Arm {
    if (!from || date < from) return 'A';
    const type = dayTypeOf(date);
    let n = 0;
    for (let d = from; d <= date; d = nextDate(d)) if (dayTypeOf(d) === type) n++;
    return n % 2 === 0 ? 'B' : 'A';
}

function nextDate(date: string): string {
    const t = Date.parse(`${date}T12:00:00Z`) + 24 * 3_600_000;
    return new Date(t).toISOString().slice(0, 10);
}

export interface BCharge {
    at: number;
    targetC: number;
    minutes: number;
    price: number;
    reason: 'reserve' | 'cheap' | 'before_use';
}

/** B's charges from `slot` over the known prices: B rolled forward on the tank as it is, the
 *  forecast draws standing in for the real ones. The first is due now when it starts at `slot`. */
export function bPlan(input: {slot: number; prices: Map<number, {price: number}>; clock: LocalClock; model: HotwaterModel;
    tank: TankSpec; storedKwh: number; reserveLitres: number; maxC: number; dayTypeOf: (ms: number) => DayType;
    runningToKwh?: number; noStartBefore?: number}): BCharge[] | undefined {
    const {model} = input;
    // Without a full tank model B can't plan: undefined hands the day back to A, rescues and all.
    if (!model.charge || !model.loss) return undefined;
    const slots: SimSlot[] = [];
    for (let k = input.slot; input.prices.has(k) && k < input.slot + B_HORIZON_SLOTS; k++) {
        const at = k * SLOT_MS, c = input.clock(at);
        slots.push({at, price: input.prices.get(k)!.price, draw: 0, hour: c.hour, date: c.date, dayType: input.dayTypeOf(at)});
    }
    if (!slots.length) return undefined;
    const byType = new Map<DayType, number[]>();
    const forecast = (k: number) => {
        const s = slots[k], p = profileFor(model, s.dayType);
        if (!p) return 0;
        const hours = byType.get(s.dayType) ?? byType.set(s.dayType, plannedHours(p, DRAW_QUANTILE_BLEND)).get(s.dayType)!;
        return hours[s.hour] * 0.25;
    };
    slots.forEach((s, k) => { s.draw = forecast(k); });
    const charges: SimCharge[] = [];
    simulate(slots, input.storedKwh, {tank: input.tank, charge: model.charge, loss: model.loss, reserveLitres: input.reserveLitres,
        maxC: input.maxC}, withinBudget(nightTopUpPolicy(), input.noStartBefore), forecast, charges, input.runningToKwh);
    return charges.map((c) => {
        const run = slots.slice(c.k, c.k + Math.max(1, c.slots));
        return {at: slots[c.k].at, targetC: Math.round(c.targetC * 2) / 2, minutes: Math.max(1, c.slots) * 15,
            price: run.reduce((a, s) => a + s.price, 0) / run.length,
            reason: c.rescue ? 'reserve' : nightWindow(slots, c.k) ? 'cheap' : 'before_use'};
    });
}

/** The day's start budget, as A's plan keeps it (hotwater-shadow.ts `startsResumeAt`): once it is
 *  used, no planned start before it resumes; a rescue still starts. */
function withinBudget(policy: Policy, noStartBefore: number | undefined): Policy {
    if (noStartBefore === undefined) return policy;
    return (v) => {
        const d = policy(v);
        return d && !d.rescue && v.slots[v.k].at < noStartBefore ? undefined : d;
    };
}
