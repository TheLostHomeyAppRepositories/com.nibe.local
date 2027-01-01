import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import Module from 'node:module';
import {readFileSync} from 'node:fs';

// Only the Homey host is mocked; app.ts itself runs.
const loader = Module as any;
const originalLoad = loader._load;
let App: any;
try {
    loader._load = function (id: string, ...args: any[]) {
        return id === 'homey' ? {App: class {}} : originalLoad.call(this, id, ...args);
    };
    App = require('../app');
} finally {
    loader._load = originalLoad;
}

test('starting and stopping the app twice leaves no rejection listener behind', async () => {
    const before = process.listeners('unhandledRejection'), monitors = process.listenerCount('uncaughtExceptionMonitor');
    for (let run = 0; run < 2; run++) {
        const app = new App();
        const errors: any[][] = [];
        app.log = () => {};
        app.error = (...args: any[]) => errors.push(args);
        app.homey = {setInterval: () => undefined, setTimeout: () => undefined, manifest: {id: 'app', widgets: {}},
            settings: Object.assign(new EventEmitter(), {get: () => undefined, set: () => {}})};
        await app.onInit();
        const added = process.listeners('unhandledRejection').filter(fn => !before.includes(fn));
        assert.equal(added.length, 1, 'one listener while the app runs');
        (added[0] as any)(new Error('lost'), Promise.resolve());
        assert.match(String(errors.at(-1)), /Unhandled promise rejection:.*lost/s);
        await app.onUninit();
        assert.deepEqual(process.listeners('unhandledRejection'), before);
        assert.equal(process.listenerCount('uncaughtExceptionMonitor'), monitors);
    }
});

// Homey app store guideline 1.9.1.
test('no Flow card title contains parentheses, in any language', () => {
    const {flow} = JSON.parse(readFileSync('app.json', 'utf8'));
    for (const card of [...flow.triggers, ...flow.conditions, ...flow.actions])
        for (const field of ['title', 'titleFormatted'])
            for (const [language, text] of Object.entries(card[field] ?? {}))
                assert.doesNotMatch(String(text), /[()]/, `${card.id} ${field}.${language}`);
});

test('More hot water from the card turns it on for its own device, and says when it did not', async () => {
    const app = new App();
    const asked: string[] = [];
    const device = (id: string, fails: boolean) => ({
        role: 'hotwater', getData: () => ({id}), getSettings: () => ({address: id}), smartMode: () => 'autopilot',
        boostHotwater: async (on: boolean) => { if (fails) throw new Error('refused'); asked.push(`${id} ${on}`); },
        hotwaterAutopilot: {pressed: () => asked.push(`${id} shown`)}, hotwaterTankWidget: () => ({kind: 'tank', title: id}),
    });
    app.error = () => {};
    app.homey = {__: (key: string) => key, settings: {get: () => undefined, set: () => {}}, manifest: {widgets: {hotwater_tank: {}}},
        drivers: {getDrivers: () => ({a: {getDevices: () => [device('one', false), device('two', false), device('three', true)]}})}};
    assert.equal((await app.widgetMore({device: 'two'})).warning, undefined);
    assert.deepEqual(asked, ['two true', 'two shown']);
    const refused = await app.widgetMore({device: 'three'});
    assert.deepEqual([refused.title, refused.warning], ['three', 'autopilot.tank.failed']);
    assert.equal((await app.widgetMore({device: 'gone'})).warning, 'autopilot.tank.failed');
    assert.equal(asked.length, 2, 'never another device');
});

test('cards are told once of what changed together, and of everything when it was more than the litres', () => {
    const app = new App(), sent: any[] = [];
    let run = () => {};
    app.homey = {setTimeout: (fn: () => void) => { run = fn; return 1; }, api: {realtime: async (event: string, what: any) => { sent.push([event, what]); }}};
    const tell = async (...what: any[]) => { for (const w of what) app.cardsChanged(w); run(); await Promise.resolve(); };
    return tell('litres', 'litres').then(() => tell('litres', undefined)).then(() => tell(undefined, 'litres')).then(() => tell('litres')).then(() =>
        assert.deepEqual(sent, [['cards', 'litres'], ['cards', null], ['cards', null], ['cards', 'litres']]));
});
