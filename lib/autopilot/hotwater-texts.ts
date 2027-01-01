/** Hot water Autopilot's words: the morning plan, the start of a run, the recap and the plan update. Pure. */
import {ShadowEntry, ChargeFacts, DailyPlan, ChargeEvent, planChanges} from './hotwater-plan';

const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

/** Translator: a locale key under `autopilot.hotwater_daily` and its `__token__` values. */
export type Translate = (key: string, tokens?: Record<string, string | number>) => string;

/** The local date before `date`. */
const dayBefore = (date: string) => new Date(Date.parse(`${date}T12:00:00Z`) - 24 * 3_600_000).toISOString().slice(0, 10);

/** Why a run came on top of the plan, as the morning message says it. Undefined when it took the
 *  place of a planned one, or when the cause is not known: then nothing is said about it. */
function extraCause(e: ChargeEvent): 'more_used' | 'reserve' | 'surplus' | 'more' | 'pump' | undefined {
    if (e.plan !== 'unplanned' || e.replaces !== undefined) return undefined;
    if (e.by === 'pump') return manualStart(e) ? 'more' : 'pump';
    if (e.reason === 'surplus') return 'surplus';
    return e.moreUsed ? 'more_used' : e.reason === 'reserve' || almostOut(e) ? 'reserve' : undefined;
}

/** One sentence per cause: "Extra heating yesterday at 08:45 and 13:30 due to higher use than usual." */
function extraRuns(events: readonly ChargeEvent[], today: string, t: Translate, time: (ms: number) => string,
                   dateOf: (ms: number) => string): string[] {
    const runs = [...events].sort((x, y) => x.at - y.at);
    return (['more_used', 'reserve', 'surplus', 'more', 'pump'] as const).flatMap((cause) => {
        const when = ([['yesterday', dayBefore(today)], ['today', today]] as const).flatMap(([key, date]) => {
            const times = runs.filter((e) => extraCause(e) === cause && dateOf(e.at) === date).map((e) => time(e.at));
            return times.length ? [t(`extra.${key}`, {times: list(times, t)})] : [];
        });
        return when.length ? [t(`extra.${cause}`, {when: list(when, t)})] : [];
    });
}

const list = (items: string[], t: Translate) => items.length > 1
    ? `${items.slice(0, -1).join(', ')} ${t('and')} ${items[items.length - 1]}` : items[0];

/** The morning message, worded through `t`. `time` gives a local HH:MM, `dateOf` a local date. */
export function dailyPlanText(d: DailyPlan, t: Translate, time: (ms: number) => string, money: Money,
                              shadow: boolean, events: readonly ChargeEvent[] = [],
                              dateOf: (ms: number) => string = () => ''): string {
    // One short paragraph (2026-11-23: ten lines were too long for the timeline): when it heats
    // and what it costs, the tank now, and only the runs the last message did not have, with the reason. The
    // full recap and plan go to the app log.
    const litres = d.nowLitres;
    const times = d.charges.map((c, i) => (d.chargeDates[i] === d.date ? time(c.at) : t('tomorrow_bare', {time: time(c.at)})));
    const parts = [d.dayType === 'away' && !times.length ? t('brief_away', {litres})
        : times.length ? t('brief', {times: list(times, t), cost: money(d.cost), litres}) : t('brief_none', {litres})];
    parts.push(...extraRuns(events.filter((e) => shadow || !e.shadow), d.date, t, time, dateOf));
    if (shadow) parts.push(t('shadow'));
    return parts.join(' ');
}

/** Money as the widgets write it (savings.ts `moneyText`). */
export type Money = (v: number) => string;

/** Under this, litres, hot water is almost out. */
const ALMOST_OUT_LITRES = 20;
/** More used today than expected by at least this, litres: half a shower, more than the estimate is off. */
export const MORE_USED_LITRES = 40;
/** A wait is worth telling about when it made the run at least this much cheaper. */
export const WAIT_PAID = 0.95;

/** A run started for a use ahead, not for its price or by the minimum. */
const forUse = (e: ChargeEvent) => e.by === 'autopilot' && (e.reason === 'before_use' || e.reason === 'room' || e.reason === 'loss');
const almostOut = (e: ChargeEvent) => forUse(e) && (e.litres ?? Infinity) < ALMOST_OUT_LITRES;

/** More hot water was turned on by somebody, in Homey, a Flow or on the heat pump: it did not start on its own. */
export const manualStart = (e: Pick<ChargeEvent, 'reason' | 'more' | 'asked'>) => e.reason === 'pump' && e.more === true && !e.asked;

