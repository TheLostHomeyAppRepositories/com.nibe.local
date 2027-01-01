/** Heating setup's Expensive days: the last days' prices, where the price limit starts, and what
 *  Prioritize savings would have done over them. With a device from its own history and house model; in
 *  pairing from Homey Energy's prices alone. Rule: autopilot/expensive-days.ts. */
import {dateFormat, dayLocale, numberFormat} from './intl';
import {pricesFor} from './gateway-prices';
import {SLOT_MS, localDate, slotOf} from './autopilot/prices';
import {DEFAULT_DAYS, EXPENSIVE_TARGET_DEFAULT, ExpensiveSettings, defaultLimit, isExpensive, limitStep, priceDays, shownAverage} from './autopilot/expensive-days';
import {PreviewDay, PreviewHouse, balancedSaving, plannedIndoor, previewLower} from './autopilot/expensive-preview';
import {PROFILE_LIMITS} from './autopilot/live';
import {dayCostText} from './autopilot/energy';
import {widgetCurrency} from './autopilot/widget-data';

/** The days shown, and those asked of Homey Energy where the history lacks them. */
const DAYS = 30;
const FETCHED = 14;
/** The example: this many days, the most expensive one third. */
const EXAMPLE = 4;
const KEEP_MS = 10 * 60_000;

export interface PastDay {
    date: string;
    average: number;
    costs: boolean;
    /** Per slot; `te` where the history has the outdoor temperature. */
    prices: number[];
    te?: number[];
    busy?: boolean[];
}

export interface ExpensiveSource {
    /** The history's days before today, oldest first. */
    past(today: string, days: number, timeZone: string): PastDay[];
    house(): PreviewHouse | undefined;
    home(): number;
    settings(): ExpensiveSettings | undefined;
}

export class ExpensiveSetup {
    private kept?: {at: number; date: string; days: Promise<PastDay[]>};
    private balanced?: {key: string; saving: Promise<number>};
    private planned?: {key: string; indoor: Promise<number[]>};

    private generation = 0;
    private latestEstimate = 0;

    constructor(private readonly homey: any, private readonly source?: ExpensiveSource) {}

    /** Repair visits must be able to cancel independently of other visits and live control. */
    visit() { return new ExpensiveSetup(this.homey, this.source); }

    cancel() {
        this.generation++;
        this.kept = undefined;
        this.balanced = undefined;
        this.planned = undefined;
    }

    /** The last days with prices, oldest first. */
    private days(): Promise<PastDay[]> {
        const timeZone = this.homey.clock.getTimezone(), today = localDate(Date.now(), timeZone);
        if (this.kept && this.kept.date === today && Date.now() - this.kept.at < KEEP_MS) return this.kept.days;
        const generation = this.generation;
        const read = async () => {
            const days = new Map((this.source?.past(today, DAYS, timeZone) ?? []).map((d) => [d.date, d]));
            const book = pricesFor(this.homey);
            const missing = Array.from({length: FETCHED}, (_, k) => localDate(Date.now(), timeZone, -1 - k)).filter((date) => !days.has(date));
            // The Energy gateway serializes calls. Leave room for live prices between these.
            for (const date of missing) {
                if (generation !== this.generation) break;
                const {slots, costsApplied} = await book.day(date);
                const [day] = priceDays(slots.map((s) => ({slot: s.slot, price: s.price, costs: costsApplied})), timeZone).filter((d) => d.date === date);
                if (day) days.set(date, {...day, prices: slots.map((s) => s.price)});
            }
            return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
        };
        const days = read();
        this.kept = {at: Date.now(), date: today, days};
        days.catch(() => { if (this.kept?.days === days) this.kept = undefined; });
        return days;
    }

    /** The price limit to start from: the home's own days, or a plain figure for the currency without them. */
    async startSettings(): Promise<ExpensiveSettings | undefined> {
        const limit = defaultLimit((await this.days()).map((d) => d.average));
        return limit === undefined ? undefined : {limit, target: EXPENSIVE_TARGET_DEFAULT};
    }

