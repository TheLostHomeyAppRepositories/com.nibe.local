import {test, TestContext} from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import {Gateway, useGatewayForTests} from '../lib/gateway';
import {pricesFor} from '../lib/gateway-prices';
import {SavingsDay, overMean} from '../lib/autopilot/savings';
import {localHours} from '../lib/autopilot/widget-data';
import {localDate, SLOT_MS} from '../lib/autopilot/prices';

const zone = 'Europe/Stockholm';
const hour = 3600000;
const key = 'autopilotSavingsDays';

// Exercise the real refresh, with only Homey, the clock, Insights and prices substituted.
function ledger(ctx: TestContext, role: 'heating' | 'hotwater', date: string, initial: SavingsDay[] = []) {
    const loader = Module as any, original = loader._load;
    let device: any;
    try {
        loader._load = function (id: string, ...args: any[]) {
            return id === 'homey' ? {Device: class {}, Driver: class {}} : original.call(this, id, ...args);
        };
        device = new (require('../lib/device').NibePumpDevice)();
    } finally { loader._load = original; }

    const hours = localHours(date, zone);
    const midnight = hours[hours.length - 1] + hour;
    const state = {now:midnight + (role === 'heating' ? 2 : 7)*60000, meter:[] as {t:string; v:number}[],
        prices:true, reads:0, writes:0, priced:[] as string[]};
    ctx.mock.method(Date, 'now', () => state.now);
    const store = new Map<string, any>([[key, initial], ['homeyDeviceId', 'test']]);
    const api = {insights:{getLogEntries: async ({id}: {id:string}) => {
        if (!id.endsWith(':meter_power.total')) return {values:[]};
        state.reads++;
        return {values:state.meter};
    }}};
    useGatewayForTests(new Gateway({createClient: async () => api, now:() => state.now,
        sleep:async () => undefined, log:() => undefined}));
    ctx.after(() => useGatewayForTests(undefined));
    const homey: any = {clock:{getTimezone:() => zone}, settings:{get:() => undefined}};
    const book = pricesFor(homey);
    ctx.mock.method(book, 'info', async () => ({dynamic:true, currency:'SEK'}));
    ctx.mock.method(book, 'day', async (day: string) => {
        state.priced.push(day);
        const slots = state.prices ? localHours(day,zone).map(at => ({slot:at/SLOT_MS, price:2})) : [];
        return {slots, costsApplied:true};
    });
    Object.assign(device, {homey, role, log:() => undefined, hasCapability:() => false, comfortLog:() => [],
        getStoreValue:(name:string) => store.get(name),
        setStoreValue:async (name:string, value:unknown) => {
            if (name === key) state.writes++;
            store.set(name, value);
        },
    });
    // Include the meter point preceding the local day. Each subsequent step adds 1 kWh.
    const points = [hours[0]-hour,...hours].map((at,i) => ({t:new Date(at).toISOString(), v:100+i}));
    const refresh = async (): Promise<SavingsDay[]> => {
        assert.equal(await device.savingsHistory.refreshSavings(), hour);
        return store.get(key);
    };
    return {state, device, points, hours, refresh};
}

for (const role of ['heating','hotwater'] as const) {
    test(role + ': missing last hour at midnight is repaired on the next hourly read, once', async ctx => {
        const {state, points, refresh} = ledger(ctx,role,'2026-12-13');
        state.meter = points.slice(0,-1);
        const [partial] = await refresh();
        assert.equal(partial.missingHours,1);
        assert.equal(partial.cost,46);
        state.now += hour;
        state.meter = points;
        const rows = await refresh();
        assert.equal(rows.length,1);
        assert.equal(rows[0].missingHours, undefined);
        assert.equal(rows[0].cost,48);
        assert.deepEqual(rows[0].tiers,[8,8,8]);
        assert.equal(state.reads,2);
        state.now += hour;
        state.meter = points.slice(0,-1);
        assert.deepEqual(await refresh(),rows);
        assert.equal(state.writes,2);
    });
}

