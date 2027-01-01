import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dayPlanWidget, hotwaterTankWidget, overviewWidget} from '../lib/autopilot/device-widgets';
import {startUp, startUpDone, startUpTime} from '../lib/autopilot/start-up';

const home = (saved: any = {}) => ({__: (key: string) => key, saved, settings: {get: () => saved.startUpTimes, set: (_: string, v: any) => { saved.startUpTimes = v; }}});

const {JSDOM} = require('jsdom');

test('a card waits as long as the last start took, and both steps of hot water share a scene', ctx => {
    const homey = home({startUpTimes: {costs: 5000}});
    ctx.mock.method(process, 'uptime', () => 12);
    assert.deepEqual(startUp(homey, 'water'), {scene: 'duel', text: 'dashboard.boot.water', at: 12, of: 45, next: 45});
    assert.deepEqual(startUp(homey, 'history', 'water'), {scene: 'duel', text: 'dashboard.boot.water', at: 12, of: 90, next: 45});
    assert.equal(startUp(homey, 'water', 'pump').next, undefined);
    assert.equal(startUpTime(homey, 'costs'), 240, 'a time that cannot be right is not used');
    assert.equal(startUp(homey, 'pump').of, undefined, 'no time is promised for the heat pump to answer');
    ctx.mock.method(process, 'uptime', () => 309.7);
    startUpDone(homey, 'water');
    assert.equal(startUpTime(homey, 'water'), 310);
    ctx.mock.method(process, 'uptime', () => 20000);
    startUpDone(homey, 'water');
    startUpDone(homey, 'plan');
    assert.equal(startUpTime(homey, 'water'), 310, 'a later read is no start');
    assert.equal(startUpTime(homey, 'plan'), 40, 'turned on days after the start: nothing was waited for');
});

test('a card shows its scene only while it loads: a heat pump that fails says so', ctx => {
    ctx.mock.method(process, 'uptime', () => 20);
    let saved = false;
    const homey: any = {...home(), clock: {getTimezone: () => 'Europe/Stockholm'}, i18n: {getLanguage: () => 'en'}};
    const device: any = {homey, role: 'hotwater', connectionProblem: 'connecting', unavailableText: 'why', getAvailable: () => false, dashboardText: (k: string) => k,
        smartMode: () => 'autopilot', canBoostHotwater: () => true, tankLitresNow: () => 90, hotwaterAutopilot: {runState: () => undefined, tank: () => undefined, historyReady: () => false, savedReady: () => saved}};
    device.pumpDevices = () => [device];
    device.getCapabilities = () => [];
    assert.equal((overviewWidget(device) as any).boot.scene, 'pump');
    assert.ok((hotwaterTankWidget(device) as any).boot);
    device.connectionProblem = 'unreachable';
    assert.equal((hotwaterTankWidget(device) as any).boot, undefined);
    device.getAvailable = () => true;
    const first: any = hotwaterTankWidget(device);
    assert.deepEqual([first.boot.text, first.boot.next, first.boot.of], ['dashboard.boot.pump', undefined, 45], 'no time is given until its saved readings are read');
    saved = true;
    const loading: any = hotwaterTankWidget(device);
    assert.ok(loading.boot && loading.ask, 'More hot water works while the history loads');
    assert.equal(loading.lead, undefined, 'the scene stands alone');
    ctx.mock.method(process, 'uptime', () => 700);
    const late: any = hotwaterTankWidget(device);
    assert.equal(late.boot, undefined);
    assert.equal(late.sub, 'autopilot.hotwater_use.learning');
    // The plan, then the day: each shows as it arrives.
    let complete = true, planned = false;
    Object.assign(device.hotwaterAutopilot, {planReady: () => planned, lastChargeSince: () => undefined,
        tank: (_: number, n: number) => ({complete, slots: [], read: Array(n).fill(90), plan: Array(n).fill(90), drawn: Array(25).fill(5), forecast: Array(25).fill(5)})});
    device.widgetAway = () => undefined;
    device.clock = () => '12:00';
    ctx.mock.method(process, 'uptime', () => 20);
    const card = () => hotwaterTankWidget(device) as any;
    assert.deepEqual([card().boot.text, card().boot.of, card().metrics], ['dashboard.boot.water', 45, undefined]);
    complete = false;
    assert.deepEqual([card().boot.of, card().boot.next], [90, 45], 'the scene lasts until the card is complete');
    saved = false;
    assert.deepEqual([card().boot.text, card().boot.next], ['dashboard.boot.pump', undefined], 'its own readings may still cover the day');
    saved = true;
    planned = true;
    assert.deepEqual([card().boot.text, card().metrics[0].value, card().graph, card().sections], ['dashboard.boot.history', '90 L', undefined, undefined]);
    complete = true;
    assert.ok(!card().boot && card().graph && card().sections[0].rows.length);
    complete = false;
    ctx.mock.method(process, 'uptime', () => 700);
    assert.ok(!card().boot && card().graph);
    assert.deepEqual(card().sections, [], 'a day with a gap has no total');
});

