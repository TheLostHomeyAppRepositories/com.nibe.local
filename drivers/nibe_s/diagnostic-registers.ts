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

const humidityCandidates: Register[] = [331, 426, 2004, 2005, 2006].map((address) => ({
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

export const diagnosticSweep = {
    registers: [...humiditySlots, ...humidityCandidates, ...humidityControl, ...ersSensors, ...ventilationConfig,
        ...ventilationWatch],
    watch: ventilationWatch
};
