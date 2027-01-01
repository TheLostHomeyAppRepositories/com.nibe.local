import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
// @ts-expect-error jsdom ships no types
import {JSDOM} from 'jsdom';
import {widgetView, withWidgetView} from '../lib/widget-view';

test('a card keeps its own view; unknown keys and bad requests are not stored', () => {
    const one = withWidgetView(undefined, 'a-1', {open: true, tab: 1, control: true, offset: true});
    assert.deepEqual(one, {'a-1': {open: true, control: true}});
    const two = withWidgetView(one, 'b-2', {open: false});
    assert.deepEqual(widgetView(two, 'a-1'), {open: true, control: true});
    assert.equal(widgetView(two, 'c'), undefined);
    assert.equal(widgetView(two, 'toString'), undefined);
    assert.equal(withWidgetView(two, undefined, {open: true}), undefined);
    assert.equal(withWidgetView(two, 'a-1', undefined), undefined);
});

test('the cards changed longest ago go first', () => {
    let views;
    for (let i = 0; i < 50; i++) views = withWidgetView(views, 'w' + i, {open: true});
    assert.equal(Object.keys(views!).length, 40);
    assert.equal(widgetView(views, 'w9'), undefined);
    assert.deepEqual(widgetView(views, 'w49'), {open: true});
});

/** A card's page with a stand-in Homey whose app keeps the view between loads. */
async function load(store: {views?: unknown; puts: number}, fail = false) {
    const dom = new JSDOM(readFileSync('widgets/overview/public/index.html', 'utf8'), {runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse: (w: any) => { w.ResizeObserver = class { observe() {} }; }});
    const w = dom.window as any;
    w.onHomeyReady({
        getSettings: () => ({}), getWidgetInstanceId: () => 'card-1', ready() {}, setHeight() {},
        api: async (method: string, url: string, body: any) => {
            if (method === 'PUT') {
                store.puts++;
                if (fail) throw new Error('down');
                store.views = withWidgetView(store.views, body.instance, body.view);
                return undefined;
            }
            assert.match(url, /instance=card-1/);
            return {kind: 'pump', title: 'Heat pump', lanes: [], ticks: [], rows: [{id: 'control', title: 'Control', rows: [['Heating mode', 'Balanced']]}], view: widgetView(store.views, 'card-1')};
        },
    });
    const wait = () => new Promise(r => setTimeout(r, 40));
    await wait();
    const card = w.document.querySelector('#pump details');
    return {card, wait, close: () => w.close()};
}

test('an opened card is open again after the page reloads, and a closed one closed', async () => {
    const store: {views?: unknown; puts: number} = {puts: 0};
    const first = await load(store);
    assert.equal(first.card.open, false);
    first.card.open = true;
    await first.wait();
    first.close();
    assert.equal(store.puts, 1);
    const second = await load(store);
    assert.equal(second.card.open, true);
    assert.equal(store.puts, 1, 'opening it from the saved view saves nothing');
    second.card.open = false;
    await second.wait();
    second.close();
    const third = await load(store);
    assert.equal(third.card.open, false);
    third.close();
});

test('a view that did not save is sent again at the next refresh', async () => {
    const store: {views?: unknown; puts: number} = {puts: 0};
    const page = await load(store, true);
    page.card.open = true;
    await page.wait();
    page.card.ownerDocument.dispatchEvent(new page.card.ownerDocument.defaultView.Event('visibilitychange'));
    await page.wait();
    assert.equal(store.puts, 2);
    page.close();
});

