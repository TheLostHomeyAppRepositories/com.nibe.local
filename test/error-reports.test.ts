import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import '@sentry/core'; // loaded before the file system is stood in for
import {CRASH_FILE, MAX_PER_RUN, clean, cleanText, keepCrash, refreshErrorReports, reportRejection, startErrorReports} from '../lib/error-reports';

// Silent before the hook goes on top of it: the hook is set once per process.
console.error = () => {};

test('a report says what went wrong and nothing from the home', () => {
    assert.equal(cleanText("Cannot read properties of undefined (reading 'indoor')", 'TypeError'), "Cannot read properties of undefined (reading 'indoor')");
    assert.equal(cleanText('connect ECONNREFUSED 192.168.1.20:502', 'Error'), 'connect ECONNREFUSED …:#');
    assert.equal(cleanText('No device "Anna\'s room" at 21.5 °C', 'Error'), 'No device "…" at # °C');
    assert.equal(cleanText('bad host http://10.0.0.2/x from a@b.se 00:1a:2b:3c:4d:5e', 'TypeError'), 'bad host … from … …');
    assert.equal(cleanText('The value of "value" is out of range. It must be >= 0. Received 70_215', 'RangeError'), 'The value of "value" is out of range. It must be >= 0. Received …');
    const out = clean({event_id: 'e', server_name: 'homey-of-anna', contexts: {os: {}}, breadcrumbs: [1], request: {url: 'x'}, extra: {a: 1},
        exception: {values: [{type: 'Error', value: 'at 7 kW', stacktrace: {frames: [{filename: '/app/lib/device.js', lineno: 3, vars: {indoor: 21}}]}}]}},
    {id: 'random', release: 'app@1', dev: false, tags: {kind: 'crash'}});
    assert.deepEqual(Object.keys(out).sort(), ['environment', 'event_id', 'exception', 'level', 'platform', 'release', 'sdk', 'tags', 'timestamp', 'user']);
    assert.equal(out.exception.values[0].value, 'at # kW');
    assert.equal(out.user.ip_address, '0.0.0.0');
    assert.doesNotMatch(JSON.stringify(out), /anna|vars|indoor/);
});

test('a fault Homey logs as text is sent with its own stack, and a failure while sending sends nothing', async (t) => {
    const posts: any[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: any, init: any) => {
        posts.push(JSON.parse(String(init.body).split('\n')[2]));
        return {status: 200, headers: new Headers()} as any;
    });
    let broken = false;
    const homey = {manifest: {id: 'a', version: '1'}, settings: {set() {},
        get: (key: string) => { if (broken && key === 'analytics_device_id') throw new Error('settings closed'); return key === 'analytics_consent' ? true : 'id'; }}};
    startErrorReports(homey, () => {});
    console.error("[err] [Heating] Planning failed: TypeError: Cannot read properties of undefined (reading 'slots')\n    at plan (/app/lib/autopilot/live.js:12:5)\n    at step (/app/lib/device.js:3:1)");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual([posts[0].tags.kind, posts[0].exception.values[0].type, posts[0].exception.values[0].stacktrace.frames.map((f: any) => f.lineno)], ['caught', 'TypeError', [3, 12]]);
    broken = true;
    reportRejection(new Error('while stopping'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(posts.length, 1);
    homey.settings.get = () => undefined as any;
    refreshErrorReports();
});

test('errors go to Sentry only with consent, once each, and a crash at the next start', async (t) => {
    const posts: any[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: any, init: any) => {
        posts.push(JSON.parse(String(init.body).split('\n')[2]));
        return {status: 200, headers: new Headers()} as any;
    });
    const files = new Map<string, string>();
    t.mock.method(fs, 'existsSync', (f: any) => files.has(f));
    t.mock.method(fs, 'readFileSync', (f: any) => files.get(f));
    t.mock.method(fs, 'writeFileSync', (f: any, text: any) => { files.set(f, text); });
    t.mock.method(fs, 'unlinkSync', (f: any) => { files.delete(f); });
    const settings = new Map<string, any>();
    const homey = {settings, manifest: {id: 'com.nibe.local', version: '1.9.0'}};
    const settled = () => new Promise((resolve) => setTimeout(resolve, 30));

    startErrorReports(homey, () => {});
    console.error('Poll failed:', new TypeError('no consent'));
    keepCrash(new Error('no consent'));
    await settled();
    assert.equal(posts.length, 0);
    assert.equal(files.size, 0);
    assert.equal(settings.has('analytics_device_id'), false);

    settings.set('analytics_consent', true);
    refreshErrorReports();
    const fault = new TypeError('broken');
    console.error('Poll failed:', fault);
    console.error('Poll failed:', fault);
    console.error(`[err] Poll failed: ${fault.stack}`);
    console.error('Network:', new Error('connect ETIMEDOUT'), new TypeError('fetch failed'));
    reportRejection(new Error('unheard'));
    await settled();
    assert.deepEqual(posts.map((p) => [p.tags.kind, p.exception.values[0].type, p.exception.values[0].value]),
        [['caught', 'TypeError', 'broken'], ['rejection', 'Error', 'unheard']]);
    assert.equal(posts[0].release, 'com.nibe.local@1.9.0');
    assert.equal(posts[0].user.id, settings.get('analytics_device_id'));
    assert.ok(posts[0].exception.values[0].stacktrace.frames.length > 0);

    keepCrash(new Error('fatal at 10.0.0.9'));
    assert.doesNotMatch(files.get(CRASH_FILE)!, /10\.0\.0\.9/);
    settings.set('analytics_consent', false);
    refreshErrorReports();
    assert.equal(files.size, 0);
    console.error(new TypeError('after withdrawal'));
    await settled();
    assert.equal(posts.length, 2);

    // The next start, on a newer version: the crash belongs to the one that crashed.
    files.set(CRASH_FILE, JSON.stringify({name: 'Error', message: 'fatal', stack: ['    at f (/app/lib/device.js:3:1)'], from: 'com.nibe.local@1.8.0'}));
    settings.set('analytics_consent', true);
    refreshErrorReports();
    await settled();
    assert.equal(files.size, 0);
    assert.equal(posts[2].release, 'com.nibe.local@1.8.0');
    assert.equal(posts[2].tags.kind, 'crash');
    assert.equal(posts[2].exception.values[0].stacktrace.frames[0].filename, '/app/lib/device.js');

    // A crash file cut off half way is dropped, and reports go on.
    settings.set('analytics_consent', false);
    refreshErrorReports();
    files.set(CRASH_FILE, '{"name":"Err');
    settings.set('analytics_consent', true);
    refreshErrorReports();
    assert.equal(files.size, 0);

    for (let i = 0; i < MAX_PER_RUN * 2; i++) console.error(new RangeError('many ' + i));
    await settled();
    assert.equal(posts.length, MAX_PER_RUN - 2, 'the two of the test before count too');
    settings.set('analytics_consent', false);
    refreshErrorReports();
});
