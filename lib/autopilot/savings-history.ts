import type {NibePumpDevice} from '../device';
import {NOT_DYNAMIC_MAX_AGE_MS, PriceBook, pricesFor, PriceInfo} from '../gateway-prices';
import {withApi} from '../indoor-sensors';
import {AutopilotCollector} from './collector';
import {localHours} from './widget-data';
import {Baseline, LEDGER_DAYS, overMean, MAX_MISSING_HOURS, daySaving, boostDays, waterReference, partialDay, ModeMark, SavingsDay, baselineOf, dayHours, firstLiveFrom, hourlyPrices, hourlyUse, liveAt, liveShare, mergeDays, savingsDay, savingsLive} from './savings';
import {LEGIONELLA_DATES_KEY, HotwaterAutopilot} from './hotwater-controller';
import {EVE_KEEP_DAYS, KWH_PER_LITRE} from './hotwater-learner';
import {DAY_TYPE_SETTING, awayAt, awaySpans, readDayType} from './day-type';
import {RETURN_SLOTS, withAway} from './lower-target';
import {SmartMode} from './smart-mode';
import type {FactoryRun} from './hotwater-without';
import {SLOT_MS, localDate} from './prices';
import {readSettle} from './settling';
import {fillActual} from './cost-check';
import {startUpDone} from './start-up';
import {readBaseOffset} from './base-offset';
import {BASE_OFFSET_STORE, SETTLE_STORE, SAVINGS_STORE, SAVINGS_CURRENCY_STORE, MODE_MARKS_STORE, FIRST_LIVE_STORE, BASELINE_STORE, COST_CHECK_STORE, HOUR_MS} from './device-keys';

const SAVINGS_RETRIES = 4;

/** A failed meter read is tried again this soon, this many times, before the hourly rhythm. */
const SAVINGS_RETRY_MS = 4 * 60_000;

/** Days back the ledger is filled from: what Insights keeps hourly. */
const SAVINGS_BACK_DAYS = 13;

/** Today so far, recounted every hour. */
const SAVINGS_TODAY_STORE = 'autopilotSavingsToday';

/** Hot water's immersion heater hours (1069): a rise is a legionella boost day. */
const IMMERSION_HOURS_CAPABILITY = 'measure_hour_NIBE.i1069_additive_usage_hotwater';
interface SavingsHistoryHooks {
    readonly autopilot: AutopilotCollector | null;
    readonly hotwaterAutopilot: HotwaterAutopilot | null;
    /** Hot water: NIBE's factory start and stop for the owner's demand mode. */
    factoryRun(): Promise<FactoryRun | undefined>;
    /** After each refresh, whatever it found. */
    refreshed(): Promise<void>;
}

export class SavingsHistory {
    constructor(
        private readonly device: Pick<NibePumpDevice,
            'getStoreValue' | 'log' | 'role' | 'setStoreValue' |
            'homey' | 'homeyDeviceId' | 'hasCapability' | 'awayTemperature' | 'costLedger' |
            'comfortLog'>,
        private readonly hooks: SavingsHistoryHooks,
    ) {}


    /** Heating's two savings for a day, logged side by side while only the baseline's is shown:
     *  the baseline's ratio (what the widget counts) and the house model's before-Autopilot cost (shift-cost.ts). */
    private logBothSavings(date: string, day: SavingsDay) {
        const base = this.device.getStoreValue(BASELINE_STORE) as Baseline | null;
        const ratio = base && base.days > 0 && typeof base.ratio === 'number' ? Math.round(daySaving(day, base) * 100) / 100 : 'no baseline';
        this.device.log(`Savings: ${date} saved ${ratio} by the baseline, ${Math.round((day.old! - day.cost) * 100) / 100} by the model `
            + `(paid ${day.cost}, the model's before Autopilot ${day.old}).`);
    }

