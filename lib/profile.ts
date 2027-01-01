import {SpaSwitches} from './autopilot/smart-mode';
import {Dir, GroupId, Register, buildPickerPrimary, buildRegisterByName} from './registers';
import type {AlarmSeries} from './alarms';
import type {Role} from './roles';
import type {DiagnosticConfig} from './diagnostic-capture';

// Everything that differs between pump models (S vs F). The engine (connection, detection,
// discovery, device/driver bases) is generic and reads all model-specific data from here, so
// a new model is a new profile + register table + compose files, not new engine code.

// Helpers passed to the detection plausibility heuristics: `value(name)` is the last sampled
// numeric value (or undefined if the register never read), `inRange` is the common "read a
// non-zero value inside a sane band" test (exactly 0 is treated as a missing sensor).
export interface PlausibleHelpers {
    value: (name: string) => number | undefined;
    inRange: (name: string, min: number, max: number) => boolean;
}

export interface RoleConfig {
    // Operating-priority register (what the pump is producing) and the raw value meaning idle.
    // Used to attribute energy to a function device and to derive main's on/off. Optional: a
    // model without a priority register gets no energy split.
    priorityRegisterName?: string;
    priorityRawOff: number;

    // How to read the pump's total instantaneous power (watts), which the allocator
    // integrates into per-function kWh. Ordered list of *alternative* source groups: the
    // registers within one group are summed (inverter F needs compressor + electric
    // addition), and the first group that actually reads wins.
    //
    // Alternatives rather than one flat list because no single register works across the
    // range: S1155/S1255, S1156/S1256 and S735 expose 2166, while S320/S325, S330/S332 and
    // S2125 do not and must fall back to the energy log's 2305. A pump can carry both, so
    // summing them all would double-count — hence "first group that reads", not "sum".
    //
    // Empty on fixed-speed F → the allocator is skipped and the energy/COP extras drop out.
    powerSources: string[][];

    // Where the *live* power figure on each tile comes from, when that should not be the same
    // register the meters integrate. Both jobs used one chain until 0.9.13, which forced a
    // choice between a meter that matches the pump's books and a tile that reacts.
    //
    // They are different jobs. Homey is told which capability is the meter
    // (`meterPowerImportedCapability`), so it never derives the total from the live figure or
    // checks one against the other — nothing is made inconsistent by sourcing them separately.
    //
    // On S the meter integrates 2305, whose lag is irrelevant over an hour and whose total
    // matches myUplink, while the tile reads 2166, which is unfiltered: measured on a ramp,
    // 2305 said 920 W where 2166 said 1621 W, so a tile on 2305 would show about half the real
    // draw through every compressor start.
    //
    // Omitted → the tile uses whatever the meter is integrating. Falls back to that per poll
    // too, if none of these answer.
    displayPowerSources?: string[][];

    // The order capabilities appear in on each device, as a list of register names per role.
    //
    // Kept here rather than by reordering the register table, because entries there carry long
    // comment blocks explaining what was measured and why, and moving lines would orphan them
    // from the registers they document. This is the one place the intended reading order is
    // legible end to end.
    //
    // Anything not listed keeps its table position, after everything that is listed — so a new
    // register appears at the end of its group rather than in an arbitrary spot, and the list
    // never has to be exhaustive.
    displayOrder?: Partial<Record<Role, string[]>>;


    // Lifetime cumulative production/consumption counters feeding main's Total COP. Absent on
    // models that don't expose them → main carries no Total COP.
    totalProductionRegister?: string;
    totalConsumptionRegister?: string;

    // The delivered-energy register whose rolling delta is a function device's COP numerator.
    producedRegisterForRole: Partial<Record<Role, string>>;

    // Raw priority value → the device its energy is charged to.
    priorityToRole: Record<number, Role>;

