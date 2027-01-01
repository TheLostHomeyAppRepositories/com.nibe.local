import {test} from 'node:test';
import assert from 'node:assert';
import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {
    DEFAULT_INLET_C, MAX_TANK_LITRES, MIN_TANK_LITRES, MIX_C,
    BORDER_SHARE, TOP_COOLING_K_PER_H, TopPlateau, cleanTankChoice, dayNumber, learnedInletC, usableLitres
} from '../lib/hotwater';
import {sProfile} from '../drivers/nibe_s/profile';
import {resolveSetup} from '../lib/pump-setup';
import {
    HOTWATER_INLET_CAPABILITY, HOTWATER_VOLUME_CAPABILITY, allRoles, capabilitySyncPlan, extraCapabilities, extraCapabilityOptions,
    possibleExtraCapabilities
} from '../lib/roles';

const near = (actual: number, expected: number, tolerance: number, what: string) =>
    assert.ok(Math.abs(actual - expected) <= tolerance,
        `${what}: expected ${expected} ± ${tolerance}, got ${actual}`);

// ---------------------------------------------------------------------------------------
// V40, against NIBE's own published figures
// ---------------------------------------------------------------------------------------

// NIBE's VPB/VPBS brochure prints an "equivalent amount of hot water (40 °C)" for each tank, and
// for the small cylinders those numbers pin BOTH this formula and the 10 °C inlet NIBE assumes:
// 230/172 is exactly (50−10)/(40−10). A uniform tank has both sensors at the same temperature.
test('V40 matches NIBE\'s published figures for small cylinders', () => {
    const published: [number, number][] = [
        [172, 230],  // VPB 200 copper
        [176, 235],  // VPB 200 stainless
        [178, 238],  // VPB 200 enamel
        [272, 362],  // VPB 300 copper
        [282, 376],  // VPB 300 stainless
    ];
    for (const [litres, expected] of published)
        near(usableLitres(litres, 50, 50, 10)!, expected, 1.5, `${litres} L tank at 50 °C`);
});

// NIBE publishes 376 L and 455 L as the V40 of the SAME VPB S300 in two of its own documents — the
// second measured at double the draw rate with the coil recharging throughout. Large cylinders go
// the other way: VPB 500 is 486 L → 590 L, a ratio of 1.21 rather than 1.33, because a fast draw
// destroys the stratification this model assumes is preserved. So the figure is a bound, not a
// promise, and the gap widens with tank size. Asserted so nobody "fixes" the formula to chase a
// published number it was never computing.
test('the model is an upper bound, and knowingly diverges on large tanks', () => {
    assert.ok(usableLitres(486, 50, 50, 10)! > 590, 'stored heat exceeds the tested figure');
    near(usableLitres(486, 50, 50, 10)! / 590, 1.10, 0.02, 'VPB 500 over-estimate');
    near(usableLitres(172, 50, 50, 10)! / 230, 1.00, 0.01, 'VPB 200 agrees');
});

test('V40 exceeds the tank volume when the tank is hot — it must not be capped', () => {
    assert.ok(usableLitres(175, 55, 55, 10)! > 175);
});

test('an inlet at or above the mix point is refused rather than dividing by zero', () => {
    assert.equal(usableLitres(175, 55, 55, 40), null);
    assert.equal(usableLitres(175, 55, 55, 45), null);
    assert.equal(usableLitres(0, 55, 55, 10), null, 'no tank, no answer');
});

// ---------------------------------------------------------------------------------------
// The border between hot and cold — measured against a water meter, tasks/hotwater-estimate-bench.md
// ---------------------------------------------------------------------------------------

// A draw pushes the border up from the bottom. While it is below BT6 the lower sensor sees it
// coming, and the figure falls with BT6; once past, the border is held at BORDER_SHARE.
test('a draw is visible while the border rises to the lower sensor', () => {
    const V = 175, inlet = 10;
    const path = [50, 45, 40, 35, 30].map((bt6) => usableLitres(V, 50, bt6, inlet)!);
    for (let i = 1; i < path.length; i++)
        assert.ok(path[i] < path[i - 1], `BT6 falling must mean less hot water: ${path.map((x) => x.toFixed(0))}`);
    near(path[0], V * 40 / 30, 0.1, 'a uniform tank counts whole');
    // Past BT6 (θ6 < 0.5) the border sits at BORDER_SHARE: the top part at BT7's temperature.
    near(usableLitres(V, 50, 20, inlet)!, V * (1 - BORDER_SHARE) * 40 / 30, 0.1, 'border held');
});

