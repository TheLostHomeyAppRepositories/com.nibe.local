import type {Role} from './roles';

// Model-agnostic register types + pure decode helpers + catalog builders. The actual
// `registers` array lives per-driver (drivers/<model>/registers.ts) and is threaded in via
// the ModelProfile — this file only knows the *shape* of a register and how to decode one.

export enum Dir {
    In,
    Out
}

// Feature groups a register can belong to. "core" is always enabled; the rest are
// toggled by the user during pairing/repair with recommendations from detection. Shared
// vocabulary across every pump model.
export const groupIds = [
    "heating",
    "hotwater",
    "pool",
    "cooling",
    "ventilation",
    "groundsource",
    "electrical",
    "solar",
    "alarm",
    "diagnostics",
    "statistics",
    // Carries no registers: the energy meter/power pair is derived by the connection's
    // allocator, not read over Modbus. It's a group so the selection machinery and both
    // pairing views can toggle it like any other feature.
    "energy"
] as const;

export type GroupId = typeof groupIds[number] | "core";

export interface RegisterInfo {
    en: string;
    sv: string;
}

export interface Register  {
    address: number;
    name: string;
    direction: Dir;
    group: GroupId;
    info: RegisterInfo;
    scale?: number
    // Register width in bits. Omitted/16 = a single Modbus word; 32 = a u32/s32 value
    // spanning two consecutive words (low word first, see combineRaw). Nibe's energy and
    // lifetime-counter registers are 32-bit.
    size?: 16 | 32;
    signed?: boolean;
    // Additional unavailable encodings observed for this register; never applied globally.
    unavailableRaw?: number[];
    // A lifetime cumulative counter displayed relative to its value when the device was
    // paired ("since added") rather than as the pump's all-time total. The device captures
    // the first observed value as a baseline (persisted) and subtracts it, so every energy
    // figure in the app reads consistently since-pairing and the per-function meters
    // reconcile with the totals.
    relative?: boolean;
    // Pins a register to one device even though its group is shared across several roles.
    // Used for the per-function energy meters, which live in the shared "energy" group (so
    // they show up under Energy, and toggle with it) but must each land on their own
    // function device — e.g. the heating produced-energy meter only on the heating device.
    role?: Role;
    enum?: Record<number, string>
    bool?: boolean;
    // For bool registers whose raw on/off values aren't 1/0 (e.g. the "More hot water"
    // boost writes 2 = one-time increase 1h, 0 = off).
    onValue?: number;
    offValue?: number;
    // A switch over a register that holds several levels, where every level but `offValue` is on.
    // Switching on goes back to the last level seen, or `onValue` when none has been.
    keepsLevel?: boolean;
    picker?: boolean;
    // The values the picker capability actually offers. Required alongside `picker`, because a
    // picker is a curated shortlist and the register's real domain is usually far wider —
    // periodic hot water runs for any number of minutes while the picker lists 30/45/60/120. Homey
    // rejects an enum value it does not declare, so a pump holding 50 would make every poll throw
    // "Invalid enum capability ... Expected: 30,45,60,120". Kept here rather than read from the
    // capability JSON because that file lives outside the TypeScript root; a unit test asserts
    // the two never drift apart.
    pickerValues?: number[];
    // A second capability on the same Modbus register as another entry, existing only for a
    // technical reason the user shouldn't have to reason about — e.g. the operating priority is
    // an enum for the tile *and* a plain number so Insights can chart it, since Homey can't graph
    // a string capability. Like `picker` it collapses to one row in the pairing/repair lists and
    // follows its twin's selection; unlike `picker` it does not change how the value decodes.
    secondary?: boolean;
    // Names the register a picker belongs to when that one is a picker too, so the address alone
    // cannot tell which of them the feature lists show.
    follows?: string;
    noAction?: boolean;
    // A command register: writing acts, reading carries no state (e.g. "reset alarm",
    // where you write 1 to acknowledge and it reads back 0). Never polled, and kept out
    // of the flow cards that report or toggle a readable state.
    writeOnly?: boolean;
    // Engine infrastructure: normally polled and used by the connection (an energy allocator power
    // source, say), but never exposed as a capability, offered in the features view, or
    // expected in the compose file. Use this when a register's value already reaches the
    // user by another route — the allocator republishes its power source as `measure_power`,
    // so a fallback source would otherwise put a third copy of the same number on the tile.
    // Still sampled by detection, which is what decides whether it is usable on this model.
    // Combined with writeOnly for sensor-feed commands: no capability and no polling.
    internal?: boolean;
    // Sampled by pairing and Repair only. Keep out of recurring reads even with debug enabled.
    detectionOnly?: boolean;
    // Written from its own Flow card even though it is no capability. For an `internal` +
    // `writeOnly` register that exists only for automations, e.g. SG Ready's requested mode:
    // nothing on the tile, nothing polled, and a write-only on/off still gets its On/Off card.
    // On a pump without it the write fails with the pump's own Modbus error. Without `writeOnly`
    // the write is read back and confirmed, and whoever owns the feature reads the register when
    // it needs to (see power-limit.ts); the poll never does.
    flowOnly?: boolean;
    // Round down to the register's step instead of to the nearest. For a ceiling: 1,450 W in
    // steps of 100 W is 1,400 W, never 1,500 W.
    roundDown?: boolean;
    // Addresses to fall back to, in order, when this register carries no usable value on a
    // model. Two different situations need this, and only one of them is predictable from
    // Nibe's register maps:
    //   (a) relocation — the register genuinely lives elsewhere on some models, e.g. heating
    //       medium pump speed at 1636 instead of 1102 on the S330/S332. The primary simply
    //       does not answer there.
    //   (b) present but dead — the address is listed for the model and answers, but always
    //       with the not-available sentinel, while the real value sits at another address.
    //       Room temperature on the S735 is this: 111 is documented and empty, 26 is not
    //       documented for that model and reads correctly.
    // Case (b) is why a model-code lookup table cannot solve this and a live read must:
    // only reading the pump finds it. Resolved once during detection (pairing/repair), never
    // per poll — `Selection.addresses` records what won.
    altAddresses?: number[];
    // The band a candidate must read within to be accepted, required alongside altAddresses.
    // Guards against an undocumented address answering with something that merely decodes as
    // a number — register 2727 answered 31 of 31 reads and was flat zero throughout a 3.3 kW
    // run, which is how it nearly became the energy allocator's power source.
    // Choose bounds that make a dead reading implausible: an indoor sensor uses 5..40 rather
    // than -10..50 precisely so a disconnected sensor's 0 falls outside. Where 0 is genuine
    // data (a pulse meter that has counted nothing yet) let the band include it.
    altPlausible?: {min: number; max: number};
    // Try the alternates first when this other register was read, even if the register's own address
    // answers. For a model that lists both addresses and keeps the real value at the alternate.
    altFirstWith?: string;
    // Candidate addresses that answer the same user-facing question but are genuinely different
    // quantities on the wire, so the pump cannot decide between them and the user must.
    //
    // This is NOT altAddresses. Alternates are a fallback for a primary that carries nothing, and
    // detection resolves them silently because there is only ever one right answer. Sources are
    // the case register-alternates.md scoped and left unbuilt: several candidates read plausibly
    // *and* mean different things. Indoor temperature is the example — 116 is climate system 1's
    // average, 111 is climate system 6's, and 26 is one individual sensor. In a house with more
    // than one of them alive, which one "the indoor temperature" means is a preference, not a fact.
    //
    // Every candidate is probed during detection; those reading inside altPlausible are offered in
    // declared order, and the user's pick is stored in Selection.addresses like any resolved
    // address, so reads, writes and flow autocompletes need no special handling. Requires
    // altPlausible. The register's own `address` should be the first-choice candidate.
    sources?: {address: number; label: RegisterInfo}[];
    // The band this register's OWN value must fall in for the capability to be offered at all.
    // Distinct from altPlausible, which vets a candidate *address*: this vets the value found at
    // the address the register already has, and a register outside its band is treated exactly
    // like one that never answered — not offered at pairing, flagged unsupported at repair.
    //
    // For registers a pump answers even when the underlying function is not configured. The
    // indoor setpoint is the case in point: an unconfigured zone reads a flat 0 rather than the
    // not-available sentinel, so without a band a pump with no room zone would be handed a
    // thermostat dial reading 0 °C. Same reasoning as `inRange`'s "an exact zero means the thing
    // isn't wired up", applied per register rather than per group.
    plausible?: {min: number; max: number};
    // Off unless an explicit override turns it on — set by pairing/Repair where detection read the
    // register. For a family of slots most pumps don't fill (wireless room sensors), so a device
    // that never ran detection, or predates the register, doesn't sprout a row per empty slot.
    optIn?: boolean;
    // An opt-in register detection cannot vouch for: it answers its default on every pump, whether
    // or not the accessory it belongs to is fitted. The humidity set point reads 60 on an S1155
    // with no humidity sensor. Never counted as found, so never ticked for the owner; they tick
    // it in Repair, and that stored "on" is what keeps it.
    manualOnly?: boolean;
    // A technical reading or setting most owners have no use for. Off until the owner selects it in Repair, where
    // "Show advanced" lists the ones the scan found. Pairing never adds or lists one, and only its own
    // checkbox decides: a feature group switched on or off does not carry it along. A device that had
    // it before it became advanced keeps it (keepInstalled), and one added later stays off the
    // device view (hiddenOnDevice).
    advanced?: boolean;
    // Counts as found only when this other register was found too. For an address that answers a flat
    // 0 on a heat pump without the part it describes, which no band can tell from a real 0.
    foundWith?: string;
    // Kept working on devices that carry it, never offered for a new selection: pairing leaves it
    // out and Repair shows it only while it is ticked. Heating's per-slot room sensor rows, which
    // moved to Room sensor devices (see room-sensors.ts).
    retired?: boolean;
    // The app version that first offered this register, for the New mark in Repair. Left out for
    // everything the app has had since 1.0, and for the F-series table's own first release (1.3.2).
    since?: string;
    min?: number;
    max?: number;
}

