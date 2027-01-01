/** The heat pump's minimum supply temperature while Away. An empty house cools below it, and so does
 *  the water in the heating system: the pump then counts degree minutes and starts, whatever outdoor
 *  temperature Autopilot sends, since its calculated supply never goes under the minimum (S1155, 20 °C,
 *  2026-12-24). So Autopilot lowers it to the Away temperature and puts the owner's back after. The
 *  curve still heats as before, also if the app stops. Pure; device.ts reads, writes and stores. */

/** The device store that keeps the record. */
export const MIN_SUPPLY_STORE = 'autopilotMinSupply';

export interface MinSupplyRecord {
    /** The owner's own minimum, °C. */
    was: number;
    /** Every value Autopilot wrote, saved before the write: one of these is its own to put back. */
    ours: number[];
    /** The pump has held Autopilot's value: the owner's showing again is a change, not a failed write. */
    held?: boolean;
    /** Changed by someone else while lowered: left alone until Away ends, and then too. */
    yielded?: boolean;
}

export interface MinSupplyStep {
    /** What to store first; undefined clears it. */
    record?: MinSupplyRecord;
    write?: number;
}

/** What to do about the minimum now: `current` as the pump reads, `away` the Away temperature, or
 *  undefined when Autopilot is not heating for Away. */
export function minSupplyStep(current: number, away: number | undefined, record: MinSupplyRecord | undefined): MinSupplyStep {
    if (away === undefined) {
        const ours = record && !record.yielded && record.ours.includes(current) && current !== record.was;
        return ours ? {record, write: record.was} : {};
    }
    if (!record) return current > away ? {record: {was: current, ours: [away]}, write: away} : {};
    if (record.yielded) return {record};
    const want = Math.min(record.was, away);
    if (current === want) return {record: record.held ? record : {...record, held: true}};
    if (!record.ours.includes(current) && (current !== record.was || record.held)) return {record: {...record, yielded: true}};
    return {record: {...record, ours: [...new Set([...record.ours, want])]}, write: want};
}

export function readMinSupply(stored: any): MinSupplyRecord | undefined {
    return stored && Number.isFinite(stored.was) && Array.isArray(stored.ours) ? stored : undefined;
}
