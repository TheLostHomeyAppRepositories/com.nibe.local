/** Hot water comfort: what Autopilot does when hot water runs low outside its plan. The same three
 *  names as heating's comfort range. The plan itself (learned use, prices, solar) is the same in
 *  all three; they differ in how much the plan keeps for a heavier day and in what happens below
 *  the minimum. Pure. */
import type {PresetId} from './presets';

export type HotwaterComfort = PresetId;
export const HOTWATER_COMFORT_STORE = 'autopilotHotwaterComfort';
/** Today's behaviour, so an owner who never chooses sees no change. */
export const DEFAULT_HOTWATER_COMFORT: HotwaterComfort = 'comfort';
export const HOTWATER_COMFORTS: HotwaterComfort[] = ['comfort', 'balanced', 'save'];
// Setup and the Flow cards offer all three (Balanced since 2026-12-10). assets/pair/setup.js
// repeats the list, as heating's RANGE_IDS: change both.

export interface ComfortRule {
    /** The planned day between the learned mean (0) and a heavier day (1); the planner's own
     *  default when undefined. */
    drawBlend?: number;
    /** The minimum (40 L) applies: the plan stays above it and heats at any price below it. */
    minimum: boolean;
    /** Below the minimum, heat for the use expected before the next planned heating and the
     *  minimum after it, not to the plan's own target. */
    rescueForUse: boolean;
    /** Below the minimum, heat right away only when hot water is expected to be used before the
     *  next planned heating; else wait for it (2026-12-07: a 21:15 rescue after the evening's last
     *  shower, with a cheap run already planned for 04:00). */
    rescueOnlyIfNeeded: boolean;
    /** Under this chance of a shower before the morning (`showerChance`), tonight is planned
     *  with no use: the hourly means' few litres made every mode heat at the evening price for a
     *  shower that seldom came (2026-12-20). */
    likely?: number;
    /** While electricity is expensive (above the day's average), a run is put off as long as at least
     *  `litres` are left: until the last moment that still covers the expected use, or with `hope`
     *  until it is cheaper, whatever is expected. Undefined heats as soon as the plan says so. In a replay of
     *  December, Balanced and Savings cost 3 and 4 % less than without, with 1.5 and 2 more short days a month. */
    wait?: {litres: number; hope?: true};
}

export const COMFORT_RULES: Record<HotwaterComfort, ComfortRule> = {
    // Today exactly: the default blend, the minimum, a full rescue.
    comfort: {minimum: true, rescueForUse: false, rescueOnlyIfNeeded: false},
    // A usual day, planned like Prioritize savings with no floor; below the minimum, heat only if
    // water is expected (or seen used) before the next planned heating, and then only enough for
    // that use and the minimum after it; the rest when it is cheap.
    balanced: {drawBlend: 0, minimum: true, rescueForUse: true, rescueOnlyIfNeeded: true, likely: 0.5, wait: {litres: 60}},
    // A usual day, no minimum: heats only when planned.
    save: {drawBlend: 0, minimum: false, rescueForUse: false, rescueOnlyIfNeeded: false, likely: 0.5, wait: {litres: 40, hope: true}},
};

export function hotwaterComfort(value: unknown): HotwaterComfort {
    return isHotwaterComfort(value) ? value : DEFAULT_HOTWATER_COMFORT;
}

/** Whether an asked-for value is one of the comforts. */
export function isHotwaterComfort(value: unknown): value is HotwaterComfort {
    return HOTWATER_COMFORTS.includes(value as HotwaterComfort);
}
