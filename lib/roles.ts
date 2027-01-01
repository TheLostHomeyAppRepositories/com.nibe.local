import {SmartFunction, SmartMode, autopilotRuns} from './autopilot/smart-mode';
import {GroupId, Register, Selection, isRegisterEnabled, withResolvedAddresses} from './registers';
import type {CapabilityMirror, ModelProfile} from './profile';

// A paired Homey device represents one logical function of the physical pump.
// "main" owns the core sensors (outdoor temp, priority, operating mode) plus the
// diagnostic/statistic groups; the rest each carry one function's capabilities
// and its slice of the pump's energy use. Shared across every pump model.
export type Role = "main" | "heating" | "hotwater" | "pool" | "cooling" | "solar";

// The heat-producing function devices: each carries a slice of the pump's energy use
// (allocator) and a COP. "solar" is deliberately NOT here — it's a producer, not a heat
// function, so it gets no energy allocation and no COP.
export const functionRoles: Role[] = ["heating", "hotwater", "pool", "cooling"];

// Every role a pump can be split into, in pairing-picker order.
export const allRoles: Role[] = ["main", ...functionRoles, "solar"];

// Homey device class per role. The class drives how the tile renders — all of these give a
// primary on/off control and the dim-when-off state that the derived Active capability needs.
// Main is the pump itself → `heatpump`; cooling maps to `airconditioning`; pool is heating
// too (just of pool water) so it uses `heater`. Hot water is a `waterheater` (Swedish
// "Varmvattenberedare" — exactly a Nibe DHW tank — vs `boiler`/"Värmepanna", a furnace).
// Each device keeps its own custom icon regardless of class (see deviceTemplate `icon`).
export const roleClass: Record<Role, string> = {
    main: "heatpump",
    // `thermostat`, not `heater`, and that is what renders the compact current/target row on the
    // tile. The root `measure_temperature` + `target_temperature` pair is necessary but not
    // sufficient: with them present on a `heater` the device joins Homey's Climate view and still
    // shows two separate sensor rows. Homey's own class description names the combination —
    // "usually together with the measure_temperature, target_temperature and thermostat_mode
    // capabilities" — and the class is the remaining discriminator for the tile. Heating is the
    // only role that carries the pair, so it is the only one that changes.
    heating: "thermostat",
    // Deliberately NOT a thermostat, unlike heating and pool. `waterheater` is exactly what a
    // Nibe DHW tank is (Swedish "Varmvattenberedare"), and the alternatives are the wrong
    // appliance: `boiler` is a furnace, `heater` a radiator.
    //
    // It has no dial, and that is the real cost: a thermostat needs one honest target to mirror,
    // and hot water has three stop temperatures whose relevance depends on the demand mode.
    // Mirroring any one of them is wrong in the other two. Correct class, no dial.
    //
    // This comment used to add that the class also cost the tile its on/off state. That was
    // wrong. The tile's on/off appearance is `ui.quickAction`, not the class — heating greys
    // because its quick action is its enable toggle. Hot water had `uiQuickAction` pinned to
    // "More hot water", which displaced the enable toggle from that one slot. The class was
    // never involved.
    hotwater: "waterheater",
    // Also a thermostat: it measures a temperature and controls it. Its root capability pair is
    // mirrored from the pool temperature and stop setpoint (see `mirrors` in the S profile),
    // since the register table's own names already own those ids.
    pool: "thermostat",
    cooling: "airconditioning",
    solar: "solarpanel"
};

// Which feature groups belong to each role. Groups not listed here (core) stay on "main".
//
// Ventilation sits on main for the same reason groundsource does: it serves every function,
// not one. The exhaust-air fan runs year-round and feeds heat recovery for heating and hot water
// alike, and night cooling (227) is a summer feature, so the heating device — off all summer —
// was the least fitting home. It lived there until 1.4.7; see `movedGroups` for the handover.
export const roleGroups: Record<Role, GroupId[]> = {
    main: ["core", "alarm", "diagnostics", "statistics", "electrical", "groundsource", "ventilation", "energy"],
    heating: ["heating", "energy"],
    hotwater: ["hotwater", "energy"],
    pool: ["pool", "energy"],
    cooling: ["cooling", "energy"],
    solar: ["solar"]
};

// A feature group that has moved between devices. A selection is stored per device, so the
// owner's choice for the group — on/off, per-capability overrides, resolved addresses — still
// lives on the device it left, and the device it joined has no key for it. A missing key means
// "enabled" (isRegisterEnabled), which would hand every fan register to pumps whose owner
// switched ventilation off at pairing because they have none. adoptMovedGroup() carries it over.
export interface GroupMove {group: GroupId; from: Role; to: Role}
export const movedGroups: GroupMove[] = [
    {group: "ventilation", from: "heating", to: "main"}
];