    /** Keep the Smart mode changes the savings widget sorts days by: Autopilot live or not. */
    async markMode(mode: SmartMode) {
        const stored = this.device.getStoreValue(MODE_MARKS_STORE);
        const marks: ModeMark[] = Array.isArray(stored) ? stored : [];
        const live = mode === 'autopilot';
        if (marks.length && marks[marks.length - 1].live === live) return;
        // A real switch to Live is the moment the savings count from. The first mark on a device
        // that already ran Autopilot is not: refreshSavings() dates that from the hours before it.
        // Heating's starts at its first price shift (settling.ts `liveAt`), not at the switch: refreshSavings() dates
        // it, so its learning, settling and calibrating days are the starting point.
        if (live && this.device.role !== 'heating' && Array.isArray(stored) && typeof this.device.getStoreValue(FIRST_LIVE_STORE) !== 'number')
            await this.device.setStoreValue(FIRST_LIVE_STORE, Date.now());
        const keepFrom = Date.now() - (LEDGER_DAYS + 2) * 86_400_000;
        // The last mark before the kept window still says what the window's first hours were.
        const older = marks.filter((m) => m.at < keepFrom).slice(-1);
        await this.device.setStoreValue(MODE_MARKS_STORE, [...older, ...marks.filter((m) => m.at >= keepFrom), {at: Date.now(), live}]);
    }

    scheduleSavings(ms: number) {
        if (this.savingsTimer) this.device.homey.clearTimeout(this.savingsTimer);
        if (this.savingsStopped) return;
        // A new day reads its prices and meter minutes after midnight, not up to an hour later: until
        // then the Energy costs card has nothing for the day while Homey Energy already does.
        // Heating first, the others later, as at a start: Homey refuses back-to-back Insights reads.
        const timeZone = this.device.homey.clock.getTimezone();
        const midnight = dayHours(localDate(Date.now(), timeZone, 1), (at) => localDate(at, timeZone))[0];
        const after = midnight + (this.device.role === 'heating' ? 2 : 7) * 60_000 - Date.now();
        if (after > 0) ms = Math.min(ms, after);
        this.savingsTimer = this.device.homey.setTimeout(() => {
            let failed = false;
            this.refreshSavings()
                .catch((error) => { failed = true; this.device.log('Savings widget: refresh failed:', error?.message ?? error); return HOUR_MS; })
                .then((next) => {
                    this.savingsReadOnce = true;
                    startUpDone(this.device.homey, 'costs');
                    // A read that failed or brought no meter (Homey busy after a start or an update)
                    // is tried again in a few minutes, a few times: the cards wait
                    // for it, and an hour of "Loading" reads as broken.
                    const retry = (failed || (next === HOUR_MS && !this.meterRead)) && this.savingsRetries < SAVINGS_RETRIES;
                    this.savingsRetries = retry ? this.savingsRetries + 1 : 0;
                    this.scheduleSavings(retry ? SAVINGS_RETRY_MS : next);
                    if (!this.savingsStopped) return this.hooks.refreshed();
                }).catch((error) => this.device.log('Autopilot results:', error?.message ?? error));
        }, ms);
    }

