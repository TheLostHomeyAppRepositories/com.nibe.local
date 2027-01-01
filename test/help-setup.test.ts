// help/your-setup.html: an owner picks their heat pump and accessories and sees their devices.
// Its data is generated from the register table, so these tests are what keeps the page true:
// the committed data must be the data the app would generate today, and the hand-kept accessory
// and model lists in dev/help-setup.ts must still point at things that exist.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {sProfile} from '../drivers/nibe_s/profile';
import {Dir} from '../lib/registers';
import {roleRegisters} from '../lib/roles';
import {
    accessories, AUTOPILOT_ONLY, buildSetupData, models, partOf, parts, PartId, renderSetupData, SETUP_DATA_PATH
} from '../dev/help-setup';
const {JSDOM} = require('jsdom');

const app = JSON.parse(readFileSync('app.json', 'utf8'));
const data = buildSetupData(app);
const registerKey = (register: {direction: Dir; address: number}) => `${register.direction === Dir.In ? 'i' : 'h'}${register.address}`;

test('help setup data: the committed file is what the app generates today', () => {
    assert.equal(readFileSync(SETUP_DATA_PATH, 'utf8'), renderSetupData(data),
        `${SETUP_DATA_PATH} is stale. Run: npx tsx dev/build-help-setup.ts, then check dev/help-setup.ts places every new register.`);
});

test('help setup data: every placed register exists, and every part has rows', () => {
    const known = new Set([...sProfile.registers.map(registerKey), ...data.rows.map((row) => row.capability)]);
    for (const placed of Object.keys(partOf)) assert.ok(known.has(placed), `partOf lists ${placed}, which is no register or capability`);
    for (const part of Object.keys(parts) as PartId[]) {
        assert.ok(data.rows.some((row) => row.part === part), `no row belongs to the part "${part}"`);
        assert.ok(accessories.some((accessory) => accessory.parts.includes(part)) || models.some((model) => model.builtIn.includes(part)),
            `nothing an owner can pick shows the part "${part}"`);
    }
});

test('help setup data: accessories and models point at real parts, accessories and capabilities', () => {
    const ids = accessories.map((accessory) => accessory.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const accessory of accessories) {
        assert.ok(accessory.parts.length > 0 || accessory.roomSensor, `${accessory.id} shows nothing`);
        for (const part of accessory.parts) assert.ok(part in parts, `${accessory.id}: unknown part ${part}`);
    }
    for (const model of models) {
        for (const part of model.builtIn) assert.ok(part in parts, `${model.id}: unknown part ${part}`);
        for (const id of model.notWith ?? []) assert.ok(ids.includes(id), `${model.id}: unknown accessory ${id}`);
        for (const {capability} of model.without ?? [])
            assert.ok(data.rows.some((row) => row.capability === capability), `${model.id}: ${capability} is not a row`);
    }
});

// An opt-in register is off until Repair finds it, which is how the table marks what only some
// installations have. One that nobody placed would be listed as a standard part of the heat pump.
test('help setup data: every opt-in register on Main, Heating and Hot water belongs to an accessory', () => {
    for (const role of ['main', 'heating', 'hotwater'] as const) {
        for (const register of roleRegisters(sProfile, role)) {
            // An advanced one is marked as added in Repair, whichever part it comes from.
            if (register.optIn && !register.advanced && !register.retired) assert.ok(partOf[registerKey(register)], `${register.name} is opt-in but has no part in partOf`);
        }
    }
});

test('help setup data: what only Autopilot adds is left to the Autopilot pages', () => {
    assert.ok(AUTOPILOT_ONLY.size > 0);
    for (const row of data.rows)
        assert.ok(!AUTOPILOT_ONLY.has(row.capability), `${row.device}/${row.title} is on a device only while Autopilot runs`);
});

test('help site: every page has the same navigation, and it reaches Your setup', () => {
    const pages = readdirSync('help').filter((file) => file.endsWith('.html'));
    assert.ok(pages.includes('your-setup.html') && pages.length > 1);
    const links = (file: string) => {
        const nav = /<div class="links">(.*?)<\/div>/.exec(readFileSync(`help/${file}`, 'utf8'));
        assert.ok(nav, `${file} has no navigation`);
        return nav[1].replace(/ class="on"/g, '');
    };
    const expected = links('your-setup.html');
    assert.match(expected, /href="your-setup\.html"/);
    for (const page of pages) assert.equal(links(page), expected, `${page} has a different navigation`);
});

