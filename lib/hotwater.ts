// Estimated litres of hot water.
//
// The pump reports tank TEMPERATURES, never a volume. NIBE added a hot-water volume figure to the
// myUplink tile in S-series firmware 4.4.7, but only for integrated-tank models and only in the
// cloud — that changelog names every new Modbus register it shipped and names none for this, and no
// S or F register map in the open-source datasets carries one. So the number is computed here or
// not at all.
//
// WHAT IT MEANS. V40: the litres of 40 °C water the heat now in the tank can still deliver, the
// same quantity NIBE prints on its own tank datasheets as "equivalent amount of hot water". It is a
// legal term (EU Ecodesign / EN 16147) and it is what an owner actually wants — 175 L at 55 °C is a
// lot more showering than 175 L. It therefore legitimately EXCEEDS the tank volume, and is not
// capped at it.
//
// WHERE THE VOLUME COMES FROM. The user, via the tank picker. The app cannot work it out: deriving
// it from the pump's delivered-energy counter was built, then tested against a real S1155-16 with a
// confirmed 176 L VPB 200, and measured 436 L. A charge ends only when the bottom sensor reaches
// its stop temperature, so hot water drawn during the charge just makes the charge run longer and
// that surplus heat is indistinguishable from tank volume. Across four charges the delivered energy
// ran 2.00x (+/-0.16) what the tank could hold. See docs/hot-water-estimate.md.

// The mix temperature V40 is defined against. Not configurable: it is what the standard says.
export const MIX_C = 40;

// Cold-water inlet. NIBE's own datasheets assume 10 °C — their VPB 200 (172 L) is published as
// 230 L of 40 °C water, and 230/172 is exactly (50−10)/(40−10). Used only until the tank's own
// lower sensor has been watched long enough to observe the real one (see learnedInletC).
export const DEFAULT_INLET_C = 10;

export const MIN_TANK_LITRES = 50;
export const MAX_TANK_LITRES = 1000;

// Litres of 40 °C water available, from the tank's size and its two temperature sensors.
//
// A SHARP BORDER between hot water above and cold below, which is what a stratified tank is: hot
// leaves from the top, cold enters at the bottom, and the two barely mix. Measured against a water
// meter on a VPB 200 (tasks/hotwater-estimate-bench.md) it is out by about 14 L across a draw and
// 22 L before a run, where the earlier model, a straight line between the two sensors, was out by
// 72 and 65 L: that line put lukewarm water between the sensors, so a shower barely moved it until
// the lower sensor had already gone cold, and then it fell to near zero with half a tank still hot.
//
// θ6 = how hot the lower sensor (BT6) is, from 0 at the inlet to 1 at the top sensor (BT7):
//   - θ6 ≥ 0.5: the border is still below BT6 and rising toward it as water is drawn, at
//     b = 2·B·(1 − θ6) of the volume from the bottom (0 with BT6 as hot as BT7, B as it reaches it).
//   - θ6 < 0.5: the border has passed BT6, and two sensors cannot see where it went. It is held at
//     B, which is where the meter put it on average. This is the estimate's one parameter.
//   - Then, with BT6 cold, BT7 falling off the temperature it held after the last run means the
//     border has reached the top: the figure ramps to zero as BT7 falls toward 40 °C. A tank only
//     just above 40 keeps a margin of half its headroom (at most 0.5 K) so the ramp cannot jump.
//     That needs the top temperature since the last run, `plateauC` (TopPlateau below); without it
//     the ramp starts from the current BT7, which only delays it.
// Everything above the border counts at BT7's temperature, everything below at BT6's, and water
// below 40 °C counts nothing. Once the hottest water is below 40 °C there is no 40 °C shower left.
export const BORDER_SHARE = 0.45;

export function usableLitres(
    litres: number, topC: number, lowerC: number, inletC = DEFAULT_INLET_C, plateauC?: number | null
): number | null {
    const span = MIX_C - inletC;
    // An inlet at or above the mix point makes the ratio meaningless (and divides by zero).
    if (!(span > 0) || !(litres > 0)
        || !Number.isFinite(topC) || !Number.isFinite(lowerC))
        return null;
    const hot = Math.max(topC, lowerC);
    if (hot <= MIX_C)
        return 0;
    const f40 = (t: number) => (t > MIX_C ? (t - inletC) / span : 0);
    const theta6 = Math.min(1, Math.max(0, (lowerC - inletC) / (topC - inletC)));
    let border = theta6 >= 0.5 ? 2 * BORDER_SHARE * (1 - theta6) : BORDER_SHARE;
    const top = Math.max(topC, Number.isFinite(plateauC) ? plateauC! : topC);
    const margin = Math.min(0.5, Math.max(0, (top - MIX_C) / 2));
    if (theta6 < 0.5 && top - MIX_C - margin > 0) {
        const fallen = Math.min(1, Math.max(0, (top - topC - margin) / (top - MIX_C - margin)));
        border += (1 - border) * fallen;
    }
    return litres * ((1 - border) * f40(hot) + (theta6 >= 0.5 ? 0 : border * f40(lowerC)));
}

// The top sensor's temperature since the last hot water run: reset to BT7 while the pump heats hot
// water, then allowed to fall no faster than an idle tank cools (0.25-0.5 K/h measured, median
// 0.34). A faster fall is hot water leaving, which is what usableLitres needs to tell apart. Saved, so
// an app restart carries on from it: started again from the current BT7, a nearly empty tank reads
// half full (28 Dec 2026: 49 L became 99 L).
export const TOP_COOLING_K_PER_H = 0.4;
// Written again once this far from what the saved value has cooled to: a few times a day.
const PLATEAU_SAVE_K = 0.5;