    /** Refresh the ledger from Insights. Midnight's first read can precede the final
     *  hourly point. Keep incomplete days provisional while the meter can still fill them.
     *  Refresh hourly, every five minutes until a price is set, or every six hours without a device. */
    async refreshSavings(): Promise<number> {
        const timeZone = this.device.homey.clock.getTimezone();
        const now = Date.now();
        const today = localDate(now, timeZone);
        for (const [date, at] of this.savingsTried) if (now - at > SAVINGS_BACK_DAYS * 86_400_000) this.savingsTried.delete(date);
        const stored: SavingsDay[] = Array.isArray(this.device.getStoreValue(SAVINGS_STORE)) ? this.device.getStoreValue(SAVINGS_STORE) : [];
        const byDate = new Map(stored.map(d => [d.date, d]));
        // Every refresh reads the meter, even with no past day missing: today so far is counted
        // hourly, and a device that ran Autopilot before this was recorded dates its first live hour.
        const marks: ModeMark[] = Array.isArray(this.device.getStoreValue(MODE_MARKS_STORE)) ? this.device.getStoreValue(MODE_MARKS_STORE) : [];
        const result = await withApi(this.device.homey, async (api) => {
            // Prices come from the Gateway's price book, shared with heating and hot water.
            const book = pricesFor(this.device.homey);
            const info = await book.info();
            this.hadPrices = info.dynamic || info.price !== undefined;
            const id = await this.device.homeyDeviceId(api);
            if (!id) return undefined;
            const uri = `homey:device:${id}`;
            /** A log's hourly points; undefined when it could not be read. Paced by the Gateway,
             *  and served from its store while Homey has no newer point. */
            const log = async (cap: string, resolution = 'last14Days') => {
                const entries = await api.insights.getLogEntries({uri, id: `${uri}:${cap}`, resolution, $timeout: 20_000})
                    .catch(() => undefined);
                return entries ? (entries.values ?? []) as {t: string; v: number | null}[] : undefined;
            };
            const meter = await log('meter_power.total');
            if (!meter) return [];
            this.meterRead = meter.some((p) => typeof p.v === 'number' && Number.isFinite(p.v) && Date.parse(p.t) > now - 48 * HOUR_MS);
            const use = hourlyUse(meter);
            this.widgetMeter = new Map([...use].filter(([at]) => at >= now - 50 * HOUR_MS));
            if (!info.dynamic) return this.fixedDays(info, use, byDate, now, timeZone);
            const yesterday = localDate(now, timeZone, -1);
            // PriceBook coalesces this with any ledger backfill. No network reads on widget requests.
            if (!this.widgetPastPrices.has(localHours(yesterday, timeZone)[0])) {
                const past = await book.day(yesterday).catch(() => undefined);
                if (past) this.widgetPastPrices = hourlyPrices(past.slots, SLOT_MS);
            }
            // Reuse the hourly read. A saved partial day does not tell us which hours
            // were missing, so replace it only when every hour is now accounted for.
            const wanted = [];
            for (let n = 1; n <= SAVINGS_BACK_DAYS; n++) {
                const date = localDate(now, timeZone, -n);
                const previous = byDate.get(date);
                if (previous && (previous.fixed || !previous.missingHours)) continue;
                const tried = this.savingsTried.get(date);
                if (n > 1 && tried !== undefined && now - tried < 86_400_000) continue;
                const hours = localHours(date, timeZone);
                const gaps = hours.filter(at => !use.has(at)).length;
                if (gaps > (previous ? 0 : MAX_MISSING_HOURS)) continue;
                wanted.push({date, hours, previous});
            }
            // Hot water: which days the immersion heater ran (a legionella boost), from its hours
            // counter; read only while a day in the ledger, or one about to be added, is not known.
            // Before Autopilot, any day the immersion heater ran is left out: the pump's own boosts
            // and tests. From Autopilot's first live day, only its own legionella runs are: any other
            // immersion use is a cost the comparison must see.
            if (this.device.role === 'hotwater' && this.device.hasCapability(IMMERSION_HOURS_CAPABILITY)
                && (wanted.some(d => !d.previous) || stored.some((d) => d.boost === undefined))) {
                const older = await log(IMMERSION_HOURS_CAPABILITY, 'last3Months');
                const recent = await log(IMMERSION_HOURS_CAPABILITY);
                const firstLive = this.device.getStoreValue(FIRST_LIVE_STORE);
                const firstDate = typeof firstLive === 'number' ? localDate(firstLive, timeZone) : undefined;
                const runs = this.device.getStoreValue(LEGIONELLA_DATES_KEY);
                const legionella = new Set(Array.isArray(runs) ? runs : []);
                if (older || recent) this.boostByDate = new Map([...boostDays([...older ?? [], ...recent ?? []], (ms) => localDate(ms, timeZone))]
                    .map(([date, ran]) => [date, firstDate !== undefined && date >= firstDate ? legionella.has(date) : ran]));
            }
            // Heating: an hour ran live when the pump showed the BT1 Autopilot fed. That catches a
            // halt or pause the Smart mode alone does not, and dates the hours before the marks.
            // Either log unread: nothing is known from them.
            let fedLive: Map<number, boolean> | undefined;
            if (this.device.role === 'heating') {
                const fedLog = await log('measure_temperature.autopilot_fed');
                const shown = fedLog && await log('measure_temperature.i1_outside');
                if (fedLog && shown) {
                    const fed = new Map(fedLog.filter((p) => typeof p.v === 'number').map((p) => [Date.parse(p.t), p.v as number]));
                    fedLive = new Map(shown.filter((p) => typeof p.v === 'number').map((p) => {
                        const f = fed.get(Date.parse(p.t));
                        return [Date.parse(p.t), f !== undefined && Math.abs(f - (p.v as number)) <= 0.2];
                    }));
                }
            }
            // Heating saves from the hour it first shifts heat (settling.ts `liveAt`).
            // Before it, it feeds BT1 only to hold the thermostat temperature and moves nothing to
            // cheaper hours: those days are the starting point the savings are counted against.
            const shiftsFrom = this.device.role === 'heating' ? readSettle(this.device.getStoreValue(SETTLE_STORE))?.liveAt ?? Infinity : -Infinity;
            const fedShifting = (at: number) => (at < shiftsFrom ? false : fedLive?.get(at));
            const liveHour = (at: number) => savingsLive(at, shiftsFrom, liveAt(marks, at), fedLive?.get(at));
            // Heating's before-Autopilot cost from the house model (shift-cost.ts), over the hours from the first
            // of `hours` to `toMs`, with the hours Autopilot ran live as the ones it shifted.
            const shiftOf = (hours: number[], toMs: number) => (this.device.role === 'heating' && hours.length
                ? this.hooks.autopilot?.shiftEffect(hours[0], toMs, (at) => liveHour(at) === true) : undefined);
            const firstMark = marks.find((m) => m.live);
            if (firstMark && shiftsFrom !== Infinity && typeof this.device.getStoreValue(FIRST_LIVE_STORE) !== 'number')
                await this.device.setStoreValue(FIRST_LIVE_STORE, firstLiveFrom(Math.max(firstMark.at, shiftsFrom), fedShifting));
            if (!this.device.getStoreValue(SAVINGS_CURRENCY_STORE) && info.currency) await this.device.setStoreValue(SAVINGS_CURRENCY_STORE, info.currency);
            // Today so far: the hours that have a reading, ranked against today's whole price list.
            if (this.savingsTodayPrices?.date !== today) {
                const slots = (await book.day(today)).slots;
                if (slots?.length) this.savingsTodayPrices = {date: today, prices: hourlyPrices(slots, SLOT_MS)};
            }
            const todayPrices = this.savingsTodayPrices?.date === today ? this.savingsTodayPrices.prices : undefined;
            const todayHours = dayHours(today, (ms) => localDate(ms, timeZone));
            if (todayPrices?.size) {
                const hours = todayHours;
                const sofar = hours.filter((at) => use.has(at));
                const day = partialDay(today, hours, use, todayPrices, liveShare(sofar, liveHour), this.device.role === 'hotwater',
                    sofar.length ? shiftOf(sofar, sofar[sofar.length - 1] + HOUR_MS) : undefined);
                if (!this.savingsStopped) await this.device.setStoreValue(SAVINGS_TODAY_STORE, day ?? null);
            }
            // Plan vs actual: the hours since the morning plans, at each hour's price.
            const ledger = this.device.costLedger();
            const open = [...new Set(ledger.filter((d) => !d.done).flatMap((d) => [d.date, localDate(d.until - 1, timeZone)]))];
            if (open.length) {
                const prices = new Map<number, number>(todayPrices ?? []);
                for (const date of open.filter((d) => d !== today || !todayPrices)) {
                    for (const [at, p] of hourlyPrices((await book.day(date)).slots, SLOT_MS)) prices.set(at, p);
                }
                const filled = fillActual(ledger, use, prices, now);
                if (filled !== ledger && !this.savingsStopped) await this.device.setStoreValue(COST_CHECK_STORE, filled);
            }
            const days: SavingsDay[] = [];
            for (const {date, hours, previous} of wanted) {
                const response = await book.day(date);
                const day = savingsDay(date, hours, use, hourlyPrices(response.slots, SLOT_MS),
                    previous?.live ?? liveShare(hours, liveHour), this.device.role === 'hotwater', shiftOf(hours, hours[hours.length - 1] + HOUR_MS));
                if (!day) {
                    this.savingsTried.set(date, now);
                    continue;
                }
                this.savingsTried.delete(date);
                // The setpoints reach a few days back: a day repaired later keeps what was found then.
                const lower = this.lowerOf(hours);
                if (lower) Object.assign(day, lower);
                else if (previous?.lower !== undefined) {
                    day.lower = previous.lower;
                    day.lowerIn = previous.lowerIn;
                    day.lowerOut = previous.lowerOut;
                }
                // Retain independent observations. Costs, charge ranks and the model's
                // reference cost all depend on the meter and must come from this read.
                if (previous) {
                    if (previous.comfort) day.comfort = previous.comfort;
                    if (previous.litres !== undefined) day.litres = previous.litres;
                    if (previous.boost !== undefined) day.boost = previous.boost;
                }
                days.push(day);
                if (day.old !== undefined) this.logBothSavings(date, day);
            }
            // Heating days counted before the model's before-Autopilot cost existed, still in the meter's reach and
            // the model's history: priced again with it, once each.
            if (this.device.role === 'heating') {
                for (const stale of stored.filter((d) => !d.missingHours && d.old === undefined && (d.live ?? 0) > 0 && !this.oldTried.has(d.date))) {
                    this.oldTried.add(stale.date);
                    const hours = dayHours(stale.date, (ms) => localDate(ms, timeZone));
                    const shift = shiftOf(hours, hours[hours.length - 1] + HOUR_MS);
                    if (!shift) continue;
                    const day = savingsDay(stale.date, hours, use, hourlyPrices((await book.day(stale.date)).slots, SLOT_MS),
                        stale.live, false, shift);
                    if (day?.old !== undefined && !day.missingHours) {
                        // The prices read now may have other fees than the stored cost: only the difference is taken.
                        const old = Math.round((stale.cost + day.old - day.cost) * 1000) / 1000;
                        days.push({...stale, old});
                        this.logBothSavings(stale.date, {...stale, old});
                    }
                }
            }
            return this.withPrices(mergeDays(stored, days), days, book, timeZone);
        });
        if (!result) return 6 * HOUR_MS;
        const merged = result.length ? mergeDays(stored, result) : stored;
        let ledger = this.withBoosts(this.withLitres(merged));
        // Retain just the counts when the detailed 14-day comfort log rolls over.
        if (this.device.role === 'heating') {
            const log = new Map(this.device.comfortLog().map(c => [c.date, c]));
            if (ledger.some(d => !d.comfort && log.has(d.date))) ledger = ledger.map(d => {
                const c = log.get(d.date);
                return c && !d.comfort ? {...d, comfort: {slots: c.slots, outside: c.outside}} : d;
            });
        }
        // Stored empty too: the next start then knows that there was nothing to find.
        const first = this.meterRead && !Array.isArray(this.device.getStoreValue(SAVINGS_STORE));
        if ((first || result.length || ledger !== merged) && !this.savingsStopped) await this.device.setStoreValue(SAVINGS_STORE, ledger);
        if (!this.savingsStopped) await this.freezeBaseline(ledger);
        // No price set yet: one the owner sets in Homey Energy shows within minutes.
        return this.hadPrices ? HOUR_MS : NOT_DYNAMIC_MAX_AGE_MS;
    }

