/** What each widget draws for one device: the Heat pump, Heating Autopilot, Hot water Autopilot and
 *  Energy costs cards, and Autopilot Setup's row. The device's methods of the same names call these. */
import type {NibePumpDevice} from '../device';
import {numberFormat, dateFormat} from '../intl';
import {forecastCheck, planCard, Section, tankDay} from './dashboard';
import {EnergySource, energyPeriods, localHours, observedRuns, signalDay, widgetCurrency} from './widget-data';
import {moneyText} from './savings';
import {localClock} from './hotwater-learner';
import {DAY_TYPE_SETTING, dayTypeAt, readDayType} from './day-type';
import {profileLimits} from './live';
import {SmartMode, autopilotRuns} from './smart-mode';
import {todaySlots} from './widget';
import {planSlots} from './plan-steps';
import {OVERVIEW_KINDS, OverviewKind, overviewAlert} from './overview';
import {HOT_TANK_C, CARD_SLOTS, dayTicks, expectedAhead, heatBars, heatRuns, indoorScale, priceBars, stepEvents, stepTemperatures, waterBars, waterReason} from './pump-card';
import {SLOT_MS, localDate, slotOf} from './prices';
import {CALIBRATE_MAX_DAYS, CHECK_DAYS, SettleState, Step, daysAfter, daysBetween, readSettle, changedSince, projectSettle, settleProgress, stepOf, streak, MIN_COVERAGE, SETPOINT_MOVED_K, SETTLED_DAYS, SETTLED_K, settleRun} from './settling';
import {ACTIVE_POWER_CAPABILITY, ALARM_ACTIVE_CAPABILITY, ALARM_TEXT_CAPABILITY} from '../roles';
import {TimedPart, startUp, startUpTime} from './start-up';
import {SETTLE_STORE, SAVINGS_STORE, SAVINGS_CURRENCY_STORE, HOUR_MS} from './device-keys';

import {pricesFor} from '../gateway-prices';
import {READY_RMSE, STABLE_FITS} from './house';
import {LEARN_HEATED, LEARN_HOURS, LEARNED_MIN_DAYS} from './hotwater-learner';

/** One thing a step waits for, or a fact; `part` draws how much of it is there. */
interface Need {label: string; value: string; part?: number}

/** Seconds after the app starts during which missing prices or plans are still on their way. */
const STARTING_SECONDS = 300;

/** Seconds after the app starts during which a heat pump that has not answered yet is being connected to. */
const CONNECTING_SECONDS = 60;
/** How much longer than the last time a part may take before its card stops saying it loads. */
const SLOWER_SECONDS = 90;

/** The first connection after a start, not one that was lost or refused: those say why. */
const connecting = (device: NibePumpDevice) => device.connectionProblem === 'connecting' && process.uptime() < CONNECTING_SECONDS;
const inTime = (device: NibePumpDevice, part: TimedPart) => process.uptime() < startUpTime(device.homey, part) + SLOWER_SECONDS;
/** Autopilot runs and is still learning the house: no plan is on its way, and the card shows the learning instead of a loader. */
const learnsHouse = (heating?: NibePumpDevice) => heating?.heatingMode === 'live' && heating.autopilot?.houseSummary?.()?.ready === false;
/** Heating Autopilot runs and has not planned since the app started. It first waits for the outdoor temperature, and for the
 *  weather when it knows the house: those waits are part of the start. Any other reason to stop is said instead. */
const awaitsPlan = (device: NibePumpDevice, heating?: NibePumpDevice) => inTime(device, 'plan') && plansSoon(heating);
/** The same, however long it has taken: hot water's first plan waits for it too. */
export const plansSoon = (heating?: NibePumpDevice) => {
    if (!heating || !autopilotRuns(heating.smartMode() as SmartMode) || heating.heatingRange() === 'off' || learnsHouse(heating)) return false;
    const stopped = heating.heatingFeed?.state?.stopped;
    // The first plan is there a moment before the heat pump has it, and until then the wait is still the one shown.
    return stopped ? stopped === 'no_outdoor' || (stopped === 'no_model' && !!heating.autopilot?.houseSummary()?.ready) : !heating.widgetForecast;
};

/** The Autopilot heating help page (help/autopilot-heating.html, published from the repo). */
const HEATING_HELP_URL = 'https://lovethyresson.github.io/com.nibe.local/autopilot-heating.html';

/** How the Energy costs widget works out its savings (help/savings.html). */
const SAVINGS_HELP_URL = 'https://lovethyresson.github.io/com.nibe.local/savings.html';

/** Autopilot Setup: settling outside the comfort range this many days after it started is more
 *  than the usual one to two weeks: the card then asks the owner to check (help #setup-check). */
const STUCK_DAYS = 14;

