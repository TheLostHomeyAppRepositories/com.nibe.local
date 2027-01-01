import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Announcement, CURRENT_ANNOUNCEMENT, ANNOUNCEMENT_SETTING, announceRelease, deliverAnnouncement, pairedDevices} from '../lib/release-announcements';

const announcement: Announcement = {id: 'feature-release', snippets: [
    {driverIds: ['nibe_s'], roles: ['hotwater'], text: {en: 'Hot water setup', sv: 'Varmvatten'}},
    {driverIds: ['nibe_s'], roles: ['heating'], text: {en: 'Heating setup', sv: 'Värme'}}
]};
const devices = [{driverId: 'nibe_s', role: 'hotwater'}, {driverId: 'nibe_s', role: 'heating'}];
function harness() {
    const values = new Map<string, unknown>();
    const messages: string[] = [];
    return {values, messages, settings: {
        get: (key: string) => values.get(key),
        set: (key: string, value: string[]) => { values.set(key, value); }
    }, notifications: {createNotification: async ({excerpt}: {excerpt: string}) => { messages.push(excerpt); }}};
}

test('combines relevant snippets once, localizes, and does not repeat after restart', async () => {
    const h = harness();
    await deliverAnnouncement(h, announcement, [...devices, ...devices], 'sv');
    await deliverAnnouncement(h, announcement, devices, 'sv');
    assert.deepEqual(h.messages, ['Varmvatten\n\nVärme']);
});

test('filters driver and role together and falls back to English', async () => {
    const h = harness();
    await deliverAnnouncement(h, announcement, [devices[0], {driverId: 'nibe_f', role: 'heating'}], 'de');
    assert.deepEqual(h.messages, ['Hot water setup']);
});

test('fresh install and irrelevant devices consume news without later replay', async () => {
    for (const paired of [[], [{driverId: 'nibe_f', role: 'hotwater'}]]) {
        const h = harness();
        await deliverAnnouncement(h, announcement, paired, 'en');
        await deliverAnnouncement(h, announcement, devices, 'en');
        assert.deepEqual(h.messages, []);
        assert.deepEqual(h.values.get(ANNOUNCEMENT_SETTING), ['feature-release']);
    }
});

test('failed delivery remains eligible for next startup', async () => {
    const h = harness();
    const failing = {...h, notifications: {createNotification: async () => { throw new Error('offline'); }}};
    await assert.rejects(deliverAnnouncement(failing, announcement, devices, 'en'), /offline/);
    assert.equal(h.values.has(ANNOUNCEMENT_SETTING), false);
    await deliverAnnouncement(h, announcement, devices, 'en');
    assert.equal(h.messages.length, 1);
});

test('only current news is sent; retained IDs prevent replay after downgrade', async () => {
    const h = harness();
    await deliverAnnouncement(h, announcement, devices, 'en');
    const latest = {...announcement, id: 'latest'};
    await deliverAnnouncement(h, latest, devices, 'en');
    await deliverAnnouncement(h, announcement, devices, 'en');
    assert.equal(h.messages.length, 2);
});

test('a snippet added in a patch reaches owners who already got the announcement, once', async () => {
    const patched: Announcement = {...announcement, snippets: [...announcement.snippets,
        {id: 'patch-news', driverIds: ['nibe_s'], roles: ['heating'], text: {en: 'Patch news'}}]};
    // Already on the feature release: only the new snippet arrives.
    const updated = harness();
    await deliverAnnouncement(updated, announcement, devices, 'en');
    await deliverAnnouncement(updated, patched, devices, 'en');
    await deliverAnnouncement(updated, patched, devices, 'en');
    assert.deepEqual(updated.messages, ['Hot water setup\n\nHeating setup', 'Patch news']);
    assert.deepEqual(updated.values.get(ANNOUNCEMENT_SETTING), ['feature-release', 'patch-news']);
    // Skipped the feature release: everything in one message.
    const skipped = harness();
    await deliverAnnouncement(skipped, patched, devices, 'en');
    await deliverAnnouncement(skipped, patched, devices, 'en');
    assert.deepEqual(skipped.messages, ['Hot water setup\n\nHeating setup\n\nPatch news']);
    // No matching device, or a fresh install: consumed silently, never replayed.
    const fresh = harness();
    await deliverAnnouncement(fresh, patched, [], 'en');
    await deliverAnnouncement(fresh, patched, devices, 'en');
    assert.deepEqual(fresh.messages, []);
    assert.deepEqual(fresh.values.get(ANNOUNCEMENT_SETTING), ['feature-release', 'patch-news']);
});