test('the heat pump card draws the dial only when chosen, and only with a day to show', () => {
    const dom = new JSDOM(readFileSync('widgets/overview/public/index.html', 'utf8'), {runScripts: 'dangerously'});
    const w = dom.window as any;
    const card = {kind: 'pump', title: 'Heat pump', now: {at: .5, text: '12:00'}, ticks: [], marks: [0, 6, 12, 18].map(h => ({at: h / 24, text: String(h)})),
        hero: {value: '22.5 °C', label: 'Indoor', scale: {now: .5, target: .5, low: {at: .4, label: .4, text: '21.9'}, high: {at: .6, label: .6, text: '23.1'}}},
        lanes: [{kind: 'heating', name: 'Heating', label: 'Boosting', sub: 'Until 14:00', bars: [{from: 0, to: .25, level: 1}, {from: .4, to: .6, level: 2}]},
            {kind: 'hotwater', name: 'Hot water', label: '205 L', fill: .8, bars: [{from: .7, to: .75}]}, {kind: 'pool', name: 'Pool', label: '28.1 °C'}],
        price: {label: 'Price', bars: [null, {height: .5}, {height: 1, high: true}, {height: 1, high: true}]}, rows: []};
    const draw = (look: string | undefined, data: any = card) => w.eval('render')(JSON.parse(JSON.stringify(data)), {look});
    for (const look of [undefined, 'timeline']) assert.ok(draw(look).querySelector('.strip') && !draw(look).querySelector('.dial'));
    const dial = draw('dial');
    assert.equal(dial.querySelector('.strip'), null);
    const count = (selector: string) => dial.querySelectorAll('.dial path' + selector).length;
    assert.deepEqual([count('.l2'), count('.l2.past'), count('.l1.past'), count('.water'), count('.price')], [2, 1, 1, 1, 1], 'the step under way is drawn as past and still to come');
    assert.equal(count('.base'), 2, 'hours nothing is known of');
    assert.match(dial.textContent, /22\.5°.*21\.9–23\.1.*Boosting.*Until 14:00.*205 L.*28\.1 °C/);
    assert.equal(dial.querySelectorAll('.tank').length, 1);
    assert.doesNotMatch(dial.innerHTML, /NaN|undefined|Infinity/);
    for (const without of [{...card, now: undefined}, {...card, hero: undefined}]) assert.ok(draw('dial', without).querySelector('.strip'));
    dom.window.close();
});