// The destination's selection with the moved group's state taken from the source device.
// `source`: the source device's stored selection; null when it has none (everything enabled, so
// the group was on); undefined when no such device exists (the group was never shown, so it
// stays off — the owner keeps seeing exactly what they saw before).
export function adoptMovedGroup(
    profile: ModelProfile, target: Selection, source: Selection | null | undefined, group: GroupId
): Selection {
    const enabled = source === undefined ? false
        : source === null ? true
        : source.groups?.[group] ?? true;
    const overrides = {...target.overrides};
    const addresses = {...target.addresses};
    for (const register of profile.registers.filter((r) => r.group === group)) {
        const override = source?.overrides?.[register.name];
        if (override !== undefined)
            overrides[register.name] = override;
        const address = source?.addresses?.[register.name];
        if (address !== undefined)
            addresses[register.name] = address;
    }
    return {
        ...target,
        groups: {...target.groups, [group]: enabled},
        overrides,
        ...(Object.keys(addresses).length ? {addresses} : {})
    };
}

// The register names of the software energy meter (kWh, per function device) and the
// live power draw (W, non-zero only on the currently active function). Neither is a
// Modbus register — they are derived in the connection's energy allocator — so they
// are excluded from the register-table reconciliation in syncCapabilities().
// The meter may carry a sub-capability id because the manifest's `energy` block points
// Homey at it explicitly (meterPowerImportedCapability). Live power has no such setting —
// Homey's real-time consumption reads the *base* `measure_power` id — so this must stay
// un-suffixed.
export const METER_CAPABILITY = "meter_power.total";
export const ACTIVE_POWER_CAPABILITY = "measure_power";

// The energy pair, in the order devices carry it. Exported so the selection plumbing
// can treat these two names like registers even though they aren't in the table.
export const ENERGY_CAPABILITIES = [METER_CAPABILITY, ACTIVE_POWER_CAPABILITY];

// Main's on/off is not a register: the pump exposes no "powered off" flag, so it is
// derived from the operating priority. It reuses the bare `onoff` id because that is what
// drives a device's on/off state on the tile; the per-role title is supplied at runtime.
export const PUMP_ACTIVE_CAPABILITY = "onoff";

// Rolling 30-day COP capability ids (values computed on the device from cumulative-counter
// deltas). Not Modbus registers — computed — so, like the energy pair, they are "extras".
export const TOTAL_COP_CAPABILITY = "measure_cop_NIBE.total";
export const FUNCTION_COP_CAPABILITY = "measure_cop_NIBE.rolling";

// The solar device's cumulative-generation meter, declared as exported energy via
// setEnergy() so Homey's Energy tab counts it as production, not consumption.
export const SOLAR_METER_CAPABILITY = "meter_power.solar";

// Litres of 40 °C water the tank can still deliver. Not a Modbus register — the pump reports
// tank temperatures and never a volume — so, like the energy pair and the COP sensors, it is an
// "extra". Unlike them it rides the `hotwater` group rather than `energy`, because that is the
// group its two source sensors live in. See lib/hotwater.ts for what the number means.
export const HOTWATER_VOLUME_CAPABILITY = "measure_volume_NIBE.hotwater_estimate";
// The incoming cold water, °C: the lowest the tank's bottom sensor reached over the last weeks
// (lib/hotwater.ts learnedInletC), one of the estimate's inputs. A reading, so a capability rather
// than a read-only setting (2026-11-14); blank until learned. A sub-id, so Homey never
// takes it for the zone temperature.
export const HOTWATER_INLET_CAPABILITY = "measure_temperature.hotwater_inlet";
// The tank's derived capabilities, in tile order: they ride the same opt-in and group.
export const HOTWATER_TANK_CAPABILITIES = [HOTWATER_VOLUME_CAPABILITY, HOTWATER_INLET_CAPABILITY];

// Heat recovery efficiency of an ERS, in percent, on Main. Not a Modbus register: worked out from
// the extract, supply and outdoor air temperatures (lib/heat-recovery.ts). It has no checkbox of
// its own: it rides its three sources, two of which are opt-in, so it exists exactly where an
// owner has asked for the ERS sensors and always has the readings it needs.
export const HEAT_RECOVERY_CAPABILITY = "measure_percentage_NIBE.heat_recovery";

export function heatRecoverySources(profile: ModelProfile): string[] {
    const sources = profile.heatRecovery;
    return sources ? [sources.extractRegister, sources.supplyRegister, sources.outdoorRegister] : [];
}

// Alarm state on the main device. `alarm_text_NIBE` is the profile's alarm *register* itself
// (the raw code, rendered as text by lib/alarms.ts), so it comes from the register table.
// `alarm_generic` is derived from the same register — Homey's official alarm boolean, so the
// pump gets native alarm treatment in the UI and works with Homey's built-in alarm Flow cards
// — and being derived, it's an "extra".
export const ALARM_ACTIVE_CAPABILITY = "alarm_generic";
export const ALARM_TEXT_CAPABILITY = "alarm_text_NIBE";
export const ALARM_CAPABILITIES = [ALARM_ACTIVE_CAPABILITY];