    private range(days: PastDay[], from: number, to: number): string {
        const at = (k: number) => new Date(`${days[k].date}T12:00:00Z`);
        const format = dateFormat(dayLocale(this.homey.i18n.getLanguage()), {day: 'numeric', month: 'long', timeZone: 'UTC'});
        // In the TypeScript library from ES2021, in Node long before it.
        const text = (format as unknown as {formatRange(a: Date, b: Date): string}).formatRange(at(from), at(to));
        return text.replace(/(\d\.?)\s*–\s*(?=\d)/u, days[from].date.slice(0, 7) === days[to].date.slice(0, 7) ? '$1–' : '$&');
    }

    /** Where the example starts: two days before the most expensive day. */
    private exampleFrom(days: PastDay[]): number {
        const top = days.reduce((best, d, k) => (d.average > days[best].average ? k : best), 0);
        return Math.max(0, Math.min(top - 2, days.length - EXAMPLE));
    }

    async prices() {
        const generation = this.generation;
        const info = await pricesFor(this.homey).info().catch(() => undefined);
        if (generation !== this.generation) throw new Error('Setup closed');
        const currency = info?.currency ?? '';
        const days = await this.days();
        if (generation !== this.generation) throw new Error('Setup closed');
        const averages = days.map((d) => d.average);
        const small = widgetCurrency(currency) === 'kr' || !currency;
        const settings = this.source?.settings();
        const start = await this.startSettings();
        const day = dateFormat(dayLocale(this.homey.i18n.getLanguage()), {day: 'numeric', month: 'short', timeZone: 'UTC'});
        const from = this.exampleFrom(days);
        return {
            dynamic: info?.dynamic ?? days.length > 0,
            unit: widgetCurrency(currency), step: averages.length ? limitStep(averages) : small ? 0.1 : 0.01,
            limit: settings?.limit ?? start?.limit ?? (small ? 3 : 0.3),
            target: settings?.target ?? EXPENSIVE_TARGET_DEFAULT,
            // Without fees and tax on any of the latest days, the limit compares spot prices.
            costs: !days.length || days[days.length - 1].costs,
            days: days.map((d) => ({label: day.format(new Date(`${d.date}T12:00:00Z`)), average: shownAverage(d.average)})),
            title: days.length ? this.range(days, 0, days.length - 1) : '',
            ...days.length >= EXAMPLE ? {example: {from, title: this.range(days, from, from + EXAMPLE - 1),
                prices: days.slice(from, from + EXAMPLE).map((d) => hourly(d.prices).map((v) => Math.round(v * 1000) / 1000))}} : {},
        };
    }

    /** The days as the house model runs them. A day without outdoor temperatures (Homey was off) takes
     *  the nearest earlier day's; undefined where more than a fifth lack them. */
    private modelled(days: PastDay[]): PreviewDay[] | undefined {
        const known = days.filter((d) => d.te);
        if (known.length < DEFAULT_DAYS || known.length < days.length * 0.8) return undefined;
        let te = known[0].te!;
        return days.map((d) => {
            te = d.te ?? te;
            return {date: d.date, average: d.average,
                slots: d.prices.map((price, k) => ({te: te[Math.min(k, te.length - 1)], sun: 0, price, ...d.busy?.[k] ? {busy: true} : {}}))};
        });
    }

    /** What Prioritize savings would have saved and held at `limit` and `target`; undefined without a house
     *  model or the outdoor temperatures. The first call plans every day once, seconds on a Homey. */
    async estimate({limit, target}: ExpensiveSettings) {
        const generation = this.generation, request = ++this.latestEstimate;
        const house = this.source?.house(), home = this.source?.home() ?? NaN;
        const days = await this.days(), modelled = house && this.modelled(days);
        if (generation !== this.generation || !house || !modelled || !Number.isFinite(home)) return undefined;
        const key = JSON.stringify([this.kept?.date, home, house.house]);
        if (this.balanced?.key !== key) {
            const run = async () => {
                let sum = 0;
                for (const day of modelled) {
                    if (generation !== this.generation) return 0;
                    sum += balancedSaving(house, day, home, PROFILE_LIMITS.balanced);
                    await new Promise((resolve) => { setImmediate(resolve); });
                }
                return sum;
            };
            const kept = {key, saving: run()};
            this.balanced = kept;
            kept.saving.catch(() => { if (this.balanced === kept) this.balanced = undefined; });
        }
        const balanced = await this.balanced.saving;
        if (generation !== this.generation || request !== this.latestEstimate) return undefined;
        const p = previewLower(house, modelled, home, target, (d) => isExpensive(d.average, limit));
        const language = this.homey.i18n.getLanguage(), currency = (await pricesFor(this.homey).info()).currency ?? '';
        const text = (saving: number) => `${dayCostText(Math.max(0, saving), language, currency)} (${numberFormat(language,
            {style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1}).format(Math.max(0, saving) / Math.max(1e-9, p.cost))})`;
        return {mean: Math.round(p.mean * 10) / 10, saving: text(balanced + p.lower), balanced: text(balanced)};
    }