test('the plan card draws every kind of day, and a tap picks an hour and lets it go', async () => {
    const dom = new JSDOM(readFileSync('widgets/day_plan/public/index.html', 'utf8'), {runScripts: 'dangerously', pretendToBeVisual: true});
    const w = dom.window as any, n = 24;
    w.matchMedia = () => ({matches: false});
    const labels = {now: 'Now', heat: 'Heat', priceShort: 'Price', water: 'Hot water', heating: 'Heating', indoor: 'Indoor', use: 'Electricity', more: 'More', less: 'Less', shift: 'Autopilot shift',
        target: 'Target __c__ °C', targetNow: 'Current target __c__ °C', forecast: 'Indoor forecast', unavailable: 'No readings', recordedLabel: 'Recorded'};
    const none = {label: 'Today', past: false, times: [...Array.from({length: n}, (_, i) => String(i).padStart(2, '0') + ':00'), '00:00'], cursor: 10.5,
        prices: Array(n).fill(null), heating: Array(n).fill(null), hotwater: Array(n).fill(null), indoor: Array(4 * n).fill(null), shift: Array(4 * n).fill(null),
        target: Array(4 * n).fill(null), doing: Array(n).fill(null), used: 'Partial data', water: [], hasData: true};
    const full = {...none, prices: none.prices.map((_, i) => i / 10), heating: Array(n).fill(.5), hotwater: none.hotwater.map((_, i) => i === 6 ? 1.25 : 0),
        indoor: none.indoor.map((_, i) => 20 + i / 96), shift: none.shift.map((_, i) => i < 40 ? 4 : -4), target: none.target.map((_, i) => i < 70 ? 15 : 22.5),
        doing: none.doing.map((_, i) => i < 10 ? 'More' : 'Less'), doingNow: 'Less', reading: 20.4, used: '6.3 kWh so far', complete: true, water: [{at: 6, time: '06:00'}]};
    const draw = (day: any, state: any = {open: true}) => {
        const card = w.eval('render')(JSON.parse(JSON.stringify({kind: 'plan', title: 'Plan', lead: 'Lead', days: [day, {...day, past: true}], labels, currency: 'kr', language: 'en', hasHeat: true})), state);
        w.document.body.replaceChildren(card);
        return card;
    };
    assert.match(draw({...none, hasData: false}).textContent, /No readings/);
    for (const day of [none, {...none, water: full.water}, {...none, prices: Array(n).fill(1)}, {...none, indoor: full.indoor}, {...none, used: undefined, indoor: full.indoor, target: full.target}, {...full, past: true, cursor: n}]) {
        const text = draw(day).innerHTML;
        assert.doesNotMatch(text, /NaN|undefined|Infinity/);
    }
    const state: any = {open: true};
    const card = draw(full, state), plot = card.querySelector('.scrub');
    plot.setPointerCapture = () => {};
    plot.hasPointerCapture = () => true;
    w.SVGElement.prototype.getBoundingClientRect = () => ({left: 0, width: 240});
    // jsdom has no pointer events: the handlers are called as a browser would.
    const point = (x: number, ...types: string[]) => types.forEach(type => plot['onpointer' + type]({clientX: x, pointerId: 1}));
    const tap = (x: number) => point(x, 'down', 'up');
    const shown = () => [...card.querySelectorAll('text.value')].map((node: any) => node.textContent);
    const words = (from = card) => [...from.querySelectorAll('text:not(.value)')].map((node: any) => node.textContent);
    // Nothing picked: the scales are named, and the picture is described in words.
    assert.deepEqual(shown(), []);
    for (const name of ['Price (kr)', 'Electricity (kWh)', 'Indoor (°C)', 'Autopilot shift (°C)', '+10', '−10']) assert.ok(words().includes(name), name);
    assert.equal(card.querySelector('.scrub svg').getAttribute('aria-label'), 'Price 1.00 kr now, Electricity 6.3 kWh so far, Indoor 20.4 °C now, Autopilot Less now');
    assert.equal(card.querySelector('text.aim').textContent, 'Current target 15 °C', 'the target held longest, and now');
    const names = () => words().filter((v) => v.startsWith('Indoor'));
    tap(185);
    assert.deepEqual(names(), ['Indoor forecast'], 'an hour still to come');
    assert.match(shown()[1], /^20\.8 °C · Less −4°$/);
    tap(185);
    tap(78);
    assert.deepEqual(shown(), ['06:00 · 0.60 kr · 1.8 kWh', '20.3 °C · More +4°']);
    assert.equal(state.time, '06:00');
    tap(78);
    assert.deepEqual(shown(), []);
    point(78, 'down', 'cancel');
    assert.deepEqual(shown(), [], 'scrolling past picks nothing');
    plot.dispatchEvent(new w.KeyboardEvent('keydown', {key: 'ArrowRight'}));
    assert.match(shown()[0], /^10:00/);
    assert.match([...draw({...full, shift: full.shift.map(() => 1)}, {open: true, time: '18:00'}).querySelectorAll('text.value')][1].textContent, /Less$/, 'never against the word');
    const past = draw({...full, past: true, cursor: n, used: '13.3 kWh', doingNow: undefined, reading: undefined});
    assert.match(past.querySelector('.scrub svg').getAttribute('aria-label'), /^Price 0\.00–2\.30 kr, Electricity 13\.3 kWh, Indoor 20\.0–21\.0 °C/);
    assert.equal(past.querySelector('text.aim').textContent, 'Target 15 °C', 'a past day has no current target');
    assert.equal(draw({...none, used: undefined, indoor: full.indoor}, {open: true, time: '06:00'}).querySelector('text.value').textContent, '06:00 · 20.3 °C', 'the hour is named without prices too');
    // The closed card's strip: a bar per quarter that moves, and the day's own hours also when the clock changes.
    for (const extra of [0, 1]) {
        const hours = [...Array.from({length: 3}, (_, h) => h), ...Array(extra).fill(2), ...Array.from({length: 21}, (_, h) => h + 3)].map(h => String(h).padStart(2, '0') + ':00');
        w.step = {day: {times: [...hours, '24:00'], cursor: 10, past: false, shift: Array.from({length: 4*hours.length}, (_, i) => i < 4 ? 5 : i > 90 ? -5 : 0)}};
        const [svg] = w.eval('strip({labels:{shift:"Shift"}}, step.day)');
        assert.equal(svg.querySelectorAll('rect').length, 4 + 4*hours.length - 91);
        const noon = [...svg.querySelectorAll('text')].find((node: any) => node.textContent === '12') as any;
        assert.ok(Math.abs(+noon.getAttribute('x') - 306 * (12+extra) / (24+extra)) < .01);
    }
    assert.equal(w.eval('strip({labels:{}}, {shift:[], times:[]})').length, 0);
    // Until the plan is there the card is its scene alone, then the graphs draw themselves on the finished scales.
    const waits = w.eval('render')(JSON.parse(JSON.stringify({kind: 'plan', title: 'Plan', days: [full], labels, language: 'en', hasHeat: true, boot: {scene: '', text: 'Planning', at: 3}})), {open: true, words: {}});
    assert.ok(!waits.querySelector('.tabs') && !waits.querySelector('.scrub') && /Planning/.test(waits.textContent));
    const marks = (svg: any) => [...svg.querySelectorAll('.scrub text:not(.aim)')].map((node: any) => node.textContent);
    for (const day of [full, {...full, past: true, cursor: n}, none]) for (const e of [0, .03, .5, .97]) {
        const box = w.document.createElement('div');
        w.step = {box, e, day: JSON.parse(JSON.stringify(day)), data: {labels, currency: 'kr', language: 'en'}};
        w.eval(`{ const {box, e, day, data} = step, nothing = {...day, prices:[], heating:[], hotwater:[], shift:[], indoor:[], target:[]};
            plan(box, data, {...between(nothing, day, e), past:day.past, whole:day}, {}); }`);
        assert.doesNotMatch(box.innerHTML, /NaN|undefined|Infinity/, 'drawn ' + e);
        if (day === full && e > .1) assert.deepEqual(marks(box), marks(draw(day)), 'the scales stand still');
    }
    // Round levels within the prices, whatever the currency, and below zero too.
    const levels = (...prices: number[]) => words(draw({...none, used: undefined, prices: full.prices.map((_, i) => prices[i % prices.length])})).filter((v) => /^-?[\d.]+$/.test(v) && !/^\d\d$/.test(v));
    assert.deepEqual(levels(1.5, 2.27), ['1.6', '1.8', '2.0', '2.2']);
    assert.deepEqual(levels(1), ['0.95', '1.00', '1.05'], 'the same price all day');
    assert.deepEqual(levels(-.05, .3), ['0.0', '0.1', '0.2', '0.3']);
    // History still being read is said next to the scale it is missing from.
    assert.ok(words(draw({...full, complete: false, used: 'Checking history…'})).includes('Electricity (kWh) · Checking history…'));
    dom.window.close();
});