    /** The days not counted yet at the owner's fixed price. What is counted keeps the price it had then. */
    private async fixedDays(info: PriceInfo, use: Map<number, number>, byDate: Map<string, SavingsDay>, now: number, timeZone: string): Promise<SavingsDay[]> {
        if (info.price === undefined) return [];
        if (!this.device.getStoreValue(SAVINGS_CURRENCY_STORE) && info.currency) await this.device.setStoreValue(SAVINGS_CURRENCY_STORE, info.currency);
        const days: SavingsDay[] = [];
        for (let n = 1; n <= SAVINGS_BACK_DAYS; n++) {
            const date = localDate(now, timeZone, -n), previous = byDate.get(date);
            if (previous && (!previous.fixed || !previous.missingHours)) continue;
            const hours = localHours(date, timeZone);
            if (previous && hours.some((at) => !use.has(at))) continue;
            const day = savingsDay(date, hours, use, new Map(hours.map((at) => [at, info.price!])));
            if (!day) continue;
            days.push({...day, fixed: true, ...previous?.litres === undefined ? {} : {litres: previous.litres}, ...previous?.comfort ? {comfort: previous.comfort} : {}});
        }
        return days;
    }

    /** `days` with what a kWh would have cost without Autopilot (`overMean`) on every ledger day that
     *  lacks it and whose weather or hot water use is known. Hot water's use is learned some hours after
     *  midnight, so a day often gets its price later than its cost. */
    private async withPrices(ledger: SavingsDay[], days: SavingsDay[], book: PriceBook, timeZone: string): Promise<SavingsDay[]> {
        const out = new Map(days.map((d) => [d.date, d]));
        const oldest = localDate(Date.now(), timeZone, -EVE_KEEP_DAYS);
        for (const day of ledger) {
            if (day.fixed || day.date < oldest || day.overMean !== undefined || day.missingHours) continue;
            const hours = localHours(day.date, timeZone);
            const tried = this.withoutTried.get(day.date);
            if (tried !== undefined && Date.now() - tried < 86_400_000) continue;
            const known = await this.needOn(day.date, hours);
            if (!known) continue;
            // One day's prices that can't be read leave the others alone.
            const prices = await book.day(day.date).then((p) => hourlyPrices(p.slots, SLOT_MS), () => undefined);
            const over = prices && overMean(hours, prices, known.need);
            // A day counted before Away was part of it gets that part here. Away without it would only
            // show the warm-up at the end, so such a day is not compared.
            const lower = day.lower === undefined ? this.lowerOf(hours) : {};
            if (over === undefined || !lower && this.device.role === 'heating' && this.awayOn(hours)) {
                this.withoutTried.set(day.date, Date.now());
                continue;
            }
            this.withoutTried.delete(day.date);
            out.set(day.date, {...day, ...lower, ...known.warmer === undefined ? {} : {warmer: known.warmer}, overMean: over});
        }
        return [...out.values()];
    }

