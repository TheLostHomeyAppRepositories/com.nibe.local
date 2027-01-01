import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pricesFor} from '../lib/gateway-prices';
import {existsSync, readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import Module from 'node:module';
import {chargeShort} from '../lib/autopilot/hotwater-texts';
import {forecastCheck, planCard, tankDay, timeline} from '../lib/autopilot/dashboard';
import {energyPeriods, localHours, observedRuns, signalDay} from '../lib/autopilot/widget-data';
import {Translate} from '../lib/autopilot/overview';
import {SavingsDay} from '../lib/autopilot/savings';
import {awayUntilLabel} from '../lib/autopilot/away';

const manifest = JSON.parse(readFileSync('app.json', 'utf8'));
const translations = (lang = 'en'): Translate => {
    const locale = JSON.parse(readFileSync('locales/' + lang + '.json', 'utf8'));
    return (key, tokens = {}) => {
        const path = key.includes('.') ? key : 'dashboard.' + key;
        const text = path.split('.').reduce((obj, k) => obj?.[k], locale);
        assert.equal(typeof text, 'string', lang + ' ' + path);
        return text.replace(/__(\w+)__/g, (_: string, token: string) => {
            assert.ok(token in tokens, key + ' ' + token);
            return String(tokens[token]);
        });
    };
};
const t = translations();

test('four widgets, no development widget in release', () => {
    assert.deepEqual(Object.keys(manifest.widgets).sort(), ['day_plan', 'hotwater_tank', 'overview', 'savings']);
    assert.ok(!manifest.widgets.cost_check && !existsSync('widgets/cost_check'));
    assert.ok(existsSync('dev/cost_check/widget.compose.json'));
    execFileSync(process.execPath, ['dev/widgets/build.mjs', '--check']);
});

test('saved function ids resolve to the right pump and the developer API follows the manifest', () => {
    const loader = Module as any, original = loader._load;
    let app: any;
    try {
        loader._load = function (id: string, ...args: any[]) {
            return id === 'homey' ? {App: class {}} : original.call(this, id, ...args);
        };
        app = new (require('../app'))();
    } finally { loader._load = original; }
    const devices = ['a', 'b'].flatMap(address => ['main', 'heating', 'hotwater'].map(role => ({
        role, getData: () => ({id: address + '#' + role}), getSettings: () => ({address}),
        savingsWidget: () => role + address, overviewWidget: () => role + address,
        hotwaterTankWidget: () => role + address, costCheckWidget: () => role + address,
    })));
    app.homey = {manifest, drivers: {getDrivers: () => [{getDevices: () => devices}]}, __: t};
    assert.equal(app.dashboardWidget('savings', 'b#heating'), 'mainb');
    assert.equal(app.dashboardWidget('hotwater_tank', 'b#hotwater'), 'hotwaterb');
    assert.equal(app.dashboardWidget('overview', 'a#main'), 'maina');
    assert.equal(typeof app.dashboardWidget('savings', 'missing#heating'), 'object');
    assert.throws(() => app.dashboardWidget('cost_check'), /Unknown widget/);
    app.homey.manifest = {widgets: {...manifest.widgets, cost_check: {}}};
    assert.equal(app.dashboardWidget('cost_check', 'b#main'), 'mainb');
});

const costDay = (date: string, cost: number, extra: Partial<SavingsDay> = {}): SavingsDay =>
    ({date, cost, mean:1, tiers:[2,2,2], live:1, overMean:0, ...extra});

test('Energy costs add up whole days and compare only the days Autopilot ran both functions', () => {
    const now = Date.parse('2026-12-11T10:00Z');
    const dates = Array.from({length:10}, (_, i) => '2026-12-' + String(i+1).padStart(2,'0'));
    // 1 to 3 Dec: before Autopilot. From 4 Dec heating pays 5 for 6 kWh at 1, hot water 7.
    const heating = dates.map((d,i) => costDay(d, 5, i < 3 ? {live:0} : {}));
    const water = dates.map((d,i) => costDay(d, 7, {boost:false, ...i < 3 ? {live:0} : {}}));
    const periods = (lang='en') => energyPeriods([{role:'heating', currency:'SEK', days:heating}, {role:'hotwater', currency:'SEK', days:water}],
        now, 'Europe/Stockholm', lang, translations(lang), 'https://x').periods!;
    for (const lang of ['en','sv','de','no','da','nl']) {
        const [week, thirty, year] = periods(lang);
        assert.deepEqual([week.compared, thirty.compared].map(s => s!.match(/\d+/g)), [['7','7'], ['7','10']]);
        assert.equal(week.saved, 0);
        assert.equal(week.sub, translations(lang)('costSame'));
        assert.deepEqual({...thirty, id:'', label:''}, {...year, id:'', label:''});
    }
    let [week, thirty] = periods();
    assert.deepEqual([week.lead, thirty.lead], ['84 kr', '120 kr'], 'every recorded day counts in the total');
    assert.match(week.context!, /4.*10 Dec/);
    assert.deepEqual(week.rows![0], {name:'Heating', role:'heating', amount:35, value:'35 kr', saved:7, change:'↓ 7 kr', changeText:'Saved 7 kr'});
    assert.equal(week.rows![1].value, '49 kr');

    // A part day, a gap, a day not priced yet: none is compared. A legionella day is.
    water[9].boost = true; water[9].live = .5; heating[8].live = .5; heating[7].missingHours = 1; delete water[6].overMean;
    for (const d of heating) d.overMean = 1;
    [week] = periods();
    assert.equal(week.saved, 3*(12+6) - 36);
    assert.deepEqual([week.sub, week.good, week.compared], ['Saved 18 kr', true, 'Comparable days: 3 of 7']);
    assert.deepEqual(week.rows!.map(r => [r.saved, r.change, r.changeText]), [[21, '↓ 21 kr', 'Saved 21 kr'], [-3, '↑ 3 kr', 'Cost 3 kr more']], 'each function on its own');
    water[9].live = 1;
    assert.equal(periods()[0].compared, 'Comparable days: 4 of 7', 'a legionella run is needed without Autopilot too');
    water[9].live = .5;
    // The heat a lower target left out counts at the price it would have cost.
    heating[4].lower = 3;
    assert.equal(periods()[0].sub, 'Saved 24 kr');
    for (const d of heating) d.overMean = -.5;
    // Heating at half the price: 9 + 1.5 for the lower target, hot water 18, against 36 paid.
    assert.deepEqual([periods()[0].sub, periods()[0].good], ['Cost 7 kr more', false]);

    heating[3].live = .5;
    [week] = periods();
    assert.deepEqual([week.saved, week.sub, week.compared], [undefined, 'No comparison yet', 'Comparable days: 2 of 7']);
});

test('Energy costs leave out a function Autopilot does not run, and say nothing of savings before it has run', () => {
    const now = Date.parse('2026-12-06T10:00Z');
    const days = ['01','02','03','04','05'].map(d => costDay('2026-12-' + d, 5));
    const off = days.map(({overMean, ...d}) => ({...d, live:0}));
    const make = (heat: SavingsDay[], water: SavingsDay[], currency='SEK') => energyPeriods([{role:'heating', currency:'SEK', days:heat},
        {role:'hotwater', currency, days:water}], now, 'Europe/Stockholm', 'en', t).periods!;
    assert.deepEqual(make(days, off)[0].saved, 5);
    assert.deepEqual(make(days, [])[0].saved, 5, 'a device just added has no days yet');
    assert.equal(make(off, off)[0].compared, undefined);
    assert.equal(make(off, off)[0].lead, '50 kr');
    assert.ok(make([], []).every(p => p.empty === t('firstDay')));
    assert.ok(make(days, off, 'EUR').every(p => p.empty === t('mixed')));
    assert.equal(energyPeriods([{role:'heating', currency:'SEK', days}], now, 'Europe/Stockholm', 'en', t).periods![0].rows![0].change, undefined, 'one function: said once');
    const euro = energyPeriods([{role:'heating', currency:'EUR', days}], now, 'Europe/Stockholm', 'en', t).periods!;
    const halves = [costDay('2026-12-05', 366.4)], more = [costDay('2026-12-05', 46.5)];
    const [shown] = make(halves, more);
    assert.deepEqual([shown.lead, ...shown.rows!.map(r => r.value)], ['413 kr', '366 kr', '47 kr'], 'the rows add up');
    assert.deepEqual([euro[0].lead, euro[0].sub], ['€25.00', 'Saved €5.00']);
});

test('plan uses elapsed hours, preserves gaps and joins a running run with its plan', () => {
    const zone = 'Europe/Stockholm';
    for (const [date,n] of [['2026-03-29',23],['2026-12-02',24],['2026-10-25',25]] as const) {
        const hours = localHours(date,zone);
        assert.equal(hours.length,n);
        const first = hours[0], slot = first / 900000;
        const actual = observedRuns([slot+1,slot-1,slot,slot,slot+5]);
        const input = {hours, slots:Array.from({length:n*4+48},()=>({indoor:21, setpoint:21, shift:0})), now:first+5400000, past:false,
            prices:hours.map((_,i)=>i), heating:hours.map(()=>1), hotwater:hours.map((_,i)=>i ? 0 : .5), counted:.25, actual,
            ahead:[{at:first+4500000, minutes:60}, {at:hours[n-1], minutes:60}], lang:'en',
            clock:(at:number) => new Date(at).toLocaleTimeString('sv-SE',{timeZone:zone,hour:'2-digit',minute:'2-digit'})};
        const day = signalDay(input,t);
        assert.equal(day.cursor, 1.5);
        assert.equal(day.indoor.length, n*4);
        assert.equal(new Set(day.times.slice(0,-1)).size,n);
        assert.deepEqual(day.water.map(r=>r.at), [0, 1.25, n-1], 'clipped at midnight, under way once, then the one to come');
        assert.deepEqual([day.used, day.doing[0], day.doingNow], ['1.8 kWh so far','Maintaining','Maintaining'], 'the hour done, and what is counted of this one');
        assert.equal(signalDay({...input, lang:'sv'}, translations('sv')).used, '1,8 kWh hittills');
        assert.equal(signalDay({...input, past:true},t).used, (n + .5).toFixed(1) + ' kWh');
        assert.equal(signalDay({...input, past:true, heating:[undefined,...input.heating.slice(1)]},t).used, 'Partial data', 'never a total with an hour missing');
        assert.equal(signalDay({...input, counted:undefined},t).used, 'Partial data');
        // Hot water only: no heating, no indoor, its own electricity.
        const water = signalDay({...input, slots:[], heating:undefined},t);
        assert.deepEqual([water.used, water.doingNow, water.indoor.some(Number.isFinite)], ['0.8 kWh so far', undefined, false]);
    }
});

test('an hour is named by what most of it did, and indoor now is the device\'s own reading', () => {
    const hours = localHours('2026-12-02','Europe/Stockholm');
    const day = signalDay({hours, slots:Array.from({length:96},(_,k)=>({indoor:21, setpoint:21, shift:k === 4 ? -3 : k < 8 ? 3 : 0})), now:hours[2],
        past:false, prices:[], actual:[], ahead:[], lang:'en', clock:String, indoor:21.44}, t);
    assert.deepEqual([day.doing[0], day.doing[1], day.doing[2], day.doingNow], ['Boosting','Boosting','Maintaining','Maintaining']);
    assert.deepEqual([day.reading, day.used, day.target[0]], [21.4, undefined, 21]);
});

test('the first forecast needs every hour for both roles, including the 25-hour clock change', () => {
    const from = Date.parse('2026-10-24T22:00Z');
    const day = {date:'2026-10-25', from, until:from + 25 * 3600000, expected:Array(25).fill(2), actual:Array(25).fill(1)};
    const ledgers = [{label:'Heat', days:[day]}, {label:'Water', days:[{...day, actual:[...day.actual]}]}];
    const check = () => forecastCheck(ledgers, day.until + 100, 'Europe/Stockholm', String, t);
    assert.equal(check().lead, '50 below plan');
    ledgers[1].days[0].actual[0] = null;
    assert.equal(check().lead, 'Partial data');
    ledgers[1].days[0].actual[0] = 0;
    day.from += 3600000;
    assert.equal(check().lead, 'Partial data');
});

test('the plan labels tomorrow, preserves gaps and never guesses a price movement', () => {
    const now = Date.parse('2026-12-13T21:00Z'), at = now + 7200000;
    const clock = () => '00:00';
    for (const lang of ['en','sv','de','no','da','nl']) {
        const text = translations(lang);
        const plan = planCard({events:[{kind:'ease', at, until:at + 3600000}]}, [{at, price:2}], now,
            'Europe/Stockholm', clock, text);
        assert.equal(plan.context, text('tomorrow'));
        assert.equal(plan.sub, plan.events[0].end);
    }
    assert.deepEqual(timeline([0, undefined, -1], 0, 'Price', 'kr', clock, t)?.series, [0, undefined, -1]);
});

test('each heating event names the price peak or cheap hours it is for', () => {
    // A duck day in local time (UTC+1): cheap night, a morning peak 07–09, cheap midday, a higher evening peak 17–20.
    const day = Date.parse('2026-12-17T00:00+01:00'), H = 3600000, Q = H / 4;
    const level = (h: number) => h >= 17 && h < 20 ? 3 : h >= 7 && h < 9 ? 2 : h >= 11 && h < 14 ? 0.5 : 1;
    const prices = Array.from({length: 96}, (_, k) => ({at: day + k * Q, price: level(Math.floor(k / 4))}));
    const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', {timeZone: 'Europe/Stockholm', hour: '2-digit', minute: '2-digit'});
    const at = (h: number) => day + h * H;
    const why = (events: any[], now = at(4), p = prices) =>
        planCard({events}, p, now, 'Europe/Stockholm', clock, t).events.map(e => e.why);
    // Two events at most, as statusEvents gives them.
    assert.deepEqual(why([{kind: 'preheat', at: at(5), until: at(7)}, {kind: 'ease', at: at(7), until: at(9)}]),
        ['Before the price peak at 07:00', 'Prices peak at 07:00']);
    // Hot water first pushes the ease-off out of the list; the pre-heat still names the peak.
    assert.deepEqual(why([{kind: 'hotwater', at: at(13), now: false}, {kind: 'preheat', at: at(15), until: at(17)}], at(10)),
        [undefined, 'Before the price peak at 17:00']);
    // A pre-heat in the day's cheapest hours, and one outside them that names nothing.
    assert.deepEqual(why([{kind: 'preheat', at: at(11), until: at(13)}], at(10)), ['Prices are lowest then']);
    assert.deepEqual(why([{kind: 'preheat', at: at(21), until: at(22)}], at(20)), ['Until 22:00']);
    // A long ease-off still names its peak's start, not an earlier shoulder.
    assert.deepEqual(why([{kind: 'ease', at: at(15), until: at(21)}], at(10)), ['Prices peak at 17:00']);
    // Warming for the end of Away: the return is why, not the price.
    assert.deepEqual(planCard({events: [{kind: 'preheat', at: at(11), until: at(13)}]}, prices, at(10), 'Europe/Stockholm', clock, t,
        {from: at(11) / Q, to: at(18) / Q}).sub, 'Before you\'re back');
    // Under way: until when, not why.
    assert.deepEqual(why([{kind: 'ease', at: at(7), until: at(9)}], at(7.5)), ['Until 09:00']);
    // Flat prices name nothing.
    assert.deepEqual(why([{kind: 'preheat', at: at(5), until: at(7)}, {kind: 'ease', at: at(7), until: at(9)}], at(4),
        prices.map(p => ({...p, price: 1}))), ['Until 07:00', 'Until 09:00']);
});

function pumpDevice() {
    const loader = Module as any, original = loader._load;
    let main: any;
    try {
        loader._load = function (id: string, ...args: any[]) {
            return id === 'homey' ? {Device: class {}, Driver: class {}} : original.call(this, id, ...args);
        };
        main = new (require('../lib/device').NibePumpDevice)();
    } finally { loader._load = original; }
    return main;
}

test('device cards surface alerts, clear finished setup and drop live claims offline', ctx => {
    const main = pumpDevice();
    const heat = {
        role:'heating', getSettings: () => ({address:'pump'}), getData: () => ({id:'old#heating'}), smartMode: () => 'autopilot',
        hasCapability: () => false, getCapabilityValue: () => 22, heatingStatusNow: () => 'learning', heatingPriceSlots: () => [], indoorSpread: () => [], awayReturn: () => undefined, heatingMode: 'live', heatingRange: () => 'save', heatingTarget: () => 22, autopilotAway: () => false, warmingForReturn: () => false,
        heatingLimits: () => ({lower:.5, upper:.5}), comfortLog: () => [],
        settleWidget: (): any => ({step:'Step 1', big:'Learning', help:{text:'Help', url:'https://example.org'},
            status:{text:'Day 2'}, why:'Learning your home'}),
    };
    Object.assign(main, {
        getAvailable: () => true, hasCapability: () => false, getSettings: () => ({address:'pump'}), getData: () => ({id:'pump#main'}),
        homey:{__:t, clock:{getTimezone: () => 'Europe/Stockholm'}, i18n:{getLanguage: () => 'en'}, settings:{get: () => undefined}},
        driver:{getDevices: () => [main, heat]}, profile:{role:{priorityToRole:{'1':'heating'}}},
        connection:{priorityNow: () => 1}, warningText:'Check the sensor. No readings.',
    });
    const card = main.overviewWidget();
    const row = (id: string) => main.overviewWidget().rows.find((x: any) => x.id === id);
    assert.equal(card.limit, undefined);
    main.powerLimitOn = () => ({watts: 1400});
    assert.equal(main.overviewWidget().limit, 'Power limit 1.4 kW');
    main.powerLimitOn = () => ({});
    assert.equal(main.overviewWidget().limit, 'Power limit');
    main.powerLimitOn = () => undefined;
    assert.deepEqual(card.doing, {active:true, text:t('autopilot.overview.now_heating')});
    assert.deepEqual(row('control').rows[0], ['Heating mode', 'Savings']);
    assert.equal(card.alert.title, 'Check the sensor');
    assert.match(row('setup').text, /Day 2/);
    heat.heatingRange = () => 'off';
    assert.deepEqual(row('control').rows[0], ['Heating mode', 'Off']);
    heat.settleWidget = () => ({big:'Setup done'});
    assert.equal(row('setup'), undefined);
    main.getAvailable = () => false;
    assert.equal(main.overviewWidget().stale, true);
    assert.equal(main.overviewWidget().doing, undefined);
    assert.deepEqual(main.overviewWidget().ticks, [], 'no plan claimed offline');
    assert.equal(main.hotwaterTankWidget().empty, 'Offline');
    main.getAvailable = () => true;
    main.smartMode = () => 'autopilot';
    main.tankLitresNow = () => 103;
    main.minimumLitres = () => 40;
    let run: string | undefined = 'heating';
    main.hotwaterAutopilot = {runState: () => run, planReady: () => true, savedReady: () => true, lastChargeSince: () => undefined, tank: (_from: number, n: number) => ({complete: true,
        plan:Array(n).fill(100), read:[], drawn:[], forecast:[], slots:[], next:{running:true, at:Date.now(), minutes:60},
    })};
    const tank = main.hotwaterTankWidget();
    // Today 00–24, the reading now where the recorded line meets the plan.
    assert.ok([93, 97, 101].includes(tank.graph.series.length));
    assert.equal(tank.graph.series[tank.graph.now], 103);
    assert.equal(tank.graph.recorded[tank.graph.now], 103);
    assert.equal(tank.sections[0].rows[0][1], '—');
    assert.deepEqual([tank.context, tank.on, tank.sub], ['Heating', true, undefined], 'the run under way is in the title');
    assert.deepEqual(tank.metrics.map((m: any) => m.label), ['Available', 'Ready', 'Expected use'], 'and when it is done among the figures');
    const last = {title: '19:15 · Low hot water', text: 'Heating 212 L'};
    main.hotwaterAutopilot.lastChargeSince = () => last;
    assert.deepEqual(main.hotwaterTankWidget().sections, [last, ...tank.sections]);
    const planned = main.hotwaterAutopilot;
    main.hotwaterAutopilot = {...planned, fixedPrice: true, tank: () => undefined};
    assert.equal(main.hotwaterTankWidget().sub, t('autopilot.energy.no_prices'), 'never "learning" for prices that will not come');
    main.hotwaterAutopilot = {...planned, fixedPrice: true, tank: (from: number, n: number) => ({...planned.tank(from, n), next: undefined})};
    assert.equal(main.hotwaterTankWidget().sub, t('autopilot.energy.no_prices'), 'nor "nothing planned", once it has learned');
    main.hotwaterAutopilot = {...planned, tank: () => undefined, learning: () => ({hours: 14, heated: 1})};
    const first = main.hotwaterTankWidget();
    assert.equal(first.sub, 'First plan in about 2 days');
    assert.deepEqual(first.sections[0].needs.map((n: any) => n.value), ['14 of 48', '1 of 3']);
    main.hotwaterAutopilot.savedReady = () => false;
    ctx.mock.method(process, 'uptime', () => 3);
    assert.equal(main.hotwaterTankWidget().sub, first.sub, 'after a restart too, without a loader');
    ctx.mock.method(process, 'uptime', () => 4000);
    main.hotwaterAutopilot.learning = () => ({hours: 48, heated: 2});
    assert.equal(main.hotwaterTankWidget().sub, 'First plan when more heating has been measured');
    main.hotwaterAutopilot = {...planned, household: () => ({people: 4}), measuredDays: () => ({working: 7, free: 2})};
    assert.deepEqual(main.hotwaterTankWidget().sections.at(-1).needs.map((n: any) => n.value), ['4 people', '5 of 5', '2 of 5']);
    main.hotwaterAutopilot.measuredDays = () => ({working: 7, free: 5});
    assert.deepEqual(main.hotwaterTankWidget().sections, [last, ...tank.sections], 'gone once its own days carry the plan');
    main.hotwaterAutopilot = planned;
    const title = () => { const w = main.hotwaterTankWidget(); return [w.context, w.on, w.ask?.label, w.warning]; };
    assert.deepEqual(title(), ['Heating', true, undefined, undefined], 'nothing to ask for while it heats');
    run = undefined;
    assert.deepEqual(title(), [undefined, undefined, undefined, undefined], 'no button without More hot water');
    main.canBoostHotwater = () => true;
    assert.deepEqual(title(), [undefined, undefined, 'More hot water', undefined], 'always there otherwise');
    run = 'starting';
    assert.deepEqual(title(), ['Starting', undefined, undefined, undefined]);
    run = 'waiting';
    assert.deepEqual(title(), [undefined, undefined, 'More hot water', "Your heat pump hasn't started yet."]);
});

test('the device joins both functions on one timeline without inventing past plans or future readings', ctx => {
    const now = Date.parse('2026-12-14T12:15Z');
    ctx.mock.method(Date, 'now', () => now);
    const zone = 'Europe/Stockholm';
    const today = localHours('2026-12-14',zone), yesterday = localHours('2026-12-13',zone);
    const main = pumpDevice();
    const [heat,water] = ['heating','hotwater'].map(role => Object.assign(pumpDevice(), {
        role, smartMode: () => 'autopilot', getStoreValue: () => undefined, priceCurrency: () => 'SEK',
        hasCapability: () => true, getCapabilityValue: () => 21.44, homey:{settings:{get:()=>undefined}},
        heatingPriceSlots: () => [], hotwaterPriceSlots: () => [],
    }));
    for (const device of [heat,water]) Object.assign(device.savingsHistory, {
        savingsReadOnce:true, hadPrices:true,
        savingsTodayPrices:{date:'2026-12-14',prices:new Map(today.map((at,i)=>[at,i]))},
        widgetPastPrices:new Map(yesterday.map((at,i)=>[at,i])),
        widgetMeter:new Map([...yesterday,...today].map(at=>[at,1])),
    });
    Object.assign(main, {
        role:'main', getAvailable:()=>true, pumpDevices:()=>[main,heat,water],
        homey:{__:t, clock:{getTimezone:()=>zone}, i18n:{getLanguage:()=>'en'}, settings:{get:()=>undefined}},
        round:()=>({status:()=>({events:[{kind:'preheat',at:today[14],until:today[17]}, {kind:'hotwater',at:today[15]}]})}),
    });
    const slot = now / 900000;
    heat.live.from = {at:today[13]};
    heat.live.slots.set(today[13],0);
    heat.heatingFeed = {state:{slot,setpoint:21,biases:Array.from({length:48},(_,k)=>k < 7 ? 5 : -4),catchUp:Array(48).fill(3),indoor:Array(48).fill(20.5)}};
    // Recorded: a shift for the price, at a base offset the card must not count.
    heat.autopilot = {snapshot:()=>undefined, outlook:()=>undefined, recent:(_: number,n: number)=>Array.from({length:n},(_v,k)=>({indoor:21,setpoint:21,shift:k%96 < 40 ? 0 : 3,catchUp:0}))};
    heat.widgetForecast = {slot,kwh:Array(48).fill(.25)};
    water.savedCharges = () => [{at:today[15]+1800000,minutes:60,kwh:2}];
    water.live.from = {at:today[13]};
    water.live.slots.set(today[13],.1);
    heat.awayReturn = () => ({at:today[20],setpoint:22.5});
    water.hotwaterAutopilot = {observedChargeSlots: (from:number) => [from+5,from+6]};
    const plan = main.dayPlanWidget();
    assert.equal(plan.currency,'kr');
    assert.equal(main.savingsWidget().periods[0].empty, t('firstDay'), 'no day in the ledger yet');
    // Heating's own steps, as the Heat pump card has them, whatever hot water does.
    assert.deepEqual([plan.lead, plan.events[0].label, plan.events[1].label], [t('preheat', {time: 'now'}), t('autopilot.day_plan.more'), t('autopilot.day_plan.less')]);
    assert.equal(plan.sub, t('until', {time: main.clock((Math.floor(slot) + 7) * 900000)}), 'to when the next step starts');
    const mode = heat.heatingMode, own = heat.settleWidget;
    Object.assign(heat, {heatingMode:'live', settleWidget:()=>({step:'Step 2 of 3', steps:[1,.1,0], big:'Bringing your home to 21 °C', status:{text:'Day 1'}})});
    const stepped = main.dayPlanWidget();
    assert.deepEqual([stepped.lead, stepped.sub, stepped.steps], [plan.lead, 'Step 2 of 3 · Bringing your home to 21 °C', [1,.1,0]], 'the plan stays the headline');
    Object.assign(heat, {heatingMode:mode, settleWidget:own});
    const [day,past] = plan.days;
    assert.equal(day.heating[13],.75);
    assert.deepEqual([day.shift[52],day.shift[53],day.shift[60]],[3,2,-4],'the price part alone, positive when it heats more');
    assert.equal(day.reading,21.4);
    assert.deepEqual([day.target[79],day.target[80]],[21,22.5],'the home temperature from the end of Away, also before its warm-up has begun');
    assert.deepEqual([day.doing[9],day.doing[10],day.doing[15],day.doingNow],['Maintaining','Boosting','Coasting','Boosting']);
    assert.deepEqual(day.hotwater.slice(12,18),[1,.1,0,1,1,0],'measured, then the planned run over the hours it covers');
    assert.equal(day.used,'26.1 kWh so far','13 whole hours of both, and this one so far');
    water.savedCharges = () => [{at:today[15],minutes:60}];
    assert.equal(main.dayPlanWidget().days[0].hotwater[15],undefined,'a run stored without its electricity is not drawn as none');
    assert.deepEqual(day.water.map((r: any)=>r.at),[1.25,15.5]);
    assert.deepEqual(past.water.map((r: any)=>r.at),[1.25],'yesterday: what ran');
    assert.equal(past.used,'48.0 kWh');
    const ledger = [costDay('2026-12-13', 4)];
    for (const device of [heat,water]) device.getStoreValue = (key: string) => key === 'autopilotSavingsDays' ? ledger : undefined;
    assert.equal(main.savingsWidget().periods[0].lead,'8 kr');
    assert.match(main.savingsWidget().help.url,/savings\.html$/);
    // Dynamic prices turned off a month ago: the recent periods say so, not that costs are on their way.
    ledger[0].date = '2026-11-20';
    for (const device of [heat,water]) device.savingsHistory.hadPrices = false;
    assert.deepEqual(main.savingsWidget().periods.map((p: any) => p.empty ?? p.lead), [t('autopilot.energy.set_price'), '8 kr', '8 kr']);
    // A fixed price: the costs, and nothing said of savings.
    for (const device of [heat,water]) {
        device.savingsHistory.hadPrices = true;
        device.getStoreValue = (key: string) => key === 'autopilotSavingsDays' ? [{date:'2026-12-13', cost:4, mean:2, tiers:[1,1,0], fixed:true}] : undefined;
    }
    const flat = main.savingsWidget().periods[0];
    assert.deepEqual([flat.lead, flat.sub, flat.compared, flat.rows.map((r: any) => r.value)], ['8 kr', undefined, undefined, ['4 kr', '4 kr']]);
    // After a start: the loader only until the history was read once, on this start or an earlier one.
    let price: any, stored: any;
    ctx.mock.getter(pricesFor(main.homey), 'known', () => price);
    ctx.mock.method(process, 'uptime', () => 5);
    for (const device of [heat,water]) { device.savingsHistory.savingsReadOnce = false; device.getStoreValue = (key: string) => key === 'autopilotSavingsDays' ? stored : undefined; }
    const costs = () => { const w = main.savingsWidget(); return w.boot ? 'loader' : w.empty ?? w.periods[0].empty; };
    assert.equal(costs(), 'loader', 'Homey has not said the price');
    price = {dynamic:false};
    assert.equal(costs(), t('autopilot.energy.set_price'));
    price = {dynamic:false, price:2.11};
    assert.equal(costs(), 'loader');
    stored = [];
    assert.equal(costs(), t('dashboard.firstDay'), 'read before, and nothing was there');
    ctx.mock.method(process, 'uptime', () => 4000);
    for (const device of [heat,water]) device.savingsHistory.savingsReadOnce = true;
    for (const device of [heat,water]) { device.savingsHistory.hadPrices = true; device.getStoreValue = () => undefined; }
    heat.heatingFeed.state.stopped = 'paused';
    const stopped = main.dayPlanWidget().days[0];
    assert.equal(stopped.heating[14],undefined);
    assert.equal(stopped.shift[53],undefined);
    // Just after a start, before the meter's history is read: loading, not missing.
    const meter = heat.savingsHistory.widgetMeter;
    heat.savingsHistory.widgetMeter = new Map();
    ctx.mock.method(process, 'uptime', () => 60);
    assert.equal(main.dayPlanWidget().days[0].used, t('dashboard.check'));
    ctx.mock.method(process, 'uptime', () => 600);
    assert.equal(main.dayPlanWidget().days[0].used, t('dashboard.partial'));
    heat.savingsHistory.widgetMeter = meter;
});

test('the Heat pump card places the plan, the prices and what comes next', ctx => {
    const now = Date.parse('2026-12-30T10:45Z'), slot = now / 900000, midnight = slot - 47;
    ctx.mock.method(Date, 'now', () => now);
    for (const lang of ['en','sv','de','no','da','nl']) {
        const text = translations(lang);
        const [main, heat, water] = ['main','heating','hotwater'].map((role): any => Object.assign(pumpDevice(), {
            role, homey:{__:text, clock:{getTimezone:()=>'Europe/Stockholm'}, i18n:{getLanguage:()=>lang}, settings:{get:()=>undefined}},
            getAvailable:()=>true, smartMode:()=>'autopilot', hasCapability:(c: string)=>c === 'measure_power' && role === 'heating',
            getCapabilityValue:(c: string)=>c === 'measure_power' ? 1800 : 22.5, profile:{role:{priorityToRole:{'1':'heating'}}},
            connection:{priorityNow:()=>1}, tankLitresNow:()=>205, heatingStatusNow:()=>'preheating',
        }));
        main.pumpDevices = () => [main, heat, water];
        const at = Date.parse('2026-12-30T12:00Z');
        const next = {at, minutes:60, reason:'before_use', targetC:45, running:false};
        const sensors = ['a','b'].map(deviceId => ({deviceId, capabilityId:'t'}));
        Object.assign(heat, {getStoreValue:(k: string)=>k === 'indoorSensors' ? {sensors} : undefined, heatingRange:()=>'save', heatingTarget:()=>22.5,
            awayReturn:()=>undefined, warmingForReturn:()=>false, homeThermostat:()=>22.5, settleWidget:()=>({}),
            heatingPriceSlots:()=>Array.from({length:96},(_,k)=>({at:(slot + k)*900000, price:k < 48 ? 1 : 3})),
            autopilot:{recent:(_: number, n: number)=>Array.from({length:n},(_, k)=>({setpoint:22.5, shift:k < 40 ? -4 : 5})),
                outlook:(_: number, n: number)=>Array.from({length:n},()=>({price:1})), snapshot:()=>new Map()},
            heatingFeed:{state:{slot, setpoint:22.5, biases:Array.from({length:96},(_,k)=>k < 9 ? 5 : k < 33 ? -4 : 0), catchUp:Array(96).fill(0),
                indoor:Array.from({length:96},(_,k)=>k < 9 ? 22.8 : 22.2)}},
            indoorSeen:{at:now, readings:sensors.map((s, i)=>({...s, available:true, value:[21.9, 23.1][i]}))}});
        Object.assign(water, {hotwaterComfort:()=>'balanced', hotwaterAutopilot:{litresAt:()=>210, outlook:(from: number, n: number)=>({next, slots:Array.from({length:n},(_,k)=>({
                ran:from + k >= midnight + 20 && from + k < midnight + 24 || undefined, charge:from + k >= slot + 5 && from + k < slot + 9 ? 0 : undefined}))}),
            tank:()=>({forecast:Array.from({length:24},(_,h)=>h === 20 ? 150 : 0)})}});
        const card = main.overviewWidget();
        assert.match(card.power, /^1[.,]8 kW$/);
        assert.deepEqual(card.lanes.map((l: any) => l.label), [text('autopilot.heating.status_name.preheating'), '205 L']);
        const quarters = (bars: any[]) => bars.map((b) => [Math.round(96 * b.from), Math.round(96 * b.to)]);
        assert.deepEqual(quarters(card.lanes[0].bars), [[0, 40], [40, 56], [56, 80], [80, 96]], 'coasted, boosting since 10:00, coasting from 14:00');
        assert.deepEqual(quarters(card.lanes[1].bars), [[20, 24], [52, 56]], 'the run at 05:00 and the one planned at 13:00');
        assert.deepEqual([card.now.text, Math.round(96 * card.now.at)], ['11:45', 47]);
        assert.deepEqual(card.lanes.map((l: any) => l.sub), [text('dashboard.until', {time: '14:00'}), text('autopilot.overview.next') + ' 13:00']);
        assert.equal(card.lanes[1].fill, 205 / 210);
        assert.deepEqual(card.marks, [0, 6, 12, 18].map((h) => ({at: h / 24, text: String(h).padStart(2, '0')})));
        assert.deepEqual(card.ticks.map((x: any) => x.text), ['00','06','18','24']);
        assert.ok(card.price.bars.length === 48 && card.price.bars.every(Boolean));
        assert.ok(card.hero.scale.low && card.hero.scale.high);
        assert.deepEqual(card.rows[0].events.map((e: any) => [e.kind, e.time]), [['hotwater','13:00–14:00'],['heating','14:00–20:00']]);
        assert.equal(card.rows[0].events[0].text, '210 L (45 °C) · ' + text('autopilot.overview.estimated_today', {litres:150}));
        assert.match(card.rows[0].events[1].text, /22[.,]8.*22[.,]2 °C/);
        assert.equal(card.rows[1].rows.length, 3);
        // Tomorrow is not on the timeline, so its times say so.
        next.at = Date.parse('2026-12-31T01:00Z');
        assert.equal(main.overviewWidget().rows[0].events[1].time, text('dashboard.tomorrow') + ' 02:00–03:00');
        assert.equal(main.overviewWidget().lanes[1].sub, text('dashboard.tomorrow') + ' 02:00');
        // A sensor that has gone quiet takes the span with it.
        heat.indoorSeen.readings[1].available = false;
        assert.equal(main.overviewWidget().hero.scale.low, undefined);
    }
});

test('after a start, heating and Heat pump say they load through every wait before the first plan', ctx => {
    let up = 5;
    ctx.mock.method(process, 'uptime', () => up);
    const main = pumpDevice(), heat = pumpDevice(), water = pumpDevice();
    const homey = {__: (k: string) => k, clock:{getTimezone:()=>'Europe/Stockholm'}, i18n:{getLanguage:()=>'en'}, settings:{get:()=>undefined, set() {}}};
    for (const [device, role] of [[main,'main'],[heat,'heating'],[water,'hotwater']] as const) Object.assign(device, {
        role, homey, getAvailable:()=>true, smartMode:()=>'autopilot', getStoreValue:()=>undefined, hasCapability:()=>false,
        getSettings:()=>({address:'pump'}), getData:()=>({id:'pump#'+role}), driver:{getDevices:()=>[main,heat,water]},
        pumpDevices:()=>[main,heat,water], getCapabilities:()=>[], getCapabilityValue:()=>22.5, comfortLog:()=>[],
        tankLitresNow:()=>213, heatingStatusNow:()=>'easing_off', minimumLitres:()=>40, priceCurrency:()=>'SEK', heatingPriceSlots:()=>[], hotwaterPriceSlots:()=>[],
        profile:{role:{priorityToRole:{'1':'heating'}}}, connection:{priorityNow:()=>1},
    });
    let range = 'balanced', planned = false, next: any;
    Object.assign(heat, {heatingMode:'off', heatingRange:()=>range, heatingLimits:()=>({lower:3, upper:3}), settleWidget:()=>({})});
    water.hotwaterAutopilot = {runState:()=>undefined, planReady:()=>planned, savedReady: () => true, observedChargeSlots:()=>[], outlook:()=>({slots:[], next}), litresAt:()=>undefined};
    main.round = () => ({status:()=>({events:[]})});
    const says = () => [main.dayPlanWidget().boot?.text, main.overviewWidget().soon?.text];
    const plan = 'dashboard.boot.plan', hot = 'dashboard.boot.water';
    assert.deepEqual(says(), [plan, plan], 'before its feed has started');
    const wait = (stopped?: string, state = {}) => { heat.heatingFeed = {state: {stopped, ...state}}; };
    wait('no_outdoor');
    assert.deepEqual(says(), [plan, plan], 'the outdoor temperature takes half a minute');
    heat.widgetForecast = {slot: 0, kwh: []};
    assert.deepEqual(says(), [plan, plan], 'planned, but not with the heat pump yet: never Nothing planned');
    heat.widgetForecast = undefined;
    wait('no_model');
    heat.autopilot = {houseSummary:()=>({ready:true}), snapshot:()=>undefined, outlook:()=>undefined, recent:()=>undefined};
    assert.deepEqual(says(), [plan, plan], 'a house it knows waits for the weather');
    heat.autopilot.houseSummary = () => ({ready:false, insights:{}});
    wait();
    assert.deepEqual(says(), [plan, plan], 'the first moment, before heating has started');
    heat.heatingMode = 'live';
    for (const stopped of [undefined, 'no_outdoor', 'no_model']) {
        wait(stopped);
        assert.equal(main.overviewWidget().soon?.text, hot, 'a house it is still learning has no plan to wait for');
        assert.equal(main.dayPlanWidget().boot, undefined, 'its card shows the learning, never the loader');
    }
    Object.assign(heat, {heatingMode:'live', settleWidget:()=>({step:'Step 1 of 3', steps:[.2,0,0], stages:[{state:'on'}], left:'About 4 days left', big:'Learning'})});
    const learner = main.dayPlanWidget();
    assert.deepEqual([learner.lead, learner.sub, learner.days], ['Learning', 'About 4 days left', undefined], 'the steps alone, no graphs');
    heat.settleWidget = () => ({});
    main.round = () => ({status:()=>undefined});
    assert.equal(main.dayPlanWidget().boot, undefined, 'nor before the first round');
    main.round = () => ({status:()=>({events:[]})});
    heat.autopilot.houseSummary = () => ({ready:true});
    heat.heatingMode = 'off';
    wait('spa_on');
    assert.equal(main.overviewWidget().soon?.text, hot);
    wait();
    range = 'off';
    assert.equal(main.overviewWidget().soon?.text, hot);
    range = 'balanced';
    heat.widgetForecast = {slot: 0, kwh: []};
    assert.equal(main.overviewWidget().soon?.text, hot, 'then hot water, when no run is known yet');
    for (const none of [{learning: () => ({hours: 1, heated: 0})}, {fixedPrice: true}]) {
        const before = water.hotwaterAutopilot;
        water.hotwaterAutopilot = {...before, ...none};
        assert.equal(main.overviewWidget().soon, undefined, 'hot water that is learning, or has no prices, has no plan to wait for');
        water.hotwaterAutopilot = before;
    }
    planned = true;
    assert.deepEqual(says(), [undefined, undefined]);
    heat.widgetForecast = undefined;
    planned = false;
    up = 700;
    assert.deepEqual(says(), [undefined, undefined], 'and not forever');
});

test('Away and when it ends show on the heat pump, plan and hot water cards', ctx => {
    ctx.mock.method(process, 'uptime', () => 4000);
    const now = Date.parse('2026-12-23T19:30Z'), until = Date.parse('2026-12-25T17:00Z');
    ctx.mock.method(Date, 'now', () => now);
    for (const lang of ['en','sv','de','no','da','nl']) {
        const text = translations(lang), zone = 'Europe/Stockholm';
        const settings: Record<string, any> = {autopilotDayType:{type:'working', log:[], away:[{at:now - 3600000, on:true}]}, autopilotAwayUntil:until};
        const main = pumpDevice(), heat = pumpDevice(), water = pumpDevice();
        const homey = {__:text, clock:{getTimezone:()=>zone}, i18n:{getLanguage:()=>lang}, settings:{get:(k: string)=>settings[k]}};
        for (const [device, role] of [[main,'main'],[heat,'heating'],[water,'hotwater']] as const) Object.assign(device, {
            role, homey, getAvailable:()=>true, smartMode:()=>'autopilot', getStoreValue:()=>undefined, hasCapability:()=>false,
            getSettings:()=>({address:'pump'}), getData:()=>({id:'pump#'+role}), driver:{getDevices:()=>[main,heat,water]},
            pumpDevices:()=>[main,heat,water], getCapabilities:()=>[], getCapabilityValue:()=>22.5, comfortLog:()=>[],
            tankLitresNow:()=>213, heatingStatusNow:()=>'easing_off', minimumLitres:()=>40, priceCurrency:()=>'SEK', heatingPriceSlots:()=>[], hotwaterPriceSlots:()=>[],
            profile:{role:{priorityToRole:{'1':'heating'}}}, connection:{priorityNow:()=>1},
        });
        heat.autopilotAway = () => 'autopilotDayType' in settings;
        const store: Record<string, any> = {autopilotHomeTarget:22.5};
        Object.assign(heat, {getStoreValue:(k: string)=>store[k], awayTemperature:()=>15, heatingMode:'live',
            heatingRange:()=>'balanced', heatingLimits:()=>({lower:3, upper:3}), settleWidget:()=>({})});
        let next: any, events: any[] = [];
        water.hotwaterAutopilot = {runState: () => next?.running ? 'heating' : undefined, lastChargeSince:()=>undefined, planReady:()=>true, savedReady: () => true, observedChargeSlots:()=>[], outlook:()=>({slots:[], next}), litresAt:()=>undefined, tank:(_: number, n: number)=>({complete:true,
            plan:Array(n).fill(200), read:[], drawn:[], forecast:[], slots:[], next})};
        main.round = () => ({status:()=>({events})});
        const label = awayUntilLabel(until, now, zone, lang);
        const headline = text('awayUntil', {until:label});

        const pump = main.overviewWidget();
        assert.equal(pump.away.title, headline);
        assert.equal(pump.away.text, text('awayLowered', {c:'15 °C'}));
        assert.match(pump.hero.label, /15[.,]0 °C/);
        // Warming up for the return, and still so while the plan pauses it.
        for (const key of ['autopilotWarmingFor', 'autopilotWarmedFor']) {
            store[key] = until;
            const warming = main.overviewWidget();
            assert.match(warming.away.text, /22[.,]5 °C/);
            assert.notEqual(warming.away.text, pump.away.text);
            assert.match(warming.hero.label, /22[.,]5 °C/);
            delete store[key];
        }
        store.autopilotWarmedFor = until - 3600000;
        assert.equal(main.overviewWidget().away.text, pump.away.text, 'the return moved: that warm-up is not this one');
        delete store.autopilotWarmedFor;
        assert.ok(!JSON.stringify(pump.rows).includes(text('autopilot.hotwater_use.working')), 'the box replaces the day type');
        const plan = main.dayPlanWidget();
        assert.deepEqual([plan.lead, plan.sub], [headline, text('noneYet')]);
        assert.equal(water.hotwaterTankWidget().sub, text('waterReady', {until:label}));

        // A run before the return, and one after it.
        const at = Date.parse('2026-12-24T04:45Z');
        next = {at, minutes:60, running:false};
        events = [{kind:'hotwater', at}];
        const time = text('autopilot.hotwater_daily.tomorrow_bare', {time:'05:45'});
        assert.equal(water.hotwaterTankWidget().sub, text('nextBeforeBack', {time}));
        assert.equal(main.dayPlanWidget().lead, headline, 'a hot water run is not the heating card\'s');
        settings.autopilotAwayUntil = at - 3600000;
        const later = water.hotwaterTankWidget();
        assert.equal(later.sub, undefined);
        assert.deepEqual(later.metrics[1], {value:'05:45', label:text('plannedTomorrow')});
        assert.equal(later.metrics.length, 2, 'no expected use while Away');

        // No return time.
        delete settings.autopilotAwayUntil;
        next = undefined;
        events = [];
        assert.deepEqual(main.overviewWidget().away, {title:text('autopilot.hotwater_use.away'), text:text('awayNoReturn')});
        assert.equal(main.dayPlanWidget().lead, text('autopilot.hotwater_use.away'));
        assert.equal(water.hotwaterTankWidget().sub, text('waterAway'));

        // Home again: nothing left of it.
        delete settings.autopilotDayType;
        settings.autopilotAwayUntil = until;
        assert.equal(main.overviewWidget().away, undefined);
        assert.equal(main.dayPlanWidget().lead, text('autopilot.orchestrator.none'));
        assert.equal(water.hotwaterTankWidget().sub, text('none'));
    }
});

test('the tank card shows today from midnight: litres, heating and use, so far and expected', () => {
    const day = {from: 1000, n: 96}, now = 42;
    const read = Array.from({length: 97}, (_, k) => k < now ? 200 - k : undefined);
    const plan = Array.from({length: 97}, (_, k) => k >= now - 2 ? 120 : undefined);
    const forecast = Array.from({length: 24}, (_, h) => h === 10 ? 20 : h === 14 || h === 15 ? 30 : 4);
    const drawn = Array.from({length: 24}, (_, h) => h === 6 ? 90 : h === 20 ? 5 : undefined);
    const slots = Array.from({length: 97}, (_, k) => k === 20 || k === 21 ? {ran: true as const} : k === 30 ? {charge: 0} : k >= 90 && k < 94 ? {charge: 0} : {});
    const clock = (ms: number) => { const k = ms / 900000 - 1000; return `${String(Math.floor(k / 4)).padStart(2, '0')}:${String(k % 4 * 15).padStart(2, '0')}`; };
    const words = {available: 'Available', use: 'Use', ran: 'Heating', usual: 'Usual day', busy: 'Busy day', manual: 'Manual'};
    const g = tankDay({read, plan, forecast, drawn, slots}, day, now, 150, clock, words)!;
    assert.equal(g.series.length, 97);
    assert.equal(g.recorded[0], 200);
    assert.equal(g.recorded[now], 150, 'the reading now');
    assert.equal(g.series[now], 150, 'the plan starts from it');
    assert.equal(g.series[now - 1], undefined, 'no plan in the past');
    assert.equal(g.recorded[now + 1], undefined, 'no reading in the future');
    assert.equal(g.series[96], 120);
    assert.deepEqual(g.heats, [{from: 20, to: 22, time: '05:00'}, {from: 90, to: 94, time: '22:30', planned: true}], 'what ran, then what is planned');
    const asked = slots.map((s, k) => k === 21 ? {...s, manual: (day.from + 21.5) * 900_000} : s);
    assert.deepEqual(tankDay({read, plan, forecast, drawn, slots: asked}, day, now, 150, clock, words)!.heats.slice(0, 2),
        [{from: 20, to: 21, time: '05:00'}, {from: 21, to: 22, time: clock((day.from + 21.5) * 900_000), manual: true}], 'a run somebody asked for stands apart');
    assert.equal(g.used[6], 90);
    assert.equal(g.used[20], undefined, 'nothing used ahead');
    assert.equal(g.expected[9], 0, 'an hour gone expects nothing');
    assert.equal(g.expected[10], 10, 'half of the hour under way is left');
    assert.equal(g.extra, undefined, 'no busy day known');
    const busy = Array.from({length: 24}, (_, h) => h === 10 ? 40 : h === 20 ? 63 : 0);
    const b = tankDay({read, plan, forecast, drawn, slots, busy}, day, now, 150, clock, words)!;
    assert.equal(b.more?.[10], 20, 'half of the hour under way');
    assert.equal(b.extra, '+85 L');
    assert.equal(tankDay({read, plan, forecast, drawn, slots, busy: busy.map(l => l / 10)}, day, now, 150, clock, words)!.extra, undefined, 'too little to tell apart');
    assert.equal(tankDay({read: [], plan: [], forecast: [], drawn: [], slots: []}, day, now, undefined, clock, words), undefined);
});

test('the tank card says in one line how much a charge heats', () => {
    const t = (key: string, v?: any) => key + ' ' + JSON.stringify(v), money = (v: number) => v + ' kr';
    const e = {at: 0, by: 'autopilot', reason: 'cheap', price: 0.77, reserveLitres: 40} as any;
    assert.match(chargeShort(e, 213.6, t, money), /^short\.price .*"litres":214.*"0\.77 kr"/);
    assert.match(chargeShort({...e, reason: 'reserve'}, 212, t, money), /^short\.plain /);
    assert.match(chargeShort({...e, by: 'pump', reason: 'pump'}, 212, t, money), /^short\.plain /);
    assert.match(chargeShort({...e, reason: 'surplus', surplusShare: 0.8}, 212, t, money), /^short\.surplus .*"share":80/);
});