    // The capability that is each role device's primary on/off (the tile control). Function
    // roles map to their "Allow X" enable register (Allow heating, Allow hot water, …) so the
    // tile turns that function on/off; Main maps to the bare `onoff` (pinned ON — the pump is
    // always operating). Listed first in the pairing template so Homey uses it as the tile
    // on/off. Roles without an entry have no dedicated on/off control.
    primaryOnoff?: Partial<Record<Role, string>>;

    // Registers to reset (write their off value) when the raw operating priority transitions
    // between specific values — e.g. clear the one-time "More hot water" boost once the pump
    // leaves hot water (20) for idle (10), so the toggle doesn't stay on after it's delivered.
    resetOnPriorityChange?: {from: number; to: number; register: string}[];

    // Registers to write off the instant a bool register is switched off *from Homey* — the
    // complement to resetOnPriorityChange above, which only fires once the pump itself decides
    // it's done. Disabling hot water mid-boost never makes that transition on its own (the pump
    // never naturally arrives at "hot water -> idle" because Homey cut it off first), so without
    // this the boost is left running with nothing to cancel it.
    clearOnDisable?: {register: string; clears: string[]}[];
}

// Text in both supported languages, following the same {en, sv} convention the register table
// uses for `info`.
export interface LocalizedText {
    en: string;
    sv: string;
    de?: string;
    nl?: string;
    no?: string;
    da?: string;
}

// One register read to work out *why* the pump changed what it is producing. Never a
// capability — these exist only to be interpreted.
export interface ReasonInput {
    address: number;
    direction: Dir;
    scale?: number;
    size?: 16 | 32;
}

// Scratch memory a model's rules can write at one priority change and read back at the next.
// Values only — the engine never looks inside, it just keeps the bag alive.
export type ReasonState = Record<string, string | number | undefined>;

/** A ReasonState key: Autopilot hot water's own reason for switching on More hot water, in the
 *  owner's language, noted just before its write (`AUTOPILOT_HOTWATER_NOTE + 'At'` is when, `+ 'For'` how
 *  long it holds, ms, if not the model's own limit). */
export const AUTOPILOT_HOTWATER_NOTE = 'autopilotHotwater';

export interface ReasonContext {
    // Raw priority codes before and after the change, and the roles they map to.
    from?: number;
    to?: number;
    role: Role;
    previousRole?: Role;
    // A named input's value, scaled and sign-corrected; undefined if it didn't read (accessory
    // not fitted, register absent on this model) — every rule must tolerate that.
    v(id: string): number | undefined;
    // Mutable, and it has to be: what STARTED a run is often unreadable by the time the run
    // ends. "More hot water" (697) is the case in point — the profile's reset rule clears it the
    // moment the pump goes hot water -> idle, and writes jump the wire queue ahead of the reads
    // this explanation makes, so the boost that caused a charge is routinely gone before the
    // charge can be explained. A rule records the trigger at the start and reads it back here.
    //
    // Lives for the life of the connection, so it is empty after an app restart — a rule must
    // still stand up with nothing in it (the pump was mid-charge and nobody watched it start).
    state: ReasonState;
}

// Nibe exposes no "why did it do that" register — the control logic is internal. But the
// *inputs* to the decision are readable (degree minutes against the compressor start
// threshold, tank temperature against the hot-water start point, outdoor temperature against
// the heating cut-off), so a model can reconstruct the reason and state it in a sentence.
//
// The engine reads `inputs` on demand at the moment of a change — not every poll, so this
// costs nothing steady-state — and passes them to `explain()`. All the pump semantics live in
// `explain()`; the engine knows nothing about degree minutes. Returning undefined means "no
// better explanation than the priority change itself" and the reason is simply omitted.
export interface ReasonConfig {
    inputs: Record<string, ReasonInput>;
    explain(context: ReasonContext): LocalizedText | undefined;
}

export interface DiscoveryProbe {
    direction?: Dir;
    // The register read to verify a Modbus responder is a pump and to label it (outdoor temp).
    address: number;
    scale: number;
    min: number;
    max: number;
}