export type SavedPlateau = {topC: number; at: number};
const cooled = (from: SavedPlateau, at: number) => from.topC - TOP_COOLING_K_PER_H * Math.max(0, at - from.at) / 3_600_000;

export class TopPlateau {
    private plateauC: number | null = null;
    private at = 0;
    private saved?: SavedPlateau;

    restore(saved: unknown) {
        const {topC, at} = (saved ?? {}) as SavedPlateau;
        if (!Number.isFinite(topC) || !Number.isFinite(at)) return;
        this.saved = {topC, at};
        this.plateauC = topC;
        this.at = at;
    }

    /** What to save, when it has moved enough since the last save. */
    toSave(): SavedPlateau | undefined {
        if (this.plateauC === null || this.saved && Math.abs(cooled(this.saved, this.at) - this.plateauC) < PLATEAU_SAVE_K) return;
        this.saved = {topC: this.plateauC, at: this.at};
        return this.saved;
    }

    feed(at: number, topC: number | null, heating: boolean): number | null {
        if (topC === null || !Number.isFinite(topC))
            return this.plateauC;
        if (heating || this.plateauC === null)
            this.plateauC = topC;
        else
            this.plateauC = Math.max(topC, cooled({topC: this.plateauC, at: this.at}, at));
        this.at = at;
        return this.plateauC;
    }

    get(): number | null {
        return this.plateauC;
    }
}

// --- The tank the user picked -----------------------------------------------------------

export interface TankChoice {
    tankId: string;
    litres: number | null;
    // Only ever present as a carried-over override from a device configured before the inlet was
    // observed rather than asked for. ABSENT IS THE NORMAL CASE and must stay absent: writing a
    // default here would look exactly like an explicit answer and permanently suppress the
    // learned value.
    inletC?: number;
}

// What the user picked, validated. Pure and here rather than in the driver so it can be tested
// without a Homey runtime — the same reason capabilitySyncPlan() was split out of
// syncCapabilities().
export function cleanTankChoice(
    raw: any, tanks: {id: string; litres: number}[]
): TankChoice | undefined {
    if (!raw)
        return undefined;
    const inletRaw = Number(raw.inletC);
    // Below freezing is not a mains inlet, and at or above the mix point the estimate would divide
    // by zero. Anything else is dropped rather than defaulted — see the field comment.
    const override = Number.isFinite(inletRaw) && inletRaw >= 0 && inletRaw < MIX_C
        ? {inletC: inletRaw} : {};
    const tankId = String(raw.tankId ?? 'none');
    const known = tanks.find((tank) => tank.id === tankId);
    if (known)
        return {tankId: known.id, litres: known.litres, ...override};
    if (tankId === 'custom') {
        const litres = Number(raw.litres);
        if (Number.isFinite(litres) && litres >= MIN_TANK_LITRES && litres <= MAX_TANK_LITRES)
            return {tankId: 'custom', litres, ...override};
    }
    // "none" is a real answer, not a fallback: the app cannot derive the volume, so declining
    // simply means no estimate. An id the view offers that we do not recognise lands here too.
    return {tankId: 'none', litres: null, ...override};
}

// --- Learning the cold-water inlet ------------------------------------------------------
//
// The other half of the conversion, and asking for it was worse than useless: almost nobody knows
// their mains temperature, and a wrong answer skews every figure. It can be observed instead.
//
// The lower tank sensor sits above the cold feed, so after a deep draw it settles close to what is
// coming in. Its LOW-WATER MARK over a long window is therefore an estimate of the inlet — and a
// one-sided one: the sensor is above the very bottom and is only reached by a draw big enough to
// empty the tank, so the observed minimum is at or ABOVE the true inlet.
//
// THAT BIAS IS OPTIMISTIC, NOT CONSERVATIVE, which is the opposite of what it looks like. V40
// scales as (T − inlet)/(40 − inlet), and raising the inlet shrinks the denominator faster than the
// numerator — so an over-estimated inlet makes V40 read HIGH.
//
// The upper clamp is therefore doing real work rather than being a sanity check. Mains water is not
// 22 °C in a Swedish house; a minimum that high means the tank was never drawn far enough to see
// the inlet at all. Above the clamp we decline and fall back to NIBE's own 10 °C.
//
// Daily minima rather than a running minimum of everything: a single anomalous reading would
// otherwise pin the estimate for a month, and taking the minimum across days lets a genuinely
// warmer summer supply push the estimate back up as old days age out.
export const COLD_WINDOW_DAYS = 30;
export const MIN_INLET_C = 2;
export const MAX_INLET_C = 20;

export interface ColdSample {
    day: number;
    minC: number;
}

export function learnedInletC(samples: ColdSample[], today: number): number | null {
    const fresh = samples.filter((s) => today - s.day < COLD_WINDOW_DAYS);
    if (!fresh.length)
        return null;
    const low = Math.min(...fresh.map((s) => s.minC));
    if (!Number.isFinite(low) || low < MIN_INLET_C || low > MAX_INLET_C)
        return null;
    return Math.round(low * 10) / 10;
}

// Days since the epoch, in local time — the boundary only has to be consistent, not meaningful.
export function dayNumber(at: number): number {
    const d = new Date(at);
    return Math.floor((at - d.getTimezoneOffset() * 60_000) / 86_400_000);
}
