/** Offline, one decision at a time. No external forecasts, later readings or meter inputs. */
import {localClock} from '../lib/autopilot/hotwater-learner';
import {hotwaterShadowStep, ShadowEntry, ShadowSkip} from '../lib/autopilot/hotwater-plan';
import {DecisionSnapshot, decisionSnapshot, restoreSnapshot} from '../lib/autopilot/hotwater-snapshot';
import {SLOT_MS} from '../lib/autopilot/prices';
import {isDeepStrictEqual} from 'node:util';

export {restoreSnapshot};

export function replayWithInputs(s: DecisionSnapshot) {
    const input = restoreSnapshot(s);
    const result = hotwaterShadowStep(input);
    const actual = JSON.parse(JSON.stringify(decisionSnapshot(input, result, s.zone).observed));
    const audit = {slot: s.slot, match: isDeepStrictEqual(actual, s.observed), actual, expected: s.observed};
    return {input, result, audit};
}

export function replayDecision(s: DecisionSnapshot) {
    return replayWithInputs(s).audit;
}

export function uniqueSlots<T extends {slot: number}>(rows: T[]) {
    const slots = new Map<number, T>();
    const conflicts = new Set<number>();
    let duplicates = 0;
    for (const row of rows) {
        if (!Number.isSafeInteger(row?.slot)) throw Error('Invalid slot');
        if (conflicts.has(row.slot)) continue;
        if (!slots.has(row.slot)) slots.set(row.slot, row);
        else if (isDeepStrictEqual(row, slots.get(row.slot))) duplicates++;
        else {
            slots.delete(row.slot);
            conflicts.add(row.slot);
        }
    }
    const keys = [...slots.keys()].sort((a, b) => a - b);
    const gaps = keys.length ? keys[keys.length - 1] - keys[0] + 1 - keys.length : 0;
    return {slots, keys, gaps, duplicates, conflicts: conflicts.size};
}

/** Count consecutive quarters separately from the number of affected episodes. */
export function waitConflicts(rows: (ShadowEntry | ShadowSkip)[]) {
    const {slots, keys} = uniqueSlots(rows);
    const runs: {start: number; end: number; quarters: number}[] = [];
    for (const slot of keys) {
        const row = slots.get(slot)!;
        if ('skip' in row || row.action !== 'wait' || !row.next || !(Date.parse(row.next.at) <= slot * SLOT_MS)) continue;
        const last = runs[runs.length - 1];
        if (last && last.end + 1 === slot) {
            last.end = slot;
            last.quarters++;
        } else runs.push({start: slot, end: slot, quarters: 1});
    }
    return runs.map(r => ({from: new Date(r.start * SLOT_MS).toISOString(),
        through: new Date(r.end * SLOT_MS).toISOString(), quarters: r.quarters}));
}

/** Historical forecast audit. Compare against the pump estimate, never call this metered use.
 * Reject missing quarters and even short charges revealed only by the heat counter. */
export function auditCoast(rows: (ShadowEntry | ShadowSkip)[], zone: string, leadHours = 3) {
    const clock = localClock(zone);
    const {slots, keys, gaps, duplicates, conflicts} = uniqueSlots(rows);
    const errors: number[] = [];
    const evening: {date: string; error: number}[] = [];
    let noCounter = 0, changedCounter = 0, forecasts = 0;
    for (const k of keys) {
        const first = slots.get(k)!;
        if ('skip' in first) continue;
        const prediction = first.coast?.[leadHours - 1];
        if (prediction == null || !Number.isFinite(prediction)) continue;
        forecasts++;
        const end = k + leadHours * 4;
        let complete = true, measured = true, changed = false;
        for (let j = k; j <= end; j++) {
            const row = slots.get(j);
            if (!row || 'skip' in row || row.charging !== false || !Number.isFinite(row.litres)) {
                complete = false;
                break;
            }
            if (!Number.isFinite(row.produced)) measured = false;
            if (row.produced !== first.produced) changed = true;
        }
        if (!complete) continue;
        if (!measured) { noCounter++; continue; }
        if (changed) { changedCounter++; continue; }
        const error = prediction - slots.get(end)!.litres!;
        errors.push(error);
        const {date, hour, minute} = clock(end * SLOT_MS);
        if (hour === 22 && minute === 0) evening.push({date, error: Math.round(error)});
    }
    const mean = (a: number[]) => a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length * 10) / 10 : null;
    return {leadHours, slots: slots.size, gaps, duplicates, conflicts, forecasts, noCounter, changedCounter,
        scored: errors.length, bias: mean(errors), mae: mean(errors.map(Math.abs)),
        underByOver50: errors.filter(x => x < -50).length, overByOver50: errors.filter(x => x > 50).length, evening};
}