/** The key of a start's short reason: what made it necessary, where that is known. Pure. */
export function startReason(e: ChargeEvent): string {
    if (manualStart(e)) return 'reason.more';
    if (almostOut(e)) return 'reason.almost_out';
    if (e.waited && (forUse(e) || e.reason === 'cheap')) return 'reason.lower_price';
    return e.moreUsed && forUse(e) ? 'reason.more_used' : `reason.${e.reason}`;
}

/** The charge message: a short reason and a detailed one (the Flow trigger's two tokens), worded
 *  through `t` (keys under `autopilot.hotwater_charge`). Pure. */
export function chargeText(e: ChargeEvent, t: Translate, time: (ms: number) => string, money: Money):
    {reason: string; detailedReason: string} {
    const m = Math.round(e.minutes ?? 0), duration = m < 60 ? t('duration_min', {m})
        : m % 60 ? t('duration', {h: Math.floor(m / 60), m: m % 60}) : t('duration_h', {h: m / 60});
    const run = {target: e.targetC ?? '?', duration, price: money(e.price ?? 0),
        share: Math.round((e.surplusShare ?? 0) * 100), litres: e.litres ?? '?',
        top: e.top ?? '?', stop: e.targetC ?? '?'};
    const detail = e.reason === 'pump' ? t(e.more ? 'detail.pump_more' : 'detail.pump', run)
        : e.late ? t('detail.legionella_late', run)
        : t(e.reason === 'surplus' || e.reason === 'legionella' ? `detail.${e.reason}` : 'detail.price', run);
    const from = e.plan === 'moved' ? e.plannedAt : e.replaces;
    const moved = from !== undefined ? t('plan.moved', {time: time(from)}) : '';
    const waited = e.waited ? t('detail.waited', {time: time(e.waited.at), price: money(e.waited.price)}) : '';
    // What is left explains a run for the use ahead, unless the time it moved or waited from does.
    const left = e.litres === undefined ? '' : e.reason === 'reserve' ? t('detail.left', run)
        : (e.moreUsed || (forUse(e) && e.need)) && !moved && !waited ? t('detail.left', run) : '';
    const planned = e.by === 'autopilot' && e.plan === 'as_planned' && !waited ? t('plan.as_planned') : '';
    const immersion = e.immersion ? t('detail.immersion', {at: Math.round(e.immersion.c), cap: e.immersion.capC}) : '';
    return {reason: t(startReason(e)), detailedReason: [left, moved, waited, detail, planned, immersion].filter((x) => x).join(' ')};
}

/** The hot water card's one line on a charge: how much it heats, and what made the time a good one. Pure. */
export function chargeShort(e: ChargeEvent, litres: number, t: Translate, money: Money): string {
    const run = {litres: Math.round(litres), price: money(e.price ?? 0), share: Math.round((e.surplusShare ?? 0) * 100)};
    const plain = e.by === 'pump' || e.reason === 'reserve' || e.price === undefined;
    return t(e.reason === 'surplus' && run.share > 0 ? 'short.surplus' : plain ? 'short.plain' : 'short.price', run);
}

/** The "Hot water heating started" trigger's tokens. A charge the pump started has no price of
 *  its own: it gets `slotPrice`, the price of the quarter it started in. An unknown target or
 *  price is null. Pure. */
export function chargeTokens(e: ChargeEvent, text: {reason: string; detailedReason: string}, slotPrice?: number) {
    const price = Number.isFinite(e.price) ? e.price! : slotPrice;
    return {reason: text.reason, detailed_reason: text.detailedReason, autopilot: e.by === 'autopilot',
        target_temperature: Number.isFinite(e.targetC) ? round(e.targetC!, 1) : null,
        price: price !== undefined && Number.isFinite(price) ? round(price, 3) : null};
}

/** The timeline line for a charge event. */
export function chargeLine(e: ChargeEvent, t: Translate, time: (ms: number) => string, money: Money,
                           shadow: boolean): string {
    const {reason, detailedReason} = chargeText(e, t, time, money);
    return `${t((e.shadow ?? shadow) && e.by === 'autopilot' ? 'title_would' : 'title', {reason})}\n${detailedReason}`;
}

/** The morning recap: the charges since the last morning plan, by local day ("Yesterday:",
 *  "Last night:" for this date's small hours, an older date if a morning was missed), oldest first. `dateOf` gives a local date,
 *  `today` is the morning's. */