// One bare capability on one role, carrying the value of a register that has its own name.
// See `mirrors` on ModelProfile for why this exists rather than a second register.
export interface CapabilityMirror {
    role: Role;
    // The bare Homey capability id to publish under, e.g. "target_temperature".
    capability: string;
    // The register whose value it mirrors. Must belong to this role, or the mirror never fills.
    register: string;
    // Per-instance options. Needed because capabilitiesOptions in the compose file is keyed by
    // capability id alone, so a root id shared with another role would otherwise inherit that
    // role's title — a pool dial labelled "Room temperature".
    options: any;
    // Writes to the mirror are forwarded to the source register. Omit for a read-only mirror.
    writable?: boolean;
    // Rejects a write before it reaches the pump, with a message for the user. For a setpoint
    // that is one half of a hysteresis band, where the tile's dial makes an invalid value a
    // single gesture away.
    validate?: (value: number, read: (register: string) => any) => LocalizedText | undefined;
}

export interface ModelProfile {
    // Homey Flow ids are app-global; each additional driver needs its own namespace.
    flowPrefix?: string;
    addressModes?: Record<string, {label: string; addressBase: number}>;
    readOnly?: boolean;
    estimatedEnergy?: boolean;
    // MODBUS 40 accepts FC16 even for a single word; S keeps its verified FC6 path.
    singleWordWriteFunction?: 6 | 16;
    writeReadbackIntervalMs?: number;
    diagnosticTrace?: string[];
    diagnosticSweep?: DiagnosticConfig;
    roomThermostat?: {sensor: string; enabled: string; target: string};
    // Autopilot history (lib/autopilot/history.ts): which register feeds each numeric sample
    // field, plus the priority value that means hot water and the immersion-heater flag.
    autopilotHistory?: {
        numeric: Partial<Record<'ti' | 'te' | 'tsup' | 'tret' | 'tcalc' | 'tbrine' | 'hz' | 'dm' | 'pw'
            | 'qmeter' | 'emeter' | 'pmeter' | 'hcurve' | 'hoffset' | 'supmin' | 'supmax' | 'tset' | 'roomctl', string>>;
        priority: {register: string; hotwater: number; cooling?: number; heating?: number};
        immersion: string;
        // The settings the controller plans with (collector.ts `Controls`): indoor setpoint,
        // operating mode, and the Auto-mode thresholds the actuator keeps clear of.
        controls?: {comfort: string; mode: string; stopHeating?: string; stopAddHeat?: string; startCooling?: string};
    };
    // Autopilot heating's live BT1 feed (lib/autopilot/live.ts): the register it writes, the one
    // that shows what the pump took, Smart price adaption's switches for heating (all on = active),
    // the immersion heater, and room-sensor control's raw holding address (no capability).
    /** `curveOffset`: the heat curve offset setting, which heat curve advice reads and, when the
     *  owner chose it, writes (autopilot/curve-advice.ts). */
    autopilotFeed?: {bt1: string; outdoor: string; spa: string[]; addHeat: string; roomControl?: number; curveOffset?: string;
        /** Lowest supply temperature: lowered while Away (min-supply.ts). */
        minSupply?: string};
    // Smart price adaption's master switch, each function's own and each function's SPA controls:
    // Smart mode (smart-mode.ts) writes the switches, hides the controls while Autopilot runs, and
    // flips a function to SPA when the pump turns its switch on by itself.
    spaSwitches?: SpaSwitches;
    // Hot water Autopilot (lib/autopilot/hotwater-controller.ts): the Hot water device's capabilities
    // for the tank's state, and the stop temperature of each demand mode (56).
    autopilotHotwater?: {
        tank: {litres: string; produced: string; used: string; top: string; aux?: string; charge?: string};
        power: string;
        more: string;
        demandMode: string;
        stops: Record<number, string>;
        largeStop: string;
        /** The Large start (58): read at takeover and put back if the pump lowered it under a stop Autopilot wrote. */
        largeStart?: string;
        /** Allow hot water (195), and Smart price adaption's switches for hot water (every one on
         *  means it is active): Autopilot never fights either. */
        allowed: string;
        spa: string[];
        /** The immersion heater runs (1029), polled for the compressor ceiling; not a capability
         *  of the Hot water device (it serves heating too, so it lives on Main). */
        immersion?: string;
        /** More hot water in hours (697's picker): the legionella run's 6 h boost. */
        moreHours?: string;
        /** What Autopilot takes over while live (hotwater-takeover.ts): Small's start (60),
         *  its stop (64, from `stops`) and periodic hot water (65) are written; its interval (66) and stop (61) are read. */
        takeover?: {startSmall: string; periodic: string; interval: string; periodicStop: string};
    };
    writeRequirements?: Record<string, {register: string; values: number[]; message: LocalizedText}>;
    // Why the pump refuses a setting while another one holds one of `values`. Only looked at after a
    // failed write, so a model that accepts it anyway is never stopped.
    refusedWhile?: Record<string, {register: string; values: number[]; message: LocalizedText}>;
    indoorSensorFeed?: boolean;
    // External power limitation: the registers that pick what the "AUX from Modbus" input does,
    // switch that input and hold the limit. `selected` is the function's code. See power-limit.ts.
    powerLimit?: {function: string; active: string; limit: string; selected: number; since?: string};
    // NIBE wireless and wired room units (THS 10, RMU S40, HTS 40) in the pump's slot table, read
    // as their own Room sensor devices: temperature at `base + 2n`, humidity `humidityOffset`
    // further on, both scaled by `scale`. A slot only counts as a unit when its humidity answers
    // (see docs/room-sensor-devices-plan.md). Undefined: the model has no sensor driver.
    roomSensors?: {base: number; slots: number; humidityOffset: number; scale: number};
    pollDeadlineMs?: number;
    // Opt-in for gateways whose non-broadcast parameters take seconds apiece.
    // At most one background parameter is requested after publishing a frequent poll.
    polling?: {frequent: string[]; backgroundIntervalMs: number};
    registers: Register[];
    registerByName: Record<string, Register>;
    // name -> primary (non-picker twin) name, for picker/sensor pair resolution.
    pickerPrimary: Record<string, string>;