// The household's day type (working / day off) on the main device: household state, so it
// sits on the device that serves every function. Only while Autopilot hot water is on or test
// running on the pump (`autopilot` below): it is a control over nothing otherwise, and appearing
// unasked on every Main after an update would look broken. The value lives in an app setting
// (lib/autopilot/day-type.ts), not on the device.
export const DAY_TYPE_CAPABILITY = "day_type_NIBE";

// The home's Away on the main device, beside the day type: one switch for every function, shown
// while Autopilot runs for hot water or heating (`away` below). Its end time, when it has one,
// is in the widgets and a Flow token, never in this title: a picker or tile has no room for it.
export const AWAY_CAPABILITY = "boolean_NIBE.away";

// Autopilot heating on the Heating device, only while its Smart mode is Autopilot or a test run
// (`smart` below): what it is doing and why, how far it shifts the outdoor temperature the pump
// sees (and the value fed), the owner's heating mode, and the Away temperature (Away itself is
// Main's). Comfort itself is the thermostat.
// Insights titles are snapshotted on first add, so these names and titles are final.
export const AUTOPILOT_STATUS_CAPABILITY = "autopilot_status_NIBE";
export const AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY = "target_temperature.autopilot_away";
export const AUTOPILOT_FED_CAPABILITY = "measure_temperature.autopilot_fed";
export const AUTOPILOT_SHIFT_CAPABILITY = "autopilot_shift_NIBE";
/** The real outdoor temperature Autopilot plans with: while it feeds BT1, the pump's own outdoor
 *  reading shows the value fed, so this is the only tile with the weather outside. */
export const AUTOPILOT_OUTDOOR_CAPABILITY = "measure_temperature.autopilot_outdoor";
// The heating mode is not among them: it is set in Heating setup and kept in the device's store
// (device.ts heatingRange).
export const AUTOPILOT_HEATING_CAPABILITIES = [AUTOPILOT_STATUS_CAPABILITY,
    AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY, AUTOPILOT_OUTDOOR_CAPABILITY,
    AUTOPILOT_SHIFT_CAPABILITY, AUTOPILOT_FED_CAPABILITY];
/** Calculated readings that are advanced, as `advanced` is on a register: Insights only once added.
 *  Autopilot adds both while it runs, so there is a history to look back at. The values themselves
 *  do not depend on it. Without Autopilot, Incoming water can be added in Repair. */
export const ADVANCED_EXTRAS = [HOTWATER_INLET_CAPABILITY, AUTOPILOT_FED_CAPABILITY];


// Main's on/off is pinned ON (the pump is always operating), so it reads simply as "On".
export function pumpActiveTitle(): {en: string; sv: string; de: string; nl: string; no: string; da: string} {
    return {en: "On", sv: "På", de: "Ein", nl: "Aan", no: "På", da: "Til"};
}

// The mirrors this model declares for a role. See `mirrors` on ModelProfile: a bare capability
// carrying a register's value so Homey's own features (the thermostat tile, Climate) can see it.
export function mirrorsForRole(profile: ModelProfile, role: Role): CapabilityMirror[] {
    return (profile.mirrors ?? []).filter((mirror) => mirror.role === role);
}

export function roomThermostatActive(profile: ModelProfile, read: (name: string) => number | undefined): boolean {
    const config = profile.roomThermostat;
    if (!config) return false;
    const sensor = read(config.sensor), target = read(config.target);
    return read(config.enabled) === 1 && sensor !== undefined && sensor >= 5 && sensor <= 40
        && target !== undefined && target >= 5 && target <= 30;
}

export function deviceClass(profile: ModelProfile, role: Role, selection?: Selection | null): string {
    return role === 'heating' && profile.roomThermostat
        ? (selection?.roomThermostat && selection.groups.heating !== false
            && selection.overrides[profile.roomThermostat.sensor] !== false
            && selection.overrides[profile.roomThermostat.target] !== false ? 'thermostat' : 'heater') : roleClass[role];
}

// The mirror that publishes a given capability on a role, if any.
export function mirrorFor(
    profile: ModelProfile, role: Role, capability: string
): CapabilityMirror | undefined {
    return mirrorsForRole(profile, role).find((mirror) => mirror.capability === capability);
}

