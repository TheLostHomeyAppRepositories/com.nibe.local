/** What heating did and plans to do about the price, for the plan card, slot by slot. The shift is
 *  the price's part only (heating-status.ts `priceShift`), the one the card's headline reads: never
 *  the base offset, and the catch-up apart. Pure. */
import {FeedSnapshot, LiveEntry} from './live';
import {SHIFT_K, Translate, catchUpPart, priceShift, priceTrough} from './heating-status';
import {SLOT_MS} from './prices';

export interface HeatSlot {
    indoor?: number;
    /** The indoor temperature held, °C. */
    setpoint?: number;
    /** Above 0 heats more, below 0 eases off, K outdoors. Undefined: not known, or not steered. */
    shift?: number;
    /** What brings the house back to its set temperature, the same way round. */
    catchUp?: number;
}

/** The slots shifts are kept for: today and yesterday, with the clock change. */
export const SHIFT_SLOTS = 204;

export type KeptShift = Pick<LiveEntry, 'slot' | 'phase' | 'planned' | 'shift'>;

/** A saved slot's shift in its parts. A record from before `shift` was kept has only the whole and
 *  a phase, which names the price's part when there was one. */
export function shiftParts(live: KeptShift): HeatSlot | undefined {
    const whole = live.planned?.[0];
    if (live.shift !== undefined) return {shift: live.shift, catchUp: live.phase === undefined ? 0 : (whole ?? 0) - live.shift};
    if (!Number.isFinite(whole) || !live.phase) return undefined;
    return live.phase === 'holding' ? {shift: 0, catchUp: whole} : {shift: whole, catchUp: 0};
}

/** The plan from `slot` on, read from where now is: it was made at its own slot. `back` is
 *  when Away ends, and the temperature held again from then. */
export function planSlots(state: FeedSnapshot | undefined, slot: number, ahead: number, back?: {at: number; setpoint: number}): HeatSlot[] {
    if (!state || state.stopped) return Array.from({length: ahead}, () => ({}));
    const shift = priceShift(state), catchUp = catchUpPart(state);
    return Array.from({length: ahead}, (_, k) => {
        const i = state.slot === undefined ? -1 : slot - state.slot + k;
        return {indoor: state.indoor?.[i], setpoint: back && (slot + k) * SLOT_MS >= back.at ? back.setpoint : state.targets?.[i] ?? state.setpoint,
            // Comfort range Off, or no plan: nothing is shifted while it feeds.
            shift: state.neutral ? 0 : shift?.[i], catchUp: catchUp?.[i] ?? 0};
    });
}

export type StepKind = 'more' | 'less' | 'hold' | 'warm' | 'settle';

/** The price's part names a slot; where there is none, the catch-up does, as the Heating device's
 *  status does. A house already over its set temperature is not warming up to it. */
export function kindOf(s: HeatSlot): StepKind | undefined {
    if (s.shift === undefined) return undefined;
    if (Math.abs(s.shift) >= SHIFT_K) return s.shift > 0 ? 'more' : 'less';
    const c = s.catchUp ?? 0;
    if (Math.abs(c) < SHIFT_K || s.setpoint === undefined) return 'hold';
    if (c < 0) return 'settle';
    return s.indoor !== undefined && s.indoor > s.setpoint ? 'hold' : 'warm';
}

/** An hour in slots, and how many hours after a step count as following it. */
const SHORT = 4;

/** Why heating shifts in a step, from the prices known from slot `start` on. Undefined when they
 *  do not say: flat, or a step the prices around it do not explain. */
export function priceReasons(price: (slot: number) => number | undefined, start: number, end: number, t: Translate,
    on: (at: number) => string, when: (at: number) => string) {
    const series = (from: number, to: number) => Array.from({length: Math.max(0, to - from)}, (_, k) => price(from + k) ?? NaN);
    const average = (prices: number[]) => {
        const known = prices.filter(Number.isFinite);
        return known.reduce((a, b) => a + b, 0) / known.length;
    };
    const all = series(start, end), mean = average(all), trough = priceTrough(all);
    // The most expensive hour in [from, to), the one the chart marks; nothing when it is not clearly
    // above the average, so a smaller morning peak is named too.
    const peak = (from: number, to: number) => {
        let best: {from: number; price: number} | undefined;
        for (let k = from; k < to; k = 4 * Math.floor(k / 4) + 4) {
            const hour = average(series(k, Math.min(to, 4 * Math.floor(k / 4) + 4)));
            if (hour > (best?.price ?? -Infinity) + 1e-9) best = {from: k, price: hour};
        }
        return best && best.price > mean * 1.05 ? best.from : undefined;
    };
    const at = (slot: number) => ({time: on(slot * SLOT_MS)}), since = (slot: number) => ({time: when(slot * SLOT_MS)});
    return (kind: 'more' | 'less', from: number, to: number): string | undefined => {
        const during = average(series(from, to)), after = average(series(to, to + 4 * SHORT));
        if (kind === 'less') {
            const top = peak(from, to);
            if (top !== undefined) return t('peak', at(top));
            return after < during - 0.05 * Math.abs(during) ? t('lowerFrom', since(to)) : undefined;
        }
        const next = peak(to, to + 4 * SHORT);
        if (next !== undefined && next - to <= SHORT) return t('before_peak', at(next));
        if (trough && from < start + trough.to && to > start + trough.from) return t('lowest');
        return after > during + 0.05 * Math.abs(during) ? t('higherFrom', since(to)) : undefined;
    };
}