test('a missing reading between two stays missing when a line is softened', () => {
    const soften = new Function(readFileSync('dev/widgets/chart.js', 'utf8') + ';return soften;')();
    // JSON turns a missing reading into null, which adds up as 0: 132 L drew a dip to 66 L.
    assert.deepEqual(soften([132, null, 131], () => false), [132, null, 131]);
    assert.deepEqual(soften([100, 104, 100], () => false), [100, 102, 100]);
});

test('a level is named where no line runs through its name', () => {
    const beside = new Function(readFileSync('dev/widgets/chart.js', 'utf8') + ';return beside;')();
    const line = (y: (x: number) => number) => Array.from({length: 103}, (_, i) => [i * 3, y(i * 3)]);
    const level = line(() => 50), name = 'Target 22.5';
    const place = (y: (x: number) => number, bottom = 92) => beside(name, 50, 0, 306, bottom, [line(y), level]);
    assert.deepEqual([place(() => 60).x, place(() => 60).y], [0, 45], 'above, from the left');
    assert.equal(place(() => 42).y, 64, 'below a line just above');
    assert.ok(place((x) => x < 80 ? 42 : 58).x > 80 || place((x) => x < 80 ? 42 : 58).y === 64, 'clear of a line that crosses');
    assert.ok(place((x) => 50 + 12 * Math.sin(x / 6)).y < 38, 'above a line that swings everywhere');
    assert.ok(place(() => 42, 60).y < 42, 'never under the bottom');
});