// The straight line between the sensors that this replaced counted water between them as
// lukewarm, so on the meter it read a draw late and then fell to near zero with half the tank
// still hot. A cooler bottom must not shave the top: water above the border is at BT7.
test('water above the border counts at the top temperature, water below 40 °C not at all', () => {
    const V = 175, inlet = 10;
    near(usableLitres(V, 55, 20, inlet)!, V * (1 - BORDER_SHARE) * 45 / 30, 0.1, 'top part at BT7');
    near(usableLitres(V, 55, 14, inlet)!, usableLitres(V, 55, 20, inlet)!, 0.01,
        'once the border is past BT6, BT6 settling lower changes nothing');
});

// With BT6 cold, BT7 falling off the temperature it held after the last run means the border has
// reached the top. The figure ramps to zero as BT7 falls to 40, rather than dropping in one step,
// which on the owner's Insights chart reads as the app breaking.
test('the estimate ramps to zero as the top falls from its plateau to 40 °C', () => {
    const V = 175, inlet = 16.6, bottom = 20.2, plateau = 50;
    const path = [50, 48, 45, 42, 41, 40.5, 40.1, 40.0].map((t) => usableLitres(V, t, bottom, inlet, plateau)!);
    for (let i = 1; i < path.length; i++)
        assert.ok(path[i] < path[i - 1], `must fall toward the mix point: ${path.map((x) => x.toFixed(1))}`);
    const fine = Array.from({length: 101}, (_, k) => usableLitres(V, 50 - k * 0.1, bottom, inlet, plateau)!);
    for (let i = 1; i < fine.length; i++)
        assert.ok(fine[i - 1] - fine[i] < 5, `no step at ${(50 - i * 0.1).toFixed(1)} °C`);
    assert.equal(usableLitres(V, 39.7, bottom, inlet, plateau), 0, 'below 40 °C there is no shower left');
    // The first half kelvin of a fall is ordinary cooling, not the border.
    near(usableLitres(V, 49.6, bottom, inlet, plateau)!, usableLitres(V, 49.6, bottom, inlet)!, 0.01, 'margin');
    // A tank topped barely above 40 keeps half its headroom as the margin, so it ramps too.
    const low = Array.from({length: 11}, (_, k) => usableLitres(V, 41 - k * 0.1, bottom, inlet, 41)!);
    for (let i = 1; i < low.length; i++)
        assert.ok(low[i - 1] - low[i] < 25, `a low tank ramps too: ${low.map((x) => x.toFixed(1))}`);
});

test('the plateau resets while heating, and falls no faster than an idle tank cools', () => {
    const H = 3_600_000, p = new TopPlateau();
    assert.equal(p.feed(0, 52, true), 52);
    assert.equal(p.feed(H, 51.5, false), 52 - TOP_COOLING_K_PER_H, 'ordinary cooling tracks the decay');
    assert.equal(p.feed(H + 60_000, 45, false), 52 - TOP_COOLING_K_PER_H * (H + 60_000) / H,
        'a draw leaves the plateau where it was, so the fall shows');
    assert.equal(p.feed(2 * H, 55, false), 55, 'the top never sits above its plateau');
    assert.equal(p.feed(2 * H + 1, null, false), 55, 'a missed read changes nothing');
    assert.equal(p.feed(3 * H, 50, true), 50, 'a run starts it again');
});

// ---------------------------------------------------------------------------------------
// The tank the user picks
// ---------------------------------------------------------------------------------------

const CATALOGUE = sProfile.hotwaterTank!.tanks;

test('every catalogue tank is well formed, unique, and a plausible water volume', () => {
    const tank = sProfile.hotwaterTank!;
    assert.ok(sProfile.registerByName[tank.topRegister], 'top sensor must be a real register');
    assert.ok(sProfile.registerByName[tank.lowerRegister], 'lower sensor must be a real register');
    const ids = new Set<string>();
    for (const entry of tank.tanks) {
        assert.ok(!ids.has(entry.id), `duplicate tank id ${entry.id}`);
        ids.add(entry.id);
        assert.ok(entry.litres >= MIN_TANK_LITRES && entry.litres <= MAX_TANK_LITRES,
            `${entry.id}: ${entry.litres} L is outside the accepted range`);
        assert.ok(entry.name.en && entry.name.sv, `${entry.id} needs both languages`);
    }
    assert.ok(!ids.has('none') && !ids.has('custom'), 'reserved ids must not be catalogue entries');
});

