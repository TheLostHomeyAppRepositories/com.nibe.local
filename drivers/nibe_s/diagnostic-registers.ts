import {Dir, Register} from '../../lib/registers';
import {registers, wirelessSlots} from './registers';

// Read-only candidates for questions the register table cannot answer yet. Read by
// DiagnosticCapture only while debug logging is on: no capability, no detection, no allocation.
// Asked by an S1155 (fw 4.15.9) owner with an HTS 40, an RMU S40 and an ERS S10.
//
// Humidity: the S1156 CSV pairs "Temperature: HTS 1 / THS10 1 / THS10 2" at 2800/2802/2804
// with "Humidity: ..." at 3130/3132/3134, a +330 offset. The S1155 CSV lists neither block.
// Read as one word, like the wireless temperature slots, whose second word mirrors the first.
// The RMU S40 humidity is unnamed in every CSV; 331, 426 and 2004-2006 are its %RH-scaled
// candidates; the owner reported 67% (HTS 40) and 41% (RMU S40). Ventilation: is an ERS
// configured (933, 4067), its BT22/BT23 sensors, its speeds per mode (1021-1025, 1038-1042),
// and whether the fan mode setting (104) or its readback (1037, a "%" in the S1155 CSV) moves
// when the owner changes the mode in myUplink.
const info = (en: string, sv: string) => ({en: `${en}. Diagnostic only.`, sv: `${sv}. Endast diagnostik.`});

const humiditySlots = wirelessSlots.slice(0, 4).map((slot, i): Register => ({
    address: slot + 330, name: `diagnostic_NIBE.i${slot + 330}_humidity_slot_${i + 1}`, direction: Dir.In,
    group: 'heating', scale: 10, noAction: true, internal: true,
    info: info(`Humidity candidate paired with wireless slot ${slot}`, `Fuktkandidat för trådlös plats ${slot}`)
}));

// 323 is "Humidity (BM1)" in the S1156 and S2125 CSVs, absent from the S1155 one, as 3130 was.
// 2399/2400 are unnamed "%" inputs. 3131 is 3130's second word: the S1156 CSV calls 3130 s32.
const humidityCandidates: Register[] = [331, 426, 2004, 2005, 2006, 323, 2399, 2400, 3131].map((address) => ({
    address, name: `diagnostic_NIBE.i${address}_humidity_candidate`, direction: Dir.In,
    group: 'heating', scale: 10, noAction: true, internal: true,
    info: info('Unnamed %RH register, room unit humidity candidate', 'Namnlöst %RH-register, kandidat för rumsenhetens fukt')
}));

const ventilationConfig: Register[] = [
    {address: 933, name: 'diagnostic_NIBE.h933_ers1_enabled', direction: Dir.Out, group: 'ventilation',
     noAction: true, internal: true, info: info('ERS 1 configured', 'ERS 1 konfigurerad')},
    {address: 4067, name: 'diagnostic_NIBE.h4067_demand_ventilation', direction: Dir.Out, group: 'ventilation',
     noAction: true, internal: true, info: info('Demand controlled ventilation', 'Behovsstyrd ventilation')},
    {address: 1025, name: 'diagnostic_NIBE.h1025_ers1_exhaust_normal', direction: Dir.Out, group: 'ventilation',
     noAction: true, internal: true, info: info('ERS 1 exhaust air fan speed normal, %', 'ERS 1 frånluftsfläkt normal, %')},
    {address: 1042, name: 'diagnostic_NIBE.h1042_ers1_supply_normal', direction: Dir.Out, group: 'ventilation',
     noAction: true, internal: true, info: info('ERS 1 supply air fan speed normal, %', 'ERS 1 tilluftsfläkt normal, %')},
    // The per-mode speeds: a "fan %" control would rewrite one of these, since the S1155 has no
    // single live fan-percentage register. Holding 1021-1024 / 1038-1041 are speed 4..1.
    ...[4, 3, 2, 1].flatMap((speed, i): Register[] => [
        {address: 1021 + i, name: `diagnostic_NIBE.h${1021 + i}_ers1_exhaust_speed_${speed}`, direction: Dir.Out,
         group: 'ventilation', noAction: true, internal: true,
         info: info(`ERS 1 exhaust air fan speed ${speed}, %`, `ERS 1 frånluftsfläkt hastighet ${speed}, %`)},
        {address: 1038 + i, name: `diagnostic_NIBE.h${1038 + i}_ers1_supply_speed_${speed}`, direction: Dir.Out,
         group: 'ventilation', noAction: true, internal: true,
         info: info(`ERS 1 supply air fan speed ${speed}, %`, `ERS 1 tilluftsfläkt hastighet ${speed}, %`)}
    ])
];

// The ERS's other two sensors (the table has BT20/BT21 at 19/20), and NIBE's own humidity
// control: a writable setpoint (997) would let Homey move it by season while the pump regulates.
const ersSensors: Register[] = [
    {address: 42, name: 'diagnostic_NIBE.i42_supply_air_bt22', direction: Dir.In, group: 'ventilation', scale: 10,
     noAction: true, internal: true, info: info('Supply air temperature (AZ30-BT22)', 'Tilluftstemperatur (AZ30-BT22)')},
    {address: 107, name: 'diagnostic_NIBE.i107_outdoor_air_bt23', direction: Dir.In, group: 'ventilation', scale: 10,
     noAction: true, internal: true, info: info('Outdoor air temperature at the ERS (AZ30-BT23)', 'Uteluftstemperatur vid ERS (AZ30-BT23)')}
];

