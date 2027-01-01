import {SLOT_MS} from './autopilot/prices';

const KEEP_MS = 48 * 3_600_000;
/** Saved this often, and at each new slot: an install or a crash may stop the app without notice. */
const SAVE_MS = 5 * 60_000;
/** An older save means the app was off for minutes nobody counted: a new count starts. */
const RESUME_MS = 10 * 60_000;
/** More than any heat pump uses in RESUME_MS: the meter was set by hand. */
const MAX_KWH = 3;
/** The meter is saved in steps of 0.01 kWh, so it can come back this much lower. */
const STEP_KWH = 0.02;

export interface SavedUse {at: number; meter: number; start?: number; from?: {at: number; v: number}; slots: [number, number][]}

/** What the meter added in each 15-minute slot, the last two days, kept through a restart. */
export class LiveCounter {
    /** The slot counting began in (ms), seen in part only. */
    private start?: number;
    /** The first whole slot, and the meter there: every slot from here on is counted. */
    from?: {at: number; v: number};
    /** kWh per slot (slot start, ms). */
    slots = new Map<number, number>();
    private savedAt = -Infinity;

    /** Carry on from a save. What the meter rose since it belongs to the slot the save was made in. */
    resume(stored: unknown, meter: number, now: number) {
        const s = stored as SavedUse | undefined;
        if (!s || !Array.isArray(s.slots) || !(now >= s.at && now - s.at <= RESUME_MS)) return;
        const rise = meter - s.meter;
        if (!(rise >= -STEP_KWH && rise <= MAX_KWH)) return;
        this.start = s.start;
        this.from = s.from;
        this.slots = new Map(s.slots);
        const at = Math.floor(s.at / SLOT_MS) * SLOT_MS;
        if (rise > 0) this.slots.set(at, (this.slots.get(at) ?? 0) + rise);
    }

    /** Count `kwh`, which `meter` does not include yet. Returns what to save, when it is time. */
    note(kwh: number, meter: number, now: number): SavedUse | undefined {
        const at = Math.floor(now / SLOT_MS) * SLOT_MS;
        this.start ??= at;
        if (!this.from && at > this.start) this.from = {at, v: meter};
        const save = now - this.savedAt >= SAVE_MS || !this.slots.has(at) ? this.save(meter, now) : undefined;
        // A confirmed idle quarter counts toward coverage. Never infer idle from a missing sample.
        this.slots.set(at, (this.slots.get(at) ?? 0) + kwh);
        for (const k of this.slots.keys()) if (k < at - KEEP_MS) this.slots.delete(k);
        return save;
    }

    private save(meter: number, now: number): SavedUse {
        this.savedAt = now;
        return {at: now, meter, start: this.start, from: this.from,
            slots: [...this.slots].map(([at, kwh]) => [at, Math.round(kwh * 10_000) / 10_000])};
    }
}