// One row per family, not per lining: picking the wrong lining costs ~2 %, and asking owners to
// know it was asking them for something that does not matter.
test('every tank family is one entry, not one per lining', () => {
    const names = CATALOGUE.map((t) => t.name.en);
    for (const gone of ['copper', 'stainless', 'enamel'])
        assert.ok(!names.some((n) => n.toLowerCase().includes(gone)),
            `the catalogue should not ask which lining a tank has (${gone})`);
    assert.ok(CATALOGUE.length <= 12, 'the list must stay short enough to scan');
    // And the aggregation is only safe because lining barely moves the answer.
    const spread = usableLitres(178, 44.2, 27.0, 15.4)! - usableLitres(172, 44.2, 27.0, 15.4)!;
    assert.ok(spread / usableLitres(175, 44.2, 27.0, 15.4)! < 0.05,
        'lining choice must stay a rounding error');
});

test('a picked catalogue tank comes back with the litres the catalogue says', () => {
    const choice = cleanTankChoice({tankId: 'vpb200', inletC: 8}, CATALOGUE)!;
    assert.deepEqual(choice, {tankId: 'vpb200', litres: 175, inletC: 8});
    // The view cannot smuggle in its own litre figure for a known tank.
    assert.equal(cleanTankChoice({tankId: 'vpb200', litres: 9999}, CATALOGUE)!.litres, 175);
});

test('declining is the default, and an unknown id declines rather than being trusted', () => {
    assert.deepEqual(cleanTankChoice({tankId: 'none'}, CATALOGUE), {tankId: 'none', litres: null});
    // The pairing view is untrusted input, and there is no safe unattended answer: the app cannot
    // work the volume out for itself, so an id it does not recognise means no estimate.
    assert.deepEqual(cleanTankChoice({tankId: 'vpb_from_mars', litres: 400}, CATALOGUE),
        {tankId: 'none', litres: null});
});

test('a custom volume is accepted only inside the range the model can use', () => {
    assert.equal(cleanTankChoice({tankId: 'custom', litres: 300}, CATALOGUE)!.litres, 300);
    for (const litres of [0, 10, 5000, -300, NaN, 'lots'])
        assert.equal(cleanTankChoice({tankId: 'custom', litres}, CATALOGUE)!.tankId, 'none',
            `${litres} L should not be accepted as a tank size`);
});

test('cleaning a saved tank choice preserves its volume and explicit inlet', () => {
    const atPairing = cleanTankChoice({tankId: 'vpb300', inletC: 12}, CATALOGUE)!;
    assert.deepEqual(cleanTankChoice(atPairing, CATALOGUE), atPairing);
    assert.equal(atPairing.litres, 276);
});

test('a device that never picked a tank stays undefined rather than gaining one', () => {
    assert.equal(cleanTankChoice(undefined, CATALOGUE), undefined);
    assert.equal(cleanTankChoice(null, CATALOGUE), undefined);
});

// The inlet is no longer asked for, so an absent value must stay ABSENT rather than being
// defaulted: the device treats a stored inletC as an explicit override, and defaulting one here
// would permanently suppress the learned figure.
test('no inlet is stored unless one was genuinely given', () => {
    for (const inletC of [40, 55, -5, NaN, undefined, 'cold'])
        assert.equal('inletC' in cleanTankChoice({tankId: 'none', inletC}, CATALOGUE)!, false,
            `inlet ${inletC} should be dropped, not defaulted`);
    assert.equal(cleanTankChoice({tankId: 'none', inletC: 0}, CATALOGUE)!.inletC, 0);
    assert.equal(cleanTankChoice({tankId: 'none', inletC: 15}, CATALOGUE)!.inletC, 15);
});

// ---------------------------------------------------------------------------------------
// Learning the cold-water inlet
// ---------------------------------------------------------------------------------------

test('the inlet is the low-water mark of the lower sensor across the window', () => {
    const day = 1000;
    assert.equal(learnedInletC(
        [{day: day - 2, minC: 14.2}, {day: day - 1, minC: 11.5}, {day, minC: 13.0}], day), 11.5);
});