export function dayPlanWidget(device: NibePumpDevice) {
    const t = device.dashboardText, now = Date.now(), zone = device.homey.clock.getTimezone();
    const devices = device.pumpDevices().filter(d => ['heating', 'hotwater'].includes(d.role) && autopilotRuns(d.smartMode()));
    const header = {kind: 'plan', title: t(!devices.length || devices.some(d => d.role === 'heating') ? 'plan' : 'waterCard')};
    if (!devices.length) return {...header, empty: t('autopilot.day_plan.off')};
    if (!device.getAvailable()) return connecting(device) ? {...header, boot: startUp(device.homey, 'plan', 'pump')} : {...header, empty: t('offline')};
    const status = device.round().status(now);
    const heating = devices.find(d => d.role === 'heating'), water = devices.find(d => d.role === 'hotwater');
    const currency = widgetCurrency(heating?.priceCurrency() || water?.priceCurrency() || '');
    const slot = slotOf(now), state = heating?.heatingFeed?.state;
    const quarters = heating?.heatingPriceSlots() ?? [];
    const tariffs = quarters.length ? quarters : water?.hotwaterPriceSlots(now) ?? [];
    const history = heating?.autopilot?.snapshot();
    const dates = [0, -1].map(delta => {
        const date = localDate(now, zone, delta), hours = localHours(date, zone), from = slotOf(hours[0]);
        const tariff = devices.map(d => d.savingsHistory.savingsTodayPrices).find(p => p?.date === date)?.prices;
        const outlook = heating?.autopilot?.outlook(from, hours.length * 4);
        const prices = hours.map((at, i) => {
            const known = tariff?.get(at) ?? devices.map(d => d.savingsHistory.widgetPastPrices.get(at)).find(v => v !== undefined);
            if (known !== undefined) return known;
            const values = [0,1,2,3].map(k => outlook?.[4*i+k]?.price ?? history?.get(from+4*i+k)?.price);
            return values.every(Number.isFinite) ? values.reduce<number>((s,v) => s + v!, 0) / 4 : undefined;
        });
        return {past: delta < 0, hours, from, prices};
    });
    const plan = heating?.widgetForecast, heats = !!plan && plan.slot === state?.slot && !state.stopped;
    const charges = water?.savedCharges();
    const quarter = (d: NibePumpDevice, at: number) => d.live.from && at >= d.live.from.at ? d.live.slots.get(at) : undefined;
    /** A function's electricity per hour: what its meter counted, then its plan. */
    const hourly = (d: NibePumpDevice, hours: number[], planned: (slot: number) => number | undefined) => {
        const meter = dashboardUse(d, hours, now);
        return hours.map(at => {
            if (at + HOUR_MS <= now) return meter.get(at);
            const values = [0,1,2,3].map(k => slotOf(at) + k).map(k => k < slot ? quarter(d, k * SLOT_MS) : planned(k));
            return values.every(Number.isFinite) ? values.reduce<number>((s,v) => s + v!, 0) : undefined;
        });
    };
    const chargeUse = (k: number) => charges?.reduce<number | undefined>((total, c) => {
        const ms = Math.min((k + 1) * SLOT_MS, c.at + c.minutes * 60_000) - Math.max(k * SLOT_MS, c.at);
        return ms <= 0 || total === undefined ? total : c.kwh === undefined ? undefined : total + c.kwh * ms / (c.minutes * 60_000);
    }, 0);
    // The hour under way: whole quarters must be counted, the current one may not have begun.
    const counted = (hour: number) => {
        const values = [heating, water].filter(d => !!d).flatMap(d => Array.from({length: slot - slotOf(hour) + 1}, (_, k) =>
            quarter(d!, hour + k * SLOT_MS) ?? (slotOf(hour) + k === slot ? 0 : undefined)));
        return values.every(Number.isFinite) ? values.reduce<number>((s,v) => s + v!, 0) : undefined;
    };
    const days = dates.map(({past, hours, from, prices}) => {
        const count = hours.length * 4, back = Math.min(count, Math.max(0, slot - from));
        const slots = !heating ? [] : [...heating.autopilot?.recent(from, back) ?? Array.from({length:back}, () => ({})),
            ...planSlots(state, slot, count - back, heating.awayReturn())];
        const indoor = past || !heating?.hasCapability('measure_temperature') ? undefined : heating.getCapabilityValue('measure_temperature');
        const actual = observedRuns(water?.hotwaterAutopilot?.observedChargeSlots(from, from + Math.min(count, back+1)) ?? []);
        const ahead = past ? [] : (charges ?? []).filter(c => c.at + c.minutes * 60_000 > now);
        return signalDay({hours, slots, now, past, prices,
            heating: heating && hourly(heating, hours, k => heats ? plan!.kwh[k - plan!.slot] : undefined),
            hotwater: water && hourly(water, hours, chargeUse), counted: past ? undefined : counted(hours[Math.min(hours.length - 1, Math.floor((now - hours[0]) / HOUR_MS))]),
            indoor: typeof indoor === 'number' ? indoor : undefined, actual, ahead, clock:device.clock, lang:device.homey.i18n.getLanguage()}, t);
    });
    const soon = awaitsPlan(device, heating) || (!status && !learnsHouse(heating) && !days.some(d => d.hasData) && inTime(device, 'plan'));
    if (soon && !days.some(d => d.hasData)) return {...header, boot: startUp(device.homey, 'plan')};
    // On heating's own card, heating's steps as the Heat pump card names them. Without heating, hot water's runs.
    const events = heating ? stepEvents(heatRuns(planSlots(state, slot, CARD_SLOTS, heating.awayReturn())), slot) : status?.events ?? [];
    const card = planCard({...status, events}, tariffs, now, zone, device.clock, t, state?.stopped ? undefined : state?.warmUp);
    const labels: Record<string, string> = Object.fromEntries(['now','recordedLabel','unavailable','heat','priceShort','water','use']
        .map(key => [key, t(key)]));
    for (const [key, id] of [['more','day_plan.more'],['less','day_plan.less'],['shift','day_plan.shift'],['heating','day_plan.lane_heating'],['indoor','overview.indoor'],['forecast','widget.indoor_forecast']]) labels[key] = t('autopilot.' + id);
    labels.target = t('autopilot.widget.aiming', {c: '__c__'});
    labels.targetNow = t('autopilot.widget.aiming_now', {c: '__c__'});
    // After a start the hours before it wait for the meter's history: loading, not missing.
    if (devices.some(d => !d.savingsHistory.widgetMeter.size) && process.uptime() < STARTING_SECONDS)
        for (const day of days) if (day.used && !day.complete) day.used = t('check');
    // Away says why little or nothing is planned: the headline then, a line under a plan otherwise.
    const away = device.widgetAway();
    const lead = away && !card.events.length
        ? {lead:away.title, sub:t(away.until === undefined ? 'autopilot.orchestrator.none' : 'noneYet')}
        : {sub:[card.sub, away?.title].filter(Boolean).join(' · ')};
    // The day so far is there before the plan. Until then nothing is said about what is planned.
    // Autopilot Setup's step, in the headline while there is no plan to say, else in the line under it.
    const setup = !away && heating?.heatingMode === 'live' && heating.heatingRange() !== 'off'
        ? heating.settleWidget() as {step?: string; steps?: number[]; stages?: {state: string}[]; left?: string; big?: string; status?: {text: string}} : undefined;
    const learns = setup?.stages?.[0].state === 'on';
    const step = setup?.steps && {steps: setup.steps, stages: setup.stages, learns, ...card.events.length
        ? {sub: `${setup.step} · ${setup.big}`} : {lead: setup.big, sub: learns ? setup.left : `${setup.step} · ${setup.status?.text}`}};
    const headline = soon ? {context:undefined, lead:undefined, sub:undefined, boot:startUp(device.homey, 'plan')} : {...lead, ...step};
    return {...card, ...header, ...headline, days: learns ? undefined : days, labels, currency,
        language:device.homey.i18n.getLanguage(), hasWater:!!water, hasHeat:!!heating};
}

