import {test} from 'node:test';
import assert from 'node:assert/strict';

import {
    Dir, combineRaw, signedValue, isAllOnesResponse, isUnavailableRaw, toNumericValue, isAdjustable, isPollable,
    buildPickerPrimary, buildRegisterByName, enumConditionValue, enumLabel, isSelectableRegister, isRegisterEnabled,
    Register, Selection, flowPredicates,
    migrateSelection, resolvedAddress, encodeRegisterValue
} from '../lib/registers';
import {AUTOPILOT_HOTWATER_NOTE, makeProfile} from '../lib/profile';
import type {ReasonState} from '../lib/profile';
import {
    capabilitySyncPlan,
    registersForRole, roleRegisters, extraCapabilities, extraCapabilityOptions,
    extraCapabilitySupport, mirrorOptions, roleGroups, allRoles, functionRoles, adoptMovedGroup,
    ACTIVE_POWER_CAPABILITY, FUNCTION_COP_CAPABILITY, METER_CAPABILITY, TOTAL_COP_CAPABILITY
} from '../lib/roles';
import type {Role} from '../lib/roles';
import {sReason} from '../drivers/nibe_s/reason';
import {buildDetectionResult, recommendGroups, readNumeric, sampleRegisters, ProbeSamples} from '../lib/detection';
import {alarmAdvice, alarmDescription, alarmEntry} from '../lib/alarms';
import alarmCodes from '../lib/alarm-codes.json';
import {sProfile} from '../drivers/nibe_s/profile';
import {registers} from '../drivers/nibe_s/registers';
import {choosePumpCandidate, describeRead, describeServerId, describeSubject} from '../lib/discovery';

// ---------------------------------------------------------------------------------------
// Decode helpers — the raw Modbus → value maths. These are the load-bearing bits the
// extraction must not have changed.
// ---------------------------------------------------------------------------------------


// A fixed fixture keeps helper coverage alive when the shipped catalogue changes.
function pickerPair() {
    const twin: Register = {address: 1, name: 'value', direction: Dir.Out,
        group: 'hotwater', info: {en: '', sv: ''}};
    const picker: Register = {...twin, name: 'picker', picker: true};
    return {twin, picker, registers: [twin, picker]};
}

test('combineRaw: 16-bit is the single word, 32-bit is low-word-first', () => {
    assert.equal(combineRaw([1234]), 1234);
    assert.equal(combineRaw([1234], 16), 1234);
    assert.equal(combineRaw([0x0001, 0x0002], 32), 0x0002 * 65536 + 0x0001); // low word first
    assert.equal(combineRaw([57568, 2], 32), 2 * 65536 + 57568);
});

test('signedValue: two-s complement per width', () => {
    assert.equal(signedValue(205, 16), 205);
    assert.equal(signedValue(65516, 16), -20);       // -2.0 °C at scale 10
    assert.equal(signedValue(32768, 16), -32768);
    assert.equal(signedValue(0x80000000, 32), -2147483648);
    assert.equal(signedValue(143907, 32), 143907);   // energy counter stays positive
});

test('isAllOnesResponse: only a whole sweep of all-ones words condemns a responder', () => {
    const ones = (n: number) => Array.from({length: n}, (_, i) => ({raw: i % 2 ? 0xFFFFFFFF : 0xFFFF,
        size: (i % 2 ? 32 : 16) as 16 | 32}));
    assert.equal(isAllOnesResponse(ones(5)), true);
    // -1 is a real reading of a single register (curve offset, degree minutes).
    assert.equal(isAllOnesResponse(ones(4)), false);
    assert.equal(isAllOnesResponse([...ones(5), {raw: 97, size: 16}]), false);
    // A 32-bit register reading 0xFFFF is a real value, not all-ones.
    assert.equal(isAllOnesResponse([...ones(5), {raw: 0xFFFF, size: 32}]), false);
});

test('isUnavailableRaw: Nibe not-available sentinels', () => {
    assert.equal(isUnavailableRaw(0x8000, 16), true);
    assert.equal(isUnavailableRaw(0x80000000, 32), true);
    assert.equal(isUnavailableRaw(0x8000, 32), false);
    assert.equal(isUnavailableRaw(0, 16), false);
});

test('toNumericValue: sign + scale, no enum/bool mapping', () => {
    const reg = (scale?: number, size?: 16 | 32): Register =>
        ({address: 1, name: 'x', direction: Dir.In, group: 'core', info: {en: '', sv: ''}, scale, size});
    assert.equal(toNumericValue(reg(10), 205), 20.5);
    assert.equal(toNumericValue(reg(10), 65516), -2);
    assert.equal(toNumericValue(reg(), 42), 42);
    assert.equal(toNumericValue(reg(10, 32), 1439070), 143907);
    // The "value not available" sentinel is a read that carried nothing, not a number. Decoded
    // naively it becomes a plausible -3276.8, which is how unfitted sensors (BT70/BT82/BT83)
    // used to survive detection and arrive as capabilities that render "-" forever.
    assert.equal(toNumericValue(reg(10), 0x8000), undefined);
    assert.equal(toNumericValue(reg(10, 32), 0x80000000), undefined);
    // A 32-bit register whose value happens to be 0x8000 is a real reading, not the sentinel.
    assert.equal(toNumericValue(reg(10, 32), 0x8000), 3276.8);
});

test('detection: a sensor answering "not available" does not count as read', async () => {
    const names = ['measure_temperature.i87_outgoing_hotwater',
        'measure_temperature.i174_hw_comfort_return', 'measure_temperature.i175_hw_comfort_heater'];
    const profile = {...sProfile, registers: names.map((name) => sProfile.registerByName[name])};
    let raw = 0x8000;
    const client: any = {readInputRegisters: async () => ({response: {body: {values: [raw]}}})};
    const sample = () => sampleRegisters(profile, (r) => readNumeric(client, r, profile), () => {}, 1, 0);
    const unavailable = await sample();
    for (const name of names) {
        assert.equal(unavailable.probes[name].reads, 0);
        assert.equal(buildDetectionResult(profile, unavailable.probes).samples[name].read, false);
    }
    raw = 450;
    const available = await sample();
    for (const name of names) {
        assert.equal(available.probes[name].last, 45);
        assert.equal(buildDetectionResult(profile, available.probes).samples[name].read, true);
    }
});

test('isAdjustable / isPollable', () => {
    const base = {address: 1, name: 'x', group: 'core' as const, info: {en: '', sv: ''}};
    assert.equal(isAdjustable({...base, direction: Dir.Out}), true);
    assert.equal(isAdjustable({...base, direction: Dir.Out, noAction: true}), false);
    assert.equal(isAdjustable({...base, direction: Dir.In}), false);
    assert.equal(isPollable({...base, direction: Dir.Out}), true);
    assert.equal(isPollable({...base, direction: Dir.Out, writeOnly: true}), false);
});

// ---------------------------------------------------------------------------------------
// Catalog helpers — picker/sensor twins and selection resolution.
// ---------------------------------------------------------------------------------------

test('paired pickers follow their primary while standalone pickers remain selectable', () => {
    const {picker, twin, registers: pair} = pickerPair();
    const standalone = {...picker, name: 'standalone', address: 2};
    const pp = buildPickerPrimary([...pair, standalone]);
    assert.deepEqual(pp, {picker: 'value'});
    assert.equal(isSelectableRegister(picker, pp), false);
    assert.equal(isSelectableRegister(twin, pp), true);
    assert.equal(isSelectableRegister(standalone, pp), true);
});

test('isRegisterEnabled: core always on; group + override precedence; picker follows twin', () => {
    const pp = buildPickerPrimary(registers);
    const core = registers.find((r) => r.group === 'core')!;
    const hw = registers.find((r) => r.group === 'hotwater' && !r.picker)!;
    // no selection => everything enabled
    assert.equal(isRegisterEnabled(hw, null, pp), true);
    // core ignores selection
    assert.equal(isRegisterEnabled(core, {groups: {}, overrides: {}}, pp), true);
    // group off disables it
    assert.equal(isRegisterEnabled(hw, {groups: {hotwater: false}, overrides: {}}, pp), false);
    // per-register override wins over the group
    assert.equal(isRegisterEnabled(hw, {groups: {hotwater: false}, overrides: {[hw.name]: true}}, pp), true);
    // a picker resolves through its twin's override, not its own name
    const pair = pickerPair();
    assert.equal(isRegisterEnabled(pair.picker,
        {groups: {hotwater: true}, overrides: {[pair.twin.name]: false}},
        buildPickerPrimary(pair.registers)), false);
});

test('makeProfile computes registerByName and pickerPrimary', () => {
    const {twin, picker, registers: pair} = pickerPair();
    const p = makeProfile({
        registers: pair,
        role: sProfile.role,
        transport: sProfile.transport,
        detection: sProfile.detection,
        compose: sProfile.compose
    });
    assert.deepEqual(p.registerByName, {value: twin, picker});
    assert.deepEqual(p.pickerPrimary, {picker: 'value'});
});

// ---------------------------------------------------------------------------------------
// Register-table invariants (the single-superset-table safety net).
// ---------------------------------------------------------------------------------------

test('every register name is unique', () => {
    const names = registers.map((r) => r.name);
    assert.equal(new Set(names).size, names.length);
});

// Every per-register Flow card names its register in its id (`<register>.set`, `.onoff`,
// `.enum`, `.reset`) — that is how registerFlows() finds the run listener to bind. A card whose
// register has been deleted therefore binds to nothing and its $filter matches no device: dead
// weight shipped to users. Two such cards (h196/h197) survived a register removal and shipped in
// two releases before this test existed.
// The upgrade path every existing device runs through at onInit and after every Repair. Until
// this was extracted from NibePumpDevice.syncCapabilities() it could not be tested at all — a
// private method on a Homey.Device subclass — which is how it stayed the single largest untested
// decision in the app.
test('capabilitySyncPlan adds what the selection wants and removes what it does not', () => {
    const all: Selection = {groups: {}, overrides: {}};
    const plan = capabilitySyncPlan(sProfile, 'hotwater', all, []);

    assert.ok(plan.wanted.length > 0, 'hot water must want something');
    assert.deepEqual(plan.toAdd, plan.wanted, 'a device with nothing must add everything wanted');
    assert.deepEqual(plan.toRemove, [], 'nothing to remove when it carries nothing');
    // The derived energy/COP capabilities are not registers and must still be planned for.
    assert.ok(plan.extras.length > 0);
    for (const extra of plan.extras)
        assert.ok(plan.wanted.includes(extra), `${extra} missing from wanted`);
});

test('capabilitySyncPlan removes a capability whose register left the table', () => {
    const all: Selection = {groups: {}, overrides: {}};
    // A device carrying everything it should, plus one capability from a register that no longer
    // exists anywhere. This is what makes dropping a register self-cleaning on a running device.
    const current = [...capabilitySyncPlan(sProfile, 'heating', all, []).wanted,
                     'boolean_NIBE.h196_alarm_lower_room_temp'];
    const plan = capabilitySyncPlan(sProfile, 'heating', all, current);

    assert.deepEqual(plan.toRemove, ['boolean_NIBE.h196_alarm_lower_room_temp']);
    assert.deepEqual(plan.toAdd, [], 'it already has everything it wants');
});

test('capabilitySyncPlan removes only the unticked group, not the rest of the device', () => {
    const withPool: Selection = {groups: {pool: true}, overrides: {}};
    const withoutPool: Selection = {groups: {pool: false}, overrides: {}};

    const on = capabilitySyncPlan(sProfile, 'pool', withPool, []);
    assert.ok(on.wanted.length > 0, 'pool selected must want its registers');

    // A pool device that carries them, then has the pool group unticked in Repair. The pool
    // registers go — but the pool device's groups are ["pool", "energy"], and `energy` was not
    // unticked, so its meter, live power and COP must survive. Removing those would silently
    // reset the meter and take the device out of Homey's Energy tab.
    const off = capabilitySyncPlan(sProfile, 'pool', withoutPool, on.wanted);
    assert.deepEqual(off.toAdd, []);

    const poolRegisters = registers.filter((r) => r.group === 'pool').map((r) => r.name);
    for (const name of poolRegisters.filter((n) => on.wanted.includes(n)))
        assert.ok(off.toRemove.includes(name), `${name} is a pool register and should be removed`);
    for (const kept of [METER_CAPABILITY, ACTIVE_POWER_CAPABILITY])
        assert.ok(!off.toRemove.includes(kept),
            `${kept} belongs to the energy group and must survive unticking pool`);
});

