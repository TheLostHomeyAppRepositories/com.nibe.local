import {Baseline, BASELINE_MIN_DAYS, SavingsDay, heatingKwh, isAutopilotDay, linkLowerTargets} from './savings';
import {ComfortDay} from './comfort-days';

export const SAVING_MIN_DAYS = 14;
export interface Ledger {
    role: 'heating' | 'hotwater';
    days: SavingsDay[];
    firstLive?: number;
    firstLiveDate?: string;
    baseline?: Baseline;
    comfort?: ComfortDay[];
    currency?: string;
}

const money = (x: number) => Math.round(x * 100) / 100;
const sum = <T>(xs: T[], value: (x: T) => number) => xs.reduce((a, x) => a + value(x), 0);
const kwh = (d: SavingsDay) => sum(d.tiers, v => v);
const valid = (d: SavingsDay) => Number.isFinite(d.cost) && Number.isFinite(kwh(d)) && kwh(d) >= 0;
const complete = (d: SavingsDay) => !d.missingHours && valid(d);
function usable(l: Ledger) {
    const b = l.baseline;
    return !!b && b.days >= BASELINE_MIN_DAYS && Number.isFinite(b.ratio) && b.ratio > 0 &&
        (l.role === 'heating' || (!!b.perLitreNoBoost && Number.isFinite(b.kwhPerLitre) && b.kwhPerLitre! > 0));
}

function eligible(l: Ledger, d: SavingsDay) {
    return !!l.firstLiveDate && d.date > l.firstLiveDate && complete(d) && isAutopilotDay(d)
        && !d.boost && Number.isFinite(d.mean) && d.mean > 0
        && (l.role === 'heating' ? kwh(d) > 0 : d.boost === false && Number.isFinite(d.litres) && d.litres! > 0);
}

/** Same energy at the old relative price for heating, with what an expensive day's lower target left out. Same draw at the old energy
 * per litre and relative price for water. Neither estimates a whole-house bill. */
function prior(l: Ledger, d: SavingsDay, heat = heatingKwh(d)) {
    const b = l.baseline!;
    return (l.role === 'heating' ? heat : d.litres! * b.kwhPerLitre!) * d.mean * b.ratio;
}

/** One pump, one currency. Only intersect dates for comparisons. Never discard recorded
 * use or spend just because a day was unsuitable for a comparison. */