    role: RoleConfig;

    // Default transport; a device may override port/unitId via its settings.
    transport: {port: number; unitId: number};

    // PDU-address offset: the value subtracted from a register's `address` before it goes on
    // the wire. Undefined/0 = the address is used as-is (S's 1-based ids). F uses Nibe
    // ModbusManager numbering, which may need an offset per the gateway.
    addressBase?: number;

    // Optional model/firmware input registers, read once per connect and written to the
    // read-only "Heat pump" settings labels. Addresses are model-specific (S: 1497/1496);
    // omitted on models where they aren't known → the info step is skipped.
    pumpInfo?: {typeAddress?: number; firmwareAddress?: number};

    // The pump's own per-function hourly energy accounting. Each entry names an `internal`
    // register that reports the PREVIOUS COMPLETED HOUR: static within the hour, stepping at
    // :00. The engine watches for the step and hands each function its hour — never
    // differences it within the hour.
    //
    // This is currently observation only. It is the evidence for moving per-function energy off
    // the estimating allocator (measured attributing 1.37 kWh to hot water on a day the pump
    // booked 1.00 kWh for the whole unit) and onto the pump's own books, which match myUplink.
    energyLog?: {
        name: string;
        label: string;
        // Which device the figure belongs to, and which side of its COP. `used` is electricity
        // (including anything the additional heater drew for that function); `produced` is heat
        // or cooling delivered. The engine groups by these to steer each function's meter onto
        // the pump's own books.
        role: Role;
        flow: 'used' | 'produced';
    }[];

