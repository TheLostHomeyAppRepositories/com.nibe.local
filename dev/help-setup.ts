// The data behind help/your-setup.html: which Nibe Live device every reading and setting lands
// on, and which accessory brings it. Built from the register table and the built manifest, so the
// names on the page are the names in the app. Written to help/assets/setup-data.js by
// dev/build-help-setup.ts; test/help-setup.test.ts fails while that file is stale.
//
// What is maintained by hand lives here and only here: the accessory each register belongs to
// (`partOf`), the accessories an owner can tick, and the model list with what each model has
// built in or lacks. A register nobody placed is listed under "from your heat pump itself", so a
// new accessory register needs a line in `partOf` or it reads as a standard part of the machine.
import {sProfile} from '../drivers/nibe_s/profile';
import {Dir, isAdjustable, Register} from '../lib/registers';
import {
    ADVANCED_EXTRAS, allRoles, AUTOPILOT_HEATING_CAPABILITIES, AWAY_CAPABILITY, DAY_TYPE_CAPABILITY, extraCapabilityOptions,
    possibleExtraCapabilities, Role, roleRegisters
} from '../lib/roles';
import {SENSOR_CAPABILITIES} from '../lib/room-sensors';

export type PartId = 'brine' | 'vent' | 'ers' | 'hts' | 'ext' | 'hwc' | 'be' | 'pulse' | 'outdoor' | 'pool' | 'cooling' | 'solar';

// Where a part's rows are introduced on the page: "From <label>".
export const parts: Record<PartId, string> = {
    brine: 'the brine circuit',
    vent: 'ventilation',
    ers: 'your ERS',
    hts: 'your HTS 40',
    ext: 'the external sensors',
    hwc: 'hot water circulation',
    be: 'the current sensors',
    pulse: 'the pulse meter',
    outdoor: 'the outdoor unit',
    pool: 'your pool accessory',
    cooling: 'cooling',
    solar: 'your solar panels',
};

// A register belongs to a part when its address is listed here. Input and holding registers are
// numbered separately, hence the i/h prefix. A calculated capability is placed by its name.
// Pool, Cooling and Solar need no entries: everything on those devices belongs to that part.
export const partOf: Record<string, PartId> = {
    i10: 'brine', i11: 'brine', i1104: 'brine',
    i19: 'vent', i20: 'vent', i1037: 'vent', h104: 'vent', h109: 'vent', h227: 'vent', h228: 'vent',
    i42: 'ers', i107: 'ers', i2251: 'ers', i2252: 'ers', h4085: 'ers', h4089: 'ers',
    'measure_percentage_NIBE.heat_recovery': 'ers',
    h997: 'hts',
    i39: 'ext', i88: 'ext',
    i87: 'hwc', i174: 'hwc', i175: 'hwc', i1063: 'hwc',
    i50: 'be', i48: 'be', i46: 'be',
    i398: 'pulse',
    i1805: 'outdoor', i401: 'outdoor', i1478: 'outdoor', i1475: 'outdoor', i1622: 'outdoor',
};

export interface Accessory {
    id: string;
    name: string;
    hint?: string;
    parts: PartId[];
    // Also becomes a Room sensor device of its own.
    roomSensor?: boolean;
}

export const accessories: Accessory[] = [
    {id: 'ers', name: 'ERS ventilation unit', parts: ['ers', 'vent']},
    {id: 'hts', name: 'HTS 40', hint: 'humidity', parts: ['hts'], roomSensor: true},
    {id: 'rmu', name: 'RMU S40', hint: 'room unit', parts: [], roomSensor: true},
    {id: 'ths', name: 'THS 10', hint: 'room sensor', parts: [], roomSensor: true},
    {id: 'pool', name: 'Pool', hint: 'POOL 40', parts: ['pool']},
    {id: 'cooling', name: 'Cooling', parts: ['cooling']},
    {id: 'solar', name: 'Solar panels', hint: 'EME 20', parts: ['solar']},
    {id: 'ext', name: 'External supply and return', hint: 'BT25, BT71', parts: ['ext']},
    {id: 'hwc', name: 'Hot water circulation', parts: ['hwc']},
    {id: 'be', name: 'Current sensors', hint: 'BE1–BE3', parts: ['be']},
    {id: 'pulse', name: 'Energy pulse meter', hint: 'BE6', parts: ['pulse']},
];