test('the costs card counts from one period to the next and ends on its own figures', async () => {
    const dom = new JSDOM(readFileSync('widgets/savings/public/index.html', 'utf8'), {runScripts: 'dangerously', pretendToBeVisual: true});
    const w = dom.window as any;
    w.matchMedia = () => ({matches: false});
    const period = (label: string, heat: number, water: number, saved?: number) => ({id: label, label, context: label, lead: heat + water + ' kr', total: heat + water,
        ...saved === undefined ? {sub: 'No comparison yet'} : {saved, sub: 'Saved ' + saved + ' kr', good: true}, compared: 'Comparable days: 1 of 7',
        rows: [['Heating', 'heating', heat], ['Hot water', 'hotwater', water]].map(([name, role, amount]) => ({name, role, amount, value: amount + ' kr'}))});
    const data = {kind: 'cost', title: 'Costs', language: 'en', help: {text: 'How savings are calculated', url: 'https://x/'},
        periods: [period('7 days', 60, 40), period('30 days', 600, 300, 46), {id: 'y', label: 'This year', empty: 'No costs'}]};
    w.document.body.replaceChildren(w.eval('render')(JSON.parse(JSON.stringify(data)), {open: true}));
    const text = (what: string) => w.document.querySelector(what)?.textContent;
    const tab = (i: number) => w.document.querySelectorAll('.tabs button')[i].click();
    assert.equal(w.document.querySelector('a.under').getAttribute('aria-label'), 'Comparable days: 1 of 7. How savings are calculated');
    tab(1);
    assert.equal(text('.lead'), '100 kr', 'starts where the last one was');
    assert.equal(w.document.querySelector('.sub').style.opacity, '0');
    await new Promise((done) => setTimeout(done, 200));
    const middle = parseInt(text('.lead'), 10);
    assert.ok(middle > 100 && middle < 900, 'on its way: ' + middle);
    await new Promise((done) => setTimeout(done, 500));
    assert.deepEqual([text('.lead'), text('.sub'), text('.row b')], ['900 kr', 'Saved 46 kr', '600 kr']);
    assert.equal(w.document.querySelector('.sub').style.opacity, '1');
    tab(2);
    await new Promise((done) => setTimeout(done, 600));
    assert.deepEqual([text('.sub'), w.document.querySelector('.track')], ['No costs', null]);
    tab(0);
    await new Promise((done) => setTimeout(done, 600));
    assert.equal(text('.lead'), '100 kr');
    dom.window.close();
});

test("a card's link opens through Homey, which ignores a plain one", async () => {
    const dom = new JSDOM(readFileSync('widgets/savings/public/index.html', 'utf8'), {runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse: (w: any) => { w.ResizeObserver = class { observe() {} }; }});
    const w = dom.window as any, opened: string[] = [];
    w.onHomeyReady({
        getSettings: () => ({}), getWidgetInstanceId: () => 'card-1', ready() {}, setHeight() {},
        popup: async (url: string) => { opened.push(url); },
        api: async () => ({kind: 'cost', title: 'Costs', language: 'en', help: {text: 'How savings are calculated', url: 'https://x/'},
            periods: [{id: 'a', label: '7 days', context: '7 days', lead: '60 kr', total: 60, sub: 'No comparison yet', compared: 'Comparable days: 1 of 7',
                rows: [{name: 'Heating', role: 'heating', amount: 60, value: '60 kr'}]}]}),
    });
    await new Promise((r) => setTimeout(r, 60));
    const click = new w.MouseEvent('click', {bubbles: true, cancelable: true});
    (w.document.querySelector('a.under .icon') ?? w.document.querySelector('a.under')).dispatchEvent(click);
    assert.deepEqual([opened, click.defaultPrevented], [['https://x/'], true]);
    w.close();
});

