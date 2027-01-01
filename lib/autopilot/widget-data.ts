/** Dashboard projections. No pump calls, planning or writes from a widget request. */
import {Translate} from './overview';
import {HeatSlot, StepKind, kindOf} from './plan-steps';
import {localDate, SLOT_MS} from './prices';
import {SavingsDay, dayHours, isAutopilotDay, linkLowerTargets, moneyText, withoutCost} from './savings';
import {dateFormat, dayLocale, numberFormat} from '../intl';

const HOUR = 4 * SLOT_MS;
type Sample = number | undefined;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

export type Run = {at: number; minutes: number};

export function observedRuns(slots: number[]): Run[] {
    const runs: Run[] = [];
    for (const slot of [...new Set(slots)].sort((a,b) => a - b)) {
        const last = runs[runs.length - 1], at = slot * SLOT_MS;
        if (last && last.at + last.minutes * 60000 === at) last.minutes += 15;
        else runs.push({at, minutes: 15});
    }
    return runs;
}

/** Hours in elapsed order, including both occurrences of a repeated hour. */
const calendars = new Map<string, number[]>();
export function localHours(date: string, zone: string) {
    const key = zone + date;
    let hours = calendars.get(key);
    if (!hours) {
        hours = dayHours(date, ms => localDate(ms, zone));
        if (calendars.size >= 36) calendars.delete(calendars.keys().next().value!);
        calendars.set(key, hours);
    }
    return hours;
}

/** Keep ISO codes for comparisons. Use the same Nordic display units as the companion app. */
export function widgetCurrency(code: string) {
    return ['SEK', 'NOK', 'DKK'].includes(code) ? 'kr' : code;
}

export interface EnergySource {
    role: 'heating' | 'hotwater';
    currency: string;
    days: SavingsDay[];
}

/** "21–27 Dec" as the language writes it. The app's TypeScript library predates `formatRange`, Homey's Node has it. */
function dayRange(lang: string, from: Date, to: Date): string {
    const format = dateFormat(dayLocale(lang), {timeZone:'UTC', day:'numeric', month:'short'}) as Intl.DateTimeFormat & {formatRange(a: Date, b: Date): string};
    return format.formatRange(from, to);
}

/** Fewer comparable days than this say more about the days than about Autopilot. */
const COMPARED_MIN_DAYS = 3;

const used = (d: SavingsDay) => sum(d.tiers);
const costKnown = (d: SavingsDay | undefined): d is SavingsDay => !!d && finite(d.cost) && d.tiers.every(finite);

/** The days Autopilot can be compared on, as the rows of the functions it ran that day. A function it
 *  did not run, or that was added later, costs the same either way and is left out. One it ran for part of the day, or with
 *  hours missing, leaves out the day. A legionella run counts: the heat pump would have made one too. */
function comparable(dates: string[], starts: Map<string, string>, row: (role: string, date: string) => SavingsDay | undefined) {
    return dates.flatMap(date => {
        const rows: {role: string; day: SavingsDay}[] = [];
        for (const [role, start] of starts) {
            const day = row(role, date);
            if (date < start || day && !day.live) continue;
            if (!costKnown(day) || day.missingHours || !isAutopilotDay(day) || !finite(day.overMean)) return [];
            rows.push({role, day});
        }
        return rows.length ? [rows] : [];
    });
}

interface CostPeriod {
    id: string;
    label: string;
    empty?: string;
    context?: string;
    lead?: string;
    sub?: string;
    /** Autopilot cost less. */
    good?: boolean;
    /** The figures as numbers, for the card to count between two periods. */
    total?: number;
    saved?: number;
    rows?: {name: string; role: string; amount: number; value: string; saved?: number; change?: string; changeText?: string}[];
    compared?: string;
}

/** What heating and hot water cost over whole days up to yesterday, and what the same electricity
 *  would have cost had the price been ignored (`overMean`). Every figure is a sum over the ledger. */