test('help setup data: rows are unique per device and carry a readable title', () => {
    const seen = new Set<string>();
    for (const row of data.rows) {
        const key = `${row.device}/${row.title}`;
        assert.ok(!seen.has(key), `${key} is listed twice`);
        seen.add(key);
        assert.doesNotMatch(row.title, /_NIBE|\.[ih]\d/, `${row.capability} shows its capability id as a title`);
    }
});

function page() {
    const dom = new JSDOM(readFileSync('help/your-setup.html', 'utf8'), {runScripts: 'outside-only'});
    const win = dom.window;
    win.eval(readFileSync(SETUP_DATA_PATH, 'utf8'));
    win.eval(readFileSync('help/assets/setup.js', 'utf8'));
    const doc = win.document;
    const click = (selector: string) => doc.querySelector(selector).dispatchEvent(new win.MouseEvent('click', {bubbles: true}));
    const tiles = () => [...doc.querySelectorAll('#devices .dev')].map((tile: any) => ({
        name: tile.querySelector('h3').firstChild.textContent as string,
        text: tile.textContent as string,
        groups: [...tile.querySelectorAll('.from')].map((from: any) => from.textContent as string)}));
    return {doc, click, tiles, summary: () => doc.getElementById('summary').textContent as string};
}

test('help setup page: a heat pump alone gives Main, Heating and Hot water', () => {
    const {doc, tiles, summary} = page();
    assert.deepEqual(tiles().map((tile) => tile.name), ['Main', 'Heating', 'Hot water']);
    assert.match(summary(), /3 devices: Main, Heating, Hot water/);
    assert.equal(doc.getElementById('version').textContent, app.version);
    assert.equal(doc.getElementById('pick-accessories').textContent, 'Optional accessories');
    assert.equal(doc.querySelectorAll('#accessories button').length, accessories.length);
    assert.equal(doc.querySelectorAll('#models button[aria-pressed="true"]').length, 1);
});

test('help setup page: an accessory adds its rows to the device it belongs to, and can be taken away again', () => {
    const {click, tiles} = page();
    click('[data-accessory="ers"]');
    const main = tiles()[0];
    assert.deepEqual(main.groups, ['From the brine circuit, built in', 'From ventilation', 'From your ERS']);
    assert.match(main.text, /Heat recovery/);
    click('[data-accessory="pool"]');
    click('[data-accessory="hts"]');
    assert.deepEqual(tiles().map((tile) => tile.name), ['Main', 'Heating', 'Hot water', 'Pool', 'Room sensor']);
    assert.match(tiles()[4].text, /Temperature.*Humidity/s);
    click('[data-accessory="ers"]');
    assert.doesNotMatch(tiles()[0].text, /Heat recovery|Extract air/);
});

test('help setup page: a model shows what it has built in and leaves out what it lacks', () => {
    const {doc, click, tiles} = page();
    click('[data-accessory="ers"]');
    click('[data-model="s735"]');
    const ers = doc.querySelector('[data-accessory="ers"]');
    assert.equal(ers.disabled, true);
    assert.equal(ers.getAttribute('aria-pressed'), 'false');
    const [main, , hotWater] = tiles();
    assert.deepEqual(main.groups, ['From ventilation, built in']);
    assert.doesNotMatch(main.text, /Brine|Heat recovery/);
    assert.doesNotMatch(hotWater.text, /Allow hot water/);
    assert.match(hotWater.text, /doesn't offer the hot water on\/off/);
    click('[data-model="s1155"]');
    assert.match(tiles()[2].text, /Allow hot water/);
});

test('no help page has a broken chart, link or anchor', () => {
    const files = readdirSync('help').filter((f) => f.endsWith('.html'));
    const pages = new Map(files.map((f) => [f, readFileSync(`help/${f}`, 'utf8')]));
    for (const [file, html] of pages) {
        assert.doesNotMatch(html, /undefined|NaN/, file);
        for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
            if (/^(https?:|mailto:|assets\/)/.test(href)) continue;
            const [page, anchor] = href.split('#'), target = pages.get(page || file);
            assert.ok(target, `${file}: ${href}`);
            if (anchor) assert.ok(target!.includes(`id="${anchor}"`), `${file}: ${href}`);
        }
    }
});