    /** The example's indoor temperature per hour, as heating would have planned those days. Kept while the
     *  same days are expensive. Undefined as `estimate` is. */
    async example({limit, target}: ExpensiveSettings): Promise<{indoor: number[]} | undefined> {
        const house = this.source?.house(), home = this.source?.home() ?? NaN;
        const generation = this.generation;
        const days = await this.days(), modelled = house && this.modelled(days);
        if (generation !== this.generation || !house || !modelled || !Number.isFinite(home) || days.length < EXAMPLE) return undefined;
        // The day before it too: the house does not start the first one at rest.
        const from = this.exampleFrom(days), lead = Math.max(0, from - 1), shown = modelled.slice(lead, from + EXAMPLE);
        const expensive = (d: PreviewDay) => isExpensive(d.average, limit);
        const key = JSON.stringify([this.kept?.date, home, house.house, target, shown.map(expensive)]);
        if (this.planned?.key !== key) {
            const kept = {key, indoor: plannedIndoor(house, shown, home, target, expensive, PROFILE_LIMITS.save, () => generation === this.generation && this.planned?.key === key)};
            this.planned = kept;
            kept.indoor.catch(() => { if (this.planned === kept) this.planned = undefined; });
        }
        const before = modelled.slice(lead, from).reduce((a, d) => a + d.slots.length, 0);
        return {indoor: hourly((await this.planned.indoor).slice(before)).map((v) => Math.round(v * 100) / 100)};
    }
}

const hourly = (v: number[]) => Array.from({length: Math.floor(v.length / 4)}, (_, h) => (v[4 * h] + v[4 * h + 1] + v[4 * h + 2] + v[4 * h + 3]) / 4);

/** The history's slots as whole local days (`ExpensiveSource.past`). */
export function pastDays(get: (slot: number) => {price?: number; te?: number; costs?: boolean; busy?: boolean} | undefined, today: string, n: number,
    timeZone: string): PastDay[] {
    const out: PastDay[] = [];
    const last = slotOf(Date.parse(`${today}T12:00:00Z`)) + 96, slots = new Map<string, number[]>();
    for (let hour = Math.floor((last - (n + 3) * 96) / 4); hour * 4 < last; hour++) {
        const date = localDate(hour * 4 * SLOT_MS, timeZone);
        if (date >= today) continue;
        const day = slots.get(date) ?? [];
        day.push(hour * 4, hour * 4 + 1, hour * 4 + 2, hour * 4 + 3);
        slots.set(date, day);
    }
    // The first date may be cut.
    for (const [, list] of [...slots].slice(1).slice(-n)) {
        const read = list.map((slot) => ({slot, ...get(slot)}));
        const [day] = priceDays(read.map((r) => ({slot: r.slot, price: r.price ?? NaN, costs: r.costs === true})), timeZone);
        if (!day) continue;
        const known = (key: 'price' | 'te') => {
            const good = read.filter((r) => Number.isFinite(r[key]));
            if (good.length < read.length * 0.8) return undefined;
            let v = good[0][key]!;
            return read.map((r) => (v = Number.isFinite(r[key]) ? r[key]! : v));
        };
        const te = known('te');
        out.push({...day, prices: known('price')!, ...te ? {te, busy: read.map((r) => r.busy === true)} : {}});
    }
    return out;
}