export function energyPeriods(sources: EnergySource[], now: number, zone: string, lang: string, t: Translate, helpUrl?: string) {
    if (!sources.length) return {kind:'cost', title:t('cost'), empty:t('autopilot.energy.no_functions')};
    const today = localDate(now, zone), yesterday = localDate(now, zone, -1);
    const currencies = [...new Set(sources.map(s => s.currency).filter(Boolean))];
    const currency = currencies[0] ?? '';
    // Whole crowns. A currency worth ten times as much needs its cents on a small amount.
    const digits = (v: number) => (widgetCurrency(currency) === 'kr' || Math.abs(v) >= 100 ? 0 : 2);
    const money = (v: number, d = digits(v)) => moneyText(v, d, lang, currency);
    const index = new Map(sources.map(s => [s.role as string, new Map(s.days.map(d => [d.date, d]))]));
    const row = (role: string, date: string) => index.get(role)?.get(date);
    const starts = new Map<string, string>(sources.flatMap(s => s.days.length ? [[s.role, s.days.reduce((a, d) => d.date < a ? d.date : a, today)] as const] : []));
    const first = [...starts.values()].sort()[0] ?? today;
    const day = (date: string) => new Date(Date.parse(date + 'T12:00:00Z'));
    const range = (from: string) => dayRange(lang, day(from), day(yesterday));

    const period = (id: string, start: string): CostPeriod => {
        const from = start > first ? start : first, label = t(id);
        const dates: string[] = [];
        for (let at = day(from); at <= day(yesterday); at = new Date(at.getTime() + 24 * HOUR)) dates.push(at.toISOString().slice(0, 10));
        const recorded = sources.map(s => dates.flatMap(date => { const d = row(s.role, date); return costKnown(d) ? [d] : []; }));
        if (currencies.length > 1) return {id, label, empty:t('mixed')};
        if (!recorded.some(days => days.length)) return {id, label, empty:t('firstDay')};

        const days = comparable(dates, starts, row);
        const heating = new Map(linkLowerTargets(days.flatMap(rows => rows.filter(r => r.role === 'heating').map(r => r.day))).map(d => [d.date, d]));
        // What each function cost and would have cost on those days.
        const compared = new Map(sources.map(s => [s.role as string, {paid:0, without:0}]));
        for (const {role, day} of days.flat()) {
            const c = compared.get(role)!;
            c.paid += day.cost;
            c.without += withoutCost(role, role === 'heating' ? heating.get(day.date)! : day);
        }
        const enough = days.length >= COMPARED_MIN_DAYS;
        const d = digits(sum([...compared.values()].map(c => c.without))), unit = 10 ** d;
        // Rounded as shown, so what each function saved adds up to the total.
        const saving = sources.map(s => { const c = compared.get(s.role)!; return Math.round((c.without - c.paid) * unit) / unit; });
        const saved = Math.round(sum(saving) * unit) / unit;
        const words = (v: number) => (v ? t(v > 0 ? 'costLess' : 'costMore', {value:money(Math.abs(v), d)}) : t('costSame'));
        // Rounded as shown, so the rows add up to the total.
        const costs = recorded.map(own => { const v = sum(own.map(d => d.cost)); return Number(v.toFixed(digits(v))); });
        const rows = sources.map((s, i) => ({name:t('report.' + s.role), role:s.role, amount:costs[i],
            value:recorded[i].length ? money(costs[i]) : '—',
            // One function alone saved what the card already says.
            ...enough && sources.length > 1 && saving[i] ? {saved:saving[i],
                change:(saving[i] > 0 ? '↓ ' : '↑ ') + money(Math.abs(saving[i]), d), changeText:words(saving[i])} : {}}));
        const ran = recorded.some(own => own.some(d => d.live));
        return {id, label, context:range(from), lead:money(sum(costs)), total:sum(costs), rows,
            ...enough ? {saved, good:saved > 0, sub:words(saved)}
                : ran ? {sub:t('comparedLater')} : {},
            ...ran ? {compared:t('comparedDays', {n:days.length, total:dates.length})} : {}};
    };
    return {kind:'cost', title:t('cost'), language:lang, help:helpUrl ? {text:t('savingsHelp'), url:helpUrl} : undefined,
        periods:[period('last7', localDate(now, zone, -7)), period('last30', localDate(now, zone, -30)), period('thisYear', today.slice(0, 4) + '-01-01')]};
}

export interface DaySignals {
    /** The hours of the day, and its slots. */
    hours: number[];
    slots: HeatSlot[];
    now: number;
    past: boolean;
    prices: Sample[];
    /** Electricity per hour, kWh: used, then planned. Undefined for a function that is not shown. */
    heating?: Sample[];
    hotwater?: Sample[];
    /** What the meters counted so far in the hour under way, kWh. */
    counted?: number;
    /** Indoor now, as the Heating device shows it. */
    indoor?: number;
    /** Hot water runs that happened, and those still to come or under way. */
    actual: Run[];
    ahead: Run[];
    clock: (at: number) => string;
    lang: string;
}