/** Prefer complete quarter-hour allocations. Before the first of them, use the existing Insights meter. */
function dashboardUse(device: NibePumpDevice, hours: number[], now: number) {
    const used = new Map<number, number>();
    for (const at of hours) {
        if (at + HOUR_MS > now) continue;
        const quarters = [0,1,2,3].map(i => device.live.slots.get(at + i * SLOT_MS));
        const value = device.live.from && at >= device.live.from.at && quarters.every(v => v !== undefined)
            ? quarters.reduce<number>((s,v) => s + v!, 0) : device.savingsHistory.widgetMeter.get(at);
        if (value !== undefined) used.set(at, value);
    }
    return used;
}

/** Autopilot Setup, a row on the Heat pump card: the first weeks as a story. Per state: the step,
 *  what is happening, one fact (green on track, orange when the owner is asked to act), why,
 *  and an action only when there is one to take. No fixed durations: a when is the card's own
 *  estimate (learning's expected days, settling's projection). The graph walks the days in
 *  every step, and on to Done while settling has a projection. */
export function settleWidget(device: NibePumpDevice): Record<string, unknown> {
    const t = (key: string, tokens?: Record<string, string | number>) => device.homey.__(`autopilot.settle_widget.${key}`, tokens);
    const state: SettleState | undefined = readSettle(device.getStoreValue(SETTLE_STORE));
    const title = t('title');
    if (device.heatingMode !== 'live' && !state) return {title, empty: t('off')};
    const summary = device.autopilot?.houseSummary();
    const step: Step = stepOf(state, !!summary?.ready);
    const order: Step[] = ['learning', 'settling', 'calibrating'];
    const stepText = step === 'done' ? t('step_done') : t('step', {n: order.indexOf(step) + 1, of: order.length});
    const timeZone = device.homey.clock.getTimezone();
    const today = localDate(Date.now(), timeZone);
    const language = device.homey.i18n.getLanguage();
    const weekday = dateFormat(language, {weekday: 'short', timeZone: 'UTC'});
    const dayLabel = (date: string) => weekday.format(new Date(`${date}T12:00:00Z`));
    const after = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    const when = (date: string) => {
        const n = daysBetween(today, date);
        return n <= 0 ? t('when_tomorrow') : n <= 6 ? t('when_day', {day: dayLabel(date)}) : t('when_days', {n});
    };
    // The home target (base-offset.ts): a nightly setback is not the thermostat the card is about.
    const setpoint = device.curveControl.homeTarget() ?? NaN;
    const goal = Number.isFinite(setpoint) ? setpoint : state?.days[state.days.length - 1]?.setpoint ?? 0;
    const target = device.celsius(goal);
    // The days since Autopilot Setup started (`start`; the next day is the first scored), at most
    // two weeks, in every step: the story does not break between them. Days before it are not
    // Autopilot's: on day 1 they read as its work.
    const days = !state ? [] : (device.autopilot?.indoorDays(today, 14, timeZone, MIN_COVERAGE) ?? []).filter((d) => d.date > state.start);
    const graph = (extra: Record<string, unknown> = {}) => (days.length
        ? {chart: {days: days.map((d) => ({label: dayLabel(d.date), mean: d.mean})), target: goal, ...extra}} : {});
    // How far the step has come: 1 once it is done, so never quite there before.
    const far = step === 'learning' ? Math.min(summary?.day ?? 0, summary?.expect ?? 1) / ((summary?.expect ?? 1) + 1)
        : step === 'settling' ? settleProgress(state?.days ?? []).have / (SETTLED_DAYS + 1)
            : Math.min(CHECK_DAYS, streak(state?.calibrating?.days ?? [])) / (CHECK_DAYS + 1);
    // The three steps, for the Heating card: what each waits for, how far it is and how long is left.
    let left = '', needs: Need[] = [];
    const prices = !!device.autopilot?.hasPrices?.();
    const aim = {learning: t('stage.learning'), settling: t('stage.settling', {target}), calibrating: t('stage.calibrating')} as const;
    const finished = {learning: state?.start, settling: state?.settled ?? state?.stopped} as Partial<Record<Step, string>>;
    const hours = summary?.insights?.hoursPerDegree;
    // From its first hours the cooling time is a guess: said once the forecast can be scored.
    const cools = hours === undefined || (step === 'learning' && summary?.offBy === undefined) ? undefined : hours >= 24 ? t('over_hours', {n: 24}) : t('about_hours', {n: Math.round(hours)});
    const stages = () => order.map((s, k) => {
        const at = order.indexOf(step), date = finished[s as Step];
        if (k < at) return {state: 'done', name: aim[s as keyof typeof aim], when: date && `${t('done_mark')} ${dateFormat(language, {day: 'numeric', month: 'short', timeZone: 'UTC'}).format(new Date(`${date}T12:00:00Z`))}`,
            text: s === 'learning' && cools ? t('cools', {time: cools}) : undefined};
        const text = s === 'learning' ? prices ? t('stage.learning_text') : undefined
            : s === 'settling' ? prices && k > at ? t('stage.settling_text') : undefined : t('stage.calibrating_text');
        return k === at ? {state: 'on', name: aim[s as keyof typeof aim], when: left || undefined, text, needs}
            : {state: 'next', name: aim[s as keyof typeof aim], when: t(s === 'settling' ? 'days_least' : 'days_about', {n: s === 'settling' ? SETTLED_DAYS : CHECK_DAYS}), text};
    });
    const remaining = (n: number) => n === 1 ? t('left_day') : t('left_days', {n});
    const card = (big: string, tone: 'good' | 'warn' | '', fact: string, why: string, more: Record<string, unknown> = {}) =>
        ({title, step: stepText, ...step === 'done' ? {} : {steps: order.map((s, k) => k < order.indexOf(step) ? 1 : s === step ? Math.max(0.1, far) : 0), stages: stages(), left}, big, status: {tone, text: fact}, why, ...step === 'done' ? {} : {help: {text: t('help'), url: `${HEATING_HELP_URL}#autopilot-setup`}}, ...more});
    const check = {text: t('check_link'), url: `${HEATING_HELP_URL}#setup-check`};
    if (device.heatingMode !== 'live') return card(t('off_big'), 'warn', t('paused'), t('off_why'));
    if (!device.getAvailable()) {
        const long = device.unavailableSince !== undefined && Date.now() - device.unavailableSince > 3_600_000;
        return card(t('offline_big'), long ? 'warn' : '', t('paused'), long ? `${t('offline_why')} ${t('offline_act')}` : t('offline_why'), long ? {act: true} : {});
    }
    const fmt = (v: number) => (v > 0 ? `+${v}` : String(v));
    if (step === 'learning') {
        // No summary only while the history loads after a start: the widget's own loading
        // state, which asks again in seconds, not a line that reads as the card's news.
        if (!summary) return {title, loading: true};
        const curve = device.curveControl.heatCurveStore();
        const start = curve.start;
        const n = Math.max(1, summary.day), of = summary.expect;
        left = n < of ? remaining(of - n) : t('learning_checking');
        const off = summary.offBy, days = Math.min(summary.days, summary.needed), steady = Math.min(days, summary.steady ?? 0);
        needs = [{label: t('need.days'), value: t('need.of', {n: days, of: summary.needed}), part: days / summary.needed},
            {label: t('need.forecast'), value: off === undefined ? t('need.not_ready') : `±${device.celsius(Math.round(off * 10) / 10)}`,
                part: off === undefined ? 0 : summary.missing.includes('accuracy') ? Math.min(0.95, READY_RMSE / off) : 1},
            {label: t('need.same'), value: t('need.of', {n: steady, of: STABLE_FITS}), part: steady / STABLE_FITS},
            ...cools ? [{label: t('need.cools'), value: cools}] : []];
        // The start recommendation set the curve (and Undo has not taken it back): that is the news.
        if (start?.applied && curve.adjusted?.day === start.day) {
            return card(t('learning_big'), 'good', t(start.to > start.from ? 'curve_raised' : 'curve_lowered', {from: fmt(start.from), to: fmt(start.to)}),
                t('curve_set_why', {day: Math.min(n, of), of}), graph());
        }
        const counting = n <= of;
        let why = t(counting ? 'learning_why' : 'learning_checking_why');
        // Told at the start, not set ("self"), and the offset not changed since: the value stays in view.
        if (start && !start.applied && start.to !== start.from && curve.offset === start.from)
            why = `${why} ${t(start.to > start.from ? 'curve_low' : 'curve_high', {target, to: fmt(start.to), from: fmt(start.from)})}`;
        return card(t('learning_big'), '', counting ? t('learning_day', {day: n, of}) : t('learning_checking'), why, graph());
    }
    if (step === 'done') return card(t('done_big'), 'good', t('done_fact', {target}), t('done_why'), graph());
    const one = (v: number) => device.celsius(v);
    if (step === 'settling') {
        const scored = state?.days ?? [];
        const held = Math.min(SETTLED_DAYS, settleRun(scored));
        needs = [{label: t('need.within', {c: device.celsius(SETTLED_K)}), value: t('need.of', {n: held, of: SETTLED_DAYS}), part: held / SETTLED_DAYS}];
        const settleWhy = (down: boolean, at = target) => t(down ? 'settle_why_down' : 'settle_why', {target: at});
        if (!scored.length) {
            // The start day is never scored: the first result is the morning after the first full day.
            const due = state ? after(state.start, 2) : today;
            const fact = daysBetween(today, due) > 1
                ? t('first_result_on', {day: dateFormat(language, {weekday: 'long', timeZone: 'UTC'}).format(new Date(`${due}T12:00:00Z`))})
                : t('first_result');
            return card(t('settling_big', {target}), '', fact, settleWhy(false), graph());
        }
        const latest = scored[scored.length - 1];
        needs.unshift({label: t('need.yesterday'), value: one(latest.mean)});
        // A new home target since the last day scored (not a setback, not Away, which says
        // itself): the step carries on to it, which the planner reaches and the base offset moves to
        // once it holds (base-offset.ts `retarget`); then `SETTLED_DAYS` on it. Ends once a day on it
        // has been scored.
        if (!device.autopilotAway() && !latest.low && Number.isFinite(setpoint) && Math.abs(setpoint - latest.setpoint) > SETPOINT_MOVED_K) {
            return card(t('settling_big', {target}), '', t('yesterday_when', {temp: one(latest.mean), when: when(after(today, SETTLED_DAYS))}),
                t(setpoint < latest.setpoint ? 'target_down_why' : 'target_up_why', {target}), graph());
        }
        const at = device.celsius(latest.setpoint);
        const view = device.curveView();
        const changed = view.changed !== undefined && state && view.changed > state.start ? view.changed : undefined;
        const ahead = projectSettle(scored);
        const {eta: ends} = settleProgress(scored, ahead, changed);
        if (ends) left = remaining(ends);
        // The pace carried on to the done day, held in the band once it gets there.
        const path = (ahead ?? []).slice(0, ends ?? 0);
        while (ends !== undefined && path.length < ends) path.push(path[path.length - 1] ?? latest.mean);
        const done = ends === undefined ? undefined : after(latest.date, ends);
        // Only the days after the graph's last: before the morning's score the graph already
        // has yesterday, and the projection must not draw it twice.
        const shown = days[days.length - 1]?.date ?? latest.date;
        const ahead2 = path.map((mean, k) => ({date: after(latest.date, k + 1), mean})).filter((d) => d.date > shown);
        const projected = () => graph(ahead2.length ? {projection: {days: ahead2.map((d) => ({label: dayLabel(d.date), mean: d.mean}))}, doneLabel: t('done_mark')} : {});
        const range = profileLimits(device.heatingRange());
        const below = latest.mean < latest.setpoint - range.lower, above = latest.mean > latest.setpoint + range.upper;
        if (below || above) {
            // Two weeks on this target without getting there: something may hold it back.
            const stuck = state !== undefined && daysBetween(state.targetAt ?? state.start, today) >= STUCK_DAYS;
            if (stuck) return card(t('settling_big', {target: at}), 'warn', t('yesterday', {temp: one(latest.mean)}),
                t(above ? 'stuck_warm_why' : 'stuck_why', {target: at}), {...graph(), action: check, act: true});
            return card(t('settling_big', {target: at}), '', done ? t('yesterday_when', {temp: one(latest.mean), when: when(done)})
                : t('yesterday', {temp: one(latest.mean)}), settleWhy(above, at), projected());
        }
        return card(t('settling_big', {target: at}), 'good', done ? t('on_track_when', {when: when(done)}) : t('on_track'),
            t('on_track_why', {temp: one(latest.mean), n: SETTLED_DAYS, target: at}), projected());
    }
    // Curve check.
    const store = device.curveControl.heatCurveStore();
    const view = device.curveView();
    const asked = store.told?.to;
    if (asked !== undefined && store.offset !== undefined && view.asked)
        return card(t('ask_big', {to: fmt(asked)}), 'warn', t('your_turn'), t(asked > store.offset ? 'ask_why_low' : 'ask_why_high', {target}), {...graph(), act: true});
    // A change since the start is checked on the settled days after it too (settling.ts
    // `calibrateDay`), so they count here before the first day of this step is scored.
    const changed = state ? changedSince(state, view) : undefined;
    const checks = state?.calibrating?.days?.length ? state.calibrating.days : state && changed ? daysAfter(state.days, changed) : [];
    const run = streak(checks);
    const start = state?.calibrating?.start ?? state?.settled ?? state?.stopped ?? today;
    const last = checks[checks.length - 1];
    const held = Math.min(CHECK_DAYS, run);
    needs = [...last ? [{label: t('need.yesterday'), value: one(last.mean)}] : [],
        {label: t('need.held', {target}), value: t('need.of', {n: held, of: CHECK_DAYS}), part: held / CHECK_DAYS}];
    if (held && held < CHECK_DAYS) left = remaining(CHECK_DAYS - held);
    const big = t('check_big', {target});
    if (last && !last.ok) return card(big, '', t('check_again', {temp: one(last.mean)}), t('check_again_why', {n: CHECK_DAYS}), graph());
    // Only a change since Autopilot heating started is this step's to check (settling.ts
    // `changedSince`); an older one is the curve it learned on, not one it just made.
    const move = changed ? store.moved ?? store.adjusted : undefined;
    const byAutopilot = !!store.adjusted && store.adjusted.day === store.changed;
    const why = !move ? t('check_why', {n: CHECK_DAYS, target})
        : byAutopilot ? t(move.to > move.from ? 'check_why_raised' : 'check_why_lowered', {n: CHECK_DAYS, target})
            : t('check_why_you', {n: CHECK_DAYS, target});
    // Enough days in a row already: done once today is scored.
    const done = checks.length ? run >= CHECK_DAYS ? today : after(last!.date, CHECK_DAYS - run) : after(start, CALIBRATE_MAX_DAYS);
    return card(big, 'good', t('on_track_when', {when: when(done)}), why, graph());
}