test('a card asks again when the app says something changed, also while it is asking', async () => {
    const dom = new JSDOM(readFileSync('widgets/overview/public/index.html', 'utf8'), {runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse: (w: any) => { w.ResizeObserver = class { observe() {} }; }});
    const w = dom.window as any, told: Record<string, () => void> = {};
    let asked = 0;
    w.onHomeyReady({
        getSettings: () => ({}), getWidgetInstanceId: () => 'card-1', ready() {}, setHeight() {}, on: (event: string, fn: () => void) => { told[event] = fn; },
        api: async () => {
            asked++;
            await new Promise(r => setTimeout(r, 20));
            return {kind: 'pump', title: 'Heat pump', lanes: [], ticks: [], rows: [], view: undefined};
        },
    });
    const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
    told.cards();
    assert.equal(asked, 1, 'one at a time');
    await wait(80);
    assert.equal(asked, 2, 'then once more');
    told.cards();
    await wait(60);
    assert.equal(asked, 3);
    w.close();
});

test('the hot water card asks for more once per press, moves to the new plan and can be pressed again after a failure', async () => {
    const dom = new JSDOM(readFileSync('widgets/hotwater_tank/public/index.html', 'utf8'), {runScripts: 'dangerously', pretendToBeVisual: true,
        beforeParse: (w: any) => { w.ResizeObserver = class { observe() {} }; w.matchMedia = () => ({matches: false}); }});
    const w = dom.window as any, posts: string[] = [];
    const ask = {label: 'More hot water', busy: 'Replanning', failed: 'Try again'};
    const line = (now: number) => Array.from({length: 97}, (_, k) => k < now ? null : 100);
    const card = (run: string | undefined, heats: any[], middle: string) => ({kind: 'tank', title: 'Hot water', run, ...run ? {context: 'Starting'} : {ask},
        metrics: [{value: '100 L', label: 'Available'}, {value: middle, label: run ? 'Ready' : 'Planned heating'}], sections: [{rows: [['Used today', '90 L']]}],
        graph: {series: line(40), recorded: Array(97).fill(80), now: 40, times: Array.from({length: 24}, (_, h) => h + ':00'),
            used: Array(24).fill(1), expected: Array(24).fill(1), heats, labels: {available: 'Available', use: 'Use', ran: 'Heating', usual: 'Usual', busy: 'Busy', manual: 'Manual'}}});
    const before = card(undefined, [{from: 60, to: 64, time: '15:00', planned: true}], '15:00');
    const after = card('starting', [{from: 40, to: 46, time: '10:00', manual: true}], '11:30');
    let answer: () => any = () => { throw new Error('down'); };
    const told: Record<string, () => void> = {};
    let asked = 0;
    w.onHomeyReady({getSettings: () => ({device: 'x'}), getWidgetInstanceId: () => 'card-1', ready() {}, setHeight() {}, on: (event: string, fn: () => void) => { told[event] = fn; },
        api: async (method: string, url: string) => {
            if (method === 'POST') { posts.push(url); return answer(); }
            if (method !== 'GET') return undefined;
            asked++;
            return {...before, view: {open: true}};
        }});
    const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
    const root = w.document, button = () => root.querySelector('.ask');
    await wait(40);
    const legend = () => [...root.querySelectorAll('.legend .key')].map((k: any) => k.textContent);
    const same = ['Heating', 'Manual', 'Usual', 'Busy'];
    assert.deepEqual(legend(), same, 'all four, though nobody has asked for a run and no busy day is known');
    const first = button();
    first.click();
    first.click();
    await wait(100);
    const doing = () => root.querySelector('.cap .context')?.textContent;
    assert.deepEqual([button(), doing()], [null, 'Replanning'], 'it waits in view, also for a quick answer');
    await wait(600);
    assert.equal(posts.length, 1, 'two quick taps are one');
    assert.equal(root.querySelector('details').open, true, 'the card stays as it was');
    assert.match(root.querySelector('.banner').textContent, /Try again/);
    button().click();
    await wait(600);
    assert.ok(button(), 'also when it fails the same way twice');
    answer = () => after;
    button().click();
    await wait(4000);
    assert.equal(doing(), 'Replanning');
    told.cards();
    await wait(1700);
    assert.equal(doing(), 'Starting');
    assert.deepEqual(legend(), same);
    assert.match(posts[2], /^\/more\?device=x&instance=card-1$/);
    assert.equal(button(), null);
    assert.doesNotMatch(root.querySelector('.scrub').innerHTML, /NaN|undefined|Infinity/);
    await wait(1400);
    assert.equal(asked, 1, 'nothing else is drawn meanwhile');
    assert.equal(root.querySelectorAll('.metric')[1].textContent, '11:30');
    assert.equal(root.querySelector('details').style.height, '');
    assert.match(root.querySelector('.scrub').textContent, /10:00/);
    await wait(1700);
    assert.equal(asked, 2, 'then what was told is asked for');
    w.close();
});