test('backfill updates only the incomplete date and preserves independent trial observations', async ctx => {
    const date = '2026-12-01';
    const old = {date, cost:42, mean:2, tiers:[8,8,5] as [number,number,number], live:.96, missingHours:2,
        litres:165, boost:false, charges:[.2], old:55};
    const complete = {...old,date:'2026-12-02', missingHours:undefined};
    const {state,points,refresh} = ledger(ctx,'hotwater',date,[old,complete]);
    state.now = Date.parse('2026-12-14T08:00:00Z');
    state.meter = points.slice(0,-1);
    assert.deepEqual(await refresh(),[old,complete]);
    assert.ok(!state.priced.includes(date));
    assert.equal(state.writes,0);
    state.meter = points;
    const [repaired, other] = await refresh();
    assert.equal(repaired.cost,48);
    assert.equal(repaired.litres,165);
    assert.equal(repaired.boost,false);
    assert.equal(repaired.live,.96);
    assert.notDeepEqual(repaired.charges,old.charges);
    assert.equal(repaired.old,undefined);
    assert.deepEqual(other,complete);
    assert.ok(!state.priced.includes(complete.date));
});

test('heating model backfill cannot restore a partial row over the repaired day', async ctx => {
    const date = '2026-12-13';
    const old: SavingsDay = {date,cost:46,mean:2,tiers:[8,8,7],live:1,missingHours:1,comfort:{slots:96,outside:2}};
    const {state,device,points,refresh} = ledger(ctx,'heating',date,[old]);
    device.autopilot = {shiftEffect:() => ({hours:new Map(),carry:1}), weatherNeed:() => new Map()};
    state.meter = points;
    state.prices = false;
    assert.deepEqual(await refresh(),[old]);
    state.now += hour;
    state.prices = true;
    const [repaired] = await refresh();
    assert.equal(repaired.missingHours,undefined);
    assert.equal(repaired.cost,48);
    assert.equal(repaired.old,50);
    assert.deepEqual(repaired.comfort,old.comfort);
    assert.equal(repaired.live,1);
});

for (const [date, count] of [['2026-03-29',23],['2026-10-25',25]] as const) {
    test('late meter on a ' + count + '-hour local day recovers even when the first read lacked three hours', async ctx => {
        const {state,points,refresh} = ledger(ctx,'heating',date);
        assert.equal(localDate(state.now,zone,-1),date);
        state.meter = points.slice(0,-3);
        assert.deepEqual(await refresh(),[]);
        state.meter = points;
        state.now += hour;
        const [day] = await refresh();
        assert.equal(day.cost,count*2);
        assert.equal(day.missingHours,undefined);
    });
}