// Which derived energy/COP capabilities this pump can actually produce a value for, given
// which registers answered during detection. `read(name)` reports whether a register was read
// (callers pass `() => true` when there is no detection data, preserving the "assume
// everything" default used throughout the selection machinery).
//
// This exists because "is the energy group supported?" is not one question. The group's
// registers have different dependencies, and on an S320 most of them read while the one the
// energy pair actually needs — the power source — does not. Detection used to ask only
// whether *any* energy register read, so it offered the energy pair and the COP on hardware
// that can never populate them, and the devices were created carrying capabilities that
// stayed permanently empty.
export function extraCapabilitySupport(
    profile: ModelProfile, role: Role,
    sample: (name: string) => {read: boolean; moved: boolean; value?: number} | undefined
): Record<string, boolean> {
    const read = (name: string) => sample(name)?.read ?? false;
    // The pump's electrical draw. Everything the allocator produces depends on it.
    //
    // S keeps its nonzero check: register 2727 "Current power" answers 31/31 reads on an S1155 and
    // stays at 0 straight through a 3.3 kW compressor run, because it belongs to the external
    // energy-meter accessory. Same reasoning as `inRange`'s "exactly 0 means missing sensor".
    // Profiles with native compressor/addition inputs may accept idle zero readings. This
    // recommends a feature, not a guarantee of an active source; all group members must read.
    const usablePower = (name: string) => {
        const probe = sample(name);
        return !!probe?.read && (profile.detection.powerMayBeIdle
            || probe.moved || (probe.value ?? 0) !== 0);
    };
    const powerOk = profile.role.powerSources.some((group) => group.every(read) && group.some(usablePower));
    // The lifetime counters behind Main's Total COP — deliberately independent of the power
    // source, which is why Total COP still works on a model with no readable power register.
    const {totalProductionRegister, totalConsumptionRegister} = profile.role;
    const totalsOk = !!totalProductionRegister && !!totalConsumptionRegister
        && read(totalProductionRegister) && read(totalConsumptionRegister);
    // A function's COP needs the used energy (allocator → power source) and its own delivered
    // energy counter.
    const produced = profile.role.producedRegisterForRole[role];
    // The hot water estimate needs both tank sensors and the delivered-energy counter it
    // calibrates against — deliberately independent of the power source, like Total COP, since
    // none of the three come from the allocator.
    const tank = profile.hotwaterTank;
    const tankOk = role === 'hotwater' && !!tank
        && read(tank.topRegister) && read(tank.lowerRegister) && !!produced && read(produced);
    const support: Record<string, boolean> = {
        [METER_CAPABILITY]: powerOk,
        [ACTIVE_POWER_CAPABILITY]: powerOk,
        [TOTAL_COP_CAPABILITY]: totalsOk,
        [FUNCTION_COP_CAPABILITY]: powerOk && !!produced && read(produced),
        [HOTWATER_VOLUME_CAPABILITY]: tankOk,
        [HOTWATER_INLET_CAPABILITY]: tankOk,
        [HEAT_RECOVERY_CAPABILITY]: role === 'main' && !!profile.heatRecovery
            && heatRecoverySources(profile).every(read)
    };
    // A mirror is exactly as supported as the register behind it — offering a thermostat dial
    // for a pool the pump never reported would be a control over nothing.
    for (const mirror of mirrorsForRole(profile, role))
        support[mirror.capability] = read(mirror.register);
    return support;
}

// Everything a role COULD carry, ignoring whether the user has opted in yet. Used for the things
// that must cover the superset — per-instance capability options, and deciding which extras
// detection found unsupported — where missing an entry causes a real bug rather than a hidden
// feature (an option-less capability makes getCapabilityOptions() throw "Invalid Capability").
export function possibleExtraCapabilities(profile: ModelProfile, role: Role): string[] {
    return buildExtraCapabilities(profile, role, null, true, true, true);
}

/** `smart` is the Smart mode that decides this role's Autopilot capabilities: its own for a
 *  function, hot water's for Main (the day type). `away`: whether Main carries Away, which any
 *  running Autopilot needs; by default whether `smart` runs. */
export function extraCapabilities(profile: ModelProfile, role: Role, selection?: Selection | null, smart: SmartMode = 'off',
    away = autopilotRuns(smart)): string[] {
    return buildExtraCapabilities(profile, role, selection ?? null, false, autopilotRuns(smart), away);
}