test('every Flow card resolves to a register that still exists', () => {
    const generic = new Set([
        'alarm_occurred', 'priority_changed', 'capability_changed',
        'capability_turned_on', 'capability_turned_off',
        'set_numeric_value', 'enable_feature', 'disable_feature',
        'numeric_value_comparison', 'feature_enabled',
        // Derived rather than register-backed, so these two carry their own cards instead of
        // riding the autocomplete ones — see HOTWATER_VOLUME_CAPABILITY.
        'hotwater_volume_below', 'hotwater_volume_dropped_below',
        // Autopilot hot water: about charges and the household's day type, not a register.
        'hotwater_charge_started', 'hotwater_charge_planned', 'set_day_type',
        // Autopilot hot water comfort and heating's comfort range as a condition.
        'autopilot_hotwater_set_comfort', 'autopilot_hotwater_comfort_is', 'autopilot_heating_range_is',
        // Autopilot heating: its status, pause and profile, not a register.
        'autopilot_heating_status_changed', 'autopilot_heating_status_is',
        'autopilot_heating_set_profile', 'set_away_until', 'back_home',
        // Autopilot heating's plan as Flow triggers (lib/autopilot/heating-flows.ts).
        'autopilot_heating_preheating_started', 'autopilot_heating_easing_off_started',
        'autopilot_heating_expensive_soon', 'autopilot_heating_cheap_soon',
        // Derived as well: see HEAT_RECOVERY_CAPABILITY.
        'heat_recovery_below',
    ]);
    const suffixes = ['set', 'onoff', 'enum', 'reset', 'changed', 'compare'];
    const byName = buildRegisterByName(registers);
    const cards = [...sProfile.compose.triggers, ...sProfile.compose.actions,
                   ...sProfile.compose.conditions] as {id: string}[];
    assert.ok(cards.length > 0);

    for (const card of cards) {
        const {id} = card;
        if (generic.has(id))
            continue;
        const suffix = id.slice(id.lastIndexOf('.') + 1);
        assert.ok(suffixes.includes(suffix), `${id} is neither a generic card nor a <register>.<${suffixes.join('|')}> card`);
        const name = id.slice(0, id.lastIndexOf('.'));
        // A hidden card may keep the old name of a renamed register, so saved Flows still run.
        const renamed = (card as any).deprecated && sProfile.renamedRegisters?.[name];
        assert.ok(byName[renamed || name], `Flow card ${id} names a register that no longer exists`);
    }
});

test('an "is <mode>" condition compares against what the capability actually holds', () => {
    // Each shape stores something different: a plain picker its raw id, a picker with an enum
    // map its raw id too (the labels live in the manifest), an enum capability its label. The
    // plain picker case threw "Invalid option" until enumConditionValue gave it its own branch.
    const byName = buildRegisterByName(registers);
    const translate = (key: string) => key;
    assert.equal(enumConditionValue(byName['hotwater_demand_NIBE.h56_hotwater_demand_mode'], '2', translate), '2');
    assert.equal(enumConditionValue(byName['curve_mode_NIBE.h26_heat_curve'], '7', translate), '7');
    assert.equal(enumConditionValue(byName['operating_mode_NIBE.h237_operating_mode'], '1', translate), '1');
    assert.equal(enumConditionValue(byName['measure_enum_NIBE.i1037_return_fan_step'], '2', translate), 'Speed 2');
});

test('a per-register .changed or .compare card hands over a value of the type it declares', () => {
    // checkChangedTrigger passes a mode's label or a number, and the .compare condition compares
    // numbers, so each card has to sit on a register whose value really is one of those.
    const byName = buildRegisterByName(registers);
    const isNumber = (r: Register) => (r.scale ?? 0) > 0
        || (!!r.picker && !r.enum && !!r.pickerValues?.every(Number.isFinite));
    const changed = (sProfile.compose.triggers as any[]).filter(({id}) => id.endsWith('.changed'));
    const compare = (sProfile.compose.conditions as any[]).filter(({id}) => id.endsWith('.compare'));
    assert.ok(changed.length > 0 && compare.length > 0);
    for (const card of changed) {
        const register = byName[card.id.slice(0, card.id.lastIndexOf('.'))];
        const expected = register.enum ? 'string' : isNumber(register) ? 'number' : undefined;
        assert.ok(expected, `${card.id} is on ${register.name}, which is neither a mode nor a number`);
        assert.equal(card.tokens?.[0]?.type, expected, `${card.id} should carry a ${expected} tag`);
    }
    for (const card of compare) {
        const register = byName[card.id.slice(0, card.id.lastIndexOf('.'))];
        assert.ok(isNumber(register), `${card.id} is on ${register.name}, whose value is not a number`);
    }
});

// The derived capabilities are not registers, but they share one namespace with them: both are
// looked up as bare strings, and registerByName is keyed by the same names. The solar power
// register was literally called "measure_power", the same string as the derived live-draw
// capability, so a lookup got whichever the table happened to hold.
//
// SOLAR_METER_CAPABILITY is deliberately not in this list, and adding it would be wrong. It is a
// *pointer to* the register named meter_power.solar — one thing with one name, which is how
// setEnergy() is told which capability carries exported energy. The bug this guards against is
// two different things answering to one name, not a constant naming a register on purpose.
test('no register name collides with a derived capability name', () => {
    const derived = [ACTIVE_POWER_CAPABILITY, METER_CAPABILITY, TOTAL_COP_CAPABILITY,
                     FUNCTION_COP_CAPABILITY];
    const byName = buildRegisterByName(registers);
    for (const name of derived)
        assert.ok(!byName[name],
            `${name} is both a derived capability and a register — one of them must be renamed`);
});

test('every register is present in the compose capabilities superset', () => {
    const caps = new Set(sProfile.compose.capabilities);
    // Internal registers are engine infrastructure with no capability — see Register.internal.
    for (const r of registers.filter((r) => !r.internal))
        assert.ok(caps.has(r.name), `missing from compose.capabilities: ${r.name}`);
});

test('internal readings skip detection-only inputs and commands, and never become capabilities', () => {
    const internal = registers.filter((r) => r.internal);
    assert.ok(internal.length > 0, 'expected at least the energy-log power fallback');
    const caps = new Set(sProfile.compose.capabilities);
    for (const r of internal) {
        assert.ok(!caps.has(r.name), `${r.name} is internal and must not be a capability`);
        // Sensor feeds (5987, 5217) and SG Ready's Flow-only writes (6008, 3032).
        if ([5987, 5217, 6008, 3032, 2740, 2741, 6007].includes(r.address))
            assert.ok(!isPollable(r), `${r.name} is a write-only command, not a reading`);
        else if (r.address === 2019)
            assert.ok(!isPollable(r), 'passive cooling is only evidence for pairing and Repair');
        else
            assert.ok(isPollable(r), `${r.name} must still be polled — the allocator reads it`);
        assert.ok(!isSelectableRegister(r, sProfile.pickerPrimary),
            `${r.name} must not be offered in the features view`);
        // Not on any device, under any selection.
        for (const role of allRoles)
            assert.ok(!registersForRole(sProfile, role, null).some((x) => x.name === r.name),
                `${r.name} leaked onto the ${role} device`);
    }
});

// The owner's request, as asked: register 6008 selectable in "Set register to value" on Main, with
// nothing on any tile and nothing polled. A Flow-only register never reads, so it must stay out of
// the comparison condition, where it would always look empty.
// SG Ready from Flows, and nothing else: its own cards on Main, no capability anywhere, never polled.
// Both cards filter on a capability only Main carries, since these registers have none of their own.
test('SG Ready 6008 and 3032 are Flow-only on Main', () => {
    const cards = new Map(sProfile.compose.actions.map((a: any) => [a.id, a]));
    const mainOnly = 'capabilities=measure_enum_NIBE.i1028_priority';
    for (const [name, card] of [['sg_ready.h6008_requested_mode', '.enum'], ['sg_ready.h3032_api_control', '.onoff']]) {
        const r = sProfile.registerByName[name];
        assert.equal(r.direction, Dir.Out);
        assert.ok(!isPollable(r), `${name} is never read`);
        assert.equal((cards.get(name + card) as any)?.$filter, mainOnly, `${name}${card} shows on Main`);
        assert.ok(registersForRole(sProfile, 'main', null).some((x) => x.name === 'measure_enum_NIBE.i1028_priority'));
        for (const role of allRoles)
            assert.ok(!registersForRole(sProfile, role, null).some((x) => x.name === name), `no capability on ${role}`);
    }
    // A mode is a dropdown, not a number typed into the generic card: an enum must not carry a scale.
    assert.ok(!flowPredicates.numericAction(sProfile.registerByName['sg_ready.h6008_requested_mode']));
    assert.throws(() => encodeRegisterValue(sProfile.registerByName['sg_ready.h6008_requested_mode'], 4), /Invalid option/);
});

// 3032 hands SG Ready to Modbus and back.
test('SG Ready 3032 switches like any other on/off', () => {
    const api = sProfile.registerByName['sg_ready.h3032_api_control'];
    assert.equal(api.address, 3032);
    assert.ok(flowPredicates.boolAction(api), 'on/off writes must accept it');
    assert.ok(!flowPredicates.boolState(api), 'never read, so no condition or trigger');
    assert.ok(!isPollable(api));
    // The exception is Flow-only: an ordinary write-only command still stays out.
    assert.ok(!flowPredicates.boolAction(sProfile.registerByName['button.h22_reset_alarm']));
    assert.equal(encodeRegisterValue(api, true), 1);
    assert.equal(encodeRegisterValue(api, false), 0);
});

// One way to switch each thing from a Flow. The generic Enable/Disable feature cards duplicated
// the dedicated ones for most switches and were the only route for the rest (Smart Price
// Adaption), so every switchable register now has its own card and the generic pair is
// deprecated: hidden from new Flows, still run for existing ones.
test('every switchable on/off register has its own card, and the generic pair is deprecated', () => {
    const actions = new Map(sProfile.compose.actions.map((a: any) => [a.id, a]));
    for (const r of registers.filter(flowPredicates.boolAction))
        assert.ok(actions.has(`${r.name}.onoff`), `${r.name} has no dedicated On/Off card`);
    for (const id of ['enable_feature', 'disable_feature'])
        assert.equal((actions.get(id) as any)?.deprecated, true, `${id} must be deprecated, not removed`);
});

test('the SG Ready mode card offers the four modes and writes their codes', () => {
    const sg = sProfile.registerByName['sg_ready.h6008_requested_mode'];
    assert.ok(sProfile.compose.actions.some((a: any) => a.id === `${sg.name}.enum`));
    assert.deepEqual(Object.values(sg.enum!), ['Blocking', 'Normal', 'Low price', 'Overcapacity']);
    assert.equal(encodeRegisterValue(sg, '3'), 3, 'dropdown id');
    assert.equal(encodeRegisterValue(sg, 'Low price'), 2, 'a label stored by an older Flow');
    assert.equal(encodeRegisterValue(sg, 1), 1, 'the generic numeric card still works');
});

test('every register has bilingual info and a sane scale/size', () => {
    for (const r of registers) {
        assert.ok(r.info?.en && r.info?.sv, `missing info for ${r.name}`);
        if (r.scale !== undefined)
            assert.ok(typeof r.scale === 'number' && r.scale !== 0, `bad scale for ${r.name}`);
        if (r.size !== undefined)
            assert.ok(r.size === 16 || r.size === 32, `bad size for ${r.name}`);
    }
});