const page = (t: any, widget: string, answers: any[], view = {open: true}) => {
    const dom = new JSDOM(readFileSync(`widgets/${widget}/public/index.html`, 'utf8'), {runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse: (w: any) => { w.ResizeObserver = class { observe() {} }; w.matchMedia = () => ({matches: false}); w.HTMLCanvasElement.prototype.getContext = () => ({fillRect() {}}); }});
    const w = dom.window as any, told: Record<string, () => void> = {};
    let asked = 0;
    t.after(() => w.close());
    w.onHomeyReady({getSettings: () => ({look: 'dial'}), getWidgetInstanceId: () => 'card-1', ready() {}, setHeight() {}, on: (event: string, fn: () => void) => { told[event] = fn; },
        api: async (method: string) => {
            if (method === 'POST') throw new Error('no');
            if (method !== 'GET') return undefined;
            const answer = answers[Math.min(asked++, answers.length - 1)];
            if (answer === 'gone') throw new Error('gone');
            return {...JSON.parse(JSON.stringify(answer)), view};
        }});
    return {w, told, find: (q: string) => w.document.querySelector(q), html: () => w.document.querySelector('main').innerHTML.replaceAll(' style=""', '')};
};
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const boot = (scene: string, at: number, of?: number) => ({scene, text: 'Loading', at, ...of && {of, next: of}});
const tank = {kind: 'tank', title: 'Hot water', metrics: [{value: '90 L', label: 'Available'}], sections: [{rows: [['Used today', '90 L']]}]};

test('every scene draws from start to past its end, and the line counts down', async t => {
    for (const [widget, kind, scenes] of [['hotwater_tank', 'tank', ['duel']], ['day_plan', 'plan', ['plan']], ['savings', 'cost', ['costs']]] as const)
        for (const scene of scenes)
            for (const [at, line] of [[0, '5 min left'], [155, '3 min left'], [300, '1 min left'], [400, 'Almost done']] as const) {
                const card = page(t, widget, [{kind, title: 'Card', boot: boot(scene, at, 310)}]);
                await wait(25);
                assert.ok(card.find('canvas.scene'), scene);
                assert.equal(card.find('.loads span+span').textContent, line, scene + ' at ' + at);
            }
    const plan = page(t, 'day_plan', [{kind: 'plan', title: 'Plan', boot: boot('plan', 10, 34)}]);
    await wait(25);
    assert.match(plan.find('.loads').textContent, /^Loading2[34] s left$/);
});

test('a scene runs on through a refresh, and an expanded card opens again on its data', async t => {
    const card = page(t, 'hotwater_tank', [{kind: 'tank', title: 'Hot water', boot: boot('duel', 100, 310)}, {kind: 'tank', title: 'Hot water', boot: boot('duel', 106, 310)}, tank]);
    await wait(40);
    const canvas = card.find('canvas');
    assert.equal(card.find('details'), null, 'nothing to open while it loads');
    card.told.cards();
    await wait(40);
    assert.equal(card.find('canvas'), canvas);
    card.told.cards();
    await wait(700);
    assert.equal(card.find('canvas'), null);
    assert.equal(card.find('details').open, true);
    const straight = page(t, 'hotwater_tank', [tank]);
    await wait(60);
    assert.equal(card.html(), straight.html());
});