    private async needOn(date: string, hours: number[]): Promise<{need: Map<number, number>; warmer?: number} | undefined> {
        if (this.device.role === 'heating') {
            const known = this.hooks.autopilot?.weatherNeed(hours);
            return known && known.size >= hours.length - MAX_MISSING_HOURS ? {need: known} : undefined;
        }
        // Nobody uses hot water on an Away day: it counts at the day's average price.
        if (this.hooks.hotwaterAutopilot && this.awayOn(hours)) return {need: new Map(hours.map((at) => [at, 0]))};
        const water = this.hooks.hotwaterAutopilot;
        if (!water?.drawnHours(date)) return undefined;
        const own = await this.hooks.factoryRun(), found = await water.withoutAutopilot(date, hours, own);
        this.device.log(`Savings: ${date} without Autopilot ${own ? `from ${own.startC} to ${own.stopC} °C, ${found?.warmer ?? 'unknown'} kWh more for a warmer tank` : 'heated as it was used'}.`);
        return found;
    }

    private dayTypes = () => readDayType(this.device.homey.settings.get(DAY_TYPE_SETTING));
    private awayOn(hours: number[]): boolean {
        const types = this.dayTypes();
        return hours.some((at) => awayAt(types, at));
    }

    /** Heating: what a lower target, an expensive day's or Away's, left out over a day (lower-target.ts). */
    private lowerOf(hours: number[]) {
        const state = this.device.role === 'heating' ? readBaseOffset(this.device.getStoreValue(BASE_OFFSET_STORE)) : undefined;
        if (!state || state.stuck !== undefined || !this.hooks.autopilot) return undefined;
        const runs = state.setpoints ?? [], from = hours[0], to = hours[hours.length - 1] + HOUR_MS;
        const home = state.homeTarget ?? state.target;
        // The house can still be warming up a day after Away.
        const away = awaySpans(this.dayTypes()).filter((a) => a.from < to && a.to > from - RETURN_SLOTS * SLOT_MS)
            .map((a) => ({from: Math.floor(a.from / SLOT_MS), to: Math.floor(a.to / SLOT_MS)}));
        return this.hooks.autopilot.lowerTarget(from, to, away.length && home !== undefined
            ? withAway(runs, away, home, this.device.awayTemperature()) : runs);
    }