export function monthReport(ledgers: Ledger[], month: string, today?: string) {
    const [year, number] = month.split('-').map(Number);
    const elapsed = !today ? undefined : month === today.slice(0, 7) ? Number(today.slice(8)) - 1
        : month < today.slice(0, 7) ? new Date(Date.UTC(year, number, 0)).getUTCDate() : 0;
    if (new Set(ledgers.map(l => l.currency).filter(Boolean)).size > 1) {
        throw new Error('Cannot combine ledgers in different currencies');
    }
    const sources = ledgers.map(l => ({...l, index: new Map(l.days.filter(d => valid(d) && (!today || d.date < today)).map(d => [d.date, d]))}));
    const dates = [...new Set(sources.flatMap(l => [...l.index.keys()]))].sort();
    const byDate = (date: string) => sources.flatMap(l => l.index.get(date) ?? []);
    const qualified = dates.filter(date => sources.every(l => {
        const d = l.index.get(date);
        return !!d && eligible(l, d);
    }));
    // Link across month boundaries after exclusions, including a boost on the water ledger.
    const heat = sources.find(l => l.role === 'heating');
    if (heat) for (const d of linkLowerTargets(qualified.map(date => heat.index.get(date)!))) heat.index.set(d.date, d);
    const active = qualified.filter(date => date.slice(0, 7) <= month);
    const current = dates.filter(d => d.slice(0, 7) === month);
    const compared = active.filter(d => d.slice(0, 7) === month);
    const observed = (date: string) => sum(byDate(date), d => d.cost);
    const reference = (date: string) => sum(sources, l => prior(l, l.index.get(date)!));
    const actual = sum(compared, observed);
    const thermal = compared.map(date => heat?.index.get(date)).filter((d): d is SavingsDay => !!d && Number.isFinite(d.old));
    // Both checks are of the price alone: the lower target's part is calculated, not a pattern to doubt.
    // Compare direction only on identical dates. The thermal model is a cross-check,
    // never a replacement for a missing baseline or a claimed confidence interval.
    const conflict = heat && usable(heat) && thermal.length >= SAVING_MIN_DAYS &&
        sum(thermal, d => d.old! - d.cost) * sum(thermal, d => prior(heat, d, kwh(d)) - d.cost) < 0;
    const expected = sources.every(usable) ? sum(compared, reference) : null;
    // The product's plausibility check. Keep increases visible.
    const byPrice = expected === null ? 0 : sum(compared, date => sum(sources, l => { const d = l.index.get(date)!; return prior(l, d, kwh(d)); }));
    const implausible = byPrice > 0 && (byPrice - actual) / byPrice > .3;
    const state = !current.length ? 'empty' : !sources.every(l => l.firstLiveDate) ? 'inactive'
        : !sources.every(usable) ? 'baseline' : active.length < SAVING_MIN_DAYS ? 'learning'
        : !compared.length ? 'excluded' : conflict ? 'unclear' : implausible ? 'review' : 'ready';
    const ready = state === 'ready';
    const before = ready && expected !== null ? money(expected) : null;
    const starts = sources.flatMap(l => l.firstLive === undefined ? [] : [l.firstLive]);
    const comfort = compared.flatMap(date => {
        const c = heat?.index.get(date)?.comfort ?? heat?.comfort?.find(c => c.date === date);
        return c && c.slots > 0 ? [{date, ...c}] : [];
    });
    const share = (rows: {slots: number; outside: number}[]) => rows.length ? 1 - sum(rows, c => c.outside) / sum(rows, c => c.slots) : null;
    const energy = sum(current, date => sum(byDate(date), kwh));
    const full = current.filter(date => byDate(date).length === sources.length && byDate(date).every(complete));
    const priced = full.flatMap(byDate).filter(d => Number.isFinite(d.mean));
    const units = sum(priced, kwh);
    return {
        firstLive: starts.length ? Math.max(...starts) : null,
        activeDays: active.length,
        saving: before === null ? null : {value: money(before - money(actual)), band: null},
        kwh: {used: money(energy), moved: null},
        comfort: {share: share(comfort), coolest: null, days: comfort.length, readings: sum(comfort, c => c.slots)},
        report: {
            state, minimum: SAVING_MIN_DAYS, currency: sources.find(l => l.currency)?.currency ?? null,
            recorded: money(sum(current, observed)), completeDays: full.length, elapsedDays: elapsed,
            compared: compared.length, observed: money(actual), before, modelDays: thermal.length,
            paidRate: units > 0 ? sum(priced, d => d.cost) / units : null,
            averageRate: units > 0 ? sum(priced, d => d.mean * kwh(d)) / units : null,
            parts: sources.map(l => ({
                role: l.role, baselineDays: l.baseline?.days ?? 0,
                lower: l.role === 'heating' && compared.some(date => l.index.get(date)?.lower !== undefined),
                recorded: current.some(date => l.index.has(date))
                    ? money(sum(current, date => l.index.get(date)?.cost ?? 0)) : null,
                saving: ready ? money(sum(compared, date => {
                    const d = l.index.get(date)!;
                    return prior(l, d) - d.cost;
                })) : null,
            })),
        },
        days: current.map(date => {
            const rows = byDate(date);
            return {
                date, complete: full.includes(date), compared: compared.includes(date),
                saving: ready && compared.includes(date) ? money(reference(date) - observed(date)) : null,
                kwh: money(sum(rows, kwh)), cost: money(observed(date)),
                comfortShare: share(comfort.filter(c => c.date === date)),
                live: rows.length === sources.length && rows.every(d => Number.isFinite(d.live))
                    ? money(Math.min(...rows.map(d => d.live!))) : null,
            };
        }),
    };
}
