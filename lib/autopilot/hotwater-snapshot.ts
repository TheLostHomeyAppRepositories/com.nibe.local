/** Each quarter's decision inputs to syslog (`hw.decision`), on development builds only, replayed
 *  offline by dev/hw-replay.ts. No extra reads and no control effects. A snapshot contains
 *  just the prices and model seen by this slot, never the meter or later observations. */
import type {ShadowStep, ShadowStepInput} from './hotwater-plan';
import {DayType, localClock} from './hotwater-learner';
import {slotOf, SLOT_MS} from './prices';
import {devSyslogActive, publishHotwater} from '../dev-syslog';

export function decisionSnapshot(input: ShadowStepInput, result: ShadowStep, zone: string) {
    const {slot, now, model, tank, dayType, dayTypeOf, clock, prices, preheat, surplus,
        dueAt, usedWhileLow, previousLitres, noStartBefore, comfort, reserveLitres, rescueForUse, rescueOnlyIfNeeded,
        maxC, drawBlend, shortfallKrPerKwh, layers} = input;
    const date = clock(slot * SLOT_MS).date;
    const weekday = new Date(date).getUTCDay();
    const available = [];
    // The production planner stops at the first missing price. Bound telemetry work
    // independently and reject an overlong horizon rather than silently truncating it.
    for (let k = slot; prices.has(k); k++) {
        const p = prices.get(k)!;
        if (k - slot >= 200 || !Number.isFinite(p.price)) throw new Error('Unusable price horizon');
        available.push([p.price, p.spot, dayTypeOf ? dayTypeOf(k * SLOT_MS) : dayType, surplus?.get(k)]);
    }
    // Today's average price counts from midnight.
    const earlier: number[] = [];
    for (let k = slot - 1; earlier.length < 100 && prices.has(k) && clock(k * SLOT_MS).date === date; k--) earlier.push(prices.get(k)!.price);
    const forecast = model && {loss: model.loss, charge: model.charge, profiles: model.profiles, days: model.days,
        // weekdayEvening only compares earlier days sharing today's weekday.
        eveDays: model.eveDays?.filter(d => d.date < date && new Date(d.date).getUTCDay() === weekday)};
    return {schema: 1, zone, slot, now, tank, dayType, available, earlier, forecast,
        preheat: preheat && [...preheat].filter(k => k >= slot && k < slot + available.length),
        dueAt, usedWhileLow, previousLitres, noStartBefore, comfort, reserveLitres, rescueForUse, rescueOnlyIfNeeded,
        maxC, drawBlend, shortfallKrPerKwh, layers,
        observed: 'skip' in result ? {skip: result.skip} : {action: result.entry.action, next: result.entry.next,
            first: result.next?.at, cost: result.entry.cost, shortfall: result.entry.shortfall,
            waits: result.waits}};
}

export type DecisionSnapshot = ReturnType<typeof decisionSnapshot>;

export function logDecision(input: ShadowStepInput, result: ShadowStep, zone: () => string): void {
    if (!devSyslogActive()) return;
    try {
        publishHotwater('decision', decisionSnapshot(input, result, zone()));
    } catch {
        publishHotwater('decision', {slot: input.slot, unavailable: true});
    }
}

export function restoreSnapshot(s: DecisionSnapshot): ShadowStepInput {
    const {schema, zone, slot, now, tank, dayType, available, earlier, forecast, preheat,
        dueAt, usedWhileLow, previousLitres, noStartBefore, comfort, reserveLitres, rescueForUse, rescueOnlyIfNeeded,
        maxC, drawBlend, shortfallKrPerKwh, layers} = s;
    if (schema !== 1 || !Number.isSafeInteger(slot) || !now || !tank || typeof zone !== 'string'
        || !Array.isArray(available) || available.length > 200) throw Error('Unsupported or incomplete decision');
    const prices: ShadowStepInput['prices'] = new Map();
    const surplus = new Map<number, number>();
    const types = new Map<number, DayType>();
    available.forEach((row, i) => {
        if (!Array.isArray(row) || row.length !== 4) throw Error('Invalid price row');
        const [price, spot, type, solar] = row;
        if (typeof price !== 'number' || !Number.isFinite(price)
            || (spot != null && typeof spot !== 'number') || (solar != null && typeof solar !== 'number'))
            throw Error('Invalid market data');
        prices.set(slot + i, {price, spot: spot ?? undefined});
        if (solar != null) surplus.set(slot + i, solar);
        if (type != null) {
            if (type !== 'working' && type !== 'free' && type !== 'away') throw Error('Invalid day type');
            types.set(slot + i, type);
        }
    });
    // Older records have none.
    earlier?.forEach((price, i) => { if (Number.isFinite(price)) prices.set(slot - 1 - i, {price}); });
    if (types.size && types.size !== available.length) throw Error('Partial calendar');
    return {slot, now, tank, dayType, clock: localClock(zone), prices, surplus,
        dayTypeOf: types.size ? ms => types.get(slotOf(ms))! : undefined,
        model: forecast && {...forecast, away: []}, preheat: preheat && new Set(preheat),
        dueAt, usedWhileLow, previousLitres, noStartBefore, comfort, reserveLitres, rescueForUse, rescueOnlyIfNeeded,
        maxC, drawBlend, shortfallKrPerKwh, layers};
}