test('a day gets its price without Autopilot from the weather or the hot water used, also after its cost, once', async ctx => {
    const date = '2026-12-13', price = (at: number, hours: number[]) => (hours.indexOf(at) < 6 ? 1 : 3);
    for (const role of ['hotwater', 'heating'] as const) await ctx.test(role, async inner => {
        const {state, points, hours, device, refresh} = ledger(inner, role, date);
        inner.mock.method(pricesFor(device.homey), 'day', async (day: string) => {
            state.priced.push(day);
            return {slots:localHours(day,zone).map(at => ({slot:at/SLOT_MS, price:price(at, hours) + fees})), costsApplied:true};
        });
        state.meter = points;
        // The owner raises the fees in Homey Energy after the day was paid for.
        let known = false, fees = 0;
        const away: any = {type:'working', log:[], away:[]};
        device.homey.settings = {get:() => away};
        // All the hot water used at 05:00 and 20:00. Freezing until 06:00, then no heating needed.
        device.savingsHistory.hooks = {
            autopilot:{shiftEffect:() => undefined, lowerTarget:() => undefined,
                weatherNeed:(hs: number[]) => new Map(known ? hs.map((at,i) => [at, i < 6 ? 17 : 0]) : [])},
            hotwaterAutopilot:{usage:() => undefined, drawnHours:() => known || undefined,
                withoutAutopilot:async (_d: string, hs: number[]) => ({need:new Map(hs.map((at, h) => [at, h === 5 || h === 20 ? 2 : 0])), warmer:1.5})},
            factoryRun:async () => ({startC:48, stopC:51}),
        };
        let [row] = await refresh();
        assert.equal(row.overMean, undefined);
        known = true;
        fees = .1;
        state.now += hour;
        [row] = await refresh();
        assert.equal(row.overMean, role === 'heating' ? 1 - 2.5 : 2 - 2.5, 'against the day it was paid for, whatever the fees are now');
        assert.equal(row.warmer, role === 'heating' ? undefined : 1.5);
        assert.equal(row.cost, 6 + 3 * 18, 'the cost is left as it was');
        const priced = state.priced.length;
        state.now += hour;
        await refresh();
        assert.equal(state.priced.filter((d,i) => i >= priced && d === date).length, 0);
        // Away from 03:00 to 20:00. Hot water counts at the average price, 6 hours at 1 and 18 at 3. Heating
        // takes the electricity its lower temperature left out, and is not compared before the model knows it.
        known = false;
        away.away = [{at:hours[3], on:true}, {at:hours[20], on:false}];
        device.getCapabilityValue = () => 15;
        device.setStoreValue('autopilotLevel', {b:0, ring:[], homeTarget:22, target:22});
        let runs: any, lower: any;
        device.savingsHistory.hooks.autopilot.lowerTarget = (_a: number, _b: number, r: any) => { runs = r; return lower; };
        known = role === 'heating';
        device.setStoreValue(key, [{...row, overMean:undefined}]);
        state.now += hour;
        const [gone] = await refresh();
        assert.equal(gone.overMean, role === 'heating' ? undefined : 0);
        if (role === 'heating') {
            assert.deepEqual(runs, [{from:hours[3]/SLOT_MS, target:15, normal:22}, {from:hours[20]/SLOT_MS, target:22}]);
            lower = {lower:4};
            state.now += 25*hour;
            const back = (await refresh()).find(d => d.date === date)!;
            assert.deepEqual([back.overMean, back.lower], [1 - 2.5, 4]);
        }
        known = true;
        // Days older than anything kept are not looked at.
        away.away = [];
        const old = {...row, date:'2026-10-01', overMean:undefined};
        device.setStoreValue(key, [old, row]);
        state.now += hour;
        assert.equal((await refresh()).find(d => d.date === '2026-10-01')!.overMean, undefined);
    });
});

test('the price without Autopilot follows the need, a day without any takes the average, and gaps leave it unknown', () => {
    const hours = localHours('2026-12-13', zone), prices = new Map(hours.map((at,i) => [at, i]));
    assert.equal(overMean(hours, prices, new Map(hours.map((at,i) => [at, i === 7 ? 4 : 0]))), 7 - 11.5);
    assert.equal(overMean(hours, prices, new Map(hours.map(at => [at, 0]))), 0);
    assert.equal(overMean(hours, prices, new Map(hours.slice(3).map(at => [at, 1]))), undefined);
});

for (const role of ['heating', 'hotwater'] as const) test(role + ': a fixed price counts costs, and never a saving', async ctx => {
    const {state, device, points, refresh} = ledger(ctx, role, '2026-12-13');
    let info: any = {dynamic: false, currency: 'SEK'};
    ctx.mock.method(pricesFor(device.homey), 'info', async () => info);
    state.meter = points.slice(0, -1);
    assert.equal(await device.savingsHistory.refreshSavings(), 5 * 60_000, 'asks again soon for a price');
    assert.equal(device.hadPrices, false, 'no price set: no costs');
    assert.ok(Array.isArray(device.getStoreValue(key)), 'read, and nothing found');
    assert.ok(device.savingsHistory.widgetMeter.size, 'the other cards still get the meter');
    info = {...info, price: 1.5};
    assert.deepEqual((await refresh()).map(d => [d.cost, d.missingHours, d.fixed, d.live]), [[34.5, 1, true, undefined]]);
    state.meter = points;
    const [day] = await refresh();
    assert.deepEqual([day.cost, day.missingHours, device.hadPrices], [36, undefined, true]);
    // Another price, then dynamic prices: the day keeps its cost and is not compared.
    info = {...info, price: 9};
    assert.equal((await refresh())[0].cost, 36);
    info = {dynamic: true, currency: 'SEK'};
    const [kept] = await refresh();
    assert.deepEqual([kept.cost, kept.overMean, kept.live], [36, undefined, undefined]);
    const {baselineOf} = require('../lib/autopilot/savings');
    assert.equal(baselineOf(Array.from({length: 9}, (_, i) => ({...kept, date: `2026-12-0${i + 1}`})), '2026-12-20'), undefined);
});