/** The indoor temperature, today per function over the price, what comes next, and who controls
 *  what (autopilot/pump-card.ts). */
export function overviewWidget(device: NibePumpDevice) {
    const text = device.dashboardText;
    const t = (key: string, tokens?: Record<string, string | number>) => device.homey.__(`autopilot.overview.${key}`, tokens);
    const title = text('pump');
    const siblings = device.pumpDevices();
    const byRole = new Map<string, any>(siblings.map((d) => [d.role, d]));
    const kinds = OVERVIEW_KINDS.filter((k) => byRole.has(k));
    if (!kinds.length) return {kind: 'pump', title, empty: device.homey.__('autopilot.energy.no_functions')};
    if (!device.getAvailable() && connecting(device)) return {kind: 'pump', title, boot: startUp(device.homey, 'pump')};
    const offline = device.getAvailable() ? undefined : device.unavailableText ?? t('offline');
    const now = Date.now(), slot = slotOf(now);
    const local = localClock(device.homey.clock.getTimezone());
    const one = (v: number) => numberFormat(device.homey.i18n.getLanguage(), {minimumFractionDigits: 1, maximumFractionDigits: 1}).format(v);
    const today = localDate(now, device.homey.clock.getTimezone());
    // Times on another day say so: the timeline is today's.
    const at = (from: number, to?: number) => [local(from).date === today ? undefined : text('tomorrow'),
        to === undefined ? device.clock(from) : `${device.clock(from)}–${device.clock(to)}`].filter(Boolean).join(' ');
    const day = todaySlots(slot, (ms) => local(ms).date);
    const heater = byRole.get('heating'), water = byRole.get('hotwater');
    const runs = (d: any) => !!d && autopilotRuns(d.smartMode() as SmartMode);
    const heats = runs(heater), heatsWater = runs(water);

    // Heating's plan from now, and before it what it did, named slot by slot as the plan card names them.
    const steps = heats && !offline ? planSlots(heater.heatingFeed?.state, slot, CARD_SLOTS, heater.awayReturn()) : [];
    const heating = heatRuns(steps);
    const past = heats && !offline ? heater.autopilot?.recent(day.from, slot - day.from) ?? Array.from({length: slot - day.from}, () => ({})) : [];
    // Hot water's: the runs ahead, the one under way and what the day still expects.
    const ahead = heatsWater && !offline ? water.hotwaterAutopilot?.outlook(day.from, day.n) : undefined;
    const next = ahead?.next;

    const cap = (d: any) => {
        const name = (d.getCapabilities() as string[]).find((c) => c.startsWith('measure_temperature'));
        const v = name ? d.getCapabilityValue(name) : NaN;
        return Number.isFinite(v) ? `${one(v)} °C` : '—';
    };
    const lanes = kinds.map((kind) => {
        const name = device.homey.__(`groups.${kind}`);
        if (kind === 'heating') {
            return {kind, name, label: heats && !offline ? device.homey.__(`autopilot.heating.status_name.${heater.heatingStatusNow()}`) : name,
                bars: heatBars(past, heating, day.n),
                ...heating[1] ? {sub: text('until', {time: device.clock((slot + heating[1].from) * SLOT_MS)})} : {}};
        }
        if (kind === 'hotwater') {
            const litres = water.tankLitresNow(), full = water.hotwaterAutopilot?.litresAt(HOT_TANK_C);
            const when = next && (next.running ? text('until', {time: device.clock(next.at + next.minutes * 60_000)})
                : local(next.at).date === today ? `${t('next')} ${device.clock(next.at)}` : at(next.at));
            return {kind, name, ...when ? {sub: when} : {},
                ...typeof litres === 'number' && full ? {fill: Math.min(1, litres / full)} : {},
                label: typeof litres === 'number' ? `${Math.round(litres)} L` : '—',
                bars: waterBars((ahead?.slots ?? []).map((s: {charge?: number; ran?: true}) => s.charge !== undefined || !!s.ran))};
        }
        return {kind, name, label: cap(byRole.get(kind))};
    });
    // The time axis belongs to a plan: without one there is nothing to place on it.
    const planning = heats && !offline;
    const known = new Map((planning ? heater.heatingPriceSlots() as {at: number; price?: number}[] : []).map((p) => [slotOf(p.at), p.price]));
    const read = planning ? heater.autopilot?.outlook(day.from, day.n) : undefined, kept = planning ? heater.autopilot?.snapshot() : undefined;
    const prices = priceBars(Array.from({length: day.n}, (_, k) =>
        known.get(day.from + k) ?? read?.[k]?.price ?? kept?.get(day.from + k)?.price ?? ahead?.slots[k]?.price));
    const planned = !!prices || lanes.some((lane) => 'bars' in lane && !!lane.bars.length);
    const time = {at: (now / SLOT_MS - day.from) / day.n, text: device.clock(now)};
    const hours = Array.from({length: day.n / 4}, (_, h) => device.clock((day.from + 4 * h) * SLOT_MS));
    const ticks = planned ? dayTicks(hours, time.at) : [];

    // What comes next, the soonest first.
    const events: {order: number; kind: OverviewKind; title: string; time: string; text?: string}[] = [];
    const step = heating[1];
    if (step) {
        const c = stepTemperatures(step, steps);
        const word = (['easing_off', 'holding', 'preheating'] as const)[step.level];
        events.push({order: step.from, kind: 'heating', title: device.homey.__(`autopilot.heating.status_name.${word}`),
            time: at((slot + step.from) * SLOT_MS, step.open ? undefined : (slot + step.to) * SLOT_MS),
            ...c ? {text: 'around' in c ? t('around', {c: one(c.around)}) : t('from_to', {from: one(c.from), to: one(c.to)})} : {}});
    }
    if (next && next.at < now + CARD_SLOTS * SLOT_MS) {
        const end = next.at + next.minutes * 60_000;
        const use = water.hotwaterAutopilot.tank(day.from, day.n + 1)?.forecast;
        const left = (from: number) => expectedAhead(use, hours.length, from - day.from).reduce((sum, l) => sum + l, 0);
        const reason = next.manual ? 'more' : waterReason(next.reason, left(slotOf(end)));
        const litres = next.targetC === undefined ? undefined : water.hotwaterAutopilot.litresAt(next.targetC);
        const target = next.targetC === undefined ? undefined : `${Math.round(next.targetC)} °C`;
        const heatsTo = reason === 'legionella' || litres === undefined ? target : `${Math.round(litres)} L (${target})`;
        const why = reason === 'running' ? undefined
            : reason === 'today' ? t('estimated_today', {litres: Math.round(left(slot) / 5) * 5})
                : device.homey.__(`autopilot.hotwater_charge.reason.${reason}`);
        events.push({order: next.running ? -1 : (next.at - slot * SLOT_MS) / SLOT_MS, kind: 'hotwater', title: text('water'),
            time: next.running ? text('until', {time: device.clock(end)}) : at(next.at, end),
            text: [heatsTo, why].filter(Boolean).join(' · ') || undefined});
    }
    events.sort((a, b) => a.order - b.order);

    // Who controls what, and the day type the plans count on. Away has its own box.
    const away = device.widgetAway();
    const control: [string, string][] = kinds.map((kind) => {
        const d = byRole.get(kind), mode = d.smartMode() as SmartMode;
        if (kind === 'heating' && heats) return [device.homey.__('pair.setup.smart.range_title'), d.heatingRange() === 'off' ? device.homey.__('autopilot.widget.range.off')
            : device.homey.__(`pair.setup.smart.range_${d.heatingRange()}`)];
        if (kind === 'hotwater' && heatsWater) return [device.homey.__('pair.setup.smart.hw_row_comfort'), device.homey.__(`pair.setup.smart.range_${d.hotwaterComfort()}`)];
        return [device.homey.__(`groups.${kind}`), mode === 'spa' ? t('mode_spa') : title];
    });
    if (!away && (heats || heatsWater)) {
        const type = dayTypeAt(readDayType(device.homey.settings.get(DAY_TYPE_SETTING)), now, local);
        control.push([text('today'), device.homey.__(`autopilot.hotwater_use.${type}`)]);
    }

    const setup = !offline && heater?.heatingMode === 'live' ? heater.settleWidget() as {
        step?: string; big?: string; empty?: string; why?: string; status?: {text: string};
        action?: Section['link']; help?: Section['link'];
    } : undefined;
    const rows: ({id: string; title: string; events?: Omit<typeof events[number], 'order'>[]} & Section)[] = [];
    if (events.length) rows.push({id: 'next', title: t('next'), events: events.map(({order, ...e}) => e)});
    rows.push({id: 'control', title: text('control'), rows: control});
    if (setup?.help && setup.big && !setup.empty) {
        rows.push({id: 'setup', title: setup.big, text: [[setup.step, setup.status?.text].filter(Boolean).join(' · '), setup.why].filter(Boolean).join('\n'),
            link: setup.action || setup.help});
    }

    const alarm = device.hasCapability(ALARM_ACTIVE_CAPABILITY) && device.getCapabilityValue(ALARM_ACTIVE_CAPABILITY) === true
        ? String(device.getCapabilityValue(ALARM_TEXT_CAPABILITY) ?? '') || undefined : undefined;
    const warnings = OVERVIEW_KINDS.flatMap((k) => {
        const d = byRole.get(k);
        return d?.warningText ? [{text: d.warningText as string, advice: !!d.adviceShown && !d.accessWarning}] : [];
    });
    if (device.warningText) warnings.unshift({text: device.warningText, advice: false});

    // What it does now, from its operating priority, and the power it takes.
    const raw = offline ? undefined : device.connection?.priorityNow();
    const role: string | undefined = raw === undefined ? undefined : device.profile.role.priorityToRole[raw];
    const doing = role === 'main' ? 'idle' : (OVERVIEW_KINDS as string[]).includes(role ?? '') ? role : undefined;
    const watts = siblings.filter(d => d.hasCapability(ACTIVE_POWER_CAPABILITY)).map(d => d.getCapabilityValue(ACTIVE_POWER_CAPABILITY));
    const power = !offline && watts.length && watts.every(Number.isFinite)
        ? `${one(watts.reduce((a, v) => a + v, 0) / 1000)} kW` : undefined;

    const indoor = heater?.getCapabilityValue('measure_temperature');
    const aim = heater && (heater.warmingForReturn() ? heater.awayReturn()?.setpoint ?? heater.homeThermostat() : heater.heatingTarget());
    const target = Number.isFinite(aim) ? aim as number : undefined;
    const scale = Number.isFinite(indoor) ? indoorScale(indoor, target, offline ? [] : heater.indoorSpread()) : undefined;
    const end = (e?: {at: number; label: number; value: number}) => e && {at: e.at, label: e.label, text: one(e.value)};
    const hero = heater && {value: Number.isFinite(indoor) ? `${one(indoor)} °C` : '—',
        label: [t('indoor'), target === undefined ? undefined : t('target', {target: `${one(target)} °C`}),
            scale?.low && `${one(scale.low.value)}–${one(scale.high!.value)} °C`].filter(Boolean).join(', '),
        ...scale ? {scale: {...scale, low: end(scale.low), high: end(scale.high)}} : {}};

    const alert = overviewAlert({offline, alarm, warnings}, t);
    const limit = offline ? undefined : byRole.get('main')?.powerLimitOn?.();
    const awayText = away && (away.until === undefined ? text('awayNoReturn') : heater?.awayLine());
    // What the card still waits for after a start, the first of them named.
    const wait = offline ? undefined : awaitsPlan(device, heater) ? 'plan'
        : heatsWater && !next && !water.hotwaterAutopilot?.planReady() && !water.hotwaterAutopilot?.learning?.() && !water.hotwaterAutopilot?.fixedPrice && inTime(device, 'water') ? 'water' : undefined;
    return {kind: 'pump', title, ...wait ? {soon: {...startUp(device.homey, wait), scene: ''}} : {}, ...power ? {power} : {}, ...doing ? {doing: {active: doing !== 'idle', text: t(`now_${doing}`)}} : {},
        ...alert ? {alert} : {}, ...offline ? {stale: true} : {}, ...away ? {away: {title: away.title, text: awayText}} : {},
        ...limit ? {limit: device.homey.__('pair.power_limit.title') + (limit.watts === undefined ? '' : ` ${one(limit.watts / 1000)} kW`)} : {},
        ...hero ? {hero} : {}, lanes, ...prices ? {price: {label: text('priceShort'), bars: prices}} : {}, ...planned ? {now: time, marks: dayTicks(hours, -1).slice(0, -1)} : {}, ticks, rows};
}