function buildExtraCapabilities(
    profile: ModelProfile, role: Role, selection: Selection | null, superset: boolean, autopilot: boolean, away: boolean
): string[] {
    // The energy-group extras all follow the same rule: an explicit per-capability override
    // wins, then the group toggle, then "on". A missing selection means everything is enabled
    // (the upgrade path for devices paired before selections existed).
    const enabled = (name: string) =>
        selection?.overrides?.[name] ?? selection?.groups?.energy ?? true;
    // The hot water estimate is the one extra that does NOT ride the energy group: its two
    // source sensors are hotwater registers, so a user who switched hot water off should lose it
    // and a user who switched energy off should not.
    const hotwaterEnabled = (name: string) =>
        selection?.overrides?.[name] ?? selection?.groups?.hotwater ?? true;
    // Opt-in, unlike every other extra, and `selection.hotwater` is the opt-in.
    //
    // The capability is blank until the app has watched a couple of the pump's hot water charges,
    // which is honest but looks broken if it simply appears on an existing device after an app
    // update — the owner never asked for it and has no idea why it is empty. `selection.hotwater`
    // is written by the tank picker in pairing and in Repair, so its presence means the user has
    // actually been shown what this is. A device that predates the feature has no such key and
    // gets nothing until they run Repair.
    //
    // A chosen tank is the opt-in, and it is now load-bearing rather than an accelerant: working
    // the volume out from delivered energy was tested against real hardware and does not survive
    // it (a 176 L tank measured 436 L, because water drawn during a charge is indistinguishable
    // from tank volume). "none" means the owner declined, so there is no volume and no estimate.
    const tankConfigured = superset
        || (!!selection?.hotwater && typeof selection.hotwater.litres === 'number');
    const tankCaps = role === "hotwater" && profile.hotwaterTank && tankConfigured
        ? HOTWATER_TANK_CAPABILITIES.filter((name) => ADVANCED_EXTRAS.includes(name)
            ? superset || selection?.overrides?.[name] === true : hotwaterEnabled(name))
        : [];
    // Mirrors ride the selection of the register they copy, not their own: they are the same
    // value, so a user who switched the source off must not still get a dial for it.
    const mirrored = mirrorsForRole(profile, role)
        .filter((mirror) => {
            if (!superset && profile.roomThermostat?.target === mirror.register && !selection?.roomThermostat)
                return false;
            const source = profile.registerByName[mirror.register];
            return source && isRegisterEnabled(source, selection ?? null, profile.pickerPrimary);
        })
        .map((mirror) => mirror.capability);
    // Solar carries no allocator energy pair and no COP — its two Modbus registers
    // (measure_power.i2176_solar_current + meter_power.solar) cover it. Note the first is a
    // *register*, not ACTIVE_POWER_CAPABILITY; it used to be named the bare `measure_power`,
    // which is exactly the collision that rename fixed.
    //
    // It does still get its mirror. Homey Energy reads live power from the *bare* `measure_power`
    // id and nothing else: the energy object can redirect the cumulative meter to a
    // sub-capability (meterPowerExportedCapability, set for solar in device.ts), but there is no
    // equivalent key for measure_power. So without the mirror a solar device appears in the
    // Energy tab with its kWh meter and no production reading at all — which is what shipped
    // from 0.9.16 until it was reported.
    if (role === "solar")
        return mirrored;
    // A COP/energy extra is only meaningful if the pump exposes the source registers it is
    // derived from. On S all are present (identical to before); on a fixed-speed F with no
    // consumed-power source they drop out cleanly.
    const hasConsumedPower = profile.role.powerSources.length > 0;
    const hasTotalCounters = !!profile.role.totalProductionRegister
        && !!profile.role.totalConsumptionRegister;
    if (role === "main") {
        // Main carries the energy pair too, but its slice is standby/idle draw (allocated
        // when the pump priority is Off) — titled "Idle energy"/"Idle power". Plus the
        // Total COP. All live in the energy group.
        const caps = [PUMP_ACTIVE_CAPABILITY];
        // Derived alarm state + description, riding the alarm group (where the alarm
        // register itself lives), when the model declares an alarm register.
        if (profile.alarm && (selection?.groups?.alarm ?? true))
            caps.push(...ALARM_CAPABILITIES);
        if (hasConsumedPower)
            caps.push(...ENERGY_CAPABILITIES.filter(enabled));
        if (hasTotalCounters && enabled(TOTAL_COP_CAPABILITY))
            caps.push(TOTAL_COP_CAPABILITY);
        if (profile.autopilotHotwater && autopilot)
            caps.push(DAY_TYPE_CAPABILITY);
        if ((profile.autopilotHotwater || profile.autopilotFeed) && away)
            caps.push(AWAY_CAPABILITY);
        // On wherever all three of its sources are, and nowhere else: no checkbox and no override
        // of its own, so there is no stored "off" to go stale when an ERS is fitted later.
        if (profile.heatRecovery && (superset || heatRecoverySources(profile).every((name) => {
            const source = profile.registerByName[name];
            return !!source && isRegisterEnabled(source, selection, profile.pickerPrimary);
        })))
            caps.push(HEAT_RECOVERY_CAPABILITY);
        return [...caps, ...mirrored];
    }
    // Function roles: the tile on/off is a real register (the "Allow X" enable capability), so
    // there is no derived on/off extra here — just the energy pair + rolling COP, following the
    // power source and the energy selection.
    // Mirrors are independent of the energy machinery — a pool thermostat has nothing to do with
    // whether the pump exposes a power source — so they survive this early return.
    // The tank estimate survives this early return alongside mirrors: it is derived from the
    // pump's own sensors and delivered-energy counter, not from the allocator, so a model with
    // no readable power register still gets it.
    const autopilotCaps = role === "heating" && profile.autopilotFeed && autopilot ? AUTOPILOT_HEATING_CAPABILITIES : [];
    if (!hasConsumedPower)
        return [...autopilotCaps, ...tankCaps, ...mirrored];
    const energyCaps = ENERGY_CAPABILITIES.filter(enabled);
    // Rolling COP needs the used energy (from the allocator, energy group) alongside the
    // function's produced register — offer it whenever the energy pair is present and the
    // function has a produced register.
    const hasProduced = !!profile.role.producedRegisterForRole[role];
    return energyCaps.length && hasProduced && enabled(FUNCTION_COP_CAPABILITY)
        ? [...autopilotCaps, ...energyCaps, FUNCTION_COP_CAPABILITY, ...tankCaps, ...mirrored]
        : [...autopilotCaps, ...energyCaps, ...tankCaps, ...mirrored];
}