export interface Model {
    id: string;
    name: string;
    // Parts the model has without any accessory.
    builtIn: PartId[];
    // Accessories that are not used with this model.
    notWith?: string[];
    // Registers the model does not offer, by capability name, with the note shown on the device.
    without?: {capability: string; note: string}[];
}

// README "Which pumps": Allow hot water does not exist over Modbus on these models.
const noHotWaterSwitch = [{capability: 'onoff.h195_enable_hotwater',
    note: 'This model doesn\'t offer the hot water on/off to apps. Everything else on the device still works.'}];

export const models: Model[] = [
    {id: 's1155', name: 'S1155 / S1255', builtIn: ['brine']},
    {id: 's1156', name: 'S1156 / S1256', builtIn: ['brine']},
    {id: 's735', name: 'S735', builtIn: ['vent'], notWith: ['ers'], without: noHotWaterSwitch},
    {id: 's320', name: 'S320 / S325', builtIn: ['outdoor'], without: noHotWaterSwitch},
    {id: 's330', name: 'S330 / S332', builtIn: ['outdoor'], without: noHotWaterSwitch},
    {id: 's2125', name: 'S2125 with SMO S40', builtIn: ['outdoor'], without: noHotWaterSwitch},
];

export const devices: {id: Role | 'room'; name: string; sub: string}[] = [
    {id: 'main', name: 'Main', sub: 'Your heat pump as a whole'},
    {id: 'heating', name: 'Heating', sub: 'A thermostat in Homey’s Climate view'},
    {id: 'hotwater', name: 'Hot water', sub: 'How much you want, and how much is left'},
    {id: 'pool', name: 'Pool', sub: 'A thermostat for your pool water'},
    {id: 'cooling', name: 'Cooling', sub: 'Whether cooling is allowed, and when it starts'},
    {id: 'solar', name: 'Solar', sub: 'What your panels make, in Homey Energy'},
    {id: 'room', name: 'Room sensor', sub: 'One per sensor, in the room it is in'},
];

// Devices that exist only with their accessory; every row on them belongs to that part.
const accessoryDevices: Partial<Record<Role, PartId>> = {pool: 'pool', cooling: 'cooling', solar: 'solar'};

export interface Row {
    device: Role | 'room';
    // Absent: from the heat pump itself.
    part?: PartId;
    title: string;
    capability: string;
    setting: boolean;
    flow: boolean;
    // Off until the owner adds it in Repair.
    repair: boolean;
}

export interface SetupData {
    version: string;
    parts: Record<PartId, string>;
    accessories: Accessory[];
    models: Model[];
    devices: {id: string; name: string; sub: string}[];
    rows: Row[];
}

const key = (register: Register) => `${register.direction === Dir.In ? 'i' : 'h'}${register.address}`;

// Capabilities with a Flow card an owner can still pick. A per-setting card is named
// `<capability>.<suffix>`; a card for a calculated value names the capability in its device
// filter; and Homey supplies its own cards for an official capability under its plain id
// (`target_temperature`, `measure_power`), which it does not do for a sub-capability.
function capabilitiesWithCards(app: any): (name: string) => boolean {
    const cards = [...app.flow.triggers, ...app.flow.conditions, ...app.flow.actions]
        .filter((card: any) => !card.deprecated);
    const ids: string[] = cards.map((card: any) => card.id);
    const filtered = new Set<string>();
    for (const card of cards) {
        for (const arg of card.args ?? []) {
            const match = /(?:^|&)capabilities=([^&]+)/.exec(arg.type === 'device' ? arg.filter ?? '' : '');
            if (match) match[1].split(/[,|]/).forEach((name: string) => filtered.add(name));
        }
    }
    const homeyOwn = (name: string) => !name.includes('.') && !name.endsWith('_NIBE');
    return (name) => homeyOwn(name) || filtered.has(name) || ids.some((id) => id.slice(0, id.lastIndexOf('.')) === name);
}

