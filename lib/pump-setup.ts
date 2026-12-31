import type {Recommendations, RegisterSample} from './detection';
import type {ModelProfile} from './profile';
import {cleanTankChoice} from './hotwater';
import {GroupId, groupIds, isSelectableRegister, migrateSelection, Selection} from './registers';
import {dropMovedSensors} from './room-sensors';
import {
    ENERGY_CAPABILITIES, FUNCTION_COP_CAPABILITY, HEAT_RECOVERY_CAPABILITY, HOTWATER_INLET_CAPABILITY, HOTWATER_VOLUME_CAPABILITY,
    TOTAL_COP_CAPABILITY, Role, adoptMovedGroup, extraCapabilitySupport, possibleExtraCapabilities,
    roleGroups, roleRegisters, roomThermostatActive
} from './roles';

type Samples = Record<string, RegisterSample>;
interface Choices {
    groups?: Selection['groups'];
    overrides?: Selection['overrides'];
    sources?: Record<string, unknown>;
    hotwater?: unknown;
}

interface Probe {
    samples: Samples;
    addresses?: Record<string, number>;
    choices?: Choices;
}

type Pair = Probe & {mode: 'pair'; recommendations: Recommendations};
type Repair = Probe & {mode: 'repair'; stored?: Selection | null; indoorActive?: boolean};
type Restore = {
    mode: 'restore';
    stored: Selection;
    moved?: {group: GroupId; source: Selection | null | undefined};
    slots?: number[];
};

// The version belongs to the resolver input. Keep Homey's existing Selection
// shape on disk so an upgrade can be rolled back without a store conversion.
export type SetupV1 = Pair | Repair | Restore;

export function unsupportedExtras(profile: ModelProfile, role: Role, samples: Samples) {
    const support = extraCapabilitySupport(profile, role, name => samples[name]);
    return possibleExtraCapabilities(profile, role)
        .filter(name => name !== HEAT_RECOVERY_CAPABILITY && support[name] === false);
}

// A register that became advanced is off without a choice of its own, so a device that carries one gets
// that choice stored: an update must not remove a reading, or its Insights history. A device paired or
// saved in Repair since then carries only the ones its owner chose. No stored selection means
// everything is on, which stays true for the rest.
export function keepInstalled(profile: ModelProfile, stored: Selection | null, installed: string[]): Selection | null {
    const kept = profile.registers.filter(r => r.advanced && installed.includes(r.name)
        && stored?.overrides?.[r.name] !== true);
    if (!kept.length) return stored;
    const base = stored ?? {groups: Object.fromEntries(groupIds.map(id => [id, true])), overrides: {}};
    return {...base, overrides: {...base.overrides, ...Object.fromEntries(kept.map(r => [r.name, true]))}};
}

// Startup has no new detection evidence. Preserve unknown fields, existing
// volumes, legacy group defaults and the original object on a no-op migration.
function restore(profile: ModelProfile, role: Role, input: Restore): Selection {
    let next = migrateSelection(input.stored, profile.renamedRegisters);
    const tank = next.hotwater;
    if (role === 'hotwater' && profile.hotwaterTank && tank && typeof tank.litres !== 'number') {
        const filled = cleanTankChoice(tank, profile.hotwaterTank.tanks);
        if (filled && filled.litres !== null) next = {...next, hotwater: filled};
    }
    if (input.moved) {
        const {group, source} = input.moved;
        const migrated = source ? migrateSelection(source, profile.renamedRegisters) : source;
        next = adoptMovedGroup(profile, next, migrated, group);
    }
    if (input.slots && role === 'heating') next = dropMovedSensors(profile, next, input.slots) ?? next;
    return next;
}