test('days outside the window stop counting, so a warmer supply can push it back up', () => {
    const day = 1000;
    assert.equal(learnedInletC(
        [{day: day - 60, minC: 4.0}, {day: day - 2, minC: 15.0}, {day: day - 1, minC: 16.0}], day),
        15.0, 'the 60-day-old winter low must have aged out');
});

// Counter-intuitive and worth pinning down, because the first version assumed the opposite. V40
// scales as (T − inlet)/(40 − inlet), so raising the inlet shrinks the denominator faster than the
// numerator and the estimate goes UP. The observed minimum is at or above the true inlet, so the
// bias is optimistic — which is why the upper clamp is load-bearing, not a sanity check.
test('over-estimating the inlet inflates the answer, so the clamp matters', () => {
    assert.ok(usableLitres(175, 56, 56, 12)! > usableLitres(175, 56, 56, 8)!);
    assert.equal(learnedInletC([{day: 1, minC: 22}], 1), null,
        'a tank that is never drawn down is not reporting the mains');
    assert.equal(learnedInletC([{day: 1, minC: 19}], 1), 19, 'a plausible mains figure is kept');
    assert.equal(learnedInletC([{day: 1, minC: -3}], 1), null);
    assert.equal(learnedInletC([], 1), null, 'no data means no answer, not a guess');
});

test('a day boundary is a whole number of days apart', () => {
    const noon = new Date(2026, 5, 15, 12, 0, 0).getTime();
    assert.equal(dayNumber(noon + 86_400_000) - dayNumber(noon), 1);
    assert.equal(dayNumber(noon + 3_600_000), dayNumber(noon), 'an hour later is the same day');
});

test('the default inlet is NIBE\'s own 10 °C', () => {
    assert.equal(DEFAULT_INLET_C, 10);
    assert.equal(usableLitres(175, 50, 50), usableLitres(175, 50, 50, 10));
    assert.equal(MIX_C, 40);
});

// ---------------------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------------------

const PICKED = {tankId: 'vpb200', litres: 175};

// A device that predates the feature must NOT sprout a blank capability on an app update, and one
// whose owner declined must not either.
test('the capability requires a chosen tank', () => {
    for (const selection of [null, {groups: {}, overrides: {}},
                             {groups: {}, overrides: {}, hotwater: {tankId: 'none', litres: null}}])
        assert.equal(
            extraCapabilities(sProfile, 'hotwater', selection).includes(HOTWATER_VOLUME_CAPABILITY),
            false, 'no tank chosen means no volume, and without a volume there is no estimate');
    assert.ok(extraCapabilities(sProfile, 'hotwater',
        {groups: {}, overrides: {}, hotwater: PICKED}).includes(HOTWATER_VOLUME_CAPABILITY));
});

// The superset must keep it regardless, or a capability added later by syncCapabilities() would
// have no per-instance options and getCapabilityOptions() would throw "Invalid Capability".
test('the superset still lists it, so its options are always prepared', () => {
    assert.ok(possibleExtraCapabilities(sProfile, 'hotwater').includes(HOTWATER_VOLUME_CAPABILITY));
    assert.ok(extraCapabilityOptions('hotwater', HOTWATER_VOLUME_CAPABILITY)?.title);
});

test('incoming water is advanced: added in Repair, or by Autopilot while it runs', () => {
    const picked = {groups: {}, overrides: {}, hotwater: PICKED};
    const has = (selection: any, smart: any = 'off') => capabilitySyncPlan(sProfile, 'hotwater', selection, [], smart)
        .extras.includes(HOTWATER_INLET_CAPABILITY);
    assert.equal(has(picked), false);
    assert.equal(has({...picked, overrides: {[HOTWATER_INLET_CAPABILITY]: true}}), true);
    assert.equal(has(picked, 'autopilot'), true, 'Autopilot keeps its history');
    assert.equal(has({groups: {}, overrides: {}}, 'autopilot'), false, 'nothing to learn from without a tank');
    const saved = resolveSetup(sProfile, 'hotwater', {mode: 'repair', stored: picked as any, samples: {},
        choices: {groups: {hotwater: true}, overrides: {[HOTWATER_INLET_CAPABILITY]: true}}} as any);
    assert.equal(saved.overrides[HOTWATER_INLET_CAPABILITY], true, 'Repair stores the choice');
    assert.equal(extraCapabilityOptions('hotwater', HOTWATER_INLET_CAPABILITY)?.title?.en, 'Incoming water');
    for (const role of allRoles)
        assert.equal(possibleExtraCapabilities(sProfile, role).includes(HOTWATER_INLET_CAPABILITY), role === 'hotwater');
});