const hours = Array.from({length: 24}, (_, h) => String(h).padStart(2, '0') + ':00'), quarters = (v: number) => Array(96).fill(v);
const planned = {kind: 'plan', title: 'Plan', lead: 'Coasting now', sub: 'Until 19:30', events: [{time: 'Now', label: 'Coasting', end: '', why: ''}], language: 'en', currency: 'kr', hasHeat: true, hasWater: false,
    labels: {now: 'Now', shift: 'Autopilot shift', indoor: 'Indoor', heating: 'Heating', water: 'Hot water', heat: 'Heating', use: 'Use', more: 'Boosting', less: 'Coasting', target: 'Target __c__', targetNow: 'Current target __c__'},
    days: [{label: 'Today', past: false, times: [...hours, '24:00'], cursor: 15.4, prices: hours.map((_, h) => 1 + h/20), heating: hours.map(() => 1), hotwater: [], used: '20 kWh', complete: true,
        indoor: quarters(22.5), target: quarters(22.5), shift: [...Array(48).fill(3), ...Array(48).fill(-6)], doing: hours.map(() => ''), water: [], hasData: true}]};

test('every line of the duel fits its scene, in letters the scene has', async t => {
    const {w} = page(t, 'hotwater_tank', [tank]);
    const {lines, turns} = w.eval(`({lines: JOKES.flatMap(joke => joke.slice(1)).flatMap(words => words.split('\\n'))
        .map(line => ({line, wide: [...line].reduce((n, c) => n + (WIDE[c]?.[0] ?? 3) + 1, -1), unknown: [...line].filter(c => !WIDE[c] && !GLYPHS[c]).join('')})),
        turns: DEALT.map(joke => joke[0])})`);
    for (const {line, wide, unknown} of lines) assert.ok(wide <= 145 && !unknown, `${line}: ${wide} ${unknown}`);
    assert.ok(turns.length >= 20 && turns.every((who: number, k: number) => who === k % 2), 'they take turns to begin');
});

test('hot water opens its tank in the scene, then bursts into the hours of use', async t => {
    const live = {...tank, metrics: [...tank.metrics, {value: '17:30', label: 'Planned heating'}], graph: {series: quarters(90), recorded: quarters(90), now: 40, times: hours,
        used: hours.map(() => 10), expected: hours.map(() => 10), heats: [], labels: {available: 'Available', use: 'Use', ran: 'Heating', usual: 'Usual day', busy: 'Busy day', manual: 'Manual'}}};
    for (const reduce of [false, true]) {
        const card = page(t, 'hotwater_tank', [{kind: 'tank', title: 'Hot water', boot: boot('duel', 30, 34)}, live]);
        card.w.matchMedia = () => ({matches: reduce});
        card.w.HTMLCanvasElement.prototype.getContext = () => ({fillRect() {}, clearRect() {}, getImageData: (_x: number, _y: number, w: number, h: number) => ({data: new Uint8ClampedArray(4*w*h).fill(200)})});
        card.w.Element.prototype.getBoundingClientRect = function () { return {left: 0, top: 0, width: this.tagName === 'rect' ? 6 : 300, height: this.tagName === 'rect' ? 20 : 128}; };
        await wait(40);
        card.told.cards();
        await wait(200);
        assert.equal(card.find('.loads')?.textContent, reduce ? undefined : 'Planned heating 17:30');
        assert.equal(!card.find('.scrub'), !reduce);
        if (reduce) continue;
        await wait(2250);
        assert.ok(card.find('.raining canvas.rain') && card.find('.scrub rect.bar'));
        await wait(2300);
        assert.equal(card.find('.rain,.raining,.scene'), null);
    }
});

test('a plan that is found is held up, then bursts into the bars, and what is newer waits for the last pixel', async t => {
    for (const open of [true, false]) {
        const card = page(t, 'day_plan', [{kind: 'plan', title: 'Plan', boot: boot('plan', 30, 34)}, planned, {...planned, lead: 'Boosting now'}], {open});
        card.w.HTMLCanvasElement.prototype.getContext = () => ({fillRect() {}, clearRect() {}, getImageData: (_x: number, _y: number, w: number, h: number) => ({data: new Uint8ClampedArray(4*w*h).fill(200)})});
        card.w.Element.prototype.getBoundingClientRect = function () { return {left: 0, top: 0, width: this.tagName === 'rect' ? 6 : 300, height: this.tagName === 'rect' ? 20 : 128}; };
        await wait(40);
        card.told.cards();
        await wait(200);
        assert.ok(card.find('canvas.scene'), 'still in its scene');
        assert.equal(card.find('.loads').textContent, 'Coasting now');
        await wait(2250);
        assert.ok(card.find('.raining summary>canvas.rain'), 'in the title row, so a closed card shows it');
        card.told.cards();
        await wait(300);
        assert.match(card.find('.lead').textContent, /Coasting/, 'not cut short');
        await wait(2100);
        assert.match(card.find('.lead').textContent, /Boosting/);
        assert.equal(card.find('.rain,.raining'), null);
    }
});