// Whether a feature arrived after the version an owner last reviewed. A device saved before that was
// recorded has no version, so everything with a `since` counts.
export function addedAfter(since: string | undefined, seen: unknown): boolean {
    if (!since) return false;
    if (typeof seen !== 'string') return true;
    const [a, b] = [since, seen].map(version => version.split('.').map(Number));
    const at = a.findIndex((part, i) => part !== (b[i] ?? 0));
    return at !== -1 && a[at] > (b[at] ?? 0);
}

// Whether a value read at the register's own address is worth offering as a capability. A
// register that declares no band always is — this must never quietly filter the whole table.
export function isPlausibleValue(register: Register | undefined, value: number | undefined): boolean {
    const band = register?.plausible;
    if (!band)
        return true;
    return value !== undefined && value >= band.min && value <= band.max;
}

// Whether a value read from a candidate address is good enough to accept as this register's
// real source. A register without a band never resolves to an alternate.
export function isPlausibleAlt(register: Register, value: number | undefined): boolean {
    const band = register.altPlausible;
    if (!band || value === undefined)
        return false;
    return value >= band.min && value <= band.max;
}

// A register the user can change from Homey (writable holding register that
// isn't display-only) as opposed to a read-only sensor/insight value.
// Which registers each generic Flow card offers in its autocomplete. These live here, named and
// exported, rather than inline in registerFlows(), because they are a correctness surface: they
// are what keeps a read-only or `noAction` register from being presented as something a Flow can
// write. The test that guards that used to re-declare its own copies and so could not have
// noticed these changing.
//
// The `?? 0` / `!!` are not defensive noise: `scale` and `bool` are optional, and the previous
// `reg.scale! > 0` asserted a value the type does not promise.
export const flowPredicates = {
    // Generic numeric write (set_numeric_value).
    numericAction: (r: Register) => r.direction === Dir.Out && (r.scale ?? 0) > 0 && !r.noAction,
    // Generic on/off write (enable_feature / disable_feature). `noAction` excludes a register
    // from every write card, not just the numeric one. A write-only command is left out too,
    // unless it is Flow-only, which exists for exactly these cards (SG Ready's 3032).
    boolAction: (r: Register) =>
        r.direction === Dir.Out && !!r.bool && (!r.writeOnly || !!r.flowOnly) && !r.noAction,
    // numeric_value_comparison — reads only, so direction is irrelevant.
    numericCondition: (r: Register) => (r.scale ?? 0) > 0,
    // feature_enabled, capability_turned_on, capability_turned_off. A write-only command
    // register reads back nothing, so it has no state to test or trigger on.
    boolState: (r: Register) => !!r.bool && !r.writeOnly,
    // capability_changed carries a label, so it only makes sense for enums.
    enumTrigger: (r: Register) => r.enum !== undefined,
};