const humidityControl: Register[] = [
    {address: 997, name: 'diagnostic_NIBE.h997_humidity_setpoint', direction: Dir.Out, group: 'ventilation',
     noAction: true, internal: true, info: info('Humidity set point, %RH (30..90)', 'Börvärde fukt, %RH (30..90)')},
    {address: 998, name: 'diagnostic_NIBE.h998_hts1_enabled', direction: Dir.Out, group: 'ventilation',
     noAction: true, internal: true, info: info('HTS 1 activated', 'HTS 1 aktiverad')}
];

// Sampled about once a minute for the capture's two hours, so a mode change shows as a delta.
const ventilationWatch: Register[] = [
    {address: 104, name: 'diagnostic_NIBE.h104_ventilation_mode', direction: Dir.Out, group: 'ventilation',
     noAction: true, internal: true, info: info('Ventilation mode setting, 0..4', 'Ventilationsläge, 0..4')},
    // 1037 is already in the table. Watching that same register, not a copy under a second name,
    // lets a normal poll's reading count as the minute's sample instead of logging it twice.
    registers.find((r) => r.address === 1037 && r.direction === Dir.In)!,
    {address: 2251, name: 'diagnostic_NIBE.i2251_ers1_fan_gq2', direction: Dir.In, group: 'ventilation',
     noAction: true, internal: true, info: info('ERS 1 fan speed GQ2, %', 'ERS 1 fläkthastighet GQ2, %')},
    {address: 2252, name: 'diagnostic_NIBE.i2252_ers1_fan_gq3', direction: Dir.In, group: 'ventilation',
     noAction: true, internal: true, info: info('ERS 1 fan speed GQ3, %', 'ERS 1 fläkthastighet GQ3, %')}
];

// The RMU S40 humidity is in no CSV and in none of the candidates above. The hunt reads every
// S1155 CSV input register without a physical unit (no °C, h, rpm, Hz, bar, kW, kWh, V, A, W,
// min), plus unlisted addresses near the room sensors (20-40) and the HTS humidity (3120-3160),
// once each, and logs only those reading 35-50 %RH. myUplink showed the room unit at 40 %.
// Each hit is then watched each minute, so breathing on the (wired) RMU S40 shows which follows.
// Ranges generated from dev/csv/s1155_s1255.csv (gitignored) on 2026-12-07.
const huntRanges: [number, number][] = [[20, 41], [129, 139], [142, 154], [156, 160], [303, 309], [311, 313],
    [317, 341], [358, 359], [377, 395], [408, 408], [416, 416], [424, 429], [441, 444], [457, 460], [473, 476],
    [489, 492], [505, 508], [521, 524], [537, 540], [553, 556], [579, 581], [590, 593], [604, 604], [683, 737],
    [745, 747], [759, 759], [768, 768], [776, 776], [784, 784], [793, 793], [801, 801], [809, 809], [818, 818],
    [826, 826], [834, 834], [843, 843], [851, 851], [859, 859], [868, 868], [876, 876], [884, 884], [893, 893],
    [901, 901], [909, 909], [918, 918], [926, 926], [934, 934], [960, 961], [1018, 1019], [1028, 1038],
    [1053, 1063], [1078, 1083], [1094, 1104], [1108, 1135], [1496, 1498], [1529, 1534], [1541, 1561],
    [1568, 1574], [1588, 1588], [1628, 1628], [1687, 1755], [1772, 1838], [1905, 1920], [1971, 1977],
    [2004, 2006], [2021, 2021], [2168, 2174], [2195, 2196], [2243, 2252], [2375, 2400], [2410, 2410],
    [2437, 2444], [2726, 2726], [3120, 3160], [3804, 3804]];

const named = (rs: Register[]) => new Set(rs.filter((r) => r.direction === Dir.In).map((r) => r.address));
const known = new Set([...named(registers), ...named([...humiditySlots, ...humidityCandidates, ...ersSensors,
    ...ventilationWatch])]);
const huntRegisters: Register[] = huntRanges
    .flatMap(([from, to]) => Array.from({length: to - from + 1}, (_, i) => from + i))
    .filter((address) => !known.has(address))
    .map((address) => ({address, name: `diagnostic_NIBE.i${address}_hunt`, direction: Dir.In, group: 'heating',
        scale: 10, noAction: true, internal: true,
        info: info('Room unit humidity search', 'Sökning efter rumsenhetens fukt')}));

// The table's own wireless slots, swept by reference like 1037: they are opt-in, so a pump whose
// owner never picked one never polls them, and 1.5.4's capture could not tell whether the HTS 40
// at 3130 also sits in slot 2800 or which slots a room unit fills.
const wirelessTemperatures = wirelessSlots.map((address) =>
    registers.find((r) => r.address === address && r.direction === Dir.In && r.name.includes('_wireless_'))!);

export const diagnosticSweep = {
    registers: [...wirelessTemperatures, ...humiditySlots, ...humidityCandidates, ...humidityControl, ...ersSensors,
        ...ventilationConfig, ...ventilationWatch],
    watch: ventilationWatch,
    hunt: {registers: huntRegisters, min: 35, max: 50, maxWatch: 6}
};
