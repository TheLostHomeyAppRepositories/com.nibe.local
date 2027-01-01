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

// BT22/BT23 are in the table since 1.6.0 (42/107), swept by reference like 1037: they are opt-in,
// so a pump whose owner never ran Repair never polls them. The S735 CSV lists the pair at 81/82
// (AZ2) and 2138/2139 (AZ20) instead; swept here until a capture shows which one answers, and
// what an S735 without a supply air module returns there.
const ersSensors: Register[] = [
    registers.find((r) => r.address === 42 && r.direction === Dir.In)!,
    registers.find((r) => r.address === 107 && r.direction === Dir.In)!,
    ...([[81, 'az2'], [2138, 'az20']] as const).map(([address, unit]): Register => ({
        address, name: `diagnostic_NIBE.i${address}_supply_air_bt22_${unit}`, direction: Dir.In, group: 'ventilation',
        scale: 10, noAction: true, internal: true,
        info: info(`Supply air temperature, S735 candidate (${unit.toUpperCase()}-BT22)`, `Tilluftstemperatur, S735-kandidat (${unit.toUpperCase()}-BT22)`)})),
    ...([[82, 'az2'], [2139, 'az20']] as const).map(([address, unit]): Register => ({
        address, name: `diagnostic_NIBE.i${address}_outdoor_air_bt23_${unit}`, direction: Dir.In, group: 'ventilation',
        scale: 10, noAction: true, internal: true,
        info: info(`Outdoor air temperature, S735 candidate (${unit.toUpperCase()}-BT23)`, `Uteluftstemperatur, S735-kandidat (${unit.toUpperCase()}-BT23)`)}))
];

// NIBE's own humidity control: a writable setpoint (997) would let Homey move it by season while
// the pump regulates.
const humidityControl: Register[] = [
    // In the table since 1.6.1, opt-in and ticked by hand: swept by reference like BT22/BT23.
    registers.find((r) => r.address === 997 && r.direction === Dir.Out)!,
    {address: 998, name: 'diagnostic_NIBE.h998_hts1_enabled', direction: Dir.Out, group: 'ventilation',
     noAction: true, internal: true, info: info('HTS 1 activated', 'HTS 1 aktiverad')}
];

