/** Read-only projections for the dashboard. Each comparison owns its own dates and currency. */
import {CostDay, dayTotals} from './cost-check';
import {MainStatus} from './orchestrator';
import type {TankView} from './hotwater-controller';
import {priceReasons} from './plan-steps';
import {expectedAhead} from './pump-card';
import {Translate} from './overview';
import {localDate, localMinutes, SLOT_MS, slotOf} from './prices';
import {dayHours} from './savings';

export interface Section {
    title?: string;
    rows?: [string, string][];
    text?: string;
    link?: {text: string; url: string};
}

export function forecastCheck(ledgers: {label: string; days: CostDay[]}[], now: number, zone: string,
    money: (v: number) => string, t: Translate) {
    const yesterday = localDate(now, zone, -1);
    const hours = dayHours(yesterday, at => localDate(at, zone));
    const difference = (actual: number, expected: number) => {
        const delta = Math.round((actual - expected) * 100) / 100;
        return delta === 0 ? t('equal') : t(delta < 0 ? 'below' : 'above', {value: money(Math.abs(delta))});
    };
    if (!ledgers.some(l => l.days.some(day => day.date === yesterday)))
        return {kind: 'dev', title: t('dev'), context: t('yesterday'), empty: t('autopilot.cost_check.empty')};
    const totals = ledgers.map(l => {
        const d = l.days.find(day => day.date === yesterday);
        if (!d || d.from !== hours[0] || d.until !== hours[hours.length - 1] + 3600000 ||
            d.expected.length !== hours.length || d.actual.length !== hours.length ||
            !d.actual.every(Number.isFinite) || !d.expected.every(Number.isFinite)) return undefined;
        return dayTotals(d);
    });
    let planned = 0, actual = 0;
    const sections: Section[] = ledgers.map(({label}, i) => {
        const v = totals[i];
        if (!v) return {title: label, text: t('partial')};
        actual += v.actual;
        planned += v.expected;
        const percent = v.expected > 0 ? ' · ' + Math.round(100 * (v.actual - v.expected) / v.expected) + '%' : '';
        return {title: label, rows: [[t('planned'), money(v.expected)], [t('actual'), money(v.actual)],
            [t('variance'), difference(v.actual, v.expected) + percent]]};
    });
    sections.push({text: t('forecast')});
    const complete = totals.length > 0 && totals.every(Boolean);
    return {kind: 'dev', title: t('dev'), context: t('yesterday'), sections,
        lead: complete ? difference(actual, planned) : t('partial'),
        sub: complete ? [t('actual') + ' ' + money(actual), t('planned') + ' ' + money(planned)].join(' · ') : undefined};
}

export function timeline(series: (number | undefined)[], slot: number, label: string, unit: string,
    clock: (ms: number) => string, t: Translate, reserve?: number) {
    if (series.filter(Number.isFinite).length < 2) return undefined;
    const ticks = Array.from({length: 5}, (_, i) => i ? clock((slot + i * (series.length - 1) / 4) * SLOT_MS) : t('now'));
    return {series, label, unit, ticks, reserve};
}

/** A busy day that adds less than this looks like the usual one. */
const BUSY_SHOWN_LITRES = 10;

/** The hot water tank across today, 00 to 24: litres recorded up to now and planned after it, when it
 *  heats, and per hour the litres used, still expected, and added by a busy day. Slot `now` holds the
 *  reading now on both lines, so they meet. */
