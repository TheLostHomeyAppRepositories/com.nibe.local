/** Retrospective measurements from one pump. More hot water, hot-water
 * priority and reaching the stop are three different observations. */
import {MAX_SAMPLE_GAP, MINUTE} from './lib/hotwater-draw';
import {SLOT_MS} from '../lib/autopilot/prices';
import {MAX_C, MIN_C} from '../lib/autopilot/hotwater-plan';

export interface Tick {
    at: number;
    seq?: number;
    more?: number;
    prio?: number;
    bt6?: number;
    bt7?: number;
    stop62?: number;
}

const temperature = (v?: number): v is number => v != null && Number.isFinite(v) && v > 0 && v < 100;
const minutes = (a: number, b: number) => (b - a) / MINUTE;
const valid = (t: Tick) => (t.more === 0 || t.more === 1) && [10, 20, 30].includes(t.prio!) &&
    temperature(t.bt6) && temperature(t.bt7) && temperature(t.stop62);
function boundary(a: Tick, b: Tick) {
    if (a.seq != null && b.seq != null && b.seq <= a.seq) return 'restart';
    if (b.at - a.at > MAX_SAMPLE_GAP) return 'gap';
    if (!valid(a) || !valid(b)) return 'missing reading';
}

/** Keep all episodes for review, even when the start is missing or the
 * target was revised. Such episodes must not train a duration predictor. */
export function episodes(rows: Tick[]) {
    const runs = [];
    let open: number | undefined;
    for (let i = 0; i <= rows.length; i++) {
        const r = rows[i];
        if (r && (!Number.isSafeInteger(r.at) || i && r.at <= rows[i - 1].at))
            throw Error('Expected strictly increasing timestamps from one pump');
        if (r?.more === 1) { open ??= i; continue; }
        if (open == null) continue;
        const first = rows[open], target = first.stop62;
        const flags = new Set<string>();
        const switches: number[] = [];
        const stops: number[] = [];
        let reached: number | undefined;
        if (!open || rows[open - 1].more !== 0 || boundary(rows[open - 1], first)) flags.add('unknown onset');
        if (!temperature(target) || target < MIN_C || target > MAX_C) flags.add('outside ordinary range');
        if (open && rows[open - 1].prio === 20) flags.add('already heating');
        let interrupted = false;
        let delayMinutes: number | null = null;
        for (let k = open; k <= Math.min(i, rows.length - 1); k++) {
            const x = rows[k];
            const issue = k && boundary(rows[k - 1], x);
            if (issue) { flags.add(issue); interrupted = true; }
            if (!valid(x)) flags.add('missing reading');
            if (k < i && x.stop62 !== target) flags.add('target changed');
            if (x.prio === 20 && k < i && (k === open || rows[k - 1].prio !== 20)) {
                if (!switches.length && !interrupted && !flags.has('unknown onset') && !flags.has('already heating'))
                    delayMinutes = minutes(first.at, x.at);
                switches.push(x.at);
            }
            if (k > open && x.prio !== 20 && rows[k - 1].prio === 20) stops.push(x.at);
            if (switches.length && temperature(target) && temperature(x.bt6) && x.bt6 >= target) reached ??= x.at;
        }
        const start = switches[0];
        if (!r || r.more !== 0) flags.add('unknown end');
        if (start == null) flags.add('no hot-water priority');
        if (switches.length > 1 || (stops.length && stops[0] !== r?.at) || r?.prio === 20)
            flags.add('priority interrupted');
        if (reached == null) flags.add('original stop unconfirmed');
        const end = r?.more === 0 ? r.at : undefined;
        runs.push({on: first.at, target, switches, stops, reached, end, flags: [...flags],
            delayMinutes,
            priorityMinutes: start != null && end != null && !interrupted && !flags.has('priority interrupted')
                && !flags.has('unknown onset') && !flags.has('already heating') ? minutes(start, end) : null,
            readings: rows.slice(open, i)});
        open = undefined;
    }
    return runs;
}

type Point = {bt6: number; bt7: number; target: number};
type Example = Point & {remaining: number};
function quantile(values: number[], p: number) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.ceil(sorted.length * p) - 1];
}

/** Use the two probe deficits independently. A cold bottom and a warm top
 * need not behave like two tepid layers with the same average. A small ridge
 * penalty stabilises the fit when the two probes move together. */
export function estimate(history: Example[], x: Point) {
    if (history.length < 8) return;
    const mean = (fn: (e: Example) => number) => history.reduce((s, e) => s + fn(e), 0) / history.length;
    const lower = mean(e => e.target - e.bt6), top = mean(e => e.target - e.bt7);
    const time = mean(e => e.remaining);
    let aa = 25, bb = 25, ab = 0, ay = 0, by = 0;
    for (const e of history) {
        const a = e.target - e.bt6 - lower, b = e.target - e.bt7 - top;
        aa += a * a; bb += b * b; ab += a * b;
        ay += a * (e.remaining - time); by += b * (e.remaining - time);
    }
    const det = aa * bb - ab * ab;
    const a = (ay * bb - by * ab) / det, b = (by * aa - ay * ab) / det;
    const predicted = time + a * (x.target - x.bt6 - lower) + b * (x.target - x.bt7 - top);
    // A one-feature baseline with equal weights for BT6 and BT7. The
    // intercept and slope see the same training runs as the two-probe fit.
    const equal = time + (ay + by) / (aa + bb + 2 * ab) * (2 * x.target - x.bt6 - x.bt7 - lower - top);
    return {samples: history.length, equal: Math.max(0, equal), typical: quantile(history.map(e => e.remaining), 0.5),
        predicted: Math.max(0, predicted)};
}

