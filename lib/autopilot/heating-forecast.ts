/** The heating plan's inputs from the history and the forecast: the wired BT1, the curve's view of
 *  input 1 and the forecast ahead. Pure. Moved here from the removed heating shadow (2026-12-07). */
import {ForecastSlot} from './planner';
import {curveInput} from './actuator';
import {FLAG, History} from './history';
import {WiredModel, wiredModel} from './outdoor';

/** 24 h: today's prices and, after 13:00, tomorrow's. */
export const HORIZON = 96;

/** The wired BT1 against the recorded outdoor temperature over the history (outdoor.ts). */
export function wiredOf(history: History): WiredModel | undefined {
    return wiredModel(history.range().map((slot) => {
        const v = history.get(slot)!;
        // A fed slot's input 1 is the feed, not the wired sensor: it would pull the offset.
        return {slot, te: v.te, bt1: v.flags & FLAG.fedOutdoor ? NaN : v.bt1};
    }));
}

/** The curve's filtered view of input 1 after the last slot, from the last 4 h. */
export function curveViewOf(history: History): number | undefined {
    let x: number | undefined;
    for (const slot of history.range().slice(-16)) {
        const bt1 = history.get(slot)!.bt1;
        if (Number.isFinite(bt1)) x = x === undefined ? bt1 : curveInput(x, bt1);
    }
    return x;
}

/** The forecast from `from` on, as long as there is weather for it: outdoor corrected by what
 *  the wired sensor taught (outdoor.ts), and the price where known, else the last one known
 *  (flat: no shifting on a guess), else 1. `gains`, the house's daily profile per slot, kW, only
 *  once it has earned a place in plans (house.ts `profileReady`). */
export function heatingForecast(from: number, weather: Map<number, {te: number; gtiS: number; gtiE: number; gtiW: number}>,
                               prices: Map<number, {price: number; spot?: number}>, correction: (slot: number) => number,
                               n = HORIZON, gains?: (slot: number) => number): ForecastSlot[] {
    const out: ForecastSlot[] = [];
    let price = [...prices.entries()].filter(([s]) => s < from).sort((a, b) => b[0] - a[0])[0]?.[1].price ?? 1;
    for (let k = 0; k < n; k++) {
        const w = weather.get(from + k);
        if (!w || ![w.te, w.gtiS, w.gtiE, w.gtiW].every(Number.isFinite)) break;
        price = prices.get(from + k)?.price ?? price;
        const spot = prices.get(from + k)?.spot;
        out.push({te: w.te + correction(from + k), sun: w.gtiS, sunE: w.gtiE, sunW: w.gtiW, price, ...(spot === undefined ? {} : {spot}),
            ...(gains ? {gains: gains(from + k)} : {})});
    }
    return out;
}