/** Hot water of a day as one list: what ran, then what is planned, a run under way only once. */
function waterRuns(actual: Run[], ahead: Run[]): Run[] {
    const out: Run[] = [];
    for (const {at, minutes} of [...actual, ...ahead].sort((a, b) => a.at - b.at)) {
        const last = out[out.length - 1], end = at + minutes * 60000;
        // A quarter or two without heating is the same run.
        if (last && at - (last.at + last.minutes * 60000) <= 2 * SLOT_MS)
            last.minutes = Math.max(last.minutes, (end - last.at) / 60000);
        else out.push({at, minutes});
    }
    return out;
}

/** One day of the plan card: price, what Autopilot does about it, the electricity used, and indoor
 *  against its target, on one time axis. Times that no longer line up with a clock change keep
 *  their elapsed order. */
export function signalDay(input: DaySignals, t: Translate) {
    const {hours, prices, slots, past, clock} = input;
    const n = hours.length, count = 4 * n, from = hours[0], end = from + n * HOUR;
    const cursor = past ? n : Math.max(0, Math.min(n, (input.now - from) / HOUR));
    const tenth = (v: Sample) => v === undefined ? undefined : Math.round(v * 10) / 10 + 0;
    const each = (key: 'indoor' | 'shift' | 'setpoint') => Array.from({length: count}, (_, k) => tenth(slots[k]?.[key]));
    const indoor = each('indoor'), shift = each('shift'), target = each('setpoint');
    const labels = hours.map(clock);
    const times = labels.map((label, i) => labels.indexOf(label) === labels.lastIndexOf(label) ? label :
        label + (labels.indexOf(label) === i ? ' (1)' : ' (2)'));

    const say = (kind?: StepKind) => kind && t(KIND_LABEL[kind]);
    const kinds = Array.from({length: count}, (_, k) => slots[k] && kindOf(slots[k]));
    // An hour is named by what most of it did.
    const doing = hours.map((_, i) => {
        const own = kinds.slice(4 * i, 4 * i + 4).filter((k): k is StepKind => !!k);
        const times = (kind: StepKind) => own.filter(k => k === kind).length;
        return say([...own].sort((a, b) => times(b) - times(a))[0]);
    });
    const nowSlot = Math.floor(4 * cursor);
    const reading = past ? undefined : tenth(input.indoor) ?? indoor.slice(0, nowSlot).filter(finite).pop();

    // The day's electricity, only when every hour of it is known.
    const uses = [input.heating, input.hotwater].filter((u): u is Sample[] => !!u);
    const done = uses.flatMap(u => u.slice(0, Math.floor(cursor)));
    const complete = uses.length > 0 && done.every(finite) && (past || cursor === n || finite(input.counted));
    const kwh = numberFormat(input.lang, {minimumFractionDigits: 1, maximumFractionDigits: 1})
        .format(sum(done.filter(finite)) + (past ? 0 : input.counted ?? 0));
    const used = !uses.length ? undefined : !complete ? t(done.some(finite) ? 'partial' : 'unavailable')
        : past ? kwh + ' kWh' : t('autopilot.savings.kwh_so_far', {kwh});

    const runs = waterRuns(input.actual, input.ahead).filter(r => r.at + r.minutes * 60000 > from && r.at < end)
        .map(r => r.at < from ? {at: from, minutes: r.minutes - (from - r.at) / 60000} : r);
    return {label:t(past ? 'yesterday' : 'today'), past, times:[...times, clock(end)], cursor, prices,
        heating:input.heating ?? [], hotwater:input.hotwater ?? [], used, complete, indoor, reading, shift, target,
        doing, doingNow:past ? undefined : say(kinds[nowSlot]), water: runs.map(r => ({at: (r.at - from) / HOUR, time: clock(r.at)})),
        hasData:[...prices,...uses.flat(),...indoor,...shift].some(finite) || runs.length > 0};
}

const KIND_LABEL: Record<StepKind, string> = {more: 'autopilot.day_plan.more', less: 'autopilot.day_plan.less', hold: 'autopilot.day_plan.holds',
    warm: 'autopilot.heating.status_name.warming_up', settle: 'autopilot.heating.status_name.coasting'};