export function tankDay(v: Pick<TankView, 'read' | 'plan' | 'forecast' | 'drawn' | 'slots' | 'busy'>,
    day: {from: number; n: number}, now: number, litres: number | undefined, clock: (ms: number) => string,
    words: {available: string; use: string; ran: string; usual: string; busy: string; manual: string}) {
    const at = (k: number) => Number.isFinite(v.read[k]) ? v.read[k] : undefined;
    const recorded = Array.from({length: day.n + 1}, (_, k) => k < now ? at(k) : k === now ? litres ?? at(k) ?? v.plan[k] : undefined);
    const series = Array.from({length: day.n + 1}, (_, k) => k < now ? undefined : k === now ? recorded[now] : v.plan[k]);
    if (![...recorded, ...series].some(Number.isFinite)) return undefined;
    const hours = Math.ceil(day.n / 4);
    const time = (h: number) => h >= hours ? '24:00' : clock((day.from + 4 * h) * SLOT_MS);
    const used = Array.from({length: hours}, (_, h) => 4 * h <= now ? v.drawn[h] : undefined);
    const expected = expectedAhead(v.forecast, hours, now), more = expectedAhead(v.busy, hours, now), extra = more.reduce((sum, l) => sum + l, 0);
    const heats: {from: number; to: number; time: string; planned?: true; manual?: true}[] = [];
    for (let k = 0; k < day.n; k++) {
        const slot = v.slots[k];
        if (!(k < now ? slot?.ran : slot?.charge !== undefined || (k === now && slot?.ran))) continue;
        const last = heats[heats.length - 1];
        // A run somebody asked for is one of its own, from when they did.
        if (last?.to === k && slot?.manual === undefined) last.to++;
        else heats.push({from: k, to: k + 1, time: clock(slot?.manual ?? (day.from + k) * SLOT_MS),
            ...slot?.ran ? {} : {planned: true}, ...slot?.manual === undefined ? {} : {manual: true}});
    }
    return {series, recorded, now, times: Array.from({length: hours}, (_, h) => time(h)), used, expected, heats,
        ...extra >= BUSY_SHOWN_LITRES ? {more, extra: '+' + Math.round(extra / 5) * 5 + ' L'} : {}, labels: words};
}

export function planCard(status: MainStatus, prices: {at: number; price?: number}[], now: number, zone: string,
    clock: (ms: number) => string, t: Translate, warmUp?: {from: number; to: number}) {
    const index = new Map(prices.map(p => [slotOf(p.at), p.price]));
    const price = (at: number) => index.get(slotOf(at));
    const nextDay = (at: number) => localDate(at, zone) !== localDate(now, zone);
    const when = (at: number) => nextDay(at) ? t('autopilot.hotwater_daily.tomorrow_bare', {time: clock(at)}) : clock(at);
    const on = (at: number) => nextDay(at) ? when(at) : t('at', {time: when(at)});
    const reason = priceReasons(slot => index.get(slot), slotOf(now), Math.max(slotOf(now), ...index.keys()) + 1, t, on, when);
    const events = status.events.map(e => {
        const current = e.at <= now;
        const time = current ? t('now') : when(e.at);
        const before = price(e.at - SLOT_MS), after = price(e.at);
        const change = before !== undefined && after !== undefined ? after - before : 0;
        const end = e.kind === 'hotwater' || e.open ? undefined : t('until', {time: when(e.until)});
        const why = current ? end : e.kind === 'hotwater' ? change < 0 ? t('lower') : end
            : e.kind === 'preheat' && warmUp && slotOf(e.at) < warmUp.to && slotOf(e.until) > warmUp.from ? t('beforeBack')
                : reason(e.kind === 'preheat' ? 'more' : 'less', slotOf(e.at), slotOf(e.until)) ?? end;
        const label = t('autopilot.day_plan.' + (e.kind === 'ease' ? 'less' : e.kind === 'preheat' ? 'more' : 'lane_hotwater'));
        const at = current ? time.toLowerCase() : nextDay(e.at) ? time : t('at', {time});
        const lead = current && e.kind === 'hotwater' ? t('autopilot.orchestrator.first.hotwater_now')
            : t(e.kind === 'hotwater' ? 'charge' : e.kind, {time: at});
        return {time, label, end, why, lead};
    });
    const first = status.events[0];
    const context = first && (nextDay(first.at) ? t('tomorrow') : localMinutes(first.at, zone) >= 1080 ? t('tonight') : t('today'));
    return {kind: 'plan', title: t('plan'), context, events,
        warning: status.failed ? t('autopilot.orchestrator.failed') : status.simulated ? t('autopilot.widget.test') : undefined,
        lead: events[0]?.lead ?? t('autopilot.orchestrator.none'), sub: events[0]?.why};
}
