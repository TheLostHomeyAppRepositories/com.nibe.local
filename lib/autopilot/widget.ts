/** The day a widget chart shows, local midnight to midnight, and its hour labels. Pure. */

/** Hour labels every `everyH` h, at their slot index from `start`, local time. */
export function ticks(start: number, slots: number, clock: (ms: number) => string, everyH = 6): {at: number; label: string}[] {
    // Stepped from the chart's start, which is local midnight: 00:00, 06:00, 12:00, 18:00.
    const out: {at: number; label: string}[] = [];
    for (let k = 0; k < slots; k += everyH * 4) out.push({at: k, label: clock(start + k * 15 * 60_000)});
    return out;
}

/** Today in local time as slots: its first slot and how many it has (96, or 92/100 on the day the
 *  clocks change). Both widget charts show exactly this day. */
export function todaySlots(slot: number, dayOf: (ms: number) => string, slotMs = 15 * 60_000): {from: number; n: number} {
    const today = dayOf(slot * slotMs);
    let from = slot;
    while (from > slot - 104 && dayOf((from - 1) * slotMs) === today) from--;
    let to = slot + 1;
    while (to < from + 104 && dayOf(to * slotMs) === today) to++;
    return {from, n: to - from};
}
