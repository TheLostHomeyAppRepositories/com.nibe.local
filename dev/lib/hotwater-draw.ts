/** Probe samples from the `hw.probes` syslog topic, for the offline run ledger and timing replay.
 *  Moved out of the app on 2026-12-20: nothing on the Homey reads it. */

export interface DrawProbe {
    at: number;
    bt6: number | null;
    bt7: number | null;
    charging: boolean | null;
}
export const MINUTE = 60_000;
export const MAX_SAMPLE_GAP = 90_000;

const valid = (t: unknown): t is number => typeof t === 'number' && t > 0 && t < 100;
export function validProbe(p: DrawProbe) {
    return Number.isSafeInteger(p.at) && p.at >= 0 && typeof p.charging === 'boolean' && valid(p.bt6) && valid(p.bt7);
}