test('a picker either follows a twin or stands alone, and never silently disappears', () => {
    // Pickers used to be required to have a non-picker twin at the same address, because every
    // one of them existed to add a settable dropdown beside a read-only display. Operating mode
    // broke that on purpose: it is a single settable picker with no twin, because two
    // capabilities driving one register is duplication rather than design.
    //
    // What must still hold is the selection behaviour. A picker WITH a twin follows the twin's
    // checkbox and is not separately selectable; a picker WITHOUT one is its own primary and must
    // be offered, or the capability could never be enabled at pairing.
    for (const register of registers) {
        if (!register.picker)
            continue;
        const twin = registers.find((other) => other !== register
            && other.address === register.address && other.direction === register.direction
            && !other.picker && !other.secondary);
        const primary = sProfile.pickerPrimary[register.name];
        if (register.follows) {
            const named = sProfile.registerByName[register.follows];
            assert.equal(primary, register.follows);
            assert.equal(named.address, register.address, `${register.name} follows another setting`);
            assert.ok(isSelectableRegister(named, sProfile.pickerPrimary));
        } else if (twin) {
            assert.equal(primary, twin.name, `${register.name} should follow ${twin.name}`);
            assert.ok(!isSelectableRegister(register, sProfile.pickerPrimary),
                `${register.name} has a twin, so it must not be separately selectable`);
        } else {
            assert.equal(primary, undefined, `${register.name} has no twin, so no primary`);
            assert.ok(isSelectableRegister(register, sProfile.pickerPrimary),
                `${register.name} stands alone and must be selectable, or it can never be enabled`);
        }
    }
});

test('registersForRole partitions by role groups', () => {
    const main = registersForRole(sProfile, 'main', null);
    // main carries core; never a heating-only register
    assert.ok(main.some((r) => r.group === 'core'));
    assert.ok(!main.some((r) => r.group === 'heating'));
    const heating = registersForRole(sProfile, 'heating', null);
    assert.ok(heating.some((r) => r.group === 'heating'));
    assert.ok(!heating.some((r) => r.group === 'core'));
    // role-pinned energy register lands only on its role
    const heatProduced = 'meter_kwh_NIBE.i1577_heating_produced';
    assert.ok(heating.some((r) => r.name === heatProduced));
    assert.ok(!registersForRole(sProfile, 'hotwater', null).some((r) => r.name === heatProduced));
});

test('roleRegisters ignores selection; registersForRole honours it', () => {
    const all = roleRegisters(sProfile, 'hotwater');
    const off = registersForRole(sProfile, 'hotwater', {groups: {hotwater: false, energy: false}, overrides: {}});
    assert.ok(all.length > off.length);
});

test('extraCapabilities: Main carries the bare onoff (pinned on); functions do not', () => {
    // Main: pinned-on bare onoff + derived alarm flag + energy pair + total COP.
    // (alarm_text_NIBE is not here — it's the alarm *register's* own capability.)
    const main = extraCapabilities(sProfile, 'main', null);
    assert.deepEqual(main, ['onoff', 'alarm_generic',
        'meter_power.total', 'measure_power', 'measure_cop_NIBE.total']);
    // Function devices: NO bare onoff (their tile on/off is the real "Allow X" register) —
    // just the energy pair + rolling COP.
    const heating = extraCapabilities(sProfile, 'heating', null);
    assert.deepEqual(heating, ['meter_power.total', 'measure_power', 'measure_cop_NIBE.rolling']);
    // Solar carries neither — but it does carry its bare measure_power mirror, which is the
    // only id Homey Energy reads live production from.
    assert.deepEqual(extraCapabilities(sProfile, 'solar', null), ['measure_power']);
    // Main keeps its on/off (and the alarm pair, which rides the alarm group) when energy is
    // off; functions have no extras then.
    assert.deepEqual(extraCapabilities(sProfile, 'main', {groups: {energy: false}, overrides: {}}),
        ['onoff', 'alarm_generic']);
    assert.deepEqual(extraCapabilities(sProfile, 'heating', {groups: {energy: false}, overrides: {}}), []);
});

// Homey Energy reads live power from the bare `measure_power` id only. The energy object can
// point the cumulative meter at a sub-capability (meterPowerExportedCapability), but there is no
// equivalent key for measure_power — so a solar device whose only power capability is
// measure_power.i2176_solar_current shows up in the Energy tab with no production reading. That
// is what 0.9.16 shipped when the register was renamed off the bare id to fix a name collision,
// and what a user reported against 1.1.2.
test('the solar device carries a bare measure_power for Homey Energy', () => {
    const caps = capabilitySyncPlan(sProfile, 'solar', null, []);
    assert.ok(caps.extras.includes('measure_power'),
        'solar must carry the bare measure_power id or Homey Energy shows no production');
    // And the mirror must resolve to options, or addCapability leaves it titled a generic "Power".
    assert.ok(mirrorOptions(sProfile, 'solar', 'measure_power'),
        'the solar measure_power mirror needs its own options');
    // The sub-capability stays: it is the register, and it is what the device view shows.
    assert.ok(caps.registers.some((r) => r.name === 'measure_power.i2176_solar_current'));
});

test('every extra capability has role-specific options (no option-less COP created at pairing)', () => {
    // The COP "Invalid Capability" bug was a device created with an extra capability but no
    // capabilitiesOptions. Guarantee every extra a role carries resolves to options — from the
    // generic table, or from a mirror, which supplies its own precisely because the compose file
    // keys options by capability id alone and a root id is shared between roles.
    for (const role of allRoles)
        for (const extra of extraCapabilities(sProfile, role, null)) {
            const options = mirrorOptions(sProfile, role, extra) ?? extraCapabilityOptions(role, extra);
            assert.ok(options?.title, `no options for ${extra} on ${role}`);
        }
    // Role-specific COP titles.
    assert.deepEqual(extraCapabilityOptions('heating', 'measure_cop_NIBE.rolling').title,
        {en: 'Heating COP (30-day)', sv: 'Värme COP (30 dagar)'});
    assert.deepEqual(extraCapabilityOptions('main', 'measure_cop_NIBE.total').title,
        {en: 'Total COP (30-day)', sv: 'Total COP (30 dagar)'});
});

test('alarm descriptions: known codes, no-alarm, and unknown-code fallback', () => {
    assert.equal(alarmDescription('s', 0, 'en'), 'No alarm');
    assert.equal(alarmDescription('s', 0, 'sv'), 'Inget larm');
    assert.equal(alarmDescription('s', 0, 'de'), 'Kein Alarm');
    // Swedish is NIBE's own wording; other languages get the English translation.
    assert.equal(alarmDescription('s', 438, 'sv'), '438: Tappad anslutning till trådlös enhet');
    assert.equal(alarmDescription('s', 438, 'en'), '438: Lost connection to wireless device');
    assert.equal(alarmDescription('s', 438, 'de'), '438: Lost connection to wireless device');
    // Unmapped code -> localized raw fallback, never blank.
    assert.equal(alarmDescription('s', 99999, 'en'), 'Alarm 99999');
    assert.equal(alarmDescription('s', 99999, 'sv'), 'Larm 99999');
});

test('S and F alarm numbering are different tables and must not be mixed', () => {
    // The bug this guards: 301 codes exist in both series and 300 mean different things.
    // Using the F table on an S pump is silently wrong.
    assert.notEqual(alarmEntry('s', 438)!.sv, alarmEntry('f', 438)!.sv);
    assert.match(alarmEntry('s', 438)!.en, /wireless/i);
    assert.match(alarmEntry('f', 438)!.en, /inverter/i);
    // 51 is an F-series code with no S-series counterpart.
    assert.ok(alarmEntry('f', 51));
    assert.equal(alarmEntry('s', 51), undefined);
    // The S driver must be pinned to the S table.
    assert.equal(sProfile.alarm?.series, 's');
});

test('alarm table is well formed and carries NIBE advice', () => {
    const s = (alarmCodes as any).s as Record<string, {sv: string; en: string; advice?: string}>;
    assert.ok(Object.keys(s).length > 400, 'expected the full S-series table');
    for (const [code, entry] of Object.entries(s)) {
        assert.ok(Number(code) > 0, `alarm code ${code} must be positive (0 = no alarm)`);
        assert.ok(entry.sv && entry.en, `alarm ${code} missing sv/en`);
        // The English pass must not leave Swedish characters behind.
        assert.ok(!/[åäöÅÄÖ]/.test(entry.en), `alarm ${code} English still Swedish: ${entry.en}`);
    }
    // Advice is NIBE's cause/action text, present for most codes.
    assert.ok(alarmAdvice('s', 438), 'expected advice for 438');
    assert.equal(alarmAdvice('s', 99999), undefined);
});

test('alarm wiring: the alarm register carries the text capability, alarm_generic is derived', () => {
    assert.equal(sProfile.alarm?.registerName, 'alarm_text_NIBE');
    const reg = sProfile.registerByName[sProfile.alarm!.registerName];
    assert.ok(reg, 'alarm register must exist');
    assert.equal(reg.address, 1975);
    assert.equal(reg.scale, undefined, 'alarm code must not be scaled');
    assert.equal(reg.group, 'alarm');
    // No numeric alarm-code capability should remain (it made Homey generate meaningless
    // "becomes greater/less than" triggers for an unordered fault code).
    assert.ok(!registers.some((r) => r.name.includes('i1975')));
    assert.ok(!sProfile.compose.capabilities.some((c: string) => c.includes('i1975')));
    assert.ok(extraCapabilities(sProfile, 'main', null).includes('alarm_generic'));
    assert.ok(!extraCapabilities(sProfile, 'heating', null).includes('alarm_generic'));
    assert.ok(!extraCapabilities(sProfile, 'main', {groups: {alarm: false}, overrides: {}})
        .includes('alarm_generic'));
});

test('primaryOnoff maps each function to its enable register and Main to the bare onoff', () => {
    assert.equal(sProfile.role.primaryOnoff?.main, 'onoff');
    assert.equal(sProfile.role.primaryOnoff?.heating, 'onoff.h181_enable_heating');
    assert.equal(sProfile.role.primaryOnoff?.hotwater, 'onoff.h195_enable_hotwater');
    assert.equal(sProfile.role.primaryOnoff?.pool, 'onoff.h691_pool_active');
    assert.equal(sProfile.role.primaryOnoff?.cooling, 'onoff.h182_enable_cooling');
    // Each function's primary onoff is a real, writable register in the table.
    for (const role of functionRoles) {
        const name: string = sProfile.role.primaryOnoff![role]!;
        const reg: Register | undefined = sProfile.registerByName[name];
        assert.ok(reg, `${name} should be a register`);
        assert.equal(reg.bool, true);
    }
});

test('role config sanity: power source scale yields watts, roles cover all functions', () => {
    // S: alternative single-register sources in preference order. 2305 leads because it exists
    // on every model and integrates to the pump's own hourly books (which halderex measured to
    // be exactly what myUplink publishes); 2166 is the instantaneous whole-unit draw, present on
    // three models, and runs ~3% low on hot water. Scales differ: 2166 is already watts
    // (scale 1), 2305 is kW/100 (scale 0.1 → watts).
    assert.deepEqual(sProfile.role.powerSources, [
        ['measure_watt_NIBE.i2305_energylog_power'],
        ['measure_watt_NIBE.i2166_energy_usage']
    ]);
    assert.equal(sProfile.registerByName['measure_watt_NIBE.i2166_energy_usage'].scale, 1);
    assert.equal(sProfile.registerByName['measure_watt_NIBE.i2305_energylog_power'].scale, 0.1);
    // Every candidate must exist in the table and be readable, or the fallback is a no-op.
    for (const group of sProfile.role.powerSources)
        for (const name of group)
            assert.ok(sProfile.registerByName[name], `power source ${name} is not in the register table`);
    for (const role of functionRoles)
        assert.ok(sProfile.role.producedRegisterForRole[role], `no produced register for ${role}`);
    // every role has a group list
    for (const role of allRoles)
        assert.ok(roleGroups[role].length > 0);
});

// ---------------------------------------------------------------------------------------
// Which derived energy/COP capabilities a pump can actually populate. The regression this
// guards: an S320/S2125 has no register 2166, so the allocator has no power reading and the
// energy pair and per-function COP can never hold a value — but detection used to offer them
// anyway because *other* energy-group registers read fine.
// ---------------------------------------------------------------------------------------

