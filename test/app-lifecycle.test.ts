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
    const before = process.listeners('unhandledRejection');
    for (let run = 0; run < 2; run++) {
        const app = new App();
        const errors: any[][] = [];
        app.log = () => {};
        app.error = (...args: any[]) => errors.push(args);
        app.homey = {settings: Object.assign(new EventEmitter(), {get: () => undefined, set: () => {}})};
        await app.onInit();
        const added = process.listeners('unhandledRejection').filter(fn => !before.includes(fn));
        assert.equal(added.length, 1, 'one listener while the app runs');
        (added[0] as any)(new Error('lost'), Promise.resolve());
        assert.match(String(errors.at(-1)), /Unhandled promise rejection:.*lost/s);
        await app.onUninit();
        assert.deepEqual(process.listeners('unhandledRejection'), before);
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