export function isAdjustable(register: Register): boolean {
    return register.direction === Dir.Out && !register.noAction;
}

// Where a reading or setting shows follows from two answers: can it be changed, and is it advanced? An
// advanced one stays off the device view when it is added: a reading goes to Insights, a setting to its
// Flow card. A reading without a log stays, since nothing else would show it. docs/readings.md lists them all.
export function hiddenOnDevice(register: Register, options: {insights?: boolean} | undefined): boolean {
    return !!register.advanced && (isAdjustable(register) || options?.insights !== false);
}

// Stable raw enum ids are used by new Flows; accept the labels stored by older Flows too.
export function enumRawValue(register: Register, value: unknown): number {
    const entries = Object.entries(register.enum ?? {});
    const match = entries.find(([raw, label]) => String(value) === raw || value === label);
    if (!match)
        throw new Error(`Invalid option "${value}" for ${register.name}. Choose it again in the Flow.`);
    return Number(match[0]);
}

// What a "<register> is <mode>" condition compares the capability value against. A picker holds
// the raw id as a string ("0"), an enum capability its translated label. A picker without an
// enum map (heat curve, hot water demand) has no labels to resolve: the option id is the value.
export function enumConditionValue(
    register: Register, id: unknown, translate: (key: string) => string
): string {
    if (register.picker && !register.enum)
        return String(id);
    const raw = enumRawValue(register, id);
    return register.picker ? String(raw) : enumLabel(register, raw, translate);
}