export function hotwaterTankWidget(device: NibePumpDevice) {
    const t = device.dashboardText;
    const title = {kind: 'tank', title: t('waterCard')};
    if (!device.getAvailable()) return connecting(device) ? {...title, boot: startUp(device.homey, 'water', 'pump')} : {...title, empty: t('offline')};
    const local = localClock(device.homey.clock.getTimezone());
    const ms = Date.now(), slot = slotOf(ms);
    const day = todaySlots(slot, at => local(at).date);
    const now = slot - day.from;
    const active = autopilotRuns(device.smartMode());
    // What the tank does now, or the button that asks for more.
    const run = active ? device.hotwaterAutopilot?.runState() : undefined;
    const header = {...title, run, ...run === 'heating' ? {context: t('autopilot.tank.charging'), on: true}
        : run === 'starting' ? {context: t('autopilot.tank.starting')}
            : active && device.canBoostHotwater() ? {ask: {label: t('autopilot.tank.more'), busy: t('autopilot.tank.replanning'), failed: t('autopilot.tank.failed')}} : {},
        ...run === 'waiting' ? {warning: t('autopilot.tank.waiting')} : {}};
    const fixed = active && !!device.hotwaterAutopilot?.fixedPrice;
    const view = active ? device.hotwaterAutopilot?.tank(day.from, day.n + 1) : undefined;
    const litres = device.tankLitresNow(view?.litres);
    const lead = litres === undefined ? undefined : Math.round(litres) + ' L';
    const learning = active && !fixed ? device.hotwaterAutopilot?.learning?.() : undefined;
    const need = (key: string, n: number, of: number): Need => ({label: t(`autopilot.start.${key}`), value: t('autopilot.settle_widget.need.of', {n, of}), part: n / of});
    if (learning) {
        const {hours, heated} = learning, days = Math.ceil((LEARN_HOURS - hours) / 24);
        return {...header, ...lead ? {metrics: [{value: lead, label: t('available')}]} : {},
            sub: days ? t(days === 1 ? 'autopilot.start.plan_day' : 'autopilot.start.plan_days', {n: days}) : t('autopilot.start.plan_heated'),
            steps: [(hours / LEARN_HOURS + heated / LEARN_HEATED) / 2],
            sections: [{intro: t('autopilot.start.as_usual'), needs: [need('hours', hours, LEARN_HOURS), need('heated', heated, LEARN_HEATED)]}]};
    }
    // Its saved readings say how long this start takes: no time until they are read.
    if (active && !device.hotwaterAutopilot?.savedReady() && inTime(device, 'water')) return {...header, boot: startUp(device.homey, 'water', 'pump')};
    if (!view) {
        if (fixed) return {...header, lead, sub: t('autopilot.energy.no_prices')};
        // Nothing learned before this start: the history comes first.
        if (active && !device.hotwaterAutopilot?.historyReady() && inTime(device, 'history')) return {...header, boot: startUp(device.homey, 'history')};
        return {...header, lead, sub: t('autopilot.hotwater_use.' + (active ? 'learning' : 'off'))};
    }
    const ends = view.complete ? 'water' : 'history';
    if (!device.hotwaterAutopilot!.planReady() && inTime(device, 'water')) return {...header, boot: startUp(device.homey, ends, 'water')};
    const fives = (l: number) => Math.round(l / 5) * 5 + ' L';
    const draws = view.drawn.slice(0, Math.floor(now / 4) + 1).filter((l): l is number => l !== undefined);
    // Today, 00 to 24: what the tank held, then what the plan expects (dashboard.ts `tankDay`).
    const graph = tankDay(view, day, now, litres, device.clock, {available: t('available'), use: t('waterUse'),
        ran: t('pair.setup.smart.hw_key_heats'), usual: t('usualDay'), busy: t('busyDay'), manual: t('manualRun')});
    const rows: [string, string][] = view.complete ? [[t('used'), draws.length ? fives(draws.reduce((sum, l) => sum + l, 0)) : '—']] : [];
    const next = view.next, away = device.widgetAway();
    const today = next && local(next.at).date === local(ms).date;
    const beforeBack = next && away?.until !== undefined && next.at < away.until;
    // The next heating, or when the one under way is done, is one of the figures. Anything else about it is said below them.
    const sub = next?.running ? undefined
        : beforeBack ? t('nextBeforeBack', {time: t(today ? 'at' : 'autopilot.hotwater_daily.tomorrow_bare', {time: device.clock(next.at)})})
            : next ? undefined : fixed ? t('autopilot.energy.no_prices') : !away ? t('none') : away.label ? t('waterReady', {until: away.label}) : t('waterAway');
    const metrics = [{value: lead ?? '—', label: t('available')}];
    if (next && !sub) metrics.push(next.running ? {value: device.clock(next.at + next.minutes * 60_000), label: t('ready')}
        : {value: device.clock(next.at), label: t(today ? 'plannedHeating' : 'plannedTomorrow')});
    if (graph && !away) metrics.push({value: fives(graph.expected.reduce((sum, l) => sum + l, 0)), label: t('expectedUse')});
    // The plan is here before a day the app's own readings don't cover.
    if (!view.complete && inTime(device, 'history')) return {...header, metrics, sub, boot: startUp(device.homey, 'history')};
    const last = device.hotwaterAutopilot?.lastChargeSince(day.from * SLOT_MS, ms);
    // While the household's answers still weigh in: what the plan rests on.
    const household = device.hotwaterAutopilot?.household?.(), measured = device.hotwaterAutopilot?.measuredDays?.();
    const based = household && measured && (measured.working < LEARNED_MIN_DAYS || measured.free < LEARNED_MIN_DAYS) ? [{title: t('autopilot.start.based'),
        needs: [{label: t('pair.setup.smart.hw_household'), value: household.people === 1 ? t('pair.setup.smart.hw_row_person') : t('pair.setup.smart.hw_row_people', {n: household.people})},
            need('working', Math.min(LEARNED_MIN_DAYS, measured.working), LEARNED_MIN_DAYS), need('free', Math.min(LEARNED_MIN_DAYS, measured.free), LEARNED_MIN_DAYS)],
        text: t('autopilot.start.replaces')}] : [];
    return {...header, metrics, sub, graph, sections: [...last ? [last] : [], ...rows.length ? [{rows}] : [], ...based]};
}