const POWER_2166 = 'measure_watt_NIBE.i2166_energy_usage';
const POWER_2305 = 'measure_watt_NIBE.i2305_energylog_power';
const HEATING_PRODUCED = 'meter_kwh_NIBE.i1577_heating_produced';

// A sample accessor over a set of "these registers did not answer" names; everything else
// read and moved.
const samplesExcept = (absent: string[], flatZero: string[] = []) => (name: string) =>
    absent.includes(name) ? undefined
        : {read: true, moved: !flatZero.includes(name), value: flatZero.includes(name) ? 0 : 42};

test('extraCapabilitySupport: each derived capability follows the registers it needs', () => {
    // Everything reads — an S1155.
    const all = extraCapabilitySupport(sProfile, 'heating', samplesExcept([]));
    assert.equal(all[METER_CAPABILITY], true);
    assert.equal(all[ACTIVE_POWER_CAPABILITY], true);
    assert.equal(all[FUNCTION_COP_CAPABILITY], true);

    // An S320/S2125: no 2166 at all, but the energy log's 2305 answers → still supported,
    // because the allocator falls back to it.
    const viaFallback = extraCapabilitySupport(sProfile, 'heating', samplesExcept([POWER_2166]));
    assert.equal(viaFallback[METER_CAPABILITY], true, 'the fallback power source keeps energy alive');
    assert.equal(viaFallback[FUNCTION_COP_CAPABILITY], true);

    // Neither power source usable → the whole allocator-derived set drops out.
    const noPower = extraCapabilitySupport(sProfile, 'heating', samplesExcept([POWER_2166, POWER_2305]));
    assert.equal(noPower[METER_CAPABILITY], false, 'energy pair needs a power source');
    assert.equal(noPower[ACTIVE_POWER_CAPABILITY], false);
    assert.equal(noPower[FUNCTION_COP_CAPABILITY], false, 'function COP needs the used energy');

    // Main's Total COP comes straight off the lifetime counters, so it survives that — which
    // is exactly why an S320 shows a Total COP while every per-function COP stays empty.
    const mainNoPower = extraCapabilitySupport(sProfile, 'main', samplesExcept([POWER_2166, POWER_2305]));
    assert.equal(mainNoPower[TOTAL_COP_CAPABILITY], true);

    // A missing produced counter kills only that function's COP, not the energy pair.
    const noProduced = extraCapabilitySupport(sProfile, 'heating', samplesExcept([HEATING_PRODUCED]));
    assert.equal(noProduced[FUNCTION_COP_CAPABILITY], false);
    assert.equal(noProduced[METER_CAPABILITY], true);
});

test('extraCapabilitySupport: a power register that answers but is always zero is not usable', () => {
    // Register 2727 on a live S1155 answers every read and sits at zero through a 3.3 kW
    // compressor run, because it belongs to the external energy-meter accessory. "It replied"
    // is therefore not enough evidence to build the energy capabilities on.
    const flatZero = extraCapabilitySupport(sProfile, 'heating',
        samplesExcept([POWER_2166], [POWER_2305]));
    assert.equal(flatZero[METER_CAPABILITY], false, 'a flat-zero power register must not count');
    assert.equal(flatZero[FUNCTION_COP_CAPABILITY], false);

    // But a register that reads zero *and moves* is a real reading that happens to be idle.
    const movedThroughZero = extraCapabilitySupport(sProfile, 'heating',
        (name) => (name === POWER_2166 ? undefined : {read: true, moved: true, value: 0}));
    assert.equal(movedThroughZero[METER_CAPABILITY], true);
});

test('extraCapabilities honours a per-capability override for the COP sensors', () => {
    const selection = (overrides: Record<string, boolean>) =>
        ({groups: {energy: true, heating: true}, overrides});

    assert.ok(extraCapabilities(sProfile, 'heating', selection({})).includes(FUNCTION_COP_CAPABILITY));
    const off = extraCapabilities(sProfile, 'heating', selection({[FUNCTION_COP_CAPABILITY]: false}));
    assert.ok(!off.includes(FUNCTION_COP_CAPABILITY), 'the override must switch the COP off');
    assert.ok(off.includes(METER_CAPABILITY), 'without disturbing the energy pair');

    const mainOff = extraCapabilities(sProfile, 'main', selection({[TOTAL_COP_CAPABILITY]: false}));
    assert.ok(!mainOff.includes(TOTAL_COP_CAPABILITY));
    // Main's energy pair honours overrides the same way (it previously ignored them).
    const mainNoMeter = extraCapabilities(sProfile, 'main', selection({[METER_CAPABILITY]: false}));
    assert.ok(!mainNoMeter.includes(METER_CAPABILITY));
    assert.ok(mainNoMeter.includes(ACTIVE_POWER_CAPABILITY), 'only the overridden one drops');
});

// ---------------------------------------------------------------------------------------
// Detection recommendation logic.
// ---------------------------------------------------------------------------------------

function probes(reads: Record<string, {last?: number; moved?: boolean; reads?: number}>): ProbeSamples {
    const out: ProbeSamples = {};
    for (const r of registers)
        out[r.name] = {reads: 0, moved: false};
    for (const [name, p] of Object.entries(reads))
        out[name] = {reads: p.reads ?? 1, moved: p.moved ?? false, last: p.last};
    return out;
}

test('recommendGroups: a moving hot-water sensor recommends hotwater', () => {
    const recs = recommendGroups(sProfile, probes({
        'measure_temperature.i8_warmwater_top': {last: 48, moved: true}
    }));
    assert.equal(recs.hotwater?.recommended, true);
    assert.equal(recs.hotwater?.evidence, 'moving');
});

test('recommendGroups: pool sensor stuck at 0 is not recommended', () => {
    const recs = recommendGroups(sProfile, probes({
        'measure_temperature.i27_pool': {last: 0, moved: false}
    }));
    // read but implausible (0) and not moving
    assert.equal(recs.pool?.recommended, false);
});

test('recommendGroups: a plausible in-range pool temp is recommended', () => {
    const recs = recommendGroups(sProfile, probes({
        'measure_temperature.i27_pool': {last: 27, moved: false}
    }));
    assert.equal(recs.pool?.recommended, true);
    assert.equal(recs.pool?.evidence, 'plausible');
});

test('recommendGroups: a pump that has cooled before is recommended cooling in winter', () => {
    const idle = {'measure_enum_NIBE.i1028_priority': {last: 30}, 'onoff.h182_enable_cooling': {last: 1}};
    const cooling = (extra: Parameters<typeof probes>[0]) =>
        recommendGroups(sProfile, probes({...idle, ...extra})).cooling?.recommended;
    // The enable register alone, or counters at zero, say nothing about the hardware.
    assert.equal(cooling({}), false);
    assert.equal(cooling({
        'meter_kwh_NIBE.i1579_cooling_produced': {last: 0},
        'measure_hour_NIBE.i279_compressor_usage_cooling': {last: 0}
    }), false);
    assert.equal(cooling({'meter_kwh_NIBE.i1579_cooling_produced': {last: 412.5}}), true);
    assert.equal(cooling({'measure_hour_NIBE.i279_compressor_usage_cooling': {last: 37}}), true);
    assert.equal(cooling({'measure_enum_NIBE.i1028_priority': {last: 60}}), true);
});

test('detection: passive cooling at 2019 recommends cooling but never feeds its COP', async () => {
    const found = await sampleAgainst({182: 1, 1028: 30, 2019: 412.5});
    assert.equal(recommendGroups(sProfile, found.probes).cooling?.recommended, true);
    // It leaves out active cooling, so it must not become the delivered counter.
    assert.equal(found.addresses['meter_kwh_NIBE.i1579_cooling_produced'], undefined);
    const unused = await sampleAgainst({182: 1, 1028: 30, 2019: 0});
    assert.equal(recommendGroups(sProfile, unused.probes).cooling?.recommended, false);
});

test('recommendGroups: an opt-in sensor alone never recommends its group', () => {
    // BT22/BT23 at input 42/107: a model that does not list them may still answer there.
    const optional = probes({
        'measure_temperature.i42_ers_supply_air': {last: 21.3, moved: true},
        'measure_temperature.i107_ers_outdoor_air': {last: 4.1, moved: true}
    });
    assert.equal(recommendGroups(sProfile, optional).ventilation?.evidence, 'unsupported');
    // With the group's own sensor in range the group is recommended as before.
    const fitted = probes({
        'measure_temperature.i19_return_air': {last: 21.5},
        'measure_temperature.i42_ers_supply_air': {last: 21.3, moved: true}
    });
    assert.equal(recommendGroups(sProfile, fitted).ventilation?.recommended, true);
});

test('recommendGroups: groups whose registers never read are unsupported', () => {
    const recs = recommendGroups(sProfile, probes({})); // nothing read
    // heating always plausible-true, but groundsource has no reads => unsupported
    assert.equal(recs.groundsource?.evidence, 'unsupported');
    assert.equal(recs.groundsource?.recommended, false);
});

// ---- Priority-change reasons (drivers/nibe_s/reason.ts) ----
//
// The rules are pure, so they're exercised directly here rather than through a live pump: for
// each scenario, feed the register values the pump would be showing and check the sentence
// names the comparison that actually fired.

// A realistic idle S1155: -60 start threshold, medium hot-water demand, nothing running.
const baseline: Record<string, number> = {
    dm: 0, dmStart: -60, dmAddDiff: 400, calcSupply: 26.6, supply: 22.7, addSteps: 0,
    stopHeatingOut: 17.0, hwCharge: 48.9, hwTop: 49.5, hwMode: 1,
    hwStartSmall: 38, hwStopSmall: 45, hwStartMedium: 44, hwStopMedium: 51,
    hwStartLarge: 48, hwStopLarge: 55, moreHotwater: 0, periodicHw: 0,
    hwStopPeriodic: 60, dmCooling: 30, startCoolingOut: 25, poolTemp: 24, poolStart: 22, poolStop: 25,
    outdoor: 10.0, outdoorAverage: 10.0, sgReady: 10, operatingMode: 0
};

// A one-shot explanation, with nothing remembered from an earlier change. Anything testing what
// the rules carry ACROSS a change (which trigger fired a hot water charge) has to keep one state
// bag across both calls — see `run` below — since that is exactly what the connection does.
const why = (role: Role, previousRole: Role | undefined, over: Record<string, number> = {},
             state: ReasonState = {}) => {
    const values = {...baseline, ...over};
    return sReason.explain({role, previousRole, v: (id) => values[id], state});
};

// Two changes through one state bag: the pump starts producing `role` under `start` register
// values, then goes idle under `end`. Returns the explanation for going idle.
const run = (role: Role, start: Record<string, number>, end: Record<string, number> = {}) => {
    const state: ReasonState = {};
    why(role, 'main', start, state);
    return why('main', role, {...start, ...end}, state)!;
};

test('reason: heating start cites degree minutes against the start threshold', () => {
    const reason = why('heating', 'main', {dm: -60, supply: 34.2, calcSupply: 35.1});
    assert.match(reason!.en, /degree minutes are down to -60/);
    assert.match(reason!.en, /at or past the -60 threshold that starts the compressor/);
    assert.match(reason!.en, /supply line is 34\.2 °C against a calculated 35\.1 °C/);
    // Swedish carries the same facts with a decimal comma.
    assert.match(reason!.sv, /gradminuterna är nere på -60/);
    assert.match(reason!.sv, /34,2 °C mot beräknade 35,1 °C/);
});

test('reason: heating with the immersion heater running says so, and where it cuts in', () => {
    const reason = why('heating', 'main', {dm: -470, addSteps: 2});
    assert.match(reason!.en, /immersion heater has joined in at 2 steps/);
    assert.match(reason!.en, /cuts in at -460/);          // dmStart (-60) - dmAddDiff (400)
});

test('reason: heating that resumes after another function is not blamed on degree minutes', () => {
    // Coming off hot water the compressor is already turning, so DM is nowhere near the start
    // threshold — claiming the house "fell behind on heat" would be wrong.
    const reason = why('heating', 'hotwater', {dm: -12})!;
    assert.match(reason.en, /Hot water was finished, so your heat pump went back to heating/);
    assert.match(reason.en, /Degree minutes are at -12, still short of the -60 start threshold/);
    assert.doesNotMatch(reason.en, /fell behind/);
});