function pairDefaults(profile: ModelProfile, role: Role, input: Pair): Choices {
    const groups: Selection['groups'] = {};
    const overrides: Selection['overrides'] = {};
    for (const id of roleGroups[role]) {
        const chosen = input.choices?.groups?.[id];
        groups[id] = typeof chosen === 'boolean' ? chosen : input.recommendations[id]?.recommended ?? true;
    }
    for (const register of roleRegisters(profile, role)) {
        const sample = input.samples[register.name];
        if (register.advanced) continue;
        if (register.optIn) {
            if (sample?.read && !register.retired) overrides[register.name] = true;
        } else if (register.group !== 'core' && groups[register.group] && sample && !sample.read
            && isSelectableRegister(register, profile.pickerPrimary)) {
            overrides[register.name] = false;
        }
    }
    if (Object.keys(input.samples).length)
        for (const name of unsupportedExtras(profile, role, input.samples)) overrides[name] = false;
    return {...input.choices, groups, overrides};
}

// Only the device's profile and the accepted probe supply register metadata.
// A Repair without a source question must keep a saved zone even when only
// the default zone answered this time. Never accept a browser address map.
export function resolveSetup(profile: ModelProfile, role: Role, input: SetupV1): Selection {
    if (input.mode === 'restore') return restore(profile, role, input);
    const stored = input.mode === 'repair' && input.stored
        ? restore(profile, role, {mode: 'restore', stored: input.stored}) : undefined;
    const raw = input.mode === 'pair' ? pairDefaults(profile, role, input) : input.choices;
    const groups: Selection['groups'] = {};
    const overrides: Selection['overrides'] = {};
    for (const id of groupIds) {
        const chosen = raw?.groups?.[id];
        groups[id] = typeof chosen === 'boolean' ? chosen : stored?.groups?.[id] ?? false;
    }
    const keep = (name: string, group: GroupId, optIn = false) => {
        const override = raw?.overrides?.[name];
        if (typeof override === 'boolean' && (optIn ? override : override !== groups[group]))
            overrides[name] = override;
    };
    const addresses = {...(input.addresses ?? stored?.addresses)};
    for (const register of profile.registers) {
        const {name, group, sources} = register;
        if (group !== 'core' && (!register.retired || stored?.overrides?.[name] === true))
            keep(name, group, !!(register.optIn || register.advanced));
        if (!sources?.length) continue;
        const chosen = Number(raw?.sources?.[name]);
        const saved = stored?.addresses?.[name];
        if (sources.some(source => source.address === chosen)) addresses[name] = chosen;
        else if (saved !== undefined && sources.some(source => source.address === saved)) addresses[name] = saved;
        else if (!sources.some(source => source.address === addresses[name])) delete addresses[name];
    }
    for (const name of [...ENERGY_CAPABILITIES, TOTAL_COP_CAPABILITY, FUNCTION_COP_CAPABILITY])
        keep(name, 'energy');
    keep(HOTWATER_VOLUME_CAPABILITY, 'hotwater');
    keep(HOTWATER_INLET_CAPABILITY, 'hotwater', true);
    const selection: Selection = {groups, overrides};
    if (input.mode === 'repair' && input.indoorActive && role === 'heating') {
        addresses.measure_temperature = 26;
        overrides.measure_temperature = true;
    }
    if (Object.keys(addresses).length) selection.addresses = addresses;
    if (role === 'hotwater' && profile.hotwaterTank) {
        const tank = raw?.hotwater == null ? stored?.hotwater : cleanTankChoice(raw.hotwater, profile.hotwaterTank.tanks);
        if (tank) {
            selection.hotwater = {...tank};
            if (tank.inletC === undefined && stored?.hotwater?.inletC !== undefined)
                selection.hotwater.inletC = stored.hotwater.inletC;
        }
    }
    if (role === 'heating' && profile.roomThermostat) {
        const complete = Object.values(profile.roomThermostat).every(name => input.samples[name]?.read);
        selection.roomThermostat = complete
            ? roomThermostatActive(profile, name => input.samples[name]?.value) : !!stored?.roomThermostat;
    }
    return selection;
}