// Shared by every write path, before anything reaches the wire.
export function encodeRegisterValue(register: Register, value: unknown): number {
    let numeric: number;
    if (register.enum)
        numeric = enumRawValue(register, value);
    else if (register.picker) {
        if (typeof value !== 'string' && typeof value !== 'number')
            throw new Error('Expected a picker value');
        numeric = Number(value);
        if (!register.pickerValues?.includes(numeric))
            throw new Error(`Invalid option "${value}" for ${register.name}`);
    } else if (register.bool) {
        if (typeof value !== 'boolean')
            throw new Error('Expected an on/off value');
        numeric = value ? (register.onValue ?? 1) : (register.offValue ?? 0);
    } else {
        if (typeof value !== 'number' || !Number.isFinite(value))
            throw new Error('Expected a finite number');
        if ((register.min !== undefined && value < register.min)
            || (register.max !== undefined && value > register.max))
            throw new Error(`Value must be between ${register.min ?? '−∞'} and ${register.max ?? '∞'}`);
        const scaled = value * (register.scale || 1);
        // The small margin keeps a value that is already on a step there after the multiplication.
        numeric = register.roundDown ? Math.floor(scaled + 1e-6) : Math.round(scaled);
    }
    const width = register.size === 32 ? 32 : 16;
    if (!Number.isSafeInteger(numeric) || numeric < -(2 ** (width - 1)) || numeric >= 2 ** width)
        throw new Error('This value isn\'t supported for this setting');
    return numeric < 0 ? numeric + 2 ** width : numeric;
}

// Whether a register is worth reading on the poll loop. Command registers carry no
// state to read back, and their capabilities (e.g. Homey's `button`) reject a value.
export function isPollable(register: Register): boolean {
    return !register.writeOnly && !register.detectionOnly && !register.flowOnly;
}

// Combine the words of a Modbus read into one raw integer. A 32-bit register is read
// as two words, low word first (register N = low 16 bits, N+1 = high 16 bits) — verified
// against the live pump; big-endian word order yields garbage.
export function combineRaw(values: number[], size?: number): number {
    return size === 32 ? values[1] * 65536 + values[0] : values[0];
}

// Two's-complement decode of a raw register value for its width. 16-bit is the default;
// 32-bit spans two words. Everything is treated as signed (matching the 16-bit path);
// the u32 energy counters stay far below 2^31 so this is lossless for them.
export function signedValue(raw: number, size?: number): number {
    if (size === 32)
        return raw >= 0x80000000 ? raw - 0x100000000 : raw;
    return raw >= 32768 ? raw - 65536 : raw;
}

// Nibe's "value not available" sentinel (all-ones top bit): 0x8000 for 16-bit, 0x80000000
// for 32-bit. Checked on the raw (pre-sign) value.
export function isUnavailableRaw(raw: number, size?: number, additional?: readonly number[]): boolean {
    return raw === (size === 32 ? 0x80000000 : 0x8000) || !!additional?.includes(raw);
}