test('reason: the heating cut-off is not mentioned after hot water or pool', () => {
    // It is relevant when heating is what you'd expect to happen next...
    assert.match(why('main', 'heating', {outdoorAverage: 17.3})!.en, /stays off anyway/);
    assert.match(why('main', 'main', {outdoorAverage: 17.3})!.en, /stays off anyway/);
    // ...and a non sequitur when the pump just finished something else.
    assert.doesNotMatch(why('main', 'hotwater', {outdoorAverage: 17.3})!.en, /stays off anyway/);
    assert.doesNotMatch(why('main', 'pool', {outdoorAverage: 17.3})!.en, /stays off anyway/);
});

test('reason: hot water start cites the tank against its demand-mode start point', () => {
    const reason = why('hotwater', 'main', {hwCharge: 43.6});
    assert.match(reason!.en, /Hot water ran down to 43\.6 °C/);
    assert.match(reason!.en, /44\.0 °C start temperature for Medium demand/);
});

test('reason: the demand mode selects which start/stop pair is quoted', () => {
    const large = why('hotwater', 'main', {hwMode: 2, hwCharge: 47.5});
    assert.match(large!.en, /48\.0 °C start temperature for Large demand/);
    const small = why('hotwater', 'main', {hwMode: 0, hwCharge: 37.2});
    assert.match(small!.en, /38\.0 °C start temperature for Small demand/);
});