// Read the role off a device's `data`. Defaults to "main" defensively; every device
// paired by this driver carries an explicit role.
export function roleOf(data: any): Role {
    return (data?.role ?? "main") as Role;
}

// Registers this role is responsible for, filtered by the user's feature selection.
// Drives capability sync, polling and flow-card autocompletes so each device only ever
// touches its own registers.
// Registers come back on their *resolved* addresses, so polling, the register dump and the
// flow autocompletes all follow a relocated register without knowing it moved. Writes resolve
// separately, at the moment of the write (see NibePumpDevice.writeRegister) — a capability
// listener is registered once at init and closes over its register, so resolving there would
// keep writing to the old address after a repair changed it.
// What a device's capability list should become, and how to get there from what it has now.
//
// Split out of NibePumpDevice.syncCapabilities() so it can be tested: the method itself is a
// private member of a Homey.Device subclass and needs the SDK runtime to exist, which is why the
// upgrade path every existing user passes through had no test at all. The decision is pure — the
// method keeps only the SDK calls and the failure reporting.
//
// `toRemove` is what makes dropping a register from the table self-cleaning on running devices:
// anything the device carries that is no longer wanted goes, including capabilities whose
// register no longer exists anywhere.
export function capabilitySyncPlan(
    profile: ModelProfile, role: Role, selection: Selection | null | undefined, current: string[], smart: SmartMode = 'off',
    away = autopilotRuns(smart)
): {registers: Register[]; extras: string[]; wanted: string[]; toAdd: string[]; toRemove: string[]} {
    const hidden = new Set(hiddenBySmartMode(profile, role, smart));
    const effective = withAutopilotInputs(profile, role, selection, smart);
    const registers = registersForRole(profile, role, effective).filter((r) => !hidden.has(r.name));
    const extras = extraCapabilities(profile, role, effective, smart, away);
    const wanted = [...registers.map((r) => r.name), ...extras];
    const wantedSet = new Set(wanted);
    const has = new Set(current);
    return {
        registers, extras, wanted,
        toAdd: wanted.filter((name) => !has.has(name)),
        toRemove: current.filter((name) => !wantedSet.has(name)),
    };
}

/** What a running Autopilot acts on, kept on its device whatever the feature selection says, so
 *  the owner can always see it (and its Insights): hot water's tank and settings; heating's
 *  readings and settings on the Heating device. Readings it takes from Main (compressor speed,
 *  brine, total power) stay Main's own choice. Pure. */
export function autopilotInputs(profile: ModelProfile, role: Role, smart: SmartMode): string[] {
    if (!autopilotRuns(smart)) return [];
    const hot = profile.autopilotHotwater;
    if (role === 'hotwater' && hot)
        return [...new Set([...Object.values(hot.tank).filter((n): n is string => !!n), hot.power, hot.more, hot.demandMode, ...Object.values(hot.stops), hot.largeStop, ...hot.largeStart ? [hot.largeStart] : [],
            ...profile.hotwaterTank ? [HOTWATER_INLET_CAPABILITY] : []])];
    const heat = profile.autopilotHistory;
    if (role !== 'heating' || !heat) return [];
    const groups = new Set<string>(roleGroups.heating);
    return [...new Set([...Object.values(heat.numeric), ...Object.values(heat.controls ?? {})] as string[])].filter((name) => {
        const r = profile.registerByName[name];
        return r && !r.internal && groups.has(r.group) && (!r.role || r.role === 'heating');
    });
}

/** The selection as a running Autopilot sees it: its inputs switched on whatever the owner ticked.
 *  The stored selection is left alone, so turning Autopilot off brings back the owner's choice, and
 *  the order of setup does not matter (features first, Autopilot later). Pure. */
export function withAutopilotInputs(profile: ModelProfile, role: Role, selection: Selection | null | undefined,
    smart: SmartMode): Selection | null | undefined {
    const inputs = autopilotInputs(profile, role, smart);
    if (!selection || !inputs.length) return selection;
    const overrides = {...selection.overrides};
    for (const name of inputs) overrides[profile.pickerPrimary[name] ?? name] = true;
    return {...selection, overrides};
}

/** A function's SPA controls while Autopilot runs it: one control per function, so the SPA tiles
 *  go while Autopilot holds it and come back with Off or SPA. Still polled (wantedRegisters), so
 *  the pump turning SPA on is still seen. */
export function hiddenBySmartMode(profile: ModelProfile, role: Role, smart: SmartMode): string[] {
    const controls = profile.spaSwitches?.controls;
    if (!controls || !autopilotRuns(smart)) return [];
    return controls[role as SmartFunction] ?? [];
}

export function registersForRole(profile: ModelProfile, role: Role, selection: Selection | null | undefined): Register[] {
    const groups = new Set<GroupId>(roleGroups[role]);
    return withResolvedAddresses(profile.registers.filter((register) =>
        !register.internal
        && (profile.roomThermostat?.target !== register.name || !!selection?.roomThermostat)
        && groups.has(register.group)
        && (!register.role || register.role === role)
        && isRegisterEnabled(register, selection, profile.pickerPrimary)), selection);
}