test('hot water running shows on the open cards: the litres count down, and only those cards ask', async (t) => {
    const pump = (litres: number, fill: number) => ({kind: 'pump', title: 'Heat pump', now: {at: .5, text: '12:00'}, ticks: [], marks: [], rows: [],
        hero: {value: '22.5 °C', label: 'Indoor'}, lanes: [{kind: 'hotwater', name: 'Hot water', label: litres + ' L', fill, bars: []}]});
    const tank = (litres: number) => ({kind: 'tank', title: 'Hot water', metrics: [{value: litres + ' L', label: 'Available'}], sections: [{rows: [['Used today', '90 L']]}],
        graph: {series: Array.from({length: 97}, (_, k) => k < 40 ? null : litres), recorded: Array(97).fill(litres), now: 40, times: Array.from({length: 24}, (_, h) => h + ':00'),
            used: Array(24).fill(1), expected: Array(24).fill(1), heats: [], labels: {available: 'Available', use: 'Use'}}});
    const cost = {kind: 'cost', title: 'Costs', language: 'en', periods: [{id: 'a', label: '7 days', empty: 'No costs'}]};
    for (const [widget, settings, before, after, figure] of [['overview', {look: 'dial'}, pump(200, .8), pump(100, .4), '.fact b'], ['overview', {}, pump(200, .8), pump(100, .4), '.lane.on-hotwater span'],
        ['hotwater_tank', {}, tank(200), tank(100), '.metric'], ['savings', {}, cost, cost, undefined]] as const) {
        const dom = new JSDOM(readFileSync(`widgets/${widget}/public/index.html`, 'utf8'), {runScripts: 'dangerously', pretendToBeVisual: true,
            beforeParse: (w: any) => { w.ResizeObserver = class { observe() {} }; w.matchMedia = () => ({matches: false}); }});
        const w = dom.window as any, told: Record<string, (what: any) => void> = {};
        t.after(() => w.close());
        let asked = 0;
        w.onHomeyReady({getSettings: () => settings, getWidgetInstanceId: () => 'card-1', ready() {}, setHeight() {}, on: (event: string, fn: (what: any) => void) => { told[event] = fn; },
            api: async (method: string) => method === 'GET' ? {...JSON.parse(JSON.stringify(asked++ ? after : before)), view: {open: true}} : undefined});
        const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
        await wait(60);
        told.cards('litres');
        await wait(440);
        if (!figure) {
            assert.equal(asked, 1, 'costs do not change with the litres');
            told.cards(null);
            await wait(20);
            assert.equal(asked, 2);
        } else {
            const shown = () => parseInt(w.document.querySelector(figure).textContent, 10);
            assert.ok(shown() > 100 && shown() < 200, widget + ' on its way: ' + shown());
            const graph = w.document.querySelector('.scrub');
            if (graph) {
                graph.dispatchEvent(new w.KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true}));
                assert.equal(shown(), 100, 'picking an hour ends the move');
                const picked = graph.innerHTML;
                await wait(100);
                assert.equal(w.document.querySelector('.scrub').innerHTML, picked, 'and the hour stays picked');
            }
            await wait(900);
            assert.equal(shown(), 100);
            const level = w.document.querySelector('.fact .tank i');
            if (level) assert.equal(level.style.height, '40%');
            assert.doesNotMatch(w.document.body.querySelector('main').innerHTML, /NaN|undefined|Infinity/);
        }
    }
});