test('disabled announcements leave state untouched', async () => {
    const h = harness();
    await deliverAnnouncement(h, null, devices, 'en');
    assert.equal(h.values.size, 0);
    assert.equal(h.messages.length, 0);
});


/** The SDK at app start: each driver exists only after the app is ready, and has its devices once it is. */
function startingHomey(drivers: Record<string, {role?: string}[]>, startAfter: Record<string, number> = {}) {
    const running: Record<string, any> = {};
    let waited = 0;
    const start = () => {
        for (const [id, list] of Object.entries(drivers)) {
            if (running[id] || waited < (startAfter[id] ?? 0)) continue;
            let ready = false;
            running[id] = {ready: async () => { ready = true; }, getDevices: () => (ready ? list.map((data) => ({getData: () => data})) : [])};
        }
    };
    return {manifest: {id: 'com.nibe.local', drivers: Object.keys(drivers).map((id) => ({id}))}, i18n: {getLanguage: () => 'en'},
        ready: async () => { start(); }, drivers: {getDrivers: () => running},
        setTimeout: (done: () => void) => { waited++; start(); done(); }};
}

test('startup announces to the app\'s own devices, without asking Homey for its device list', async () => {
    const h = harness();
    const homey = {...h, ...startingHomey({nibe_f: [], nibe_s: [{role: 'hotwater'}]}, {nibe_s: 3})};
    await announceRelease(homey as unknown as Parameters<typeof announceRelease>[0], announcement);
    assert.deepEqual(h.messages, ['Hot water setup']);
});

test('a device without a role counts as main', async () => {
    assert.deepEqual(await pairedDevices(startingHomey({nibe_s: [{}, {role: 'heating'}]})),
        [{driverId: 'nibe_s', role: 'main'}, {driverId: 'nibe_s', role: 'heating'}]);
});

test('a driver that never starts leaves the announcement for the next start', async () => {
    const h = harness();
    const homey = {...h, ...startingHomey({nibe_f: [], nibe_s: [{role: 'hotwater'}]}, {nibe_s: Infinity})};
    await assert.rejects(announceRelease(homey as unknown as Parameters<typeof announceRelease>[0], announcement), /nibe_s did not start/);
    assert.equal(h.values.size, 0);
});

test('failed inventory does not silently consume an announcement', async () => {
    const h = harness();
    await assert.rejects(announceRelease(h as unknown as Parameters<typeof announceRelease>[0], announcement,
        async () => { throw new Error('inventory unavailable'); }), /inventory unavailable/);
    assert.equal(h.values.size, 0);
});

test('disabled startup never touches Homey services', async () => {
    await announceRelease({} as Parameters<typeof announceRelease>[0], null);
});


test('configured announcement has an id, a valid audience and all supported translations', () => {
    // null intentionally disables announcements; delivery of that case is covered above.
    if (!CURRENT_ANNOUNCEMENT) return;
    assert.ok(CURRENT_ANNOUNCEMENT.id.trim());
    assert.ok(CURRENT_ANNOUNCEMENT.snippets.length > 0);
    const ids = CURRENT_ANNOUNCEMENT.snippets.flatMap((snippet) => (snippet.id === undefined ? [] : [snippet.id]));
    assert.ok(ids.every((id) => id.trim() && id !== CURRENT_ANNOUNCEMENT!.id), 'a snippet id is its own');
    assert.equal(new Set(ids).size, ids.length, 'snippet ids are unique');
    for (const snippet of CURRENT_ANNOUNCEMENT!.snippets) {
        if (snippet.driverIds) {
            assert.ok(snippet.driverIds.length > 0);
            assert.ok(snippet.driverIds.every((id) => ['nibe_s', 'nibe_f'].includes(id)));
        }
        if (snippet.roles) {
            assert.ok(snippet.roles.length > 0);
            assert.ok(snippet.roles.every((role) => ['main', 'heating', 'hotwater', 'pool', 'cooling', 'solar'].includes(role)));
        }
        for (const language of ['en', 'sv', 'de', 'nl', 'no', 'da']) {
            assert.ok(snippet.text[language]?.trim());
        }
    }
});