test('without a plan, or without motion, the card shows at once', async t => {
    for (const [answer, reduce] of [[{...planned, events: [], lead: 'Nothing planned'}, false], [planned, true]] as const) {
        const card = page(t, 'day_plan', [{kind: 'plan', title: 'Plan', boot: boot('plan', 30, 34)}, answer]);
        card.w.matchMedia = () => ({matches: reduce});
        await wait(40);
        card.told.cards();
        await wait(60);
        assert.equal(card.find('.lead').textContent, answer.lead);
        assert.equal(card.find('canvas'), null);
    }
});

test('a change in litres, or a press that fails, lets the scene go on where it was', async t => {
    const at = (litres: string) => ({kind: 'tank', title: 'Hot water', lead: litres, ask: {label: 'More', busy: 'Replanning', failed: 'No'}, boot: boot('duel', 120, 310)});
    const card = page(t, 'hotwater_tank', [at('90 L'), {...at('80 L'), boot: boot('duel', 129, 310)}]);
    await wait(40);
    card.told.cards();
    await wait(40);
    assert.match(card.html(), /80 L/);
    assert.equal(card.find('summary,.wait').style.opacity, '');
    assert.equal(card.find('.loads span+span').textContent, '3 min left');
    card.find('.ask').click();
    await wait(700);
    assert.match(card.html(), /80 L/);
    assert.ok(card.find('canvas') && card.find('.ask'));
});

test('the steps of a card share one scene, and the plan card opens on the day so far', async t => {
    const steps = [{kind: 'tank', title: 'Hot water', boot: {...boot('duel', 20, 330), next: 90}},
        {kind: 'tank', title: 'Hot water', metrics: tank.metrics, boot: {...boot('duel', 70, 330), text: 'Loading history'}}, tank];
    const card = page(t, 'hotwater_tank', steps);
    await wait(40);
    assert.match(card.find('.loads').textContent, /^Loading(70|69) s left$/);
    card.told.cards();
    await wait(700);
    assert.equal(card.find('.loads').textContent, 'Loading history4 min left');
    assert.ok(card.find('.values') && card.find('canvas'));
    assert.ok([...card.w.document.querySelectorAll('summary > *, .wait > *')].every((node: any) => !node.style.opacity));
    card.told.cards();
    await wait(700);
    assert.ok(card.find('details') && !card.find('canvas'));
});

test('the heat pump answers in its scene before its card shows, and an error is not kept waiting', async t => {
    const pump = {kind: 'pump', title: 'Heat pump', now: {at: .5, text: '12:00'}, ticks: [], marks: [], rows: [], hero: {value: '22.5 °C', label: 'Indoor'}, lanes: []};
    const start = {kind: 'pump', title: 'Heat pump', boot: boot('pump', 3)};
    const card = page(t, 'overview', [start, pump]);
    await wait(40);
    card.told.cards();
    await wait(200);
    assert.ok(card.find('canvas'));
    await wait(1900);
    assert.equal(card.find('canvas'), null);
    assert.match(card.html(), /22\.5/);
    // Its plan comes later: a line says so, without a scene.
    const later = page(t, 'overview', [{...pump, soon: {...boot('', 10, 40), text: 'Planning heating'}}]);
    await wait(40);
    assert.match(later.find('.loads').textContent, /^Planning heating(30|29) s left$/);
    assert.equal(later.find('canvas'), null);
    // Homey goes away while the heat pump wakes: the error stays, and nothing breaks behind it.
    let broke: any;
    const lost = page(t, 'overview', [start, pump, 'gone']);
    lost.w.addEventListener('error', (e: any) => { broke = e.message; });
    await wait(40);
    lost.told.cards();
    await wait(60);
    lost.told.cards();
    await wait(1600);
    assert.equal(broke, undefined);
    assert.equal(lost.find('canvas'), null);
    const failed = page(t, 'overview', [start, {...pump, alert: {text: 'No answer'}, stale: true}]);
    await wait(40);
    failed.told.cards();
    await wait(60);
    assert.equal(failed.find('canvas'), null);
});