// All registers of a role regardless of selection — used to register capability
// listeners up front so a capability enabled later via repair works without a restart.
export function roleRegisters(profile: ModelProfile, role: Role): Register[] {
    const groups = new Set<GroupId>(roleGroups[role]);
    return profile.registers.filter((register) =>
        !register.internal && groups.has(register.group) && (!register.role || register.role === role));
}

// Suggested device names, shown in pairing. Generic across models (the driver name
// distinguishes S from F).
export const roleNames: Record<Role, Record<string, string>> = {
    main: {en: "Nibe Main", sv: "Nibe Main", de: "Nibe Zentrale", nl: "Nibe Hoofdunit", no: "Nibe Hovedenhet", da: "Nibe Hovedenhed"},
    heating: {en: "Nibe Heating", sv: "Nibe Värme", de: "Nibe Heizung", nl: "Nibe Verwarming", no: "Nibe Oppvarming", da: "Nibe Varme"},
    hotwater: {en: "Nibe Hot Water", sv: "Nibe Varmvatten", de: "Nibe Warmwasser", nl: "Nibe Warm water", no: "Nibe Varmtvann", da: "Nibe Varmt vand"},
    pool: {en: "Nibe Pool", sv: "Nibe Pool", de: "Nibe Pool", nl: "Nibe Zwembad", no: "Nibe Basseng", da: "Nibe Pool"},
    cooling: {en: "Nibe Cooling", sv: "Nibe Kyla", de: "Nibe Kühlung", nl: "Nibe Koeling", no: "Nibe Kjøling", da: "Nibe Køling"},
    solar: {en: "Nibe Solar", sv: "Nibe Solceller", de: "Nibe Solar", nl: "Nibe Zonnepanelen", no: "Nibe Solceller", da: "Nibe Solceller"}
};

// The Homey Energy-tab meter for a function = electricity this function has used since the
// device was added (from the allocator). Titled "Energy used" to read clearly next to the
// "Energy delivered" produced meter and the rolling COP on the same device.
export function energyTitle(role: Role): {en: string; sv: string} {
    return role === 'main'
        ? {en: "Idle energy", sv: "Tomgångsenergi"}
        : {en: "Energy used", sv: "Använd energi"};
}

export function powerTitle(role: Role): {en: string; sv: string} {
    return role === 'main'
        ? {en: "Idle power", sv: "Tomgångseffekt"}
        : {en: "Current power", sv: "Momentan effekt"};
}

// Per-instance capabilitiesOptions for the non-register "extra" capabilities (the energy pair,
// the COP sensors, main's derived on/off). They share one capability id across role devices but
// need a role-specific title, which the compose file can't express — so both the device
// (runtime) and the pairing template use this single source. Returning them at pairing time is
// what stops getCapabilityOptions() throwing "Invalid Capability" for the COP sensors.
export function mirrorOptions(
    profile: ModelProfile, role: Role, name: string
): any | undefined {
    return mirrorFor(profile, role, name)?.options;
}