    /** Days whose prices or Away could not be read, tried again a day later. */
    private withoutTried = new Map<string, number>();

    /** Hot water: whether the immersion heater ran, on the days the counter's log knows and the
     *  ledger does not yet. The same array back when nothing was added. */
    private withBoosts(days: SavingsDay[]): SavingsDay[] {
        const known = this.boostByDate;
        if (!known?.size || !days.some((d) => d.boost === undefined && known.has(d.date))) return days;
        return days.map((d) => (d.boost === undefined && known.has(d.date) ? {...d, boost: known.get(d.date)} : d));
    }
    private boostByDate?: Map<string, boolean>;

    /** Hot water: the litres drawn each day, from the tank model, on the days that lack them. The
     *  same array back when nothing was added. */
    private withLitres(days: SavingsDay[]): SavingsDay[] {
        const drawn = new Map((this.hooks.hotwaterAutopilot?.usage()?.recent ?? []).filter((d) => !d.partial && !d.away && d.draw > 0)
            .map((d) => [d.date, Math.round(d.draw / KWH_PER_LITRE)]));
        if (!drawn.size || !days.some((d) => d.litres === undefined && drawn.has(d.date))) return days;
        return days.map((d) => (d.litres === undefined && drawn.has(d.date) ? {...d, litres: drawn.get(d.date)} : d));
    }