test('the litres estimate lands on the hot water device and nowhere else', () => {
    for (const role of allRoles) {
        assert.equal(
            extraCapabilities(sProfile, role, {groups: {}, overrides: {}, hotwater: PICKED})
                .includes(HOTWATER_VOLUME_CAPABILITY), role === 'hotwater');
        assert.equal(possibleExtraCapabilities(sProfile, role).includes(HOTWATER_VOLUME_CAPABILITY),
            role === 'hotwater');
    }
});

test('the litres estimate follows the hot water group, not the energy group', () => {
    const off = (groups: any) =>
        extraCapabilities(sProfile, 'hotwater', {groups, overrides: {}, hotwater: PICKED})
            .includes(HOTWATER_VOLUME_CAPABILITY);
    // Its two sensors are hotwater registers, so switching hot water off must take it with them...
    assert.equal(off({hotwater: false}), false);
    // ...while switching the energy group off must not.
    assert.equal(off({hotwater: true, energy: false}), true);
    assert.equal(
        extraCapabilities(sProfile, 'hotwater',
            {groups: {hotwater: true}, overrides: {[HOTWATER_VOLUME_CAPABILITY]: false},
             hotwater: PICKED}).includes(HOTWATER_VOLUME_CAPABILITY), false);
});

test('a model that describes no tank gets no litres estimate at all', () => {
    const tankless = {...sProfile, hotwaterTank: undefined};
    assert.equal(extraCapabilities(tankless as any, 'hotwater',
        {groups: {}, overrides: {}, hotwater: PICKED}).includes(HOTWATER_VOLUME_CAPABILITY), false);
    assert.equal(
        possibleExtraCapabilities(tankless as any, 'hotwater').includes(HOTWATER_VOLUME_CAPABILITY),
        false);
});

// CLAUDE.md records that the app ships six languages, that both locale layers are at full parity,
// and that there is no automated check — so a key missing from de.json silently shows English.
test('every locale file carries exactly the same keys', () => {
    const dir = join(__dirname, '..', '.homeycompose', 'locales');
    const flatten = (value: any, prefix = ''): string[] =>
        typeof value === 'object' && value !== null && !Array.isArray(value)
            ? Object.entries(value).flatMap(([k, v]) => flatten(v, prefix ? `${prefix}.${k}` : k))
            : [prefix];
    const files = readdirSync(dir).filter((name) => name.endsWith('.json'));
    assert.deepEqual(files.sort(), ['da.json', 'de.json', 'en.json', 'nl.json', 'no.json', 'sv.json'],
        'the app advertises six languages; all six must have a locale file');
    const reference = new Set(flatten(JSON.parse(readFileSync(join(dir, 'en.json'), 'utf8'))));
    for (const file of files) {
        const keys = new Set(flatten(JSON.parse(readFileSync(join(dir, file), 'utf8'))));
        assert.deepEqual([...reference].filter((k) => !keys.has(k)), [],
            `${file} is missing keys that en.json has`);
        assert.deepEqual([...keys].filter((k) => !reference.has(k)), [],
            `${file} has keys en.json does not`);
    }
});

// A key written out in the code and missing from the locales shows as the bare key to every owner.
test('every text key written out in the code exists', () => {
    const root = join(__dirname, '..');
    const files = (dir: string): string[] => readdirSync(join(root, dir), {withFileTypes: true}).flatMap((e) =>
        e.isDirectory() ? files(join(dir, e.name)) : /\.(ts|js|html)$/.test(e.name) ? [join(dir, e.name)] : []);
    const texts = JSON.parse(readFileSync(join(root, 'locales', 'en.json'), 'utf8'));
    const missing = ['app.ts', ...['lib', 'drivers', 'assets/pair', 'settings'].flatMap(files)].flatMap((file) =>
        [...readFileSync(join(root, file), 'utf8').matchAll(/\b__\('([\w.]+)'\s*[,)]/g)].map((m) => m[1])
            .filter((key) => typeof key.split('.').reduce((at: any, part) => at?.[part], texts) !== 'string')
            .map((key) => `${file}: ${key}`));
    assert.deepEqual(missing, []);
});