    // The register carrying the pump's alarm *number*, plus WHICH numbering scheme it uses.
    // S and F number their alarms differently (the same code means different things), so the
    // series must be named explicitly — see lib/alarms.ts. When set, the main device gains a
    // derived alarm flag, a text description and an "alarm occurred" trigger.
    alarm?: {registerName: string; series: AlarmSeries};

    // How this model explains a change of operating priority — the registers to read and the
    // rules that turn them into a sentence. See ReasonConfig.
    reason?: ReasonConfig;

    // What this model's hot water tank looks like, for the litres-available estimate.
    //
    // The two sensor registers are named rather than hard-coded because they are model data like
    // everything else here — and because which sensors a tank has is exactly what differs between
    // models. A probe of a live S1155-16 found BT5 (address 2014) absent, so S describes two
    // layers; a model with a third would describe three and the maths would follow.
    //
    // `tanks` is the catalogue offered in the pairing/repair dropdown. It only ever makes the
    // measurement converge faster — picking a size supplies the total so a single charge cycle
    // determines the split, instead of waiting for a second, differently shaped one. Omitting the
    // whole field means this model gets no estimate.
    hotwaterTank?: {
        topRegister: string;
        lowerRegister: string;
        tanks: {id: string; litres: number; name: LocalizedText}[];
    };

    // The three air temperatures a heat recovery unit's efficiency is worked out from (see
    // lib/heat-recovery.ts). Named like the tank sensors: which registers they are is model data.
    // Omitting the field means this model gets no efficiency figure.
    heatRecovery?: {
        extractRegister: string;
        supplyRegister: string;
        outdoorRegister: string;
    };

    // Bare capabilities fed from a register that already has a name of its own.
    //
    // Homey's thermostat tile and its Climate view key on the ROOT capability ids
    // (`measure_temperature`, `target_temperature`). In this app a register's name *is* its
    // capability id and names are unique across the table, so those ids can only ever belong to
    // one register — heating's. Any other device that wants the same treatment has to publish a
    // copy under the root id, which is what this is: not a second register, not a second poll,
    // just the same value surfaced twice on one device.
    //
    // A writable mirror also carries the write back to its source register, so the dial on the
    // tile and the named capability underneath stay one setting.
    mirrors?: CapabilityMirror[];

    // Old register name → its current name, for registers this model has renamed since release.
    // A stored selection is keyed by register name, so without this a rename loses the device's
    // per-capability override and — worse — the address detection resolved for it. Kept as model
    // data rather than a one-off migration script, because it is a fact about this register table.
    // See migrateSelection() in lib/registers.ts.
    renamedRegisters?: Record<string, string>;

    detection: {
        passes?: number;
        requestIntervalMs?: number;
        // Recommendation policy only; does not change runtime energy accounting.
        powerMayBeIdle?: boolean;
        // Fallback per-group heuristics for when nothing moved during the sampling window.
        plausible: Partial<Record<Exclude<GroupId, "core">, (helpers: PlausibleHelpers) => boolean>>;
        discoveryProbe: DiscoveryProbe;
    };

    // The driver's compose data, threaded in so the generic driver/device bases don't import a
    // specific driver's JSON.
    compose: {
        capabilities: string[];
        capabilitiesOptions: any;
        actions: any[];
        conditions: any[];
        triggers: any[];
    };
}

// What a driver supplies; the derived catalogs (registerByName, pickerPrimary) are computed
// here so every driver doesn't repeat it.
export type ProfileInput = Omit<ModelProfile, "registerByName" | "pickerPrimary">;

export function makeProfile(input: ProfileInput): ModelProfile {
    return {
        ...input,
        registerByName: buildRegisterByName(input.registers),
        pickerPrimary: buildPickerPrimary(input.registers)
    };
}