    /** Fix the baseline once Autopilot has run live and the days before it are in the ledger. With
     *  too few days before it, and none left to fetch, the day's average stands in (ratio 1). */
    private async freezeBaseline(ledger: SavingsDay[]) {
        const firstLive = this.device.getStoreValue(FIRST_LIVE_STORE);
        if (typeof firstLive !== 'number') return;
        const kept = this.device.getStoreValue(BASELINE_STORE) as Baseline | null;
        if (kept && (this.device.role !== 'hotwater' || kept.matchedWater)) return;
        const firstDate = localDate(firstLive, this.device.homey.clock.getTimezone());
        const found = kept ?? baselineOf(ledger, firstDate);
        const water = this.device.role === 'hotwater' ? waterReference(ledger, firstDate) : undefined;
        // Never rewrite the old ratio. Old installations can add a verified water
        // reference if the matching pre-live rows are still available.
        if (found && water) await this.device.setStoreValue(BASELINE_STORE, {...found, matchedWater: water});
        else if (!kept && found) await this.device.setStoreValue(BASELINE_STORE, found);
        else if (!kept && Date.now() - firstLive > SAVINGS_BACK_DAYS * 86_400_000)
            await this.device.setStoreValue(BASELINE_STORE, {days: 0, ratio: 1});
    }
    savingsStopped = false;
    /** A refresh has finished since the app started, whether or not it found days. */
    savingsReadOnce = false;

    // ---- The Autopilot savings widget (widgets/savings) ----

    savingsTimer?: NodeJS.Timeout;
    /** Quick retries left of a failed meter read (scheduleSavings). */
    private savingsRetries = 0;
    /** Older dates with unavailable prices. Check the meter on every refresh, but avoid
     *  requesting the same unavailable historic prices every hour. */
    private savingsTried = new Map<string, number>();
    /** Homey Energy had dynamic prices at the last savings refresh. */
    hadPrices = false;
    /** Today's prices, fetched once a day: per hour (the mean of its quarters) and per 15-minute
     *  slot (slot start, ms). */
    savingsTodayPrices?: {date: string; prices: Map<number, number>};
    /** Heating days already priced again with the model's before-Autopilot cost this run (refreshSavings). */
    private oldTried = new Set<string>();
    /** The last savings refresh found the meter's points of the last two days in Insights. */
    private meterRead = false;
    widgetMeter = new Map<number, number>();
    widgetPastPrices = new Map<number, number>();
}
