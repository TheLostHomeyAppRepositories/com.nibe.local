import {FLAG, Field} from './autopilot/history';
import {SHIFT_K} from './autopilot/heating-status';
import type {LiveEntry} from './autopilot/live';
import type {SavedPlan} from './autopilot/hotwater-controller';
import {SLOT_MS} from './autopilot/prices';
import {loadReadings} from './autopilot/store-file';

type TankReading = {slot: number; top?: number; charging?: boolean};
type HeatReading = Pick<LiveEntry, 'slot' | 'stopped' | 'planned' | 'phase' | 'expected'>;
type HeatLine = {slot: number; live?: HeatReading};
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const rounded = (n: number | undefined, digits = 2) => finite(n) ? Number(n.toFixed(digits)) : null;

/** A log line is supplementary. The pump's measured priority, never an old scheduled
 *  charge or a test run, decides which intervals actually heated water. */
export function recordedSlots(slots: number[], now: number, get: (slot: number) => Record<Field, number> | undefined,
    heating: Map<number, HeatReading>, tank: Map<number, TankReading>, water?: SavedPlan) {
    const charged = new Set(water?.charged);
    const starts = [...water?.pastStarts ?? [], ...water?.events?.filter(e => !e.shadow) ?? []];
    return slots.flatMap(slot => {
        const at = slot * SLOT_MS;
        if (at + SLOT_MS > now) return [];
        const v = get(slot);
        const live = heating.get(slot);
        const fed = v && !!(v.flags & FLAG.fedOutdoor);
        const offset = fed ? rounded(v.bt1 - v.te, 1) : null;
        const actual = (v && v.dhw > 0) || charged.has(slot) || tank.get(slot)?.charging;
        if (!v && !actual) return [];
        // Old records include the whole requested shift, including comfort corrections.
        // Its direction is known, but its purpose cannot be inferred from its sign.
        const shift = fed && !live?.stopped ? live?.planned?.[0] : undefined;
        const phase = !finite(shift) ? 'unknown' : live?.phase ??
            (Math.abs(shift) < SHIFT_K ? 'holding' : shift > 0 ? 'more' : 'less');
        const started = actual && starts.find(e => e.at >= at && e.at < at + SLOT_MS);
        const energy = (share?: number) => v && finite(v.pw) && finite(share) ? rounded(v.pw * share / 4000, 4) : null;
        return [{
            at, phase, offset, expected: fed ? rounded(live?.expected) : null,
            indoor: rounded(v?.ti), price: rounded(v?.price, 4), heatingKwh: energy(v?.heat),
            water: actual ? {kwh: energy(v?.dhw), top: rounded(tank.get(slot)?.top, 1), endTop: rounded(tank.get(slot + 1)?.top, 1),
                reason: started ? started.reason : null, targetC: started ? rounded(started.targetC, 1) : null} : null,
        }];
    });
}

export async function timelineForDay(slots: number[], now: number, get: (slot: number) => Record<Field, number> | undefined,
    heatFile?: string, tankFile?: string, water?: SavedPlan) {
    if (!slots.length) return [];
    const first = slots[0], end = slots[slots.length - 1] + 1;
    // The heating logger stamps the closing boundary, the tank logger stamps the start.
    const heat = new Map<number, HeatReading>();
    const tank = new Map<number, TankReading>();
    for (const {live} of await loadReadings<HeatLine>(heatFile, first, end + 1)) {
        if (live && live.slot >= first && live.slot < end) heat.set(live.slot, live);
    }
    for (const line of await loadReadings<TankReading>(tankFile, first, end + 1)) tank.set(line.slot, line);
    return recordedSlots(slots, now, get, heat, tank, water);
}