test('reason: a manual boost is reported as the boost, and names the point it charges to', () => {
    // Large's stop point (55.0), not the selected mode's — the pump is in Medium here.
    const reason = why('hotwater', 'main', {moreHotwater: 2, hwCharge: 20});
    assert.match(reason!.en, /"More hot water" was switched on/);
    assert.match(reason!.en, /charging the tank to Large's 55\.0 °C stop point/);
    assert.doesNotMatch(reason!.en, /start point/);
});

test('reason: a finished charge is measured against what started it, not the demand mode', () => {
    // A boost aims at Large (55.0) whatever mode is selected, so a run ending at 55.2 is charged
    // — even though it sailed past Medium's 51.0 stop point, which is what the app used to quote
    // and then have to explain away.
    const boost = run('hotwater', {moreHotwater: 2, hwCharge: 42}, {hwCharge: 55.2});
    assert.match(boost.en, /reached 55\.2 °C, the 55\.0 °C Large stop point that "More hot water" charges to/);
    assert.doesNotMatch(boost.en, /51\.0/);
    assert.match(boost.sv, /nådde 55,2 °C, stopptemperaturen 55,0 °C för behovsläget stort/);

    // ...and a boost that gave up short of Large is short of it, not "charged" because it happened
    // to clear the selected mode's stop point. (Measured on an S1155: a boost ran 12 minutes and
    // ended at 41.9 °C, and the old rule called that charged.)
    const gaveUp = run('hotwater', {moreHotwater: 2, hwCharge: 30}, {hwCharge: 41.9});
    assert.match(gaveUp.en, /stopped at 41\.9 °C, short of the 55\.0 °C Large stop point/);

    // The periodic anti-legionella charge aims at the same register.
    const periodic = run('hotwater', {periodicHw: 1, hwCharge: 48.9}, {hwCharge: 60.2});
    assert.match(periodic.en, /reached 60\.2 °C, the 60\.0 °C stop point for the periodic hot water charge/);

    // A charge the pump started on demand still gets its demand mode's pair.
    const demand = run('hotwater', {hwCharge: 43.6}, {hwCharge: 51.2});
    assert.match(demand.en, /reached 51\.2 °C, the 51\.0 °C stop temperature/);
});

test('reason: the trigger is consumed, so one boost cannot explain the next charge', () => {
    const state: ReasonState = {};
    why('hotwater', 'main', {moreHotwater: 2, hwCharge: 42}, state);
    why('main', 'hotwater', {moreHotwater: 0, hwCharge: 59.5}, state);
    // Next charge is demand-driven and nothing of the boost is left to colour it. (The pump has
    // cleared 697 by now — the profile's reset rule writes it off on hot water -> idle, which is
    // why the trigger has to be remembered rather than re-read at the end.)
    why('hotwater', 'main', {moreHotwater: 0, hwCharge: 43.6}, state);
    const second = why('main', 'hotwater', {moreHotwater: 0, hwCharge: 51.2}, state)!;
    assert.match(second.en, /the 51\.0 °C stop temperature/);
    assert.doesNotMatch(second.en, /boost/);
});

test('reason: an untracked charge keeps the old inference, and a boost mid-charge is caught', () => {
    // Nothing remembered — the app was restarted mid-charge — so the demand mode is all there is,
    // and overshooting it still says a boost was running. Same for a charge that started on
    // demand and had a boost switched on part-way through, which is recorded as 'demand'.
    assert.match(why('main', 'hotwater', {hwCharge: 57.4})!.en,
        /past the 51\.0 °C stop temperature for Medium demand, because a hot water boost was running/);
    assert.match(run('hotwater', {hwCharge: 43.6}, {moreHotwater: 2, hwCharge: 57.4}).en,
        /because a hot water boost was running/);
});

test('reason: a boost is still explained when the setpoint it aims at does not read', () => {
    // Naming the selected demand mode's stop point instead would be the very mistake the tracking
    // exists to avoid — so the sentence carries no target at all rather than a wrong one.
    const state: ReasonState = {};
    const values: Record<string, number> = {...baseline, moreHotwater: 2, hwStopLarge: undefined as any};
    const v = (id: string) => values[id];
    const start = sReason.explain({role: 'hotwater', previousRole: 'main', v, state})!;
    assert.match(start.en, /"More hot water" was switched on, so the pump is charging the tank now\./);
    values.hwCharge = 55.0;
    const end = sReason.explain({role: 'main', previousRole: 'hotwater', v, state})!;
    assert.match(end.en, /The "More hot water" boost finished with hot water at 55\.0 °C\./);
    assert.doesNotMatch(end.en, /51\.0|stop point/);
});

test('reason: charging a tank that is above its start point is a scheduled top-up', () => {
    // Only claimed when periodic hot water is actually enabled...
    assert.match(why('hotwater', 'main', {periodicHw: 1})!.en, /Periodic hot water/);
    // ...otherwise the app says what it knows and nothing more.
    const plain = why('hotwater', 'main', {periodicHw: 0})!;
    assert.match(plain.en, /Hot water demand\. Hot water is at 48\.9 °C\./);
});

test('reason: going idle explains what just finished, not that nothing is happening', () => {
    assert.match(why('main', 'heating', {dm: 0})!.en,
        /house has caught up on heat\. Degree minutes are back to 0 \(the compressor restarts at -60\)/);
    // Stopped well short of 0, something else ended it. Nothing the app reads says what.
    const short = why('main', 'heating', {dm: -103})!;
    assert.match(short.en, /Heating stopped before the house caught up\. Degree minutes are at -103\./);
    assert.match(short.sv, /Gradminuterna är -103/);
    assert.match(why('main', 'heating', {dm: -4})!.en, /has caught up on heat/);
    assert.match(why('main', 'hotwater', {hwCharge: 51.2})!.en,
        /Hot water reached 51\.2 °C, the 51\.0 °C stop temperature/);
    assert.match(why('main', 'pool', {poolTemp: 25})!.en, /pool reached 25\.0 °C, its 25\.0 °C stop point/);
});

test('reason: the outdoor cut-off is reported when it is what keeps heating off', () => {
    const blocked = why('main', 'heating', {outdoorAverage: 17.3, stopHeatingOut: 17.0})!;
    assert.match(blocked.en, /Heating stays off anyway while the average outdoor temperature is 17\.3 °C \(the limit is 17\.0 °C\)/);
    // Below the limit it is not mentioned — no filler.
    assert.doesNotMatch(why('main', 'heating', {outdoorAverage: 4.1})!.en, /stays off anyway/);
});

test('reason: the heating cut-off uses average outdoor temperature, never the instant reading', () => {
    const values = {outdoor: 16.8, outdoorAverage: 14.8, stopHeatingOut: 15};
    assert.doesNotMatch(why('main', 'heating', values)!.en, /stays off anyway/);
    const blocked = why('main', 'heating', {...values, outdoor: 14, outdoorAverage: 16})!;
    assert.match(blocked.en, /average outdoor temperature is 16\.0 °C/);
    assert.match(blocked.sv, /medelutetemperaturen är 16,0 °C/);
    assert.doesNotMatch(why('main', 'heating', {
        ...values, outdoorAverage: undefined as any
    })!.en, /stays off anyway/);
    assert.equal(sReason.inputs.outdoorAverage.address, 37);
    assert.equal(sReason.inputs.outdoorAverage.direction, Dir.In);
    assert.equal(sReason.inputs.outdoorAverage.scale, 10);
});

test('reason: the outdoor cut-off is not cited outside auto mode', () => {
    // 184 is an auto-mode setting (its own info string says so) — citing it in Manual or
    // Add-heat-only would name a rule that is not in effect.
    const manual = why('main', 'heating', {outdoorAverage: 17.3, stopHeatingOut: 17.0, operatingMode: 1})!;
    assert.doesNotMatch(manual.en, /stays off anyway/);
    const addHeatOnly = why('main', 'heating', {outdoorAverage: 17.3, stopHeatingOut: 17.0, operatingMode: 2})!;
    assert.doesNotMatch(addHeatOnly.en, /stays off anyway/);
    // Unknown mode (register didn't answer) is treated the same as "not confirmed auto" —
    // silence rather than a guess.
    const unknownMode = why('main', 'heating', {outdoorAverage: 17.3, stopHeatingOut: 17.0, operatingMode: undefined as any})!;
    assert.doesNotMatch(unknownMode.en, /stays off anyway/);
});

test('reason: an SG Ready price signal is only mentioned when it changes behaviour', () => {
    assert.match(why('heating', 'main', {dm: -60, sgReady: 20})!.en, /high electricity price/);
    assert.match(why('heating', 'main', {dm: -60, sgReady: 40})!.en, /free electricity/);
    assert.doesNotMatch(why('heating', 'main', {dm: -60, sgReady: 10})!.en, /SG Ready/);
    assert.doesNotMatch(why('heating', 'main', {dm: -60, sgReady: 30})!.en, /SG Ready/);
});

test('reason: cooling and pool starts cite their own thresholds', () => {
    assert.match(why('cooling', 'main', {dm: 45, outdoor: 26.4})!.en,
        /degree minutes rose to 45, past the 30 cooling threshold, with 26\.4 °C outdoors/);
    assert.match(why('pool', 'main', {poolTemp: 21.4})!.en,
        /pool cooled to 21\.4 °C, reaching its 22\.0 °C start point/);
});

test('reason: rules degrade instead of printing blanks when registers do not read', () => {
    // Nothing read at all — still a sentence, just a weaker one, and never "undefined".
    const bare = sReason.explain({role: 'heating', previousRole: 'main', v: () => undefined, state: {}})!;
    assert.equal(bare.en, 'Heat demand in the house.');
    assert.doesNotMatch(bare.sv, /undefined|NaN/);
    // A partial read drops the clause it can't support rather than the whole sentence.
    const noSupply = why('heating', 'main', {dm: -60, supply: undefined as any, calcSupply: undefined as any})!;
    assert.match(noSupply.en, /degree minutes are down to -60/);
    assert.doesNotMatch(noSupply.en, /supply line/);
});

test('reason: both languages are always produced, and neither leaks the other', () => {
    const cases: [Role, Role | undefined][] = [
        ['heating', 'main'], ['hotwater', 'main'], ['cooling', 'main'], ['pool', 'main'],
        ['main', 'heating'], ['main', 'hotwater'], ['main', 'pool'], ['main', 'cooling'],
        ['main', 'main'], ['main', undefined]
    ];
    for (const [role, previous] of cases) {
        const reason = why(role, previous);
        assert.ok(reason, `expected an explanation for ${previous} -> ${role}`);
        for (const lang of ['en', 'sv'] as const) {
            assert.ok(reason![lang].length > 10, `${lang} explanation for ${previous} -> ${role} is too short`);
            assert.doesNotMatch(reason![lang], /undefined|NaN/,
                `${lang} explanation for ${previous} -> ${role} has an unresolved value`);
        }
        assert.notEqual(reason!.en, reason!.sv, `${previous} -> ${role} was not translated`);
    }
});

test('reason inputs are synthetic names, kept out of every capability path', () => {
    // They are read on demand at a priority change and are best-effort by contract — explain()
    // degrades when one is missing, and several cover functions a given pump may not have. The
    // `__` prefix is what keeps them out of the capability table and out of read-failure
    // reporting, so a missing pool sensor is not announced as a broken register.
    const names = Object.keys(sReason.inputs);
    assert.ok(names.length > 0);
    const caps = new Set(sProfile.compose.capabilities);
    for (const id of names) {
        const synthetic = `__reason.${id}`;
        assert.ok(!caps.has(synthetic), `${synthetic} must never be a capability`);
        assert.ok(!registers.some((r) => r.name === synthetic),
            `${synthetic} must not appear in the register table`);
    }
});

test('the energy log is declared internal, resolves, and is never a capability', () => {
    // These are the pump's own per-function hourly figures — the intended replacement for the
    // allocator's estimate, which was measured attributing 1.37 kWh to hot water on a day the
    // pump booked 1.00 kWh for the whole unit.
    const entries = sProfile.energyLog ?? [];
    assert.ok(entries.length >= 8, 'expected the produced/used pairs plus additional heat');
    const caps = new Set(sProfile.compose.capabilities);
    for (const entry of entries) {
        const register = sProfile.registerByName[entry.name];
        assert.ok(register, `${entry.name} is not in the register table`);
        assert.equal(register.internal, true, `${entry.name} must be internal, never a capability`);
        assert.ok(!caps.has(entry.name), `${entry.name} must not be in the compose capabilities`);
        // div=100 in Nibe's tables, 32-bit. Getting either wrong silently scales every hour.
        assert.equal(register.scale, 100, `${entry.name} is kWh/100`);
        assert.equal(register.size, 32, `${entry.name} is a 32-bit value`);
    }
    // Both halves of a COP must be present for at least heating and hot water on every model.
    for (const label of ['heating used', 'heating produced', 'hot water used', 'hot water produced'])
        assert.ok(entries.some((e) => e.label === label), `missing ${label}`);
});

test('compressor-only produced counters are mapped as internal', () => {
    // Mapped to test whether 3821 tracks compressor-only output: the per-function counters
    // overshoot it by +0.99% on an S320 and +0.54% on an S1155 that has neither cooling nor
    // pool, so cooling exclusion cannot be the explanation.
    for (const name of ['meter_kwh_NIBE.i1583_hotwater_produced_compressor',
                        'meter_kwh_NIBE.i1585_heating_produced_compressor']) {
        const register = sProfile.registerByName[name];
        assert.ok(register, `${name} missing`);
        assert.equal(register.internal, true);
        assert.equal(register.scale, 10);
        assert.equal(register.size, 32);
    }
});

test('every energy-log entry names a real role and side, and both sides exist per function', () => {
    // The engine groups these by role to steer each function's meter onto the pump's own books,
    // so a wrong role silently sends one function's energy to another device.
    const entries = sProfile.energyLog ?? [];
    for (const e of entries) {
        assert.ok(allRoles.includes(e.role), `${e.name} names an unknown role ${e.role}`);
        assert.ok(e.role !== 'main' && e.role !== 'solar',
            `${e.name}: the log is per function; main's share is the residual, not a register`);
        assert.ok(e.flow === 'used' || e.flow === 'produced', `${e.name} has no side`);
    }
    // Heating and hot water must have both sides on every model, or their COP loses a half.
    for (const role of ['heating', 'hotwater'])
        for (const flow of ['used', 'produced'])
            assert.ok(entries.some((e) => e.role === role && e.flow === flow),
                `no ${flow} entry for ${role}`);
    // Additional-heat entries are electricity, so they must be on the used side — putting one
    // on produced would inflate that function's COP.
    for (const e of entries.filter((x) => x.label.startsWith('add.heat')))
        assert.equal(e.flow, 'used', `${e.name} is electricity the additional heater drew`);
});

test('a Modbus write failure explains itself instead of saying "see response body"', async () => {
    const {describeModbusError, safeJson} = await import('../lib/connection');
    // jsmodbus reports every exception as "A Modbus Exception Occurred - See Response Body" and
    // the body was previously discarded, leaving no way to tell an out-of-range value from a
    // register the pump refuses in its current state.
    const exception = (code: number) =>
        ({message: 'A Modbus Exception Occurred - See Response Body', response: {body: {code}}});
    assert.match(describeModbusError(exception(3)).summary, /Illegal data value/);
    assert.equal(describeModbusError(exception(3)).code, 3);
    assert.match(describeModbusError(exception(2)).summary, /no such register/);
    assert.match(describeModbusError(exception(6)).summary, /busy/);
    // An unknown code must still name the number rather than falling back to the useless message.
    assert.match(describeModbusError(exception(99)).summary, /99/);
    // Non-exception failures keep their own meaning.
    assert.match(describeModbusError({err: 'Timeout'}).summary, /did not answer in time/);
    assert.equal(describeModbusError({message: 'socket closed'}).summary, 'socket closed');

    // The raw error is dumped verbatim alongside, so nothing is lost — including shapes that
    // would defeat a naive JSON.stringify.
    const circular: any = {response: {body: {code: 3}}};
    circular.self = circular;
    assert.match(safeJson(circular), /"code": 3/);
    assert.match(safeJson(circular), /circular/);
    assert.match(safeJson(new Error('boom')), /boom/);
});

// ---- Registers that live at a different address on some models ----

// Drive sampleRegisters with a fake pump: `answers` maps an address to the value that
// address returns, and anything else reads as nothing (the model doesn't implement it, or
// answers with the sentinel — both arrive here as undefined).
function sampleAgainst(answers: Record<number, number | undefined>) {
    return sampleRegisters(
        sProfile,
        async (register: Register) => answers[register.address],
        () => {},
        1,
        0
    );
}

const INSIDE = 'measure_temperature';

test('sources: indoor temperature offers the three system candidates, 116 first, then wireless slots', () => {
    // Verified on a live S1155 (fw 1036): 116 is climate system 1 and carries the real value,
    // 111 is climate system 6 and returns the sentinel, 26 is a single sensor and excepts.
    const inside = sProfile.registerByName[INSIDE];
    assert.equal(inside.address, 116, 'climate system 1 is 116 on all six model maps');
    assert.deepEqual(inside.sources?.slice(0, 3).map((s) => s.address), [116, 111, 26]);
    assert.ok(inside.sources?.slice(3).every((s) => s.address >= 2800 && s.address <= 2814));
    assert.equal(inside.altAddresses, undefined, 'sources replaces the silent-fallback path');
});

test('sources: one live candidate is reported as an answer, not asked as a question', async () => {
    // The S735 case: 116 and 111 are dead, 26 carries the room temperature. There is nothing to
    // ask — but the address must still be recorded, or the device goes on reading a dead 116,
    // and the single candidate is still reported so the view can name the sensor in use.
    const {probes, addresses, choices} = await sampleAgainst({26: 22.5});
    assert.equal(addresses[INSIDE], 26, 'the only live candidate must be recorded');
    assert.equal(choices[INSIDE].length, 1, 'the sensor in use is still named');
    assert.equal(choices[INSIDE][0].address, 26);
    // Folded into the probe, or pairing drops the capability as "no data" and the resolution
    // never gets used — the gap that lost the room-temperature tile on a fresh S735 pair.
    assert.equal(probes[INSIDE].reads, 1);
    assert.equal(probes[INSIDE].last, 22.5);
    assert.equal(buildDetectionResult(sProfile, probes, addresses).samples[INSIDE].read, true);
});

test('sources: several live candidates become a question, defaulting to the first', async () => {
    // A house with both a climate-system average and a single room sensor. These are different
    // quantities, so the pump cannot choose and detection must hand the decision up.
    const {addresses, choices} = await sampleAgainst({116: 21.0, 26: 22.5});
    assert.equal(addresses[INSIDE], 116, 'the default is the first live candidate, in declared order');
    assert.deepEqual(choices[INSIDE].map((c) => c.address), [116, 26]);
    // The view shows each candidate's reading — without the numbers there is no way to tell a
    // system average from a single sensor.
    assert.deepEqual(choices[INSIDE].map((c) => c.value), [21.0, 22.5]);
    assert.ok(choices[INSIDE][0].label.en && choices[INSIDE][0].label.sv, 'candidates are bilingual');
});

test('sources: an implausible candidate is not offered', async () => {
    // The 2727 trap again: 26 answering with a flat 0 is a dead sensor, not 0 °C, so the user
    // must not be asked to choose it — leaving 116 as the sole answer rather than a question.
    const {addresses, choices} = await sampleAgainst({116: 21.0, 26: 0});
    assert.equal(addresses[INSIDE], 116);
    assert.deepEqual(choices[INSIDE].map((c) => c.address), [116]);
});

test('sources: no live candidate leaves the register alone', async () => {
    const {addresses, choices} = await sampleAgainst({});
    assert.equal(addresses[INSIDE], undefined);
    assert.equal(choices[INSIDE], undefined);
});

test('sources: every declaration is well formed', () => {
    for (const register of registers) {
        if (!register.sources?.length)
            continue;
        assert.ok(register.altPlausible,
            `${register.name} declares sources without a band to judge them by`);
        assert.equal(register.sources[0].address, register.address,
            `${register.name} must list its own address first — it is the default`);
        assert.equal(new Set(register.sources.map((s) => s.address)).size, register.sources.length,
            `${register.name} lists a candidate address twice`);
        for (const source of register.sources)
            assert.ok(source.label.en && source.label.sv,
                `${register.name} candidate ${source.address} is missing a label`);
    }
});

test('alternates: zero is valid meter data, but an out-of-range reading is rejected', async () => {
    // 0 *is* data for a meter that has counted nothing, so that band admits it — unlike the
    // room-sensor band, which treats a flat 0 as a dead sensor.
    const pulse = 'meter_kwh_NIBE.i398_pulse_energy';
    const resolved = (await sampleAgainst({396: 0})).addresses;
    assert.equal(resolved[pulse], 396);
    assert.equal((await sampleAgainst({396: -1})).addresses[pulse], undefined);
});

test('alternates: a pump with an outdoor unit reads its compressor and GP1 where they are', async () => {
    const gp1 = 'measure_percentage_NIBE.i1102_heating_pump';
    const hz = 'measure_frequency.i1046_compressor';
    // A VVM S320 with an S2125 while heating (issue 10): 1102 answers 0, 1046/1083/1087 do not answer.
    const s320 = await sampleAgainst({1102: 0, 1636: 79, 1478: 34, 1803: 52, 1489: 1200, 1491: 5400, 1479: 61});
    assert.equal(s320.addresses[gp1], 1636);
    assert.equal(s320.probes[gp1].last, 79);
    assert.equal(s320.addresses[hz], 1803);
    assert.equal(s320.addresses['measure_count_NIBE.i1083_compressor_starts'], 1489);
    assert.equal(s320.addresses['measure_hour_NIBE.i1087_compressor_usage_total'], 1491);
    assert.equal(s320.addresses['measure_temperature.i13_discharge'], 1479);
    // An S1155 has no 1478. Its own addresses stay, even if the other ones answer something.
    const s1155 = await sampleAgainst({1102: 45, 1636: 0, 1046: 33, 1803: 0});
    assert.equal(s1155.addresses[gp1], undefined);
    assert.equal(s1155.addresses[hz], undefined);
    // An outdoor unit without 1636 keeps 1102.
    assert.equal((await sampleAgainst({1102: 45, 1478: 34})).addresses[gp1], undefined);
});

test('alternates: every declaration is well formed and unambiguous', () => {
    const byDirection = new Map<string, string>();
    for (const register of registers)
        byDirection.set(`${register.direction}@${register.address}`, register.name);
    for (const register of registers) {
        if (!register.altAddresses?.length)
            continue;
        // A band is what stops an undocumented address being accepted on the strength of
        // answering, so it is not optional.
        assert.ok(register.altPlausible, `${register.name} declares alternates without a band`);
        if (register.altFirstWith)
            assert.ok(sProfile.registerByName[register.altFirstWith], `${register.name} waits for an unknown register`);
        assert.ok(register.altPlausible!.min < register.altPlausible!.max,
            `${register.name} has an inverted band`);
        for (const address of register.altAddresses) {
            assert.notEqual(address, register.address,
                `${register.name} lists its own address as an alternate`);
            // An alternate that is another register's primary in the same direction would make
            // two capabilities read the same quantity without anyone noticing.
            const clash = byDirection.get(`${register.direction}@${address}`);
            assert.ok(clash === undefined || clash === register.name,
                `${register.name} alternate ${address} collides with ${clash}`);
        }
    }
});

test('alternates: the resolved address is what reads and writes actually use', () => {
    const selection = {groups: {heating: true}, overrides: {}, addresses: {[INSIDE]: 26}};
    const resolved = registersForRole(sProfile, 'heating', selection)
        .find((r) => r.name === INSIDE);
    assert.equal(resolved?.address, 26, 'polling and the dump must follow the resolution');
    // The table itself is untouched — resolution is per device, not a global mutation.
    assert.equal(sProfile.registerByName[INSIDE].address, 116);
    // Writes resolve at call time from the same map.
    assert.equal(resolvedAddress(sProfile.registerByName[INSIDE], selection), 26);
    assert.equal(resolvedAddress(sProfile.registerByName[INSIDE], null), 116);
});

// ---- Zone setpoints ----

test('the indoor setpoint is writable, and nothing marks it otherwise', () => {
    // It was briefly shipped read-only on the strength of a write test that tried FC6 and FC16
    // low-word-first only. The pump ACKs those and discards them; the one shape it honours is a
    // two-word FC16 assembled HIGH word first. Confirmed on halderex's S735 (PR #5) and on the
    // maintainer's S1155. Three of four shapes ACKing is why a partial matrix proved nothing.
    const setpoint = sProfile.registerByName['target_temperature'];
    assert.equal(setpoint.size, 32, 'the zone family is s32 — the write path keys off this');
    assert.ok(!setpoint.noAction, 'the pump does accept writes here, in the right word order');
    assert.ok(isAdjustable(setpoint), 'it must reach the generic write flow cards');
    const options = (sProfile.compose.capabilitiesOptions as Record<string, any>)[setpoint.name];
    assert.notEqual(options.setable, false, 'nothing may re-disable the control');
});

test('the indoor setpoint is the zone register, not the legacy room-sensor one', () => {
    // Verified on a live S1155 (fw 1036): setting 35 °C then 28 °C in the myUplink app moved
    // holding 2505 both times, and it was the only register out of 2065 to follow. Registers
    // 206/55 sat at their factory default throughout — they are legacy on zone firmware, and
    // exposing them would give the user a control that silently does nothing.
    const setpoint = sProfile.registerByName['target_temperature'];
    assert.ok(setpoint, 'zone 1 setpoint must exist');
    assert.equal(setpoint.address, 2505);
    assert.equal(setpoint.direction, Dir.Out);
    assert.equal(setpoint.size, 32, 'the zone family is s32 — a 16-bit read returns garbage');
    assert.equal(setpoint.scale, 10);
    assert.equal(setpoint.group, 'heating', 'zone 1 is the single-zone case, not an extra');

    // The CSV documents max 300 (30.0 °C) and is wrong: the live register held 350. Clamping to
    // 30 would reject a value the pump itself accepts.
    assert.equal(setpoint.max, 35);
    assert.equal(setpoint.min, 5);

    for (const legacy of [206, 205, 204, 203, 55, 54, 53])
        assert.ok(!registers.some((r) => r.direction === Dir.Out && r.address === legacy),
            `legacy room-sensor register ${legacy} must not be exposed as a control`);
});

test('zones 2-40 are deliberately not mapped', () => {
    // A setpoint alone is not zone support: without per-zone temperatures and names it is a row
    // of anonymous sliders, and on a single-zone pump every one of them answers anyway. Zone 1
    // is the single-zone case and lives in `heating`; the rest wait for the whole zone model.
    for (const address of [2507, 2509, 2511, 2513])
        assert.ok(!registers.some((r) => r.address === address),
            `zone register ${address} is mapped without the rest of the zone model`);
    assert.equal(sProfile.registerByName['target_temperature'].group, 'heating');
});

test('everything the indoor climate is judged by sits on the Heating device', () => {
    // The setting "only heat below X" is meaningless next to nothing to compare it against, and
    // splitting the threshold from the outdoor average across two devices is what made it
    // unreadable. Outdoor, outdoor average, indoor and the thresholds all belong to one device.
    for (const name of ['measure_temperature.i1_outside', 'measure_temperature.i37_outside_avg',
        'measure_temperature', 'target_temperature.h184_auto_stop_heating',
        'target_temperature'])
        assert.equal(sProfile.registerByName[name].group, 'heating', `${name} is not on Heating`);

    const onHeating = new Set(roleRegisters(sProfile, 'heating').map((r) => r.name));
    assert.ok(onHeating.has('measure_temperature.i37_outside_avg'));
    assert.ok(!roleRegisters(sProfile, 'main').some((r) => r.name.includes('outside')));
});

test('pairing does not offer install-time or duplicate rows', () => {
    // The raw priority number is the same register as the enum, kept only so Insights can chart
    // it; offering it as a separate row to tick is noise about an implementation detail.
    const priority = 'measure_priority_NIBE.i1028_priority_value';
    assert.equal(sProfile.pickerPrimary[priority], 'measure_enum_NIBE.i1028_priority');
    assert.ok(!isSelectableRegister(sProfile.registerByName[priority], sProfile.pickerPrimary));
    // ...but it is still a real capability that gets polled and logged.
    assert.ok(sProfile.compose.capabilities.includes(priority));

    // The alarm-action settings are pump configuration that matters only during a fault.
    for (const address of [196, 197])
        assert.ok(!registers.some((r) => r.direction === Dir.Out && r.address === address),
            `alarm-action register ${address} is back in the table`);
});

test('a noAction register is never offered as something a Flow can write', () => {
    // The real predicates lib/driver.ts binds to the cards, not copies of them. This test used
    // to re-declare its own pair, which meant changing the shipped predicate left it green — the
    // one thing a test of a predicate must not do. The bool cards originally checked only
    // writeOnly, which would have put a register the app reads for context and must never write
    // into enable/disable Flows.
    const {numericAction, boolAction} = flowPredicates;

    for (const register of registers.filter((r) => r.noAction)) {
        assert.ok(!numericAction(register), `${register.name} is writable via set_numeric_value`);
        assert.ok(!boolAction(register), `${register.name} is writable via enable/disable_feature`);
    }
});

test('room control is never read from 202, which reads on with room control off', () => {
    assert.ok(!registers.some((r) => r.address === 202 && r.direction === Dir.Out));
});

test('immersion heater wording is used consistently, and not on the master permits', () => {
    const options = sProfile.compose.capabilitiesOptions as Record<string, any>;
    const en = (name: string) => options[name]?.title?.en ?? '';
    const sv = (name: string) => options[name]?.title?.sv ?? '';
    const all = (name: string) => Object.values(options[name]?.title ?? {}).join(' ');

    // Nibe's own "additional heat" / "tillsatsvärme" wording is what users found confusing. The
    // electric backup is the immersion heater in every language, even where NIBE's display says
    // otherwise (2026-11-15).
    for (const [name] of Object.entries(options))
        assert.ok(!/addition|additive|tillsats|bijverw|zusatzheiz|tilleggsvarme|till\.varme|tilskud/i.test(all(name)),
            `${name} still uses additional-heat wording: "${all(name)}"`);

    // 181 and 195 are the master permits — Nibe calls them "Permit heating" and "Hot water
    // permitted". Relabelling either as an immersion-heater switch would sit it next to the
    // real one (180) and invite turning off the wrong thing.
    for (const name of ['onoff.h181_enable_heating', 'onoff.h195_enable_hotwater'])
        assert.ok(!/immersion|elpatron/i.test(`${en(name)} ${sv(name)}`),
            `${name} must not be labelled as the immersion heater`);
});

test('every picker declares exactly the values its capability offers', () => {
    // A picker is a curated shortlist; the register's domain is wider. Homey throws on an enum
    // value it was never told about, and the throw repeats every poll for as long as the pump
    // holds that value — an S1155 sitting at 27 days of periodic hot water, then a picker, filled
    // the log with "Invalid enum capability ... Expected: 7,14,21,28". setValue() screens against
    // `pickerValues`, so a drift between that list and the capability JSON silently reopens the
    // hole. The JSON is the source of truth; this test is what stops the copy rotting.
    const fs = require('fs') as typeof import('fs');
    for (const register of registers) {
        if (!register.picker)
            continue;
        assert.ok(register.pickerValues,
            `${register.name} is a picker without pickerValues — it can be handed a value it cannot show`);
        const type = register.name.split('.')[0];
        const declared = JSON.parse(
            fs.readFileSync(`.homeycompose/capabilities/${type}.json`, 'utf8'));
        assert.deepEqual(
            register.pickerValues!.map(String),
            declared.values.map((v: any) => v.id),
            `${register.name} is out of step with ${type}.json`);
    }
});

test('an enum code the table has no name for publishes as the bare code', () => {
    // The picker guard's twin, one register type over. Nibe adds enum codes per model and
    // firmware, so a map with a gap is normal — and the gap used to decode to `undefined`, which
    // reached setCapabilityValue() and was rejected on every poll. `measure_enum_NIBE` is a plain
    // string capability, so the number is a value it accepts and shows.
    const translate = (key: string) => ({heating: 'Värme'} as Record<string, string>)[key] ?? '';
    const register: Register = {
        address: 1028, name: 'measure_enum_NIBE.i1028_priority', direction: Dir.In,
        group: 'core', enum: {10: 'off', 20: 'heating'}, info: {en: '', sv: ''}
    };
    assert.equal(enumLabel(register, 20, translate), 'Värme');
    // A key with no translation still beats a number — it is at least a word.
    assert.equal(enumLabel(register, 10, translate), 'off');
    // The case this exists for.
    assert.equal(enumLabel(register, 42, translate), '42');
    // priorityLabel() passes a register that may not exist on this model at all.
    assert.equal(enumLabel(undefined, 42, translate), '42');
    // A register carrying no map is every non-enum register; it must not throw on the way past.
    assert.equal(enumLabel({...register, enum: undefined}, 42, translate), '42');
});

// ---- Root capability ids, and carrying a selection across the rename ----

test('room temperature and setpoint use the bare ids Homey Climate keys on', () => {
    // Homey's Climate feature and the thermostat tile both read the ROOT capability id. A device
    // exposing only dotted temperatures is skipped by Climate, and the tile needs the matching
    // measure_temperature + target_temperature pair — promote one and it degrades to sensor rows.
    assert.ok(sProfile.registerByName['measure_temperature'], 'room temperature must be the root id');
    assert.ok(sProfile.registerByName['target_temperature'], 'the setpoint must be the root id');
    assert.equal(sProfile.registerByName['measure_temperature'].address, 116);
    assert.equal(sProfile.registerByName['target_temperature'].address, 2505);
    // Both on the same device, or the tile has nothing to pair.
    const heating = new Set(roleRegisters(sProfile, 'heating').map((r) => r.name));
    assert.ok(heating.has('measure_temperature') && heating.has('target_temperature'));
    // The outdoor sensor must NOT take the root id — Homey would read it as the ambient
    // temperature of whatever zone the device sits in.
    assert.equal(sProfile.registerByName['measure_temperature.i1_outside'].address, 1);
});

test('every renamed register is declared, and points at something real', () => {
    // A rename that isn't declared silently orphans the stored selection — losing the resolved
    // address, which on an S735 sends room temperature back to a sentinel.
    const renames = sProfile.renamedRegisters ?? {};
    assert.ok(Object.keys(renames).length, 'the 0.9.13 renames must be declared');
    for (const [from, to] of Object.entries(renames)) {
        assert.ok(sProfile.registerByName[to], `${from} -> ${to}, but ${to} is not in the table`);
        assert.ok(!sProfile.registerByName[from], `${from} still exists; it was supposedly renamed`);
    }
});

test('migrateSelection carries overrides and resolved addresses onto the new name', () => {
    const renames = {'old.name': 'new.name'};
    const before = {
        groups: {heating: true},
        overrides: {'old.name': false, 'other': true},
        addresses: {'old.name': 26}
    };
    const after = migrateSelection(before, renames);
    assert.equal(after.overrides['new.name'], false, 'the override must survive the rename');
    assert.equal(after.addresses!['new.name'], 26, 'the resolved address must survive — this is the one that breaks a pump');
    assert.equal(after.overrides['old.name'], undefined);
    assert.equal(after.addresses!['old.name'], undefined);
    assert.equal(after.overrides['other'], true, 'unrelated entries untouched');

    // Idempotent, and a no-op returns the very same object so unaffected models never re-save.
    assert.equal(migrateSelection(after, renames), after);
    const untouched = {groups: {}, overrides: {}};
    assert.equal(migrateSelection(untouched, renames), untouched);
    // A re-run must never undo itself: an existing new-name value wins.
    const both = {groups: {}, overrides: {'old.name': false, 'new.name': true}};
    assert.equal(migrateSelection(both, renames).overrides['new.name'], true);
});

test('a setpoint outside its plausible band counts as no data, so no 0 °C dial is offered', () => {
    // An unconfigured zone answers with a flat 0 rather than the not-available sentinel, so
    // "the register responded" cannot be the test — a pump with no room zone would otherwise be
    // handed a thermostat reading 0 °C.
    const setpoint = sProfile.registerByName['target_temperature'];
    assert.deepEqual(setpoint.plausible, {min: 5, max: 35});

    const sampled = (value: number) => buildDetectionResult(
        sProfile, probes({'target_temperature': {reads: 3, last: value}})).samples['target_temperature'];
    assert.equal(sampled(0).read, false, 'a flat zero is an unconfigured zone, not a 0 °C setpoint');
    assert.equal(sampled(21.5).read, true);
    // A register with no band is never filtered — this must not quietly cull the table.
    assert.equal(buildDetectionResult(
        sProfile, probes({'measure_temperature.i5_heating_supply': {reads: 3, last: 0}})
    ).samples['measure_temperature.i5_heating_supply'].read, true);
});

// BT25 and BT71 are fitted on few pumps, so each must appear only where detection reads a real
// temperature, and never on a device whose stored selection predates it.
for (const name of ['measure_temperature.i39_external_supply', 'measure_temperature.i88_external_return']) {
    test(`${name} is offered only where detection reads a plausible value`, () => {
        const register = sProfile.registerByName[name];
        const sampled = (p: {last?: number; reads?: number}) =>
            buildDetectionResult(sProfile, probes({[name]: p})).samples[name].read;
        assert.equal(sampled({reads: 0}), false, 'sentinel or Modbus error: never read');
        assert.equal(sampled({last: 0}), false, 'a flat 0 is an unfitted sensor');
        assert.equal(sampled({last: 34.5}), true);
        const groups = {heating: true} as Selection['groups'];
        assert.equal(isRegisterEnabled(register, null, sProfile.pickerPrimary), false);
        assert.equal(isRegisterEnabled(register, {groups, overrides: {}}, sProfile.pickerPrimary), false);
        assert.equal(isRegisterEnabled(register, {groups, overrides: {[name]: true}}, sProfile.pickerPrimary), true);
    });
}

// BT22 and BT23 exist only with an ERS heat recovery unit. Same rule as BT25/BT71, on Main.
test('the ERS supply and outdoor air sensors are opt-in on Main', () => {
    const supply = 'measure_temperature.i42_ers_supply_air';
    const outdoor = 'measure_temperature.i107_ers_outdoor_air';
    const sampled = (name: string, p: {last?: number; reads?: number}) =>
        buildDetectionResult(sProfile, probes({[name]: p})).samples[name].read;
    assert.equal(sampled(supply, {reads: 0}), false, 'no ERS: exception 1, never read');
    assert.equal(sampled(supply, {last: 0}), false, 'a flat 0 is not supply air');
    assert.equal(sampled(supply, {last: 20.8}), true);
    assert.equal(sampled(outdoor, {reads: 0}), false);
    assert.equal(sampled(outdoor, {last: -12.3}), true, 'outdoor air goes below zero');
    assert.equal(sampled(outdoor, {last: -3276.8}), false, 'the not-available sentinel');
    const carried = new Set(roleRegisters(sProfile, 'main').map((r) => r.name));
    const groups = {ventilation: true} as Selection['groups'];
    for (const name of [supply, outdoor]) {
        const register = sProfile.registerByName[name];
        assert.ok(carried.has(name), 'ventilation lives on Main');
        assert.equal(isRegisterEnabled(register, null, sProfile.pickerPrimary), false);
        assert.equal(isRegisterEnabled(register, {groups, overrides: {}}, sProfile.pickerPrimary), false);
        assert.equal(isRegisterEnabled(register, {groups, overrides: {[name]: true}}, sProfile.pickerPrimary), true);
    }
});

test('every name in displayOrder is a real register the role actually carries', () => {
    // The order lives in the profile rather than in the register table, so it can drift: a
    // renamed or removed register leaves a dead string behind that silently orders nothing, and
    // the capability it was meant to place quietly falls to the end of its group instead.
    const order = sProfile.role.displayOrder ?? {};
    for (const [role, names] of Object.entries(order)) {
        // Any register the role can carry, opt-in ones included (BT25 is placed beside BT2).
        const carried = new Set(roleRegisters(sProfile, role as Role).map((r) => r.name));
        assert.equal(new Set(names).size, names!.length, `${role} lists a name twice`);
        for (const name of names!) {
            assert.ok(sProfile.registerByName[name], `${role}: "${name}" is not a register`);
            assert.ok(carried.has(name), `${role}: "${name}" is not carried by that role`);
        }
    }
});

test('out-of-sync diagnostics do not mistake transaction mismatch for confirmed function mismatch', async () => {
    const {describeModbusError} = await import('../lib/connection');
    const result = describeModbusError({err: 'OutOfSync',
        message: 'request fc and response fc does not match.', request: {id: 42, body: {fc: 3}}});
    assert.match(result.summary, /transaction ID or function code mismatch/);
    assert.match(result.summary, /request transaction=42 FC=3/);
    assert.match(result.summary, /response details not supplied/);
    assert.equal(result.code, undefined);
});

test('a moved pump is identified only when exactly one responder matches its model', () => {
    const a = {address: '10.0.0.2', identity: 15};
    const b = {address: '10.0.0.3', identity: 99};
    const c = {address: '10.0.0.4'};
    assert.equal(choosePumpCandidate([a, b, c], 15).pick, a, 'the one of the same model');
    assert.equal(choosePumpCandidate([a, {...a, address: '10.0.0.5'}], 15).pick, undefined,
        'two of the same model is a guess, not an answer');
    assert.equal(choosePumpCandidate([c], 15).pick, undefined,
        'a responder whose model code did not read is not assumed to match');
    assert.equal(choosePumpCandidate([c], undefined).pick, c, 'model never read: the only pump there is');
    assert.equal(choosePumpCandidate([a, c], undefined).pick, undefined);
    assert.equal(choosePumpCandidate([], 15).pick, undefined);
});

test('ventilation lives on main and moves its selection with it', () => {
    assert.ok(roleGroups.main.includes('ventilation'));
    assert.ok(!roleGroups.heating.includes('ventilation'));
    const night = 'boolean_NIBE.h227_nightchill';
    const fan = 'fan_speed.h109_returnair_normal';
    const main = {groups: {diagnostics: true}, overrides: {'some.other': false}};
    // Heating had ventilation off, one override and a relocated night-cooling address.
    const heating = {groups: {heating: true, ventilation: false}, overrides: {[fan]: true, measure_temperature: false},
        addresses: {[night]: 2955, measure_temperature: 26}};
    const moved = adoptMovedGroup(sProfile, main, heating, 'ventilation');
    assert.equal(moved.groups.ventilation, false);
    assert.equal(moved.groups.diagnostics, true);
    assert.deepEqual(moved.overrides, {'some.other': false, [fan]: true}, 'only ventilation overrides move');
    assert.deepEqual(moved.addresses, {[night]: 2955}, 'only ventilation addresses move');
    // No stored selection on heating = everything enabled; no heating device = never shown.
    assert.equal(adoptMovedGroup(sProfile, main, null, 'ventilation').groups.ventilation, true);
    assert.equal(adoptMovedGroup(sProfile, main, undefined, 'ventilation').groups.ventilation, false);
    assert.equal(adoptMovedGroup(sProfile, main, undefined, 'ventilation').addresses, undefined);
    const names = (role: Role) => registersForRole(sProfile, role, null).map((r) => r.name);
    assert.ok(names('main').includes(night) && names('main').includes(fan));
    assert.ok(!names('heating').includes(night) && !names('heating').includes(fan));
});

test('describeRead says what each no-data diagnostic read answered', () => {
    assert.equal(describeRead({raw: 0xFFFF}), '0xFFFF');
    assert.equal(describeRead({raw: 55}), '0x0037');
    assert.equal(describeRead({error: {err: 'ModbusException', response: {body: {code: 2}}}}), 'exception 2');
    assert.equal(describeRead({error: {err: 'Timeout', message: 'Req timed out'}}), 'timeout');
    assert.equal(describeRead({error: 'empty answer'}), 'empty answer');
});

test('describeServerId decodes a function 17 answer the way an S1155 gives it', () => {
    // Captured from an S1155: FC 17, 11 bytes: server ID 0xB4, run indicator 0xFF, "LMB3.1.11".
    assert.equal(describeServerId(Buffer.from('110bb4ff4c4d42332e312e3131', 'hex')), '0xB4, running, "LMB3.1.11"');
    assert.equal(describeServerId(Buffer.from('1102010000', 'hex')), '0x01, not running');
    assert.equal(describeServerId(Buffer.from('9101', 'hex')), 'exception 1');
    // Not the ID/run-indicator layout: shown as bytes rather than guessed at.
    assert.equal(describeServerId(Buffer.from('1103abcdef', 'hex')), '0xABCDEF');
    assert.equal(describeServerId(Buffer.from('0300', 'hex')), 'unexpected answer 0300');
});

test('describeSubject prints a certificate subject like openssl does', () => {
    assert.equal(describeSubject({O: 'NIBE', CN: '06544319324004'}), 'O=NIBE, CN=06544319324004');
    assert.equal(describeSubject({OU: ['a', 'b']}), 'OU=a+b');
    assert.equal(describeSubject(undefined), 'no subject');
});

test('reason: a More hot water Autopilot switched on says Autopilot did, once', () => {
    const state: ReasonState = {
        [AUTOPILOT_HOTWATER_NOTE]: 'Autopilot started heating hot water. Down to 29 L.', [`${AUTOPILOT_HOTWATER_NOTE}At`]: Date.now()};
    const values: Record<string, number> = {moreHotwater: 1, hwStopLarge: 49};
    const explain = () => sReason.explain({from: 10, to: 20, role: 'hotwater', previousRole: 'main', v: (id: string) => values[id], state});
    assert.equal(explain()!.en, 'Autopilot started heating hot water. Down to 29 L.');
    assert.match(explain()!.en, /^"More hot water" was switched on/, 'read once: the next boost is the owner\'s');
    state[AUTOPILOT_HOTWATER_NOTE] = 'Old.';
    state[`${AUTOPILOT_HOTWATER_NOTE}At`] = Date.now() - 11 * 60_000;
    assert.match(explain()!.en, /^"More hot water" was switched on/, 'a stale note is not used');
    state[AUTOPILOT_HOTWATER_NOTE] = 'Legionella.';
    state[`${AUTOPILOT_HOTWATER_NOTE}At`] = Date.now() - 11 * 60_000;
    state[`${AUTOPILOT_HOTWATER_NOTE}For`] = 16 * 60_000;
    assert.equal(explain()!.en, 'Legionella.', 'a note that holds longer is');
});