/** What the Plan vs actual widget draws: this pump's Heating and Hot water, side by side. */
export function costCheckWidget(device: NibePumpDevice) {
    const t = (key: string, tokens?: Record<string, string | number>) => device.homey.__(`autopilot.cost_check.${key}`, tokens);
    const address = device.getSettings().address;
    const pump = (device.driver.getDevices() as NibePumpDevice[]).filter((d) => d.getSettings().address === address);
    const of = (role: string) => pump.find((d) => d.role === role);
    const ledgers = (['heating', 'hotwater'] as const).flatMap((role) => {
        const d = of(role);
        return d ? [{label: t(role), days: d.costLedger()}] : [];
    });
    const timeZone = device.homey.clock.getTimezone();
    const language = device.homey.i18n.getLanguage();
    const currency = String(pump.map((d) => d.getStoreValue(SAVINGS_CURRENCY_STORE)).find(Boolean) ?? '');
    return forecastCheck(ledgers, Date.now(), timeZone, v => moneyText(v, 2, language, currency), device.dashboardText);
}

export function savingsWidget(device: NibePumpDevice) {
    const devices = device.role === 'main' ? device.pumpDevices() : [device];
    const sources: EnergySource[] = [];
    for (const role of ['heating','hotwater'] as const) {
        const d = devices.find(device => device.role === role);
        if (!d) continue;
        const days = d.getStoreValue(SAVINGS_STORE);
        sources.push({role, days:Array.isArray(days) ? days : [], currency:d.priceCurrency()});
    }
    const result = energyPeriods(sources, Date.now(), device.homey.clock.getTimezone(), device.homey.i18n.getLanguage(), device.dashboardText, SAVINGS_HELP_URL);
    if (!result.periods?.some(p => p.empty === device.dashboardText('firstDay'))) return result;
    const own = devices.filter(d => d.role === 'heating' || d.role === 'hotwater');
    const price = pricesFor(device.homey).known;
    const priced = price ? price.dynamic || price.price !== undefined : own.some(d => d.hadPrices);
    // With no price set there are no costs to wait for, nor once the history was read on an earlier start.
    const pending = (priced || !price) && inTime(device, 'costs')
        && own.some(d => !d.savingsHistory.savingsReadOnce && (!price || !Array.isArray(d.getStoreValue(SAVINGS_STORE))));
    if (!pending && priced) return result;
    const empty = device.dashboardText(pending ? 'check' : 'autopilot.energy.set_price');
    if (result.periods.every(p => p.empty)) return {kind:'cost', title:result.title, ...pending ? {boot: startUp(device.homey, 'costs')} : {empty}};
    for (const p of result.periods) if (p.empty) p.empty = empty;
    return result;
}