export const AUTOPILOT_ONLY = new Set<string>([...AUTOPILOT_HEATING_CAPABILITIES, AWAY_CAPABILITY, DAY_TYPE_CAPABILITY]);

export function buildSetupData(app: any): SetupData {
    const driver = app.drivers.find((entry: any) => entry.id === 'nibe_s');
    const hasCard = capabilitiesWithCards(app);
    const mirrors = new Set((sProfile.mirrors ?? []).map((mirror) => `${mirror.role}/${mirror.capability}`));
    const rows: Row[] = [];
    for (const role of allRoles) {
        const registers = roleRegisters(sProfile, role).filter((register) => !register.writeOnly && !register.retired);
        const entries: {name: string; register?: Register}[] = registers.map((register) => ({name: register.name, register}));
        for (const name of possibleExtraCapabilities(sProfile, role)) {
            // Autopilot's own capabilities are on a device only while Autopilot runs, whatever the
            // heat pump and its accessories are. The Autopilot pages cover them.
            if (AUTOPILOT_ONLY.has(name)) continue;
            // A mirror repeats a register under the id Homey's own features read; the register is the row.
            if (!mirrors.has(`${role}/${name}`) && !entries.some((entry) => entry.name === name)) entries.push({name});
        }
        // One row per thing an owner would call one thing: a register that is both a reading and a
        // picker, or a value listed under the same title twice in the same part, is merged into
        // its first row.
        const seen = new Map<string, Row>();
        for (const {name, register} of entries) {
            const options = {...(extraCapabilityOptions(role, name, sProfile) ?? {}), ...(driver.capabilitiesOptions?.[name] ?? {})};
            const setting = !!register && isAdjustable(register);
            // Hidden and not settable: plumbing for the app, nothing an owner meets.
            if (options.uiComponent === null && !setting) continue;
            const title: string | undefined = options.title?.en;
            if (!title) throw new Error(`No English title for ${name} on ${role}`);
            const row: Row = {device: role, title, capability: name, setting, flow: hasCard(name), repair: !!(register?.optIn || register?.advanced || ADVANCED_EXTRAS.includes(name))};
            const part = accessoryDevices[role] ?? partOf[register ? key(register) : name];
            if (part) row.part = part;
            const titleKey = `${part ?? ''}/${title}`;
            const earlier = (register && seen.get(key(register))) || seen.get(titleKey);
            if (earlier) {
                earlier.setting = earlier.setting || row.setting;
                earlier.flow = earlier.flow || row.flow;
                continue;
            }
            if (register) seen.set(key(register), row);
            seen.set(titleKey, row);
            rows.push(row);
        }
    }
    const sensorTitles: Record<string, string> = {measure_temperature: 'Temperature', measure_humidity: 'Humidity'};
    for (const capability of SENSOR_CAPABILITIES) {
        const title = sensorTitles[capability];
        if (!title) throw new Error(`No title for the room sensor capability ${capability}`);
        rows.push({device: 'room', title, capability, setting: false, flow: hasCard(capability), repair: false});
    }
    return {version: app.version, parts, accessories, models, devices, rows};
}

export const SETUP_DATA_PATH = 'help/assets/setup-data.js';

export function renderSetupData(data: SetupData): string {
    return '// Generated by dev/build-help-setup.ts from the register table. Do not edit: run\n'
        + '// `npx tsx dev/build-help-setup.ts` and commit the result.\n'
        + `window.SETUP_DATA = ${JSON.stringify(data, null, 1)};\n`;
}