test('an open card moves to its new figures at a refresh, and ends on exactly them', async (t) => {
    const times = [...Array.from({length: 24}, (_, i) => String(i).padStart(2, '0') + ':00'), '00:00'];
    const day = (used: string, price: number) => ({label: 'Today', past: false, times, cursor: 10.5, prices: Array(24).fill(price), heating: Array(24).fill(price / 4), hotwater: Array(24).fill(0),
        indoor: Array(96).fill(20 + price), shift: Array(96).fill(price), target: Array(96).fill(22), doing: Array(24).fill('Heats'), doingNow: 'Heats', used, water: [], hasData: true});
    const labels = {now: 'Now', heat: 'Heat', priceShort: 'Price', water: 'Hot water', heating: 'Heating', indoor: 'Indoor', use: 'Electricity', more: 'More', less: 'Less', shift: 'Autopilot shift',
        target: 'Target __c__ °C', targetNow: 'Current target __c__ °C', forecast: 'Indoor forecast', unavailable: 'No readings', recordedLabel: 'Recorded'};
    const plan = (used: string, price: number) => ({kind: 'plan', title: 'Plan', lead: 'Lead', days: [day(used, price)], labels, currency: 'kr', language: 'en', hasHeat: true});
    const cost = (amount: number) => ({kind: 'cost', title: 'Costs', language: 'en', periods: [{id: 'a', label: '7 days', lead: amount + ' kr', total: amount, sub: 'No comparison yet',
        rows: [{name: 'Heating', role: 'heating', amount, value: amount + ' kr'}]}]});
    const pump = (c: string, kw: string, doing: string, until: string, to: number) => ({kind: 'pump', title: 'Heat pump', power: kw, now: {at: .5, text: '12:00'}, ticks: [], marks: [], rows: [],
        hero: {value: c, label: 'Indoor'}, lanes: [{kind: 'heating', name: 'Heating', label: doing, sub: until, bars: [{from: 0, to, level: 2}]}]});
    for (const [widget, before, after, figure, ends] of [
        ['day_plan', plan('1 kWh', 1), plan('3 kWh', 3), undefined, undefined],
        ['savings', cost(100), cost(200), '.lead', '200 kr'],
        ['overview', pump('20.5 °C', '1.0 kW', 'Boosting', 'Until 13:30', .2), pump('22.5 °C', '3.0 kW', 'Coasting', 'Until 15:00', .4), '.degrees', '22.5°'],
    ] as const) {
        const open = async (data: any[]) => {
            const dom = new JSDOM(readFileSync(`widgets/${widget}/public/index.html`, 'utf8'), {runScripts: 'dangerously', pretendToBeVisual: true,
                beforeParse: (w: any) => { w.ResizeObserver = class { observe() {} }; w.matchMedia = () => ({matches: false}); }});
            const w = dom.window as any, told: Record<string, () => void> = {};
            t.after(() => w.close());
            let asked = 0;
            w.onHomeyReady({getSettings: () => ({look: 'dial'}), getWidgetInstanceId: () => 'card-1', ready() {}, setHeight() {}, on: (event: string, fn: () => void) => { told[event] = fn; },
                api: async (method: string) => method === 'GET' ? {...JSON.parse(JSON.stringify(data[Math.min(asked++, data.length - 1)])), view: {open: true}} : undefined});
            await new Promise(r => setTimeout(r, 60));
            return {w, told, html: () => w.document.querySelector('main').innerHTML.replaceAll(' style=""', '').replace(/margin-left: 0%; ?/g, '').replace(/(width: [\d.]+%); "/g, '$1;"')};
        };
        const page = await open([before, after]), first = page.html();
        page.told.cards();
        await new Promise(r => setTimeout(r, 200));
        const middle = page.html();
        if (figure) assert.notEqual(page.w.document.querySelector(figure).textContent, ends, widget + ' is on its way');
        await new Promise(r => setTimeout(r, 1100));
        const straight = await open([after]);
        assert.notEqual(middle, first);
        assert.notEqual(middle, straight.html(), widget + ' moves');
        assert.doesNotMatch(middle, /NaN|undefined|Infinity/);
        assert.equal(page.html(), straight.html(), widget + ' ends as if opened now');
    }
});