// What the pump says about being held back, or about why it runs: logged on every change while
// debug logging is on, so owners' reports show what each value means before any logic uses it.
// Names are the ones in NIBE's S-series CSVs; not every model lists every address (138, 1811 and
// 1818 are inverter models' own, 1804 the air/water units'), and an absent one is retried hourly.
// The three plain "Blocked" (1059, 1131, 1132) are not told apart in any CSV.
const status = (address: number, id: string, group: Register['group'], en: string, sv: string,
    size?: 32): Register => ({
    address, name: `diagnostic_NIBE.i${address}_${id}`, direction: Dir.In, group, noAction: true, internal: true,
    ...(size ? {size} : {}), info: info(en, sv)
});
export const statusRegisters: Register[] = [
    status(1120, 'current_status', 'diagnostics', 'Current status', 'Aktuell status', 32),
    // Blocking.
    status(1058, 'external_blocking', 'diagnostics', 'External blocking', 'Extern blockering'),
    status(1059, 'blocked', 'diagnostics', 'Blocked (1059)', 'Blockerad (1059)'),
    status(1131, 'blocked', 'diagnostics', 'Blocked (1131)', 'Blockerad (1131)'),
    status(1132, 'blocked', 'diagnostics', 'Blocked (1132)', 'Blockerad (1132)'),
    status(2174, 'blocked_compressors', 'diagnostics', 'Blocked compressors', 'Blockerade kompressorer', 32),
    // Who else is steering: SG Ready, Smart price adaption, external guide.
    status(1911, 'sg_ready_mode', 'diagnostics', 'SG Ready operating mode', 'SG Ready driftläge'),
    status(1912, 'sg_ready_input_a', 'diagnostics', 'SG Ready input A', 'SG Ready ingång A'),
    status(1913, 'sg_ready_input_b', 'diagnostics', 'SG Ready input B', 'SG Ready ingång B'),
    status(1918, 'spa_mode', 'diagnostics', 'Smart price adaption operating mode', 'Smart price adaption driftläge'),
    status(745, 'external_guide', 'diagnostics', 'External guide status', 'Status extern styrning'),
    // Compressor, its limits and protection.
    status(1094, 'compressor_mode', 'diagnostics', 'Compressor operating mode', 'Driftläge kompressor'),
    status(1529, 'compressor_status', 'diagnostics', 'Compressor status (EB100)', 'Kompressorstatus (EB100)'),
    status(1692, 'compressor_status_ep14', 'diagnostics', 'Compressor status (EP14)', 'Kompressorstatus (EP14)'),
    status(138, 'inverter_limit', 'diagnostics', 'Inverter limit status', 'Status inverterbegränsning'),
    status(1818, 'protection_ep14', 'diagnostics', 'Protection status (EP14)', 'Skyddsstatus (EP14)'),
    status(1811, 'protection_ep15', 'diagnostics', 'Protection status (EP15)', 'Skyddsstatus (EP15)'),
    status(1804, 'protection_eb101', 'diagnostics', 'Protection mode (EB101)', 'Skyddsläge (EB101)'),
    status(1805, 'defrosting', 'diagnostics', 'Defrosting (EB101)', 'Avfrostning (EB101)'),
    status(1018, 'frost_protection', 'diagnostics', 'Frost protection status', 'Status frysskydd'),
    // Hot water: what started it and what is allowed to make it.
    status(137, 'hotwater_controlled_by', 'hotwater', 'Hot water mode controlled by', 'Varmvattenläge styrs av'),
    status(747, 'temp_lux_forces_start', 'hotwater', 'Temporary lux forces a hot water start', 'Tillfällig lyx tvingar varmvattenstart'),
    status(1038, 'hotwater_mode', 'hotwater', 'Current hot water mode', 'Aktuellt varmvattenläge'),
    status(1915, 'hotwater_spa_mode', 'hotwater', 'Hot water comfort mode (SPA)', 'Varmvatten komfortläge (SPA)'),
    status(318, 'hotwater_compressors_available', 'hotwater', 'Compressors available for hot water', 'Tillgängliga kompressorer varmvatten'),
    status(1109, 'hotwater_compressors_docked', 'hotwater', 'Compressors docked for hot water', 'Dockade kompressorer varmvatten'),
    // Additional heat.
    status(688, 'immersion_permitted', 'diagnostics', 'Internal immersion heater permitted', 'Intern elpatron tillåten'),
    status(1062, 'additional_heat_blocked', 'diagnostics', 'Step controlled additional heat blocking', 'Blockering stegstyrd tillsats'),
    // Cooling, pool and ventilation.
    status(1019, 'cooling_status', 'cooling', 'Cooling status', 'Kylstatus'),
    status(1053, 'cooling_blocked', 'cooling', 'Cooling blocking', 'Blockering kyla'),
    status(319, 'pool_compressors_available', 'pool', 'Compressors available for pool 1', 'Tillgängliga kompressorer pool 1'),
    status(358, 'ers1_blocked', 'ventilation', 'ERS 1 blocking', 'Blockering ERS 1')
];

// These move continuously on a pump with an outdoor unit, so they are swept, not change-logged.
const defrostProgress: Register[] = [
    status(407, 'time_to_defrosting', 'diagnostics', 'Time to defrosting (EB101)', 'Tid till avfrostning (EB101)'),
    status(408, 'defrosting_index', 'diagnostics', 'Defrosting index (EB101)', 'Avfrostningsindex (EB101)')
];

// Sampled about once a minute for the capture's two hours, so a mode change shows as a delta.
const ventilationWatch: Register[] = [
    // 104 and 1037 are already in the table. Watching that same register, not a copy under a second name,
    // lets a normal poll's reading count as the minute's sample instead of logging it twice.
    registers.find((r) => r.address === 104 && r.direction === Dir.Out)!,
    registers.find((r) => r.address === 1037 && r.direction === Dir.In)!,
    // In the table since 1.6.1, opt-in: watched by reference for the same reason.
    registers.find((r) => r.address === 2251 && r.direction === Dir.In)!,
    registers.find((r) => r.address === 2252 && r.direction === Dir.In)!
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
    ...ventilationWatch, ...statusRegisters, ...defrostProgress])]);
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
        ...ventilationConfig, ...ventilationWatch, ...defrostProgress],
    watch: ventilationWatch,
    status: statusRegisters,
    hunt: {registers: huntRegisters, min: 35, max: 50, maxWatch: 6}
};