export function extraCapabilityOptions(role: Role, name: string, profile?: ModelProfile): any {
    if (profile?.estimatedEnergy && [METER_CAPABILITY, ACTIVE_POWER_CAPABILITY, FUNCTION_COP_CAPABILITY].includes(name)) {
        const options = extraCapabilityOptions(role, name);
        const prefixes: Record<string, string> = {en: 'Experimental: ', sv: 'Experimentell: ',
            de: 'Experimentell: ', nl: 'Experimenteel: ', no: 'Eksperimentell: ', da: 'Eksperimentel: '};
        return {...options, title: Object.fromEntries(Object.entries(prefixes).map(([lang, prefix]) =>
            [lang, prefix + (options.title[lang] ?? options.title.en)]))};
    }
    // One decimal, like every other kWh figure in the app. Left to Homey's default this rendered
    // the raw accumulator to three places on the tile while the delivered-energy meters beside it
    // showed none — the same quantity, three different precisions.
    if (name === METER_CAPABILITY)
        return {title: energyTitle(role), decimals: 1};
    if (name === ACTIVE_POWER_CAPABILITY)
        return {title: powerTitle(role), decimals: 0};
    // Not settable: the pump has no whole-pump on/off command, so this exists only to give the
    // tile an on state and is pinned there. Declared settable it was offered as a quick action
    // called "On", which did nothing but throw when pressed.
    if (name === PUMP_ACTIVE_CAPABILITY)
        return {title: pumpActiveTitle(), uiComponent: null, setable: false};
    if (name === ALARM_ACTIVE_CAPABILITY)
        return {title: {en: "Alarm active", sv: "Larm aktivt", de: "Alarm aktiv",
                        nl: "Alarm actief", no: "Alarm aktivt", da: "Alarm aktiv"}};
    if (name === ALARM_TEXT_CAPABILITY)
        return {title: {en: "Alarm", sv: "Larm", de: "Alarm", nl: "Alarm", no: "Alarm", da: "Alarm"}};
    if (name === TOTAL_COP_CAPABILITY)
        return {title: {en: "Total COP (30-day)", sv: "Total COP (30 dagar)"}, decimals: 2};
    if (name === FUNCTION_COP_CAPABILITY) {
        const titles: Partial<Record<Role, {en: string; sv: string}>> = {
            heating: {en: "Heating COP (30-day)", sv: "Värme COP (30 dagar)"},
            hotwater: {en: "Hot water COP (30-day)", sv: "Varmvatten COP (30 dagar)"},
            pool: {en: "Pool COP (30-day)", sv: "Pool COP (30 dagar)"},
            cooling: {en: "Cooling COP (30-day)", sv: "Kyla COP (30 dagar)"}
        };
        return {title: titles[role] ?? {en: "COP (30-day)", sv: "COP (30 dagar)"}, decimals: 2};
    }
    // One decimal. Not because the estimate is accurate to 0.1 L — it reads two sensors and
    // interpolates between them — but because the figure moves slowly enough that whole litres
    // made it look stuck: idle drift is ~1 K/h on the top sensor, which is one whole litre every
    // twenty minutes or so. A decimal makes a draw visible as it happens.
    if (name === AUTOPILOT_STATUS_CAPABILITY)
        return {title: {en: "Autopilot", sv: "Autopilot", de: "Autopilot", nl: "Autopilot", no: "Autopilot", da: "Autopilot"}};
    if (name === AWAY_CAPABILITY)
        return {title: {en: "Away", sv: "Borta", de: "Abwesend", nl: "Afwezig", no: "Borte", da: "Fraværende"}};
    if (name === AUTOPILOT_AWAY_TEMPERATURE_CAPABILITY)
        return {title: {en: "Away temperature", sv: "Bortatemperatur", de: "Abwesenheitstemperatur", nl: "Afwezigheidstemperatuur",
                        no: "Bortetemperatur", da: "Fraværstemperatur"},
                // A setting, not a reading: nothing to chart.
                setable: true, min: 10, max: 25, step: 0.5, decimals: 1, preventInsights: true};
    if (name === AUTOPILOT_FED_CAPABILITY)
        return {title: {en: "Outdoor temperature sent (BT1)", sv: "Utetemperatur som skickas (BT1)", de: "Gesendete Außentemperatur (BT1)",
                        nl: "Verzonden buitentemperatuur (BT1)", no: "Utetemperatur som sendes (BT1)", da: "Sendt udetemperatur (BT1)"},
                // No tile: while Autopilot feeds, "Outdoor temperature (BT1)" shows the same value. Kept
                // for its Insights log, which the savings card reads to find the hours that ran live.
                decimals: 1, uiComponent: null};
    if (name === AUTOPILOT_OUTDOOR_CAPABILITY)
        return {title: {en: "Outdoor temperature measured", sv: "Uppmätt utetemperatur", de: "Gemessene Außentemperatur",
                        nl: "Gemeten buitentemperatuur", no: "Målt utetemperatur", da: "Målt udetemperatur"},
                decimals: 1};
    if (name === AUTOPILOT_SHIFT_CAPABILITY)
        return {title: {en: "Outdoor temperature shift (BT1 offset)", sv: "Förskjutning av utetemperatur (BT1-offset)",
                        de: "Verschiebung der Außentemperatur (BT1-Offset)", nl: "Verschuiving buitentemperatuur (BT1-offset)",
                        no: "Forskyvning av utetemperatur (BT1-offset)", da: "Forskydning af udetemperatur (BT1-offset)"},
                // No tile: the measured and the sent temperature say it. Kept in Insights.
                decimals: 1, uiComponent: null};
    if (name === DAY_TYPE_CAPABILITY)
        return {title: {en: "Day type", sv: "Dagtyp", de: "Tagestyp", nl: "Dagtype", no: "Dagtype", da: "Dagtype"}};
    if (name === HOTWATER_VOLUME_CAPABILITY)
        return {title: {en: "Hot water available", sv: "Tillgängligt varmvatten",
                        de: "Verfügbares Brauchwasser", nl: "Beschikbaar warmtapwater",
                        no: "Tilgjengelig varmtvann", da: "Tilgængeligt varmt vand"},
                decimals: 1};
    if (name === HOTWATER_INLET_CAPABILITY)
        return {title: {en: "Incoming water", sv: "Inkommande vatten", de: "Zulaufwasser",
                        nl: "Inkomend water", no: "Innkommende vann", da: "Indgående vand"},
                decimals: 1};
    if (name === HEAT_RECOVERY_CAPABILITY)
        return {title: {en: "Heat recovery", sv: "Värmeåtervinning", de: "Wärmerückgewinnung",
                        nl: "Warmteterugwinning", no: "Varmegjenvinning", da: "Varmegenvinding"},
                decimals: 0};
    return undefined;
}