// Fewer answers than this prove nothing about the responder: -1 is a legitimate reading of
// many single registers (a curve offset, degree minutes), so only a whole sweep counts.
export const ALL_ONES_MIN_READS = 5;

// Whether a responder answered every read with all-ones words (0xFFFF, or 0xFFFFFFFF for a
// 32-bit pair). No Nibe register map does that: a missing sensor answers 0x8000 and a missing
// register an exception. A Modbus gateway with nothing behind it does, and it decodes as -1 or
// -0.1 on every capability, which looked like a working pump that reported nonsense (S1156,
// 2026-10-27). `raws` are the combined raw values of every read that answered.
export function isAllOnesResponse(raws: readonly {raw: number; size?: number}[]): boolean {
    return raws.length >= ALL_ONES_MIN_READS
        && raws.every(({raw, size}) => raw === (size === 32 ? 0xFFFFFFFF : 0xFFFF));
}

// Convert a raw register value to a plain number (sign + scale only, no enum/bool
// mapping) — used by detection sampling where only numeric movement and plausibility
// matter.
export function toNumericValue(register: Register, raw: number): number | undefined {
    // Nibe answers a read for a sensor that isn't fitted with the "value not available"
    // sentinel rather than an error, so the read *succeeds* and carries nothing. Decoding it
    // as a number yields a plausible-looking -3276.8 (0x8000 at scale 10), which is how the
    // hot-water circulation sensors (BT70/BT82/BT83) survived detection and arrived as
    // capabilities that render "-" forever: the runtime path checks the sentinel and the
    // detection path did not. Undefined here means "did not read", which is the truth.
    if (isUnavailableRaw(raw, register.size, register.unavailableRaw))
        return undefined;
    const value = register.signed === false ? raw : signedValue(raw, register.size);
    if (register.scale)
        return value / register.scale;
    return value;
}

// The text an enum register publishes for a raw code: the translated label, falling back to the
// key itself when a translation is missing, and to the bare code when the table has no name for
// it at all.
//
// That last case is the load-bearing one. Nibe adds codes per model and firmware, so a map with a
// gap is normal rather than a bug — and the gap used to yield `undefined`, which reached
// setCapabilityValue() and was rejected once per poll for as long as the pump held that code.
// Same shape as a picker being handed a value outside its shortlist, one register type over.
// Publishing the number is the honest outcome: `measure_enum_NIBE` is a plain string capability
// so it renders, Insights keeps logging, and the code is exactly what someone needs in order to
// name it. `translate` is Homey's `__`, passed in so this stays a pure function.
export function enumLabel(
    register: Register | undefined, value: number, translate: (key: string) => string
): string {
    const key = register?.enum?.[value];
    if (key === undefined)
        return `${value}`;
    return translate(key) || key;
}

// The user's feature selection, stored on the device (store key "selection").
// A missing selection means everything is enabled, which keeps devices paired
// before this feature (or paired with detection skipped) behaving as before.
export interface Selection {
    roomThermostat?: boolean;
    groups: Partial<Record<GroupId, boolean>>;
    overrides: Record<string, boolean>;
    // Register name → the address this device actually reads it at. Two things write here and
    // they behave differently:
    //   - altAddresses, resolved silently by detection, recorded only when the winner wasn't the
    //     register's own address. Absent for nearly every register on nearly every model.
    //   - sources, chosen by the user in the pairing/repair view. Recorded even when it *is* the
    //     register's own address, because "the user picked the default" and "the user was never
    //     asked" must stay distinguishable across a re-pair.
    // A device paired before this existed has no entry and reads the primary exactly as it did —
    // running Repair re-runs detection and fills this in.
    addresses?: Record<string, number>;
    // The hot water tank, for the litres-available estimate. Only ever set on a hotwater device.
    //
    // `tankId` is what the user PICKED, not what is true: "auto" means they did not pick, and the
    // tank is measured from the pump's own energy counter instead (see lib/hotwater.ts). A picked
    // size only makes the measurement converge sooner, by supplying the total so a single charge
    // cycle determines the split. Nothing depends on it being right, or being present at all.
    hotwater?: {tankId: string; litres: number | null; inletC?: number};
}

// The address to actually put on the wire for a register, honouring what detection resolved.
export function resolvedAddress(register: Register, selection: Selection | null | undefined): number {
    return selection?.addresses?.[register.name] ?? register.address;
}