export function recapLines(events: ChargeEvent[], t: Translate, time: (ms: number) => string, shadow: boolean,
                           dateOf: (ms: number) => string, today: string): string[] {
    const yesterday = dayBefore(today);
    const lines: string[] = [];
    let day: string | undefined;
    for (const e of [...events].sort((x, y) => x.at - y.at)) {
        const date = dateOf(e.at);
        if (date !== day) {
            day = date;
            lines.push(date === today ? t('recap.last_night') : date === yesterday ? t('recap.yesterday') : t('recap.on', {date}));
        }
        const plan = e.by === 'autopilot' && (e.plan === 'as_planned' || e.plan === 'moved') ? ` ${t(`recap.${e.plan}`)}` : '';
        lines.push(t((e.shadow ?? shadow) && e.by === 'autopilot' ? 'recap.would' : 'recap.item',
            {time: time(e.at), target: e.targetC ?? '?', reason: t(startReason(e))}) + plan
            + (e.immersion ? ` ${t('recap.immersion', {at: Math.round(e.immersion.c)})}` : ''));
    }
    return lines;
}

/** The plan update: why it was redone, each change with its reason, and the plan as it now
 *  stands. `before` is the plan the old prices give from the same tank and slot as `after`, so
 *  every change is the prices' doing. `t` reads `autopilot.hotwater_update`, `when` gives "14:15" or "tomorrow 03:45".
 *  Undefined when nothing ahead changed except charges in hours that had no price before:
 *  those are news for the next morning's recap and the charge message, not for a push. */
export function planUpdateText(before: DailyPlan, after: DailyPlan, from: number, t: Translate,
                               when: (ms: number, at?: boolean) => string, money: Money, shadow: boolean,
                               priceNow?: (at: number, minutes: number) => number | undefined): string | undefined {
    const changes = planChanges(before, after, from);
    if (!changes.some((c) => c.kind !== 'added' || c.now!.at < before.until)) return undefined;
    const reason = (c: ChargeFacts) => t(`reason.${c.reason}`);
    /** The first charge the update added or moved after `at`: what takes over. Not always cheaper
     *  per kWh; nearer the use it loses less heat on the way. */
    const takesOver = (at: number) => changes.filter((c) => c.kind === 'added' || c.kind === 'moved')
        .map((c) => c.now!).filter((c) => c.at > at).sort((x, y) => x.at - y.at)[0];
    const lines = [t(after.until > before.until ? 'title.new_prices' : 'title.revised')];
    for (const c of changes) {
        const now = c.now, was = c.was;
        if (c.kind === 'added') lines.push(t(now!.at >= before.until ? 'added_new_hours' : 'added',
            {time: when(now!.at), target: now!.targetC, price: money(now!.price), reason: reason(now!)}));
        else if (c.kind === 'moved') {
            // Revised prices: say what the old hours cost now, which is why it moved.
            const wasNow = priceNow?.(was!.at, was!.minutes);
            lines.push(wasNow !== undefined && Math.abs(wasNow - was!.price) > 0.01 * was!.price
                ? t('moved_repriced', {was: when(was!.at), time: when(now!.at), target: now!.targetC,
                    price: money(now!.price), wasPrice: money(was!.price), wasNow: money(wasNow)})
                : t('moved', {was: when(was!.at), time: when(now!.at), target: now!.targetC,
                    price: money(now!.price), wasPrice: money(was!.price)}));
        } else {
            const over = takesOver(was!.at);
            const why = over ? t('why.takes_over', {time: when(over.at, true), price: money(over.price)})
                : c.kind === 'dropped' ? t('why.covered') : now!.targetC > was!.targetC ? t('why.store_more') : t('why.needs_less');
            lines.push(c.kind === 'dropped' ? t('dropped', {time: when(was!.at), target: was!.targetC, why})
                : t('resized', {time: when(now!.at), target: now!.targetC, was: was!.targetC, why}));
        }
    }
    lines.push(t(after.untilDate === after.date ? 'cost' : 'cost_tomorrow', {cost: money(after.cost)}));
    if (shadow) lines.push(t('shadow'));
    return lines.join('\n');
}

/** One-line summary for the app log. */
export function summary(entry: ShadowEntry): string {
    const next = entry.next ? `next charge ${entry.next.at.slice(11, 16)} UTC to ${entry.next.targetC} °C`
        + ` (${entry.next.heat} kWh, ${entry.next.cost} kr)` : 'no charge planned';
    return `Autopilot hot water shadow: ${entry.litres} L, top ${entry.top ?? '?'} °C, ${entry.action}; ${next}; `
        + `${entry.horizon} slots ahead.`;
}