function score(errors: number[]) {
    return {count: errors.length,
        meanAbsoluteMinutes: errors.length ? errors.reduce((s, e) => s + Math.abs(e), 0) / errors.length : null,
        overrun15: errors.filter(e => e > 15).length, early15: errors.filter(e => e < -15).length};
}

/** The switch away from water fell between the last busy observation and
 * the first idle one. Do not assign an ambiguous boundary to either side. */
export function reservation(at: number, predicted: number, lastBusy: number, firstIdle: number) {
    const earliest = Math.floor(lastBusy / SLOT_MS) + 1;
    const latest = Math.ceil(firstIdle / SLOT_MS);
    const reserved = Math.max(Math.floor(at / SLOT_MS) + 1, Math.ceil((at + predicted * MINUTE) / SLOT_MS));
    return {uncovered: Math.max(0, earliest - reserved), excess: Math.max(0, reserved - latest),
        ambiguous: earliest !== latest};
}

function totals(rows: ReturnType<typeof reservation>[]) {
    const sum = (key: 'uncovered' | 'excess') => rows.reduce((s, row) => s + row[key], 0);
    return {count: rows.length, ambiguous: rows.filter(r => r.ambiguous).length,
        uncovered: sum('uncovered'), excess: sum('excess')};
}

/** Freeze the prediction at the first observation on or after each checkpoint.
 * Eligibility for scoring can depend on the outcome. Issuing the prediction
 * cannot. Never use a later temperature, target revision or result to fit it. */
export function timingAudit(rows: Tick[]) {
    const runs = episodes(rows);
    const startPredictions = new Map<number, number>();
    const checkpoints = [0, 15, 30, 45].map(elapsed => {
        const history: Example[] = [];
        const errors: number[] = [], typical: number[] = [], reserved: number[] = [];
        const windows = () => new Array<ReturnType<typeof reservation>>();
        const carriedWindows = windows(), probeWindows = windows(), paddedWindows = windows();
        const subsetWindows = windows(), bufferedWindows = windows();
        const forecasts = [];
        const equal: number[] = [], countdown: number[] = [];
        for (const run of runs) {
            const start = run.switches[0];
            if (start == null) continue;
            const i = run.readings.findIndex(r => r.at >= start + elapsed * MINUTE);
            if (i < 0) continue;
            const seen = run.readings.slice(0, i + 1);
            const r = seen[i];
            if (run.flags.includes('unknown onset') || run.flags.includes('already heating') ||
                run.flags.includes('outside ordinary range') || seen.some((p, k) =>
                    !valid(p) || p.stop62 !== run.target || (p.at >= start && p.prio !== 20) ||
                    (k > 0 && boundary(seen[k - 1], p)))) continue;
            const point = {bt6: r.bt6!, bt7: r.bt7!, target: r.stop62!};
            const fit = estimate(history, point);
            const buffer = errors.length >= 8 ? Math.max(0, quantile(errors, 0.8)) : undefined;
            const remaining = !run.flags.length && run.end != null ? minutes(r.at, run.end) : null;
            if (fit) {
                if (!elapsed) startPredictions.set(run.on, fit.predicted);
                const initial = startPredictions.get(run.on);
                const carried = initial == null ? undefined : Math.max(0, initial - minutes(start, r.at));
                forecasts.push({on: run.on, at: r.at, ...fit, carried, buffer, remaining});
                if (remaining != null) {
                    const error = remaining - fit.predicted;
                    const assess = (prediction: number) => reservation(r.at, prediction,
                        run.readings[run.readings.length - 1].at, run.end!);
                    if (carried != null) carriedWindows.push(assess(carried));
                    probeWindows.push(assess(fit.predicted));
                    paddedWindows.push(assess(fit.predicted + 15));
                    if (buffer != null) {
                        subsetWindows.push(assess(fit.predicted));
                        bufferedWindows.push(assess(fit.predicted + buffer));
                    }
                    if (carried != null) countdown.push(remaining - carried);
                    equal.push(remaining - fit.equal);
                    typical.push(remaining - fit.typical);
                    errors.push(error);
                    if (buffer != null) reserved.push(error - buffer);
                }
            }
            if (remaining != null) history.push({...point, remaining});
        }
        return {elapsed, eligible: history.length, forecasts, typical: score(typical),
            equal: score(equal), countdown: score(countdown), probes: score(errors),
            buffered: score(reserved), sameSubset: score(errors.slice(8)),
            quarters: {countdown: totals(carriedWindows), probes: totals(probeWindows),
                extraQuarter: totals(paddedWindows), buffered: totals(bufferedWindows),
                sameSubset: totals(subsetWindows)}};
    });
    return {runs: runs.map(({readings, ...run}) => run), checkpoints};
}