// Carry a stored selection across a register RENAME. Both maps in a Selection are keyed by
// register name, so a rename silently orphans that register's entries: its per-capability override
// reverts to the group default, and — the one that actually breaks a pump — its resolved address is
// lost, sending reads back to a primary that may answer with the not-available sentinel. Room
// temperature is exactly such a register on both the S735 (resolved to 26) and the S1155 (a user
// choice among 116/111/26), so renaming it without this would empty the capability until the owner
// happened to run Repair.
//
// Returns the same object when there is nothing to carry, so devices on a model that never renamed
// anything neither allocate nor re-save. Idempotent: re-applying finds no old keys and changes
// nothing.
export function migrateSelection(
    selection: Selection, renames: Record<string, string> | undefined
): Selection {
    const pairs = Object.entries(renames ?? {})
        .filter(([from]) => selection.overrides?.[from] !== undefined
            || selection.addresses?.[from] !== undefined);
    if (!pairs.length)
        return selection;
    const migrated: Selection = {
        ...selection,
        overrides: {...selection.overrides},
        ...(selection.addresses ? {addresses: {...selection.addresses}} : {})
    };
    for (const [from, to] of pairs) {
        // The new name wins if it somehow already holds a value — a re-run must never undo itself.
        if (migrated.overrides[from] !== undefined) {
            if (migrated.overrides[to] === undefined)
                migrated.overrides[to] = migrated.overrides[from];
            delete migrated.overrides[from];
        }
        if (migrated.addresses?.[from] !== undefined) {
            if (migrated.addresses[to] === undefined)
                migrated.addresses[to] = migrated.addresses[from];
            delete migrated.addresses[from];
        }
    }
    return migrated;
}

// Rewrite a list of registers onto their resolved addresses. Returns the originals untouched
// when nothing was resolved, so the common case allocates nothing.
export function withResolvedAddresses(
    registers: Register[], selection: Selection | null | undefined
): Register[] {
    const addresses = selection?.addresses;
    if (!addresses)
        return registers;
    return registers.map((register) => {
        const address = addresses[register.name];
        return address === undefined || address === register.address
            ? register
            : {...register, address};
    });
}

// ---- Catalog helpers (derived from a specific register table) ------------------------
// These depend on the concrete register set, so they take it as an argument rather than
// closing over a module-level array — the ModelProfile precomputes and carries the results.

export function buildRegisterByName(registers: Register[]): Record<string, Register> {
    return Object.fromEntries(registers.map((register) => [register.name, register]));
}

// A `picker: true` or `secondary: true` register is a second representation of the same Modbus
// register as a plain twin at the same address: the settable control alongside the read-only,
// insights-logging sensor, or a numeric copy of an enum so Insights can chart it. Both are
// wanted (an enum picker can't be graphed and a sensor can't be set), but they are one thing to
// the user — so the feature lists show a single row per Modbus register and the companion
// follows its twin's selection instead of carrying an override of its own. Without that,
// unchecking the sensor would leave the companion enabled via the group default and the two
// would drift apart.
export function buildPickerPrimary(registers: Register[]): Record<string, string> {
    const pickerPrimary: Record<string, string> = {};
    const isCompanion = (register: Register) => !!(register.picker || register.secondary);
    for (const register of registers) {
        if (!isCompanion(register))
            continue;
        if (register.follows) {
            pickerPrimary[register.name] = register.follows;
            continue;
        }
        const twin = registers.find((other) =>
            other.address === register.address && other.direction === register.direction
            && !isCompanion(other));
        if (twin)
            pickerPrimary[register.name] = twin.name;
    }
    return pickerPrimary;
}

// Registers offered in the pairing/repair feature lists — one row per Modbus register.
// Internal registers have no capability, so there is nothing to offer.
export function isSelectableRegister(register: Register, pickerPrimary: Record<string, string>): boolean {
    return !pickerPrimary[register.name] && !register.internal;
}

export function isRegisterEnabled(
    register: Register,
    selection: Selection | null | undefined,
    pickerPrimary: Record<string, string>
): boolean {
    const key = pickerPrimary[register.name] ?? register.name;
    if (register.advanced)
        return selection?.overrides?.[key] === true;
    if (register.optIn)
        return selection?.overrides?.[key] === true && selection.groups?.[register.group] !== false;
    if (register.group === "core" || !selection)
        return true;
    return selection.overrides?.[key]
        ?? selection.groups?.[register.group]
        ?? true;
}
