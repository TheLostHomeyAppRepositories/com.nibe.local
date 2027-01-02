import {Dir, Register} from '../../lib/registers';

// Enum maps + the S-series register table. The register types and pure helpers live in
// lib/registers.ts; the derived catalog (registerByName, pickerPrimary) is built by
// makeProfile() in profile.ts.

export const returnairMap = Object({
    0: "Normal",
    1: "Speed 1",
    2: "Speed 2",
    3: "Speed 3",
    4: "Speed 4"
});

export const priorityMap = Object({
    10: "Off",
    20: "Hot water",
    30: "Heating",
    40: "Pool",
    60: "Cooling"
});

export const modeMap = Object({
    0: "Auto",
    1: "Manual",
    2: "Immersion heater only"
});

// Smart Price Adaption influence scales. Each function has its own range and Nibe does not
// name the steps, so the label is the numeral — `enumLabel` falls back to the key when a
// translation is missing, which is what makes an untranslated numeral safe here.
//
// These exist alongside `picker: true` for the same reason register 237's `modeMap` does: the
// picker capability holds the labels the UI shows, while the `enum` map is what the dedicated
// `.enum` flow card builds its autocomplete from. A picker must NOT also carry `scale` —
// `fromRegisterValue` tests scale first and would hand the enum capability a number.
const numeralMap = (from: number, to: number) => {
    const map: Record<number, string> = {};
    for (let value = from; value <= to; value++)
        map[value] = String(value);
    return Object(map);
};

// Heating rejects 0 (CSV min=1, def=5); pool and cooling start at 0 = no influence (def=2);
// hot water runs 1..4 (def=2) rather than 1..10.
export const spaHeatingInfluenceMap = numeralMap(1, 10);
export const spaInfluenceMap = numeralMap(0, 10);
export const spaHotwaterInfluenceMap = numeralMap(1, 4);

// SG Ready's requested mode (holding 6008), in Nibe's own mode names.
export const sgReadyModeMap = Object({
    0: "Blocking",
    1: "Normal",
    2: "Low price",
    3: "Overcapacity"
});

// Wireless room sensors (input 2800.., step 2), found on Pro-Z's S1156 (fw 4.14.6) by a scan of the
// whole input space: 2800 = 24.8 and 2802 = 22.0, and their mean is exactly climate system 1's
// average at 116 (23.4). NIBE's changelog 2.27.5 added "registers to read data from wireless units"
// without naming them. The slot order is NOT the zone order (1.3.4) and NOT the wireless-unit order
// (5.4): his first slot is the sensor listed second in both. So the app never names a slot — each is
// offered with its live reading and the user picks by value. 2801/2803 mirrored 2800/2802 exactly and
// are left unmapped. Eight slots, not NIBE's forty units: one house rarely has more, and each costs a
// detection read and a compose entry.
export const wirelessSlots = Array.from({length: 8}, (_, i) => 2800 + 2 * i);

export const registers: Register[] = [
    // External sensor mailboxes, not persistent settings or displayed measurements.
    // Live S1155 test: FC6 writes are accepted, then the pump clears the mailbox to
    // 0x8000 within ~1 second. BT1 input 1 and BT50 input 26 follow raw / 10,
    // but use by the heating zone depends on pump configuration; see docs/external-sensors.md.
    {address: 5987, name: "external_temperature.h5987_bt50", direction: Dir.Out,
     group: "heating", role: "heating", internal: true, noAction: true, writeOnly: true, scale: 10, min: 5, max: 40,
     info: {en: "External indoor temperature (BT50)", sv: "Extern inomhustemperatur (BT50)"}},
    {address: 5217, name: "external_temperature.h5217_bt1", direction: Dir.Out,
     group: "heating", role: "heating", internal: true, writeOnly: true, scale: 10, min: -50, max: 60,
     info: {en: "External outdoor temperature (BT1)", sv: "Extern utetemperatur (BT1)"}},
    // Rad 1 Temp
    // Outdoor temperature lives with heating rather than on Main. It is only ever interesting
    // against something heating owns — the heat curve it drives, and the outdoor average the
    // summer cut-off (184) compares against — and splitting the threshold from the temperature
    // it is judged by across two devices is what made that setting unreadable.
    {address:    1, name: "measure_temperature.i1_outside",         direction: Dir.In,  group: "heating",     scale:  10, // Aktuell utetemperatur (BT1)
     info: {en: "Current outdoor temperature (sensor BT1)", sv: "Aktuell utetemperatur (givare BT1)"}},
    // Indoor temperature has three candidate addresses that are NOT the same quantity, which is
    // why this uses `sources` (user picks) rather than `altAddresses` (detection picks silently):
    //   116 — "Room average temp. clim. system 1", the value that regulates. All six model CSVs
    //         agree this is climate system 1. Nibe's CSV titles it "(BT50)", which is legacy
    //         wording and wrong on zone firmware: the maintainer's S1155 has NO wired room
    //         sensor at all (26/25/24 all answer with a Modbus exception, and "Use room sensor
    //         CS1" reads 0), yet 116 reports a real, independently moving value — it is coming
    //         from the wireless room unit assigned to the zone. So don't say BT50 to the user.
    //   111 — "Room average temp. clim. system 6". This was the primary until 0.9.13, on the
    //         mistaken reading that the CSVs put BT50 there. On the maintainer's S1155 it returns
    //         the not-available sentinel, so the capability resolved to nothing at all.
    //    26 — "Roomsensor 1-1", one individual sensor rather than a system average. Listed on
    //         every model except the S735, where it is undocumented and yet the only one that
    //         answers (halderex, on both Modbus and MyUplink).
    // In a multi-zone house more than one of these is alive and they genuinely differ, so the
    // pump cannot decide — see docs/pairing.md. The band is 5..40 rather than something wider so
    // that a disconnected sensor reading a flat 0 is rejected instead of accepted as 0 °C.
    // The name is the BARE `measure_temperature`, not a `.iNN_` sub-capability, and that is
    // load-bearing rather than a style slip. Homey's Climate feature and its thermostat tile both
    // key on the root capability id: a device exposing only dotted temperatures is skipped by
    // Climate entirely, and the tile needs a matching root `measure_temperature` +
    // `target_temperature` pair — promote only one and it degrades into separate sensor rows
    // (halderex, measured on a Homey Pro; PR #5). Same reasoning as `measure_power` and
    // `alarm_generic`: an official root id is what makes Homey's own features see the device.
    //
    // The rename costs this capability's Insights history, which cannot be migrated — a log is
    // bound to the capability id that created it. `renamedRegisters` in profile.ts carries the
    // stored *selection* across, which is the part that would otherwise break a pump outright.
    {address:  116, name: "measure_temperature",                    direction: Dir.In,  group: "heating",     scale:  10, // Rumstemperatur (BT50) klimatsystem 1
     altPlausible: {min: 5, max: 40},
     sources: [
         {address: 116, label: {en: "Climate system 1 average — wired or wireless room sensors", sv: "Medelvärde klimatsystem 1 (trådade eller trådlösa rumsgivare)"}},
         {address: 111, label: {en: "Climate system 6 average", sv: "Medelvärde klimatsystem 6"}},
         {address:  26, label: {en: "Room sensor BT50 — wired or external input", sv: "Rumsgivare BT50 (trådad eller extern ingång)"}},
         ...wirelessSlots.map((address) => ({address, label: {en: "Wireless room sensor", sv: "Trådlös rumsgivare"}}))
     ],
     info: {en: "Indoor temperature used to regulate climate system 1", sv: "Inomhustemperatur som reglerar klimatsystem 1"}},
    // One wireless room sensor each, read-only. Retired: room sensors are their own devices now
    // (lib/room-sensors.ts), so these stay only on Heating devices that already carry them, until
    // the slot gets its sensor device.
    ...wirelessSlots.map((address, i): Register => ({address, name: `measure_temperature.i${address}_wireless_${i + 1}`,
     direction: Dir.In, group: "heating", scale: 10, optIn: true, retired: true, plausible: {min: 5, max: 40},
     info: {en: "Wireless room sensor temperature. The order can differ from the zones and menu 5.4", sv: "Temperatur från en trådlös rumsgivare. Ordningen kan skilja sig från zonerna och meny 5.4"}})),
    // Rad 2 Framledning
    {address: 1017, name: "measure_temperature.i1017_calculated_supply", direction: Dir.In, group: "heating", scale:  10, // Beräknad framledning klimatsystem 1
     info: {en: "Target supply temperature (climate system 1)", sv: "Önskad framledningstemperatur (klimatsystem 1)"}},
    {address:    5, name: "measure_temperature.i5_heating_supply",  direction: Dir.In,  group: "heating",     scale:  10, // Framledning (BT2) klimatsystem 1
     info: {en: "Actual heating supply line temperature (BT2)", sv: "Verklig framledningstemperatur (BT2)"}},
    // External supply line sensor, fitted after a buffer tank or an extra heat source (S1155/S1255,
    // S1156/S1256, SMO S40). Most pumps have none and answer the not-available sentinel, so it is
    // opt-in: offered where pairing/Repair detection reads it, never sprouted on existing devices.
    // The band keeps a model that answers a flat 0 for an unfitted sensor from offering it.
    {address:   39, name: "measure_temperature.i39_external_supply", since: '1.5.2', direction: Dir.In,  group: "heating", advanced: true,     scale:  10, optIn: true, plausible: {min: 1, max: 95}, // Extern framledning (BT25)
     info: {en: "External supply line temperature (BT25), where that sensor is fitted", sv: "Extern framledningstemperatur (BT25), där givaren är monterad"}},
    // Rad 3
    {address:   11, name: "measure_degree_minutes_NIBE.h11_degree_minutes",   direction: Dir.Out, group: "heating", scale: 10, size: 32, noAction: true, // Gradminuter (s32)
     info: {en: "Accumulated heating deficit that decides when the compressor starts", sv: "Ackumulerat värmeunderskott som avgör när kompressorn startar"}},
    {address:    7, name: "measure_temperature.i7_heating_return",  direction: Dir.In,  group: "heating",     scale:  10, // Returledning (BT3)
     info: {en: "Heating return line temperature (BT3)", sv: "Returledningstemperatur (BT3)"}},
    // External return line sensor, the BT25 counterpart (S1155/S1255, SMO S40 only; S1156/S1256
    // does not list 88). Opt-in for the same reason as BT25.
    {address:   88, name: "measure_temperature.i88_external_return", since: '1.5.3', direction: Dir.In,  group: "heating", advanced: true,     scale:  10, optIn: true, plausible: {min: 1, max: 95}, // Extern returledning (BT71)
     info: {en: "External return line temperature (BT71), where that sensor is fitted", sv: "Extern returledningstemperatur (BT71), där givaren är monterad"}},
    // Rad 4
    // Relocated to 1636 on the S330/S332, which do not list 1102 at all. The S2125 and S320/S325 list both,
    // and 1102 is the wrong one: on a VVM S320 with an S2125 it read 0 while heating and 100 during hot
    // water, where 1636 read 79 and 24 and matched the display (issue 10). Hence 1636 first with an outdoor
    // unit. A percentage, so the band is the full 0..100: 0 is a pump that is not running.
    {address: 1102, name: "measure_percentage_NIBE.i1102_heating_pump",       direction: Dir.In, group: "heating", advanced: true,     scale: 1, // Värmebärarpumphastighet (GP1)
     altAddresses: [1636], altPlausible: {min: 0, max: 100}, altFirstWith: "measure_temperature.i1478_outdoor_supply",
     info: {en: "Heating medium pump speed (GP1)", sv: "Värmebärarpumpens hastighet (GP1)"}},
    {address: 1104, name: "measure_percentage_NIBE.i1104_source_pump",        direction: Dir.In, group: "groundsource", advanced: true, scale: 1, // Köldbärarpumphastighet (GP2)
     info: {en: "Brine pump speed (GP2)", sv: "Köldbärarpumpens hastighet (GP2)"}},
    // Rad 5
    {address:   10, name: "measure_temperature.i10_source_in",      direction: Dir.In,  group: "groundsource", scale: 10, // Köldbärare in (BT10)
     info: {en: "Brine temperature entering your heat pump (BT10)", sv: "Köldbärartemperatur in till din värmepump (BT10)"}},
    {address:   11, name: "measure_temperature.i11_source_out",     direction: Dir.In,  group: "groundsource", scale: 10, // Köldbärare ut (BT11)
     info: {en: "Brine temperature leaving your heat pump (BT11)", sv: "Köldbärartemperatur ut från din värmepump (BT11)"}},
    // Rad 6
    {address: 1028, name: "measure_enum_NIBE.i1028_priority",                 direction: Dir.In,  group: "core",       enum: priorityMap, // Prio
     info: {en: "Current production (heating, hot water, pool…)", sv: "Pågående produktion (värme, varmvatten, pool…)"}},
    // Same register 1028 as the enum above, kept as a raw number so it can be logged in
    // Insights (the enum is a string capability Homey can't chart). Hidden from the tile, and
    // `secondary` keeps it out of the pairing/repair lists too: it is one register with two
    // representations, and offering the user a separate "Priority (value)" row to tick is noise
    // about an implementation detail.
    {address: 1028, name: "measure_priority_NIBE.i1028_priority_value",       direction: Dir.In,  group: "core",       noAction: true, secondary: true, // Prio (raw)
     info: {en: "Raw operating-priority code (10 off, 20 hot water, 30 heating, 40 pool, 60 cooling), logged over time", sv: "Rå driftprioritetskod (10 av, 20 varmvatten, 30 värme, 40 pool, 60 kyla), loggas över tid"}},
    // Undocumented second "Priority" register, seen only in third-party register dumps
    // (absent from Nibe's own Modbus manual), sitting inside the energy-log block next to
    // 3821/3823 rather than beside 1028. Internal corroboration for an idle 1028.
    // See docs/energy-attribution.md for missing evidence and correction rules.
    {address: 3804, name: "measure_priority_NIBE.i3804_energylog_priority",  direction: Dir.In,  group: "energy",     role: "main", internal: true, // Prio (energy log, undocumented)
     info: {en: "Undocumented second priority value, logged for comparison with Priority", sv: "Odokumenterat andra prioritetsvärde, loggas för jämförelse med Driftprioritering"}},
    {address:   40, name: "measure_water.i40_flow_sensor",          direction: Dir.In,  group: "heating", advanced: true,     scale:  10, // Flödesgivare (BF1)
     info: {en: "Heating medium flow (sensor BF1)", sv: "Värmebärarflöde (givare BF1)"}},
    // Rad 7
    {address: 1048, name: "measure_watt_NIBE.i1048_compressor_add_power",     direction: Dir.In,  group: "energy", advanced: true, role: "main", scale: 1, // Kompressor tillförd effekt
     info: {en: "Electrical power drawn by the compressor", sv: "Eleffekt som kompressorn drar"}},
    {address: 2166, name: "measure_watt_NIBE.i2166_energy_usage",             direction: Dir.In,  group: "energy", role: "main", scale: 1, size: 32, // Momentan använd effekt (u32)
     info: {en: "Total electrical power used by your heat pump right now", sv: "Total eleffekt din värmepump använder just nu"}},
    // Fallback power source for the energy allocator on models with no 2166 — it does not
    // exist on S320/S325, S330/S332 or S2125, and without a power reading the allocator is
    // skipped entirely, leaving every per-function meter and COP permanently empty.
    //
    // `internal`: the allocator already republishes its power source as `measure_power`, so
    // this must not become a third visible copy of the same number on models that have both.
    // Verified against a live S1155 (2026-07-28) alongside 2166 over a hot-water cycle: it is
    // an *averaged* reading, so it lags on the compressor ramp (920 W vs 1621 W) and overruns
    // on the way down — but the integral is what the allocator uses, and over the run that came
    // to 0.1293 kWh against 2166's 0.1311 kWh (1.4%). The CSV's "kWh" unit is wrong: this is
    // kW/100, hence scale 0.1, exactly like 1027 below.
    //
    // Register 2727 "Current power" was the other candidate and is NOT usable: it answered
    // every read but sat at a flat zero through a 3.3 kW compressor run, tracking the EME 20
    // accessory registers (2176/2178) rather than the pump.
    {address: 2305, name: "measure_watt_NIBE.i2305_energylog_power",          direction: Dir.In,  group: "energy", role: "main", scale: 0.1, size: 32, internal: true, // Energilogg momentan förbrukning
     info: {en: "Total electrical power used by your heat pump right now (energy log, averaged)", sv: "Total eleffekt din värmepump använder just nu (energilogg, medelvärde)"}},
    // Rad 8
    {address: 1047, name: "measure_temperature.i1047_inverter",     direction: Dir.In,  group: "diagnostics", advanced: true, scale:  10, // Invertertemperatur
     info: {en: "Temperature of the compressor inverter", sv: "Temperatur på kompressorns inverter"}},
    // The models with an outdoor unit (S2125, S320/S325, S330/S332) keep the compressor's own readings at
    // the outdoor unit's addresses (EB101): speed here, starts (1083), run time (1087) and the refrigerant
    // temperatures (13, 14, 16). On a VVM S320 the first three never answer, and 1803, 1489 and 1491 match
    // myUplink (issue 10). Compressor status (1100) has no such address on the S320/S325 and S2125.
    {address: 1046, name: "measure_frequency.i1046_compressor",     direction: Dir.In,  group: "diagnostics", scale:  10, // Kompressorfrekvens, aktuell
     altAddresses: [1803], altPlausible: {min: 0, max: 200},
     info: {en: "Current compressor speed", sv: "Aktuell kompressorfrekvens"}},
    // Rad 9
    {address:    8, name: "measure_temperature.i8_warmwater_top",   direction: Dir.In,  group: "hotwater",    scale:  10, // Varmvatten topp (BT7)
     info: {en: "Hot water temperature at the top of the tank (BT7)", sv: "Varmvattentemperatur i toppen av tanken (BT7)"}},
    {address:    9, name: "measure_temperature.i9_hot_water",       direction: Dir.In,  group: "hotwater",    scale:  10, // Varmvatten laddning (BT6)
     info: {en: "Hot water charging temperature (BT6)", sv: "Laddtemperatur varmvatten (BT6)"}},
    // Rad 10 Frånluft
    {address:   19, name: "measure_temperature.i19_return_air",     direction: Dir.In,  group: "ventilation", scale:  10, // Frånluft (AZ10-BT20)
     info: {en: "Extract air temperature from the house (BT20)", sv: "Frånluftstemperatur från huset (BT20)"}},
    {address:   20, name: "measure_temperature.i20_supply_air",     direction: Dir.In,  group: "ventilation", scale:  10, // Avluft (AZ10-BT21)
     info: {en: "Exhaust air temperature after heat recovery (BT21)", sv: "Avluftstemperatur efter värmeåtervinning (BT21)"}},
    // The other two sensors of an ERS heat recovery unit (S1155/S1255 and S320/S325 CSVs; the S735
    // lists them at 81/82 and 2138/2139, which diagnostic-registers.ts sweeps until one is seen
    // answering). Measured 2026-12-07 on an S1155 with ERS S10: 20.8 and 8.8 °C. An S1155 without an
    // ERS answers exception 1 on both. Opt-in like BT25: offered where pairing/Repair detection reads
    // them, never sprouted on existing devices. BT22's band excludes a flat 0; BT23's cannot, since
    // 0 °C is real outdoor air.
    {address:   42, name: "measure_temperature.i42_ers_supply_air", since: '1.6.0',  direction: Dir.In,  group: "ventilation", scale:  10, optIn: true, plausible: {min: 1, max: 60}, // Tilluft (AZ30-BT22)
     info: {en: "Supply air temperature into the house after heat recovery (BT22), where an ERS is fitted", sv: "Tilluftstemperatur in i huset efter värmeåtervinning (BT22), där en ERS är monterad"}},
    {address:  107, name: "measure_temperature.i107_ers_outdoor_air", since: '1.6.0', direction: Dir.In,  group: "ventilation", scale:  10, optIn: true, plausible: {min: -50, max: 50}, // Uteluft (AZ30-BT23)
     info: {en: "Outdoor air temperature entering the ERS (BT23), where an ERS is fitted", sv: "Uteluftstemperatur in i ERS (BT23), där en ERS är monterad"}},
    // The ERS's two fans, live, in percent (S1155/S1255 and S320/S325 CSVs; GQ2/GQ3 per the ERS S10-400
    // installer manual). Measured 2026-12-07 on an S1155 with ERS S10: both 30 at Normal, 100 at
    // Speed 4. An S1155 without an ERS answers exception 1 on both (read 2026-12-12). Opt-in like
    // BT22: 0 is a real reading (a speed step set to 0 %), so no band can tell a stopped fan from a
    // register that means something else on a model whose CSV does not list it.
    {address: 2251, name: "measure_percentage_NIBE.i2251_ers_extract_fan", since: '1.6.1', direction: Dir.In,  group: "ventilation", advanced: true, scale: 1, optIn: true, plausible: {min: 0, max: 100}, // Fläkthastighet ERS1 (AZ30-GQ2)
     info: {en: "Live speed of the ERS extract air fan (GQ2), where an ERS is fitted", sv: "Aktuell hastighet för ERS frånluftsfläkt (GQ2), där en ERS är monterad"}},
    {address: 2252, name: "measure_percentage_NIBE.i2252_ers_supply_fan", since: '1.6.1',  direction: Dir.In,  group: "ventilation", advanced: true, scale: 1, optIn: true, plausible: {min: 0, max: 100}, // Fläkthastighet ERS1 (AZ30-GQ3)
     info: {en: "Live speed of the ERS supply air fan (GQ3), where an ERS is fitted", sv: "Aktuell hastighet för ERS tilluftsfläkt (GQ3), där en ERS är monterad"}},
    // ERS and ventilation settings an owner changes by season, from NIBE menus 1.2.2 and 7.2.11
    // (ERS S10-400 installer manual) and the HTS 40 humidity menu. Ranges are the CSV's. Read
    // 2026-12-12 on an S1155 without an ERS: 228, 4085 and 4089 answer exception 1, so detection
    // can tell; 997 answers its default 60 with no humidity sensor fitted, hence manualOnly.
    // 4085 and 4089 are listed only for S1155/S1255 and S320/S325; 228 also for S1156/S1256 and
    // S735; 997 for every model. NIBE numbers S-series registers globally: of the 2378 addresses
    // in two or more of the six CSVs, none names a different quantity (checked 2026-12-12), so a
    // model whose list lacks one either answers an exception or means the same setting.
    // None has been written on a pump yet (2026-12-12).
    {address:  228, name: "target_temperature.h228_night_cooling_start", since: '1.6.1',    direction: Dir.Out, group: "ventilation", advanced: true, scale: 1, min: 20, max: 30, optIn: true, plausible: {min: 20, max: 30}, // Starttemperature Night cooling 1
     info: {en: "Extract air temperature above which night cooling may run the fans at Speed 4", sv: "Frånluftstemperatur över vilken nattsvalkan får köra fläktarna på hastighet 4"}},
    {address: 4085, name: "target_temperature.h4085_bypass_cutout", since: '1.6.1',         direction: Dir.Out, group: "ventilation", advanced: true, scale: 1, min: 5, max: 30, optIn: true, plausible: {min: 5, max: 30}, // Bypass set point value (ERS 1)
     info: {en: "Extract air temperature the ERS bypass opens above, plus the margin set on the heat pump", sv: "Frånluftstemperatur som ERS-bypassen öppnar över, plus marginalen som ställs in på värmepumpen"}},
    {address: 4089, name: "boolean_NIBE.h4089_bypass_during_heating", since: '1.6.1',       direction: Dir.Out, group: "ventilation", advanced: true, bool: true, optIn: true, plausible: {min: 0, max: 1}, // Bypass during heating (ERS 1)
     info: {en: "Lets the ERS bypass open while heating is still permitted", sv: "Låter ERS-bypassen öppna medan värme fortfarande är tillåten"}},
    {address:  997, name: "target_percentage_NIBE.h997_humidity_setpoint", since: '1.6.1', direction: Dir.Out, group: "ventilation", advanced: true, scale: 1, min: 30, max: 90, optIn: true, manualOnly: true, // Set point value (RH)
     info: {en: "Target relative humidity. Requires an HTS 40 humidity sensor", sv: "Önskad relativ luftfuktighet. Kräver en fuktgivare HTS 40"}},
    // Rad 11 Frånluft status
    // scale 100 is a unit conversion, not the register's factor (which is 1): the register
    // holds a 0..100 percentage, and Homey's official `fan_speed` expects a 0..1 fraction,
    // so dividing by 100 maps percent -> fraction. Don't "correct" this to 1 against the
    // open-source datasets — they'd read the raw percent and mis-scale the capability 100x.
    {address:  109, name: "fan_speed.h109_returnair_normal",                  direction: Dir.Out, group: "ventilation", scale: 100, min: 0, max: 1, // Frånluft fläkthastighet normal
     info: {en: "Normal speed of the exhaust air fan", sv: "Frånluftsfläktens normalhastighet"}},
    {address: 1037, name: "measure_enum_NIBE.i1037_return_fan_step",          direction: Dir.In,  group: "ventilation", enum: returnairMap, // Fläktläge 1 0-Normal Övrigt 1-4
     info: {en: "Currently active fan mode", sv: "Aktivt fläktläge"}},
    // The setting behind 1037: NIBE's "Ventilation mode" (S1155/S1255, S1156/S1256, S320/S325, S735;
    // not in the S2125 or S330/S332 CSVs). Measured 2026-12-07 on an S1155 with ERS S10: menu Speed 4
    // set 104 to 4 and both ERS fans went 30 -> 100 %. Speed 1-4 fall back to Normal by themselves
    // after "Return time fan 1-4" (115-118, 1-24 h, default 4) — the pump's clock, not ours.
    {address:  104, name: "fan_mode_NIBE.h104_fan_mode", since: '1.5.6',                       direction: Dir.Out, group: "ventilation", enum: returnairMap, picker: true, pickerValues: [0, 1, 2, 3, 4], // Ventilationsläge
     info: {en: "Fan mode setting: normal or speed 1-4", sv: "Inställt fläktläge: normal eller steg 1-4"}},
    // Rad 12 Eltillsats
    // Nibe's title is "Operating mode internal add. heat" — a mode, not a step count. It was
    // mapped as "active steps", which was an invented meaning: the Swedish comment on this very
    // line already said driftläge. Exposed as a flag because that is the question a user has
    // ("is the immersion heater running?") and the mode's non-zero values are undocumented.
    {address: 1029, name: "status_NIBE.i1029_additive_heat_active",          direction: Dir.In,  group: "core",       bool: true, // Driftläge intern tillsats
     info: {en: "Immersion heater status", sv: "Elpatronens status"}},
    // Incoming main fuse rating (A). Read-only info on the main device (replaces the old
    // static setting so it only appears there).
    {address:  103, name: "fuse_NIBE.h103_fuse",                              direction: Dir.Out, group: "electrical", advanced: true,       scale: 1, noAction: true, // Säkring inkommande (A)
     info: {en: "Main fuse rating", sv: "Huvudsäkringens storlek"}},
    // 16-bit raw with scale 100 means the register carries hundredths of a kW (a multi-kW
    // value in watts wouldn't fit 16 bits), so scale 0.1 converts that to plain watts to
    // match the other measure_watt_NIBE power registers. Retyped off meter_power so it no
    // longer counts as a lifetime energy meter — it's an instantaneous power reading, and
    // keeping any meter_power.* on the main device would pollute Homey's Energy tab.
    // scale 0.1 is a unit conversion, not the register's factor (which is 100 across every
    // S-model): the raw value is in units of 0.01 kW, and this capability reports watts, so
    // raw / 0.1 == raw * 10 == watts. Don't "correct" this to 100 against the open-source
    // datasets — that would report kW into a watt capability (1000x low).
    {address: 1027, name: "measure_watt_NIBE.i1027_additive_effect",          direction: Dir.In,  group: "energy", role: "main", scale: 0.1, // Effekt intern tillsats
     info: {en: "Power from the immersion heater", sv: "Effekt från elpatronen"}},
    // Rad 13 Eltillsats statistik
    {address: 1025, name: "measure_hour_NIBE.i1025_additive_usage_total",     direction: Dir.In,  group: "statistics", scale:  10, size: 32, // Total drifttid tillsats (s32)
     info: {en: "Total runtime of the immersion heater", sv: "Total drifttid för elpatronen"}},
    {address: 1069, name: "measure_hour_NIBE.i1069_additive_usage_hotwater",  direction: Dir.In,  group: "hotwater", advanced: true,   scale:  10, size: 32, // Total varmvatten drifttid tillsats (s32, tiondels timmar)
     info: {en: "Immersion heater runtime for hot water", sv: "Elpatronens drifttid för varmvatten"}},
    // Rad 14 Kompressor utomhus temp avg
    {address: 1083, name: "measure_count_NIBE.i1083_compressor_starts",       direction: Dir.In,  group: "statistics", scale: 1, size: 32, // Kompressorstarter (s32)
     altAddresses: [1489], altPlausible: {min: 0, max: 10_000_000},
     info: {en: "Number of compressor starts", sv: "Antal kompressorstarter"}},
    // In "heating" rather than "statistics": this is the value register 184 is compared against,
    // so it belongs beside the setting it decides, not in a statistics list on another device.
    {address:   37, name: "measure_temperature.i37_outside_avg",    direction: Dir.In,  group: "heating",     scale:  10, // BT1 - Average outside temperature -Medeltemperatur (BT1)
     info: {en: "Average outdoor temperature, used to decide when heating stops", sv: "Medelutetemperatur, används för att avgöra när värmen stoppar"}},
    // Rad 15 Kompressor statistik
    {address: 1087, name: "measure_hour_NIBE.i1087_compressor_usage_total",   direction: Dir.In,  group: "statistics", scale: 1, size: 32, // Total drifttid kompressor (s32)
     altAddresses: [1491], altPlausible: {min: 0, max: 1_000_000},
     info: {en: "Total compressor runtime", sv: "Total drifttid för kompressorn"}},
    // Lifetime cumulative energy counters (u32, tenths of a kWh). Deliberately a custom
    // meter_kwh_NIBE type, not Homey's meter_power: the function devices already report
    // consumption to the Energy tab via meter_power.total, so a second meter_power here
    // would double-count. These feed the derived total COP (production / consumption) on
    // the main device — see TOTAL_COP_CAPABILITY in roles.ts.
    {address: 3821, name: "meter_kwh_NIBE.i3821_total_production",            direction: Dir.In,  group: "energy", role: "main", scale: 10, size: 32, relative: true, // Tot. production
     info: {en: "Heat energy your heat pump has delivered since this device was added", sv: "Värmeenergi din värmepump har levererat sedan enheten lades till"}},
    {address: 3823, name: "meter_kwh_NIBE.i3823_total_consumption",           direction: Dir.In,  group: "energy", role: "main", scale: 10, size: 32, relative: true, // Tot. consumption
     info: {en: "Electricity your heat pump has used since this device was added", sv: "El din värmepump har använt sedan enheten lades till"}},
    // Per-function delivered energy (u32, tenths of kWh), shown since pairing like the
    // totals above. incl-additive for heating/hot water (fair for COP, which is charged the
    // additive heater's electricity too); pool/cooling only exist compressor-only. Each
    // lands on its function device via its group and, with that device's used energy from
    // the allocator, drives the device's rolling COP (see producedRegisterForRole).
    {address: 1577, name: "meter_kwh_NIBE.i1577_heating_produced",           direction: Dir.In,  group: "energy", role: "heating",  scale: 10, size: 32, relative: true, // Heating, incl. int. add.
     info: {en: "Heat energy delivered to heating, including the immersion heater", sv: "Värmeenergi levererad till uppvärmningen, inklusive elpatronen"}},
    {address: 1575, name: "meter_kwh_NIBE.i1575_hotwater_produced",          direction: Dir.In,  group: "energy", role: "hotwater", scale: 10, size: 32, relative: true, // Hot water, incl. int. add.
     info: {en: "Heat energy delivered to hot water, including the immersion heater", sv: "Värmeenergi levererad till varmvattnet, inklusive elpatronen"}},
    {address: 1581, name: "meter_kwh_NIBE.i1581_pool_produced",              direction: Dir.In,  group: "energy", role: "pool",     scale: 10, size: 32, relative: true, // Pool, compressor only
     info: {en: "Heat energy delivered to the pool", sv: "Levererad värmeenergi till poolen"}},
    {address: 1579, name: "meter_kwh_NIBE.i1579_cooling_produced",           direction: Dir.In,  group: "energy", role: "cooling",  scale: 10, size: 32, relative: true, // Cooling, compressor only
     info: {en: "Cooling energy delivered", sv: "Levererad kylenergi"}},
    // Free cooling from the ground, on the S1155/S1255 and S1156/S1256, which do not list 1579.
    // `internal`: only evidence at detection that the pump cools. Not a fallback for 1579: it
    // leaves out active cooling (HPAC/ACS), so a COP built on it would read far too low there.
    {address: 2019, name: "meter_kwh_NIBE.i2019_cooling_passive",            direction: Dir.In,  group: "cooling", scale: 10, size: 32, noAction: true, internal: true, detectionOnly: true, // Cooling, passive
     info: {en: "Passive cooling energy delivered", sv: "Levererad passiv kylenergi"}},

    // ---- The pump's own energy accounting (Nibe "Energy log") -------------------------------
    // All `internal`: polled and logged, never capabilities. These exist so the app can stop
    // *estimating* per-function energy and start reading what the pump itself booked — the
    // allocator was measured attributing 1.37 kWh to hot water on a day the pump's own counter
    // moved 1.00 kWh for the entire unit.
    //
    // CRITICAL: these report the PREVIOUS COMPLETED HOUR. They are static within the hour and
    // step at :00, so count the value when it steps and never difference it within the hour.
    //
    // The evidence, and its limits. On a live S1155: 2293 sat at 0.00 right through a hot-water
    // cycle, jumped to 1.99 at 08:00, held 1.99 for 59 minutes, then stepped to 0.13 at 09:00 —
    // sampled every 30 s. A later 3.5 h run polling every 5 s saw steps only at 10:00:13,
    // 11:00:11 and 12:00:09. Since the step logging is change-driven rather than scheduled, a
    // mid-hour update would have been logged with a mid-hour timestamp; none was.
    //
    // But that is one pump, one model, one cycle, and only four of these registers have ever
    // been *seen* to step (2283/2285/2291/2293). The additional-heat pair read a flat zero
    // throughout, and cooling/pool never answered at all, so their cadence is unobserved. The
    // change-driven logging keeps testing this claim for free: anything stepping at a timestamp
    // that is not :00 will say so.
    //
    // Separately established, and firmer: there is no current-HOUR variant. Every title
    // containing "hour" across all six model maps says "past hour", and Nibe's published symbol
    // list has no input registers in this range at all.
    //
    // Nibe's published register list has no input registers in this range at all (it predates
    // the block, as it predates 3821/3823), so the CSV titles and live observation are all the
    // documentation there is. div=100 -> scale 100.
    {address: 2283, name: "meter_kwh_NIBE.i2283_log_produced_heating",       direction: Dir.In,  group: "energy", role: "main", scale: 100, size: 32, internal: true, // Energy log - produced heating, past hour
     info: {en: "Heat delivered to heating in the last completed hour", sv: "Värme levererad till uppvärmningen senaste hela timmen"}},
    {address: 2285, name: "meter_kwh_NIBE.i2285_log_produced_hotwater",      direction: Dir.In,  group: "energy", role: "main", scale: 100, size: 32, internal: true,
     info: {en: "Heat delivered to hot water in the last completed hour", sv: "Levererad värme till varmvatten senaste hela timmen"}},
    {address: 2287, name: "meter_kwh_NIBE.i2287_log_produced_pool",          direction: Dir.In,  group: "energy", role: "main", scale: 100, size: 32, internal: true,
     info: {en: "Heat delivered to the pool in the last completed hour", sv: "Levererad värme till poolen senaste hela timmen"}},
    {address: 2289, name: "meter_kwh_NIBE.i2289_log_produced_cooling",       direction: Dir.In,  group: "energy", role: "main", scale: 100, size: 32, internal: true,
     info: {en: "Cooling delivered in the last completed hour", sv: "Levererad kyla senaste hela timmen"}},
    {address: 2291, name: "meter_kwh_NIBE.i2291_log_used_heating",           direction: Dir.In,  group: "energy", role: "main", scale: 100, size: 32, internal: true,
     info: {en: "Electricity used for heating in the last completed hour", sv: "El använd till värme senaste hela timmen"}},
    {address: 2293, name: "meter_kwh_NIBE.i2293_log_used_hotwater",          direction: Dir.In,  group: "energy", role: "main", scale: 100, size: 32, internal: true,
     info: {en: "Electricity used for hot water in the last completed hour", sv: "El använd till varmvatten senaste hela timmen"}},
    {address: 2295, name: "meter_kwh_NIBE.i2295_log_used_pool",              direction: Dir.In,  group: "energy", role: "main", scale: 100, size: 32, internal: true,
     info: {en: "Electricity used for the pool in the last completed hour", sv: "El använd till poolen senaste hela timmen"}},
    {address: 2297, name: "meter_kwh_NIBE.i2297_log_used_cooling",           direction: Dir.In,  group: "energy", role: "main", scale: 100, size: 32, internal: true,
     info: {en: "Electricity used for cooling in the last completed hour", sv: "El använd till kyla senaste hela timmen"}},
    {address: 2299, name: "meter_kwh_NIBE.i2299_log_add_heating",            direction: Dir.In,  group: "energy", role: "main", scale: 100, size: 32, internal: true,
     info: {en: "Immersion heater energy used for heating in the last completed hour", sv: "Elpatronens energi till värme senaste hela timmen"}},
    {address: 2301, name: "meter_kwh_NIBE.i2301_log_add_hotwater",           direction: Dir.In,  group: "energy", role: "main", scale: 100, size: 32, internal: true,
     info: {en: "Immersion heater energy used for hot water in the last completed hour", sv: "Elpatronens energi till varmvatten senaste hela timmen"}},
    {address: 2303, name: "meter_kwh_NIBE.i2303_log_add_pool",               direction: Dir.In,  group: "energy", role: "main", scale: 100, size: 32, internal: true,
     info: {en: "Immersion heater energy used for the pool in the last completed hour", sv: "Elpatronens energi till poolen senaste hela timmen"}},

    // Compressor-only delivered energy, alongside the "including additional heat" counters
    // above. Mapped to test whether 3821 tracks compressor-only output: the per-function
    // counters overshoot it by +0.99% (S320) and +0.54% (S1155, which has neither cooling nor
    // pool), so cooling exclusion is not the explanation. Subtracting these from 1575/1577
    // also gives the additional-heat share per function.
    {address: 1583, name: "meter_kwh_NIBE.i1583_hotwater_produced_compressor", direction: Dir.In, group: "energy", role: "main", scale: 10, size: 32, internal: true,
     info: {en: "Heat delivered to hot water by the compressor alone", sv: "Levererad värme till varmvatten enbart från kompressorn"}},
    {address: 1585, name: "meter_kwh_NIBE.i1585_heating_produced_compressor",  direction: Dir.In, group: "energy", role: "main", scale: 10, size: 32, internal: true,
     info: {en: "Heat delivered to heating by the compressor alone", sv: "Värme levererad till uppvärmningen enbart från kompressorn"}},
    {address: 1091, name: "measure_hour_NIBE.i1091_compressor_usage_hotwater",direction: Dir.In,  group: "hotwater", advanced: true,   scale: 1, size: 32, // Total drifttid kompressor varmvatten (s32)
     info: {en: "Compressor runtime for hot water", sv: "Kompressorns drifttid för varmvatten"}},
    // Nibe splits compressor runtime three ways and no further: the lifetime total (1087), hot
    // water (1091) and cooling (279). There is no heating or pool equivalent on any of the six
    // model maps, and deriving one as total minus the others would be wrong — defrost cycles and
    // pool runtime are in that remainder too. So heating and pool simply have no runtime, and
    // cooling gets the one Nibe does publish rather than being left short of hot water for no
    // reason. Present on the S1155/S1255 and S735; absent elsewhere, where detection drops it.
    {address:  279, name: "measure_hour_NIBE.i279_compressor_usage_cooling", direction: Dir.In,  group: "cooling", advanced: true,    scale: 1, size: 32, // Total drifttid kompressor kyla (u32)
     info: {en: "Compressor runtime for cooling", sv: "Kompressorns drifttid för kyla"}},
    // Rad 16b Rumstemperatur (zoner)
    //
    // The indoor setpoint. This is the register the myUplink app writes when you set an indoor
    // temperature — verified on a live S1155 (fw 1036) by setting 35 °C then 28 °C in the iOS app
    // and sweeping all 2065 registers: 2505 was the only one of them to follow, both times.
    // Writing it drives real demand rather than just storing a number — after the change degree
    // minutes went -14.6 -> -339.1 and the compressor started.
    //
    // NOT registers 206/205/204/203 ("Room sensor set point value climate system N") or 55
    // ("External adjustment with room sensor"), which look like the obvious candidates and are
    // legacy on zone firmware: they sit at their factory default with "Use room sensor" off, and
    // holding 2503 "External setting for adjustment migrated" reads 1. Exposing them would give
    // the user a temperature control that silently does nothing.
    //
    // Nibe's CSVs title this family only `id:12801`..`id:12840` — holding 2505..2583, step 2,
    // s32 — which is why searching the register maps for "zone" finds nothing but the
    // `Zone N affected by ECS1` flags at 2119..2158. Those flags are how a zone is detected:
    // an unconfigured zone reads 0 here rather than its documented default of 20.
    //
    // The CSV documents min 50 / max 300 (5.0..30.0 °C) and is WRONG — the live register held
    // 350. Clamping to 30 would reject a setting the pump itself accepts, so the band is 5..35.
    //
    // WRITABLE — but only in one very specific shape, and getting that wrong looks exactly like a
    // read-only register. The pump ACKs every plausible write and silently discards all but a
    // two-word FC16 request assembled HIGH word first, the opposite of the order it reads in. See
    // writeRegisterValue() in lib/connection.ts for the measured matrix. Confirmed on two models:
    // halderex's S735 (PR #5) and the maintainer's S1155.
    //
    // This register was briefly shipped read-only on the strength of a test that tried FC6 and
    // FC16 low-word-first and concluded the pump refused writes. Three of the four shapes ACK, so
    // a partial matrix is indistinguishable from an unwritable register. If it ever looks inert
    // again, check the word order before concluding anything.
    //
    // Not register 206: that one accepts writes and the controller ignores them — a controlled
    // A/B/A experiment swung it 10 °C either side of the room temperature and moved neither the
    // calculated supply nor the degree-minute rate (dev/experiment-room-control.mjs).
    //
    // Zones 2-40 sit at 2507..2583 (step 2, same shape), in the order menu 1.3.4 lists them. The
    // thermostat drives ONE zone, and which one is the user's call: Pro-Z's S1156 (fw 4.14.6) has
    // zone 1 display-only and zone 2 controlling, so a thermostat hard-wired to 2505 set a zone
    // that regulates nothing. NIBE's own model (Smart Home manual M12858): each zone computes a
    // supply and the hottest one drives the climate system, so a zone is a demand signal on a
    // shared circuit, never a room heated on its own — which is why zones are a choice of
    // thermostat target here and not devices. An unconfigured zone reads a flat 0, which
    // altPlausible rejects, so only real zones are offered; a single-zone pump has nothing to pick.
    {address: 2505, name: "target_temperature",                                direction: Dir.Out, group: "heating",    scale: 10, size: 32, min: 5, max: 35,
     plausible: {min: 5, max: 35}, altPlausible: {min: 5, max: 35}, // Rumstemperatur börvärde zon 1
     sources: Array.from({length: 40}, (_, i) => ({address: 2505 + 2 * i, label: {en: `Zone ${i + 1}`, sv: `Zon ${i + 1}`}})),
     info: {en: "Target indoor temperature (menu 1.1, selected zone)", sv: "Önskad inomhustemperatur (meny 1.1, vald zon)"}},
    //
    // Smart Price Adaption. Worth having as a setting in its own right, and it is also the prime
    // suspect for why writes to the zone setpoint (2505) are accepted and then discarded: SPA
    // recomputes the indoor setpoint from the electricity price, so an external write is
    // overwritten by the pump's own controller within a poll — the same way register 11's degree
    // minutes are. `1918` is what SPA is doing right now, so the influence is visible rather than
    // mysterious.
    // Each function's SPA controls live in that function's own group, so they follow the feature
    // the user already picked rather than needing one of their own. 843 is the exception: a single
    // whole-pump 0/1 (menu 7.1.10, on all six model maps) while the per-function switches are
    // 844/846/849, so it goes in `core` and lands on Main beside operating mode and priority. It
    // sat on Heating from 0.9.13, when there was no per-function enable to confuse it with; once
    // there was, Heating showed two toggles both called Smart Price Adaption.
    //
    // The cost of `core` is that deviceTemplate() skips it when writing detection's "this register
    // never answered" overrides — core being the fixed baseline — so a firmware lacking 843 would
    // keep a switch that throws when tapped. Accepted knowingly: 843 is documented for every model
    // and answers on the pump this was built against, and the alternative, a feature group holding
    // a single register, cost a GroupId, five roleGroups entries and twelve locale strings.
    {address:  843, name: "boolean_NIBE.h843_spa_activated",                   direction: Dir.Out, group: "core",       bool: true, // Aktiverad (Smart prisanpassning)
     info: {en: "Smart Price Adaption. Shifts consumption towards cheaper hours", sv: "Smart Price Adaption. Flyttar förbrukningen mot billigare timmar"}},
    // SG Ready requested mode, written over Modbus instead of the wired SG Ready inputs. Flow-only,
    // for owners who drive SG Ready from an automation: its own "Set SG Ready mode" card on Main
    // and nothing else — no capability, no polling. The pump only acts on it once SG Ready is set
    // up on the pump and "Activate SG Ready via API" (3032, below) is on; the pump side is the
    // owner's to do. Documented only in the S1156/S1256 map (firmware 4.7.5+); an S1155 on 4.13
    // without SG Ready configured answers exception 1 for 6008 and the whole 1911-1913 family, so
    // on a pump where it isn't available the write fails with that error rather than being hidden.
    // Not also in "Set value of a register": an enum register must not carry a scale (see the
    // picker note at the top), and one card per setting is the rule for Flows.
    {address: 6008, name: "sg_ready.h6008_requested_mode",                     direction: Dir.Out, group: "core",       role: "main", internal: true, writeOnly: true, flowOnly: true, enum: sgReadyModeMap, // Begärt driftläge (SG Ready)
     // Values: 0 blocking, 1 normal, 2 low price, 3 overcapacity.
     info: {en: "SG Ready requested mode", sv: "Begärt SG Ready-läge"}},
    // "Activate SG Ready via API": on hands SG Ready to Modbus (6008 above), off hands it back to
    // the wired inputs. Flow-only the same way, with its own "SG Ready – On/Off" card on Main.
    {address: 3032, name: "sg_ready.h3032_api_control",                        direction: Dir.Out, group: "core",       role: "main", internal: true, writeOnly: true, flowOnly: true, bool: true, // Aktivera SG Ready via API
     info: {en: "SG Ready mode set by Homey instead of the wired inputs", sv: "SG Ready-läget styrs av Homey i stället för de trådade ingångarna"}},
    // External power limitation (menu 7.4.2, "Extern effektbegränsning"). The pump offers it as a
    // function of the "AUX from Modbus" row in menu 7.4: 2740 picks that row's function (0 = not
    // used, 66 = this one), 2741 switches the input and 6007 is the limit in tenths of a kW.
    // Measured on an S1155: 2740 = 66 and 0 follow on the display, and a limit of 1.1 kW took the
    // compressor from 1,640 W to 1,213 W within a minute and then stopped it. 6007 answers only
    // while the function is selected, and only on a connection opened after it was. With any other
    // function in 2740, 2741 would run that function, so both need 2740 = 66 (writeRequirements).
    // Selected in Repair on Main, then set from two Flow cards. See lib/power-limit.ts.
    {address: 2740, name: "power_limit.h2740_function",                        direction: Dir.Out, group: "core",       role: "main", internal: true, flowOnly: true, // Aux från Modbus
     info: {en: "Function of the pump's AUX from Modbus input", sv: "Funktion för pumpens ingång AUX från Modbus"}},
    {address: 2741, name: "power_limit.h2741_active",                          direction: Dir.Out, group: "core",       role: "main", internal: true, flowOnly: true, bool: true,
     info: {en: "Power limit on or off", sv: "Effektbegränsning på eller av"}},
    // Watts, as Homey shows power. The manual allows less than 1.1 kW, but pumps declare 1.1 kW as
    // their lowest, and evcc's owners found lower values treated as the 4.2 kW default.
    {address: 6007, name: "power_limit.h6007_limit",                           direction: Dir.Out, group: "core",       role: "main", internal: true, flowOnly: true, scale: 0.01, min: 1100, max: 100000, roundDown: true,
     info: {en: "Highest power the heat pump may use", sv: "Högsta effekt som värmepumpen får använda"}},
    {address:  845, name: "spa_heating_influence_NIBE.h845_spa_heating_influence", direction: Dir.Out, group: "heating", enum: spaHeatingInfluenceMap, picker: true, pickerValues: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], // Prisanpassning värme grad av påverkan
     info: {en: "Older 1–10 scale, used only by existing Flows", sv: "Äldre skala 1–10, används bara av befintliga Flöden"}},
    // 844 is Smart Price Adaption's level for heating, menu 4.2.5's "Affect heating": 0 Off, 1 Comfort,
    // 2 Saving, 3 Saving PLUS. The S1155's display offers those four (2026-12-31) with Comfort as the
    // factory setting, which is the register's documented default, 1; it read 3 in August and shows
    // Saving PLUS. whatsinabyte/nibe-smo-mqtt-bridge selected each level on a controller and read the
    // same four values. NIBE's release notes never say when the names replaced the switch and 1-10
    // scale (845), and nothing on the pump tells which menu it has, so every pump gets the levels.
    //
    // The switch stays for the Flows, history and saved choices built on it, off the device. "On" is
    // any level, and switching on goes back to the last one seen (see keepsLevel); `onValue` is the
    // highest level, used when none has been seen. With the master (843) off the pump refuses all three.
    // 846 next door is hot water's: watched going 0 -> 4 -> 0 as it was toggled on the pump's panel,
    // whose menu offers only On and Off while hot water Smart control is off.
    //
    // The offsets these registers used to sit beside — 1914 heating, 1916 pool, 1917 cooling —
    // are deliberately NOT capabilities. 1914 does not answer on this firmware at all, which left
    // a trace on pool and cooling but not on heating or hot water, and a measurement that exists
    // for some functions and not others is worse than none. It also dodges an unresolved question:
    // both Nibe's CSV and yozik04/nibe give 1916/1917 factor 1 while giving 1914 factor 10, and
    // neither states a unit, so their true scale was never settled. dev/probe-spa.mjs still reads
    // all of them if that changes.
    {address:  844, name: "boolean_NIBE.h844_spa_heating_activated",          direction: Dir.Out, group: "heating",    bool: true, onValue: 3, offValue: 0, keepsLevel: true, // Prisanpassning värme aktiverad
     info: {en: "Smart Price Adaption for heating", sv: "Smart Price Adaption för värme"}},
    {address:  844, name: "spa_heating_level_NIBE.h844_spa_heating_level",     direction: Dir.Out, group: "heating",    picker: true, pickerValues: [0, 1, 2, 3], since: "1.6.5", // Prisanpassning värme, läge
     info: {en: "How far the electricity price may move heating", sv: "Hur mycket elpriset får flytta värmen"}},
    // 1918, "Operating mode (Smart Price Adaption)", is deliberately not a capability — but the
    // decoding is recorded here so nobody has to derive it twice. It speaks the SAME code space as
    // the operating priority (1028): measured on a live S1155 it read 30 ("Heating") while SPA was
    // adapting heating, dropped to 10 ("Off") the instant the master at 843 was switched off, and
    // returned to 30 when it came back. Nibe publishes no range for it at all (the CSV row is
    // min=max=def=0) and yozik04/nibe carries no enums, so that is measurement, not the manual.
    // It is a read-only label duplicating what the master switch and the per-function toggles
    // already say, which is why it is not worth a row on Main.
    // The rest of the SPA family. 843 above is the master switch (menu 7.1.10); each function then
    // has its own influence, and hot water runs 1..4 rather than 1..10. They stay grouped together
    // here for readability — `group` is what puts each on its own device, and the order a user
    // actually sees is the capability list in driver.compose.json, not this file.
    //
    // Every function gets the same pair — an enable and an influence — so the feature reads the
    // same way whichever device you open. Pool is the one gap: no pool enable is DOCUMENTED, in
    // any of the six model CSVs or in yozik04/nibe, so pool leans on the master at 843.
    //
    // It is also true of the hardware, which is worth stating because the two have diverged twice
    // in this very block (1914 and 902 are both listed for this model and neither answers).
    // Holding 847 was the obvious suspect: the sequence is otherwise a strict activated/influence
    // pairing — 844/845 heating, 846 hot water, 848 pool, 849/850 cooling — so 847 is exactly
    // where pool's enable belongs, and being in no source at all is precisely how 2505 hid as
    // `id:12801`. Checked anyway rather than assumed: a raw scan of holding 840..855 on a live
    // S1155 answered at 842-846 and 848-854 and skipped 847 entirely. Pool has no enable.
    //
    // Not an artefact of that pump lacking the POOL 40 accessory. The same pump has no cooling
    // either, and 849 "(SPA), cooling activated" answers and reads 1 — an enable register for a
    // function whose hardware is not fitted. So these registers are not gated on the accessory,
    // and 847's absence is the firmware's, not the plumbing's. The rest of the pool block answers
    // on that pump too (848 holds its setting, 1916 tracked the master 15 -> 0 -> 15), and
    // 1914/902 are missing on a pump that certainly does have heating and hot water: presence
    // here follows what the firmware implements, nothing else.
    //
    // 851 ("area", 0..255, read 22 on the live pump) stays out: it is the electricity price area,
    // and neither Nibe nor any community source publishes what the numbers mean.
    {address:  846, name: "boolean_NIBE.h846_spa_hotwater_activated",         direction: Dir.Out, group: "hotwater",   bool: true, onValue: 4, offValue: 0, // Prisanpassning varmvatten aktiverad
     info: {en: "Smart Price Adaption for hot water", sv: "Smart Price Adaption för varmvatten"}},
    {address:  902, name: "spa_hotwater_influence_NIBE.h902_spa_hotwater_influence", direction: Dir.Out, group: "hotwater", enum: spaHotwaterInfluenceMap, picker: true, pickerValues: [1, 2, 3, 4], // Prisanpassning varmvatten grad av påverkan
     info: {en: "Effect of electricity price on hot water (1–4)", sv: "Elprisets påverkan på varmvattnet (1–4)"}},
    {address:  848, name: "spa_influence_NIBE.h848_spa_pool_influence",       direction: Dir.Out, group: "pool",       enum: spaInfluenceMap, picker: true, pickerValues: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], // Prisanpassning pool grad av påverkan
     info: {en: "Effect of electricity price on pool heating (0 = none)", sv: "Elprisets påverkan på poolvärmen (0 = ingen)"}},
    {address:  849, name: "boolean_NIBE.h849_spa_cooling_activated",          direction: Dir.Out, group: "cooling",    bool: true, // Prisanpassning kyla aktiverad
     info: {en: "Smart Price Adaption for cooling", sv: "Smart Price Adaption för kyla"}},
    {address:  850, name: "spa_influence_NIBE.h850_spa_cooling_influence",    direction: Dir.Out, group: "cooling",    enum: spaInfluenceMap, picker: true, pickerValues: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], // Prisanpassning kyla grad av påverkan
     info: {en: "Effect of electricity price on cooling (0 = none)", sv: "Elprisets påverkan på kylan (0 = ingen)"}},
    // The same setting by menu 4.2.5's names, each selected on a controller and read back by
    // whatsinabyte/nibe-smo-mqtt-bridge. Any other number shows no level.
    {address:  850, name: "spa_cooling_level_NIBE.h850_spa_cooling_level",     direction: Dir.Out, group: "cooling",    picker: true, pickerValues: [0, 2, 6, 8], follows: "spa_influence_NIBE.h850_spa_cooling_influence", since: "1.6.5", // Prisanpassning kyla, läge
     info: {en: "How far the electricity price may move cooling", sv: "Hur mycket elpriset får flytta kylan"}},
    // Not here: 202 "Use room sensor climate system 1". An S1155 on zone software reads 1 there with
    // room control off (2978 reads 0). Removed in 1.6.5; read 2978 for room control.
    // Room control for climate system 1 (0 = off), for Autopilot's history: with it on, 1017 is not the curve alone.
    {address: 2978, name: "boolean_NIBE.h2978_room_control",                  direction: Dir.Out, group: "heating", role: "heating", internal: true, noAction: true, // Rumsgivarstyrning klimatsystem 1
     info: {en: "Room-sensor control for climate system 1", sv: "Rumsgivarstyrning för klimatsystem 1"}},
    // Menu 2.1 "More hot water". Nibe's Modbus manual (M12676EN) omits 697 entirely, and the
    // S1155 manual describes menu 2.1 as a fixed list ("Setting range: 3, 6 and 12 hours, as well
    // as the modes 'Off' and 'One-time increase'"), which makes it look like an enum. It isn't.
    //
    // Measured against the live S1155 on 2026-07-17: 697 is a plain count of *hours*. Writing N
    // sets holding 225 ("More hot water, number of minutes") to N*60 and input 1078 ("More hot
    // water status") to 1. That holds for every N in 1..127 — including 24 and 48, which this
    // pump's menu cannot even select, and odd values like 1, 4, 5, 47 and 100. The register is
    // not validated against the menu list. 0 is Off. It is s8 on the wire, so 128+ wraps negative
    // and the pump reads it back as 0. No raw value means "One-time increase": the whole 1..127
    // space is hour counts, leaving no room for a sentinel, so that mode is unreachable here.
    //
    // Exposed as a plain on/off with onValue 2 (a 2-hour boost) rather than a duration picker.
    // Any 1..127 is legal if a longer boost is ever wanted.
    {address:  697, name: "boolean_NIBE.h697_more_hotwater",                         direction: Dir.Out, group: "hotwater",   bool: true, onValue: 2, offValue: 0, // Mer varmvatten engångshöjning
     info: {en: "More hot water: a one-time 2-hour boost", sv: "Mer varmvatten: en engångshöjning på 2 timmar"}},
    // Rad 20 Strömförbrukning
    {address:   50, name: "measure_current.i50_sensor_v2",                    direction: Dir.In,  group: "electrical", scale: 10, size: 32, // Strömavkänare BE1 -L1 (u32)
     info: {en: "Current on phase L1 (sensor BE1)", sv: "Ström på fas L1 (givare BE1)"}},
    {address:   48, name: "measure_current.i48_sensor_v2",                    direction: Dir.In,  group: "electrical", scale: 10, size: 32, // Strömavkänare BE2 -L2 (u32)
     info: {en: "Current on phase L2 (sensor BE2)", sv: "Ström på fas L2 (givare BE2)"}},
    {address:   46, name: "measure_current.i46_sensor_v2",                    direction: Dir.In,  group: "electrical", scale: 10, size: 32, // Strömavkänare BE3 -L3 (u32)
     info: {en: "Current on phase L3 (sensor BE3)", sv: "Ström på fas L3 (givare BE3)"}},
    // Rad 21 Driftläge / pool
    {address:  237, name: "operating_mode_NIBE.h237_operating_mode",            direction: Dir.Out, group: "core",       enum: modeMap, picker: true, pickerValues: [0, 1, 2], // Driftläge
     info: {en: "Auto, Manual or Immersion heater only", sv: "Auto, Manuellt eller Endast elpatron"}},
    {address:   27, name: "measure_temperature.i27_pool",           direction: Dir.In,  group: "pool",        scale:  10, // Pooltemperatur
     info: {en: "Pool water temperature", sv: "Poolens vattentemperatur"}},
    // Rad 22
    {address:   12, name: "measure_temperature.i12_heating_supply", direction: Dir.In,  group: "heating", advanced: true,     scale:  10, // Framledning BT12 värme och varmvatten
     info: {en: "Supply temperature after the condenser (BT12)", sv: "Framledning efter kondensorn (BT12)"}},
    {address:   13, name: "measure_temperature.i13_discharge",      direction: Dir.In,  group: "diagnostics", advanced: true, scale:  10, // Hetgas BT14
     altAddresses: [1479], altPlausible: {min: -60, max: 200},
     info: {en: "Compressor discharge gas temperature (BT14)", sv: "Hetgastemperatur (BT14)"}},
    // Rad 23
    {address:   14, name: "measure_temperature.i14_liquid_line",    direction: Dir.In,  group: "diagnostics", advanced: true, scale:  10, // Vätskeledning BT15
     altAddresses: [1480], altPlausible: {min: -60, max: 200},
     info: {en: "Refrigerant liquid line temperature (BT15)", sv: "Köldmediets vätskeledningstemperatur (BT15)"}},
    {address:   16, name: "measure_temperature.i16_suction_gas",    direction: Dir.In,  group: "diagnostics", advanced: true, scale:  10, // Suggas BT17
     altAddresses: [1481], altPlausible: {min: -60, max: 200},
     info: {en: "Refrigerant suction gas temperature (BT17)", sv: "Köldmediets suggastemperatur (BT17)"}},
    // Advanced readings, asked for by an S2125 owner with a VVM S320 (GitHub issue 10).
    // 140 is this heat pump's own compressor: 33 beside a current 32.9 Hz on an S1155 (2026-12-31).
    // The lists of the models with an outdoor unit (S2125, S320/S325, S330/S332) have only 301, the
    // first outdoor unit's. 301 answers 0 on that S1155, so it may only ever be the fallback.
    {address:  140, name: "measure_frequency.i140_requested_compressor", since: '1.6.5', direction: Dir.In, group: "diagnostics", scale: 1, optIn: true, advanced: true, // Requested compressor frequency
     altAddresses: [301], altPlausible: {min: 0, max: 200},
     info: {en: "Compressor speed the heat pump is asking for", sv: "Kompressorfrekvens som värmepumpen begär"}},
    // The outdoor unit's own (EB101): only on the three lists above. An S1155 answers exception 1 on
    // 401, 1475, 1478 and 1622, but a flat 0 on 1805, hence foundWith. None has been read on an
    // outdoor unit yet (2026-12-31).
    {address: 1805, name: "status_NIBE.i1805_defrosting", since: '1.6.5',            direction: Dir.In, group: "diagnostics", bool: true, optIn: true, foundWith: "measure_temperature.i1478_outdoor_supply", // Defrosting (EB101)
     info: {en: "Shows when the outdoor unit melts off ice", sv: "Visar när utedelen avfrostas"}},
    {address:  401, name: "measure_count_NIBE.i401_outdoor_fan", since: '1.6.5',     direction: Dir.In, group: "diagnostics", scale: 1, optIn: true, advanced: true, // Fan speed (EB101), rpm
     info: {en: "Fan in the outdoor unit", sv: "Fläkten i utedelen"}},
    {address: 1478, name: "measure_temperature.i1478_outdoor_supply", since: '1.6.5', direction: Dir.In, group: "diagnostics", scale: 10, optIn: true, advanced: true, // Supply line (EB101-BT12)
     info: {en: "Water leaving the outdoor unit", sv: "Vattnet som lämnar utedelen"}},
    {address: 1475, name: "measure_temperature.i1475_outdoor_return", since: '1.6.5', direction: Dir.In, group: "diagnostics", scale: 10, optIn: true, advanced: true, // Return line (EB101-BT3)
     info: {en: "Water returning to the outdoor unit", sv: "Vattnet som går tillbaka till utedelen"}},
    {address: 1622, name: "measure_temperature.i1622_evaporator", since: '1.6.5',    direction: Dir.In, group: "diagnostics", scale: 10, optIn: true, advanced: true, // Evaporator (EB101-BT16)
     info: {en: "Refrigerant where heat is taken from the air", sv: "Köldmediet där värme tas ur luften"}},
    // Reads 0 while an S1155 heats the house (2026-12-31). On every S-series list.
    {address: 2196, name: "status_NIBE.i2196_hotwater_valve", since: '1.6.5',        direction: Dir.In, group: "hotwater", bool: true, optIn: true, advanced: true, // Reversing valve hot water (QN10)
     info: {en: "Shows when the valve sends the heat to hot water", sv: "Visar när ventilen styr värmen till varmvattnet"}},
    // Writable on paper, but no source documents what its values mean, so it stays a
    // read-only insight rather than a control we can't label honestly.
    // Register 19 "Holiday function status" is deliberately not mapped. Nibe documents no value
    // mapping for it on any of the six models (s8, min=0 max=0 — their notation for "undocumented
    // range"), and nothing in the Home Assistant community documents one either. The only
    // observation we have is -1 on a live S1155 with holiday mode off, which is not enough to say
    // what any other value means. Shown as a raw count it was a number nobody could interpret.
    // Map it if and when someone reads it with holiday mode actually on.
    // Rad 24
    // Ej på värdedelen av appen

    // Poolvärme inställningar temp
    {address:  687, name: "target_temperature.h687_pool_start",               direction: Dir.Out, group: "pool",       scale: 10, min: 10, max: 35,
     info: {en: "Pool temperature where heating starts", sv: "Pooltemperatur där uppvärmning startar"}},
    {address:  689, name: "target_temperature.h689_pool_stop",                direction: Dir.Out, group: "pool",       scale: 10, min: 10, max: 35,
     info: {en: "Pool temperature where heating stops", sv: "Pooltemperatur där uppvärmning stoppar"}},

    // On / Off delar på kortet
    // On / Off Nattsvalka
    // Fan-only (it speeds up the exhaust air fan, the compressor is not involved), so it lives in
    // ventilation with the fan's other registers rather than on the cooling device, which a pump
    // that cannot cool, like the S735 it was built for, never gets.
    // Relocated to 2955 on the S2125 and S330/S332 (the S320/S325 list both). A 0/1 flag, so
    // the band admits exactly those two values; writes follow the resolved address too.
    {address:  227, name: "boolean_NIBE.h227_nightchill",                            direction: Dir.Out, group: "ventilation", bool: true, // Nattsvalka 1
     altAddresses: [2955], altPlausible: {min: 0, max: 1},
     info: {en: "Night cooling using the exhaust air fan", sv: "Nattsvalka med hjälp av frånluftsfläkten"}},
    // On / Off Periodiskt varmvatten
    {address:   65, name: "boolean_NIBE.h65_periodic_hotwater",                      direction: Dir.Out, group: "hotwater", advanced: true,   bool: true, // Periodisk varmvatten
     info: {en: "Enable the periodic hot water boost", sv: "Aktivera periodisk varmvattenhöjning"}},

    {address: 1828, name: "status_NIBE.i1828_pool_circulation",                     direction: Dir.In,  group: "pool", advanced: true,       bool: true, // Pool 1 pump status
     info: {en: "Pool pump status", sv: "Poolpumpens status"}},
    {address:  691, name: "onoff.h691_pool_active",                           direction: Dir.Out, group: "pool",       bool: true,
     info: {en: "Enable pool heating", sv: "Aktivera poolvärme"}},

    // Inställning värmekurva
    {address:   26, name: "curve_mode_NIBE.h26_heat_curve",                   direction: Dir.Out, group: "heating",    picker: true, pickerValues: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], // Värmekurva klimatsystem 1
     info: {en: "Selector for the heating curve slope (0–15)", sv: "Väljare för värmekurvans lutning (0–15)"}},
    {address:   30, name: "curve_displacement_NIBE.h30_heat_curve_displacement", direction: Dir.Out, group: "heating", picker: true, pickerValues: [-10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], // Värmeförskjutning klimatsystem 1 RW
     info: {en: "Selector for the curve offset (−10…+10)", sv: "Väljare för kurvförskjutning (−10…+10)"}},
    // Inställning varmvatten
    {address:   56, name: "hotwater_demand_NIBE.h56_hotwater_demand_mode",    direction: Dir.Out, group: "hotwater",   picker: true, pickerValues: [0, 1, 2, 4], // Varmvatten behovsläge RW 0 = small, 1 = medium, 2 = large, 3 = not in use, 4 = Smart control
     info: {en: "Selector for the hot water demand mode", sv: "Väljare för varmvattnets behovsläge"}},
    {address:  697, name: "hotwater_increase_NIBE.h697_onetimeincrease_hotwater", direction: Dir.Out, group: "hotwater", picker: true, pickerValues: [0, 2, 3, 6, 12, 24, 48], // Mer varmvatten engångshöjning 0 = Från, 2 = Engångshöjning, 3 = 3 timmar, 6 = 6 timmar, 12 = 12 timmar, 24 = timmar, 48 = 48 Timmar
     info: {en: "Selector for a one-time hot water boost", sv: "Väljare för engångshöjning av varmvatten"}},
        // Inställning Periodiskt varmvatten
    {address:   66, name: "target_days_NIBE.h66_periodic_hw_interval", direction: Dir.Out, group: "hotwater", advanced: true, scale: 1, min: 1, max: 90, // Periodiskt varmvatten intervall i dagar
     info: {en: "Days between periodic hot water boosts", sv: "Dagar mellan periodiska varmvattenhöjningar"}},
    {address:   92, name: "hotwater_periodtime_NIBE.h92_periodtime_hotwater", direction: Dir.Out, group: "hotwater", advanced: true,   picker: true, pickerValues: [30, 45, 60, 120], // Periodiskt varmvatten längd i minuter
     info: {en: "Selector for the periodic hot water boost duration", sv: "Väljare för den periodiska varmvattenhöjningens längd"}},

    // Setpoints and degree-minute tuning. Ranges are the maintainer's pump (an S1155) —
    // the hot water start/stop limits in particular differ on other S models (S320/S330/
    // S2125 allow up to 70 °C), and the pool/ventilation ranges below come from the manual
    // rather than hardware, since those accessories aren't docked here to check against.
    {address:   34, name: "target_temperature.h34_min_supply",                direction: Dir.Out, group: "heating", advanced: true,    scale: 10, min: 5, max: 80, // Min framledning klimatsystem 1
     info: {en: "Lowest supply temperature your heat pump may produce (climate system 1)", sv: "Lägsta framledningstemperatur din värmepump får producera (klimatsystem 1)"}},
    {address:   38, name: "target_temperature.h38_max_supply",                direction: Dir.Out, group: "heating", advanced: true,    scale: 10, min: 5, max: 80, // Max framledning klimatsystem 1
     info: {en: "Highest supply temperature your heat pump may produce (climate system 1)", sv: "Högsta framledningstemperatur din värmepump får producera (klimatsystem 1)"}},
    {address:  184, name: "target_temperature.h184_auto_stop_heating",        direction: Dir.Out, group: "heating", advanced: true,    scale: 10, min: -20, max: 40, // Auto: stopptemp värme
     info: {en: "Outdoor temperature where automatic mode stops heating", sv: "Utetemperatur där autoläget stoppar värmen"}},
    {address:  185, name: "target_temperature.h185_auto_stop_addition",       direction: Dir.Out, group: "heating", advanced: true,    scale: 10, min: -25, max: 40, // Auto: stopptemp tillsats
     info: {en: "Outdoor temperature where automatic mode stops the immersion heater", sv: "Utetemperatur där autoläget stoppar elpatronen"}},
    {address:   93, name: "measure_minute_NIBE.h93_periodtime_heating",       direction: Dir.Out, group: "heating", advanced: true,    scale: 1, min: 0, max: 180, // Periodtid värme
     info: {en: "Maximum heating time before switching to hot water or pool", sv: "Längsta tid för värme innan växling till varmvatten eller pool"}},
    {address:   97, name: "measure_degree_minutes_NIBE.h97_dm_start_compressor", direction: Dir.Out, group: "heating", advanced: true, scale: 1, min: -1000, max: -30, // Startgradminuter kompressor
     info: {en: "Degree minutes at which the compressor starts heating", sv: "Gradminuter då kompressorn startar värmen"}},
    // A difference from h97, not an absolute degree-minute value — hence the positive range.
    {address:  679, name: "measure_degree_minutes_NIBE.h679_dm_diff_start_addition", direction: Dir.Out, group: "heating", advanced: true, scale: 1, min: 100, max: 2000, // Gradminuter differens start tillsats
     info: {en: "Degree minutes below the compressor start at which the immersion heater starts", sv: "Gradminuter under kompressorstarten då elpatronen startar"}},
    // Holding 18 "Limit DM" is deliberately not mapped. It is the degree minutes clamped to the
    // band the controller regulates in, not a setting: on a live pump it changes in the same poll
    // as register 11 and pins at the edge of the band (summer 2026: 11 drifted 0..100 while 18 sat
    // at 0). So it tells an owner nothing 11 doesn't, and being a holding register it used to be
    // offered as writable — a write the controller overwrites within a poll, exactly as it does
    // for register 11, which is why that one carries noAction.
    {address:   20, name: "measure_degree_minutes_NIBE.h20_cooling_dm",       direction: Dir.Out, group: "cooling", advanced: true,    scale: 10, min: -3000, max: 3000, // Gradminuter kyla
     info: {en: "Accumulated cooling surplus that decides when cooling starts", sv: "Ackumulerat kylöverskott som avgör när kylan startar"}},
    // Hot water start/stop come as three pairs, one per demand mode (register 56):
    // Small = low (60/64), Medium = normal (59/63), Large = high (58/62). The active mode
    // picks which pair the pump uses. All three are exposed so any mode is editable, and
    // ordered Small → Medium → Large so they read in that order in the UI.
    {address:   60, name: "target_temperature.h60_hotwater_start_small",      direction: Dir.Out, group: "hotwater",   scale: 10, min: 5, max: 55, // Start HW low (Small)
     info: {en: "Charging start temperature for the Small demand mode", sv: "Starttemperatur för behovsläget Litet"}},
    {address:   64, name: "target_temperature.h64_hotwater_stop_small",       direction: Dir.Out, group: "hotwater",   scale: 10, min: 5, max: 60, // Stop HW low (Small)
     info: {en: "Charging stop temperature for the Small demand mode", sv: "Stopptemperatur för behovsläget Litet"}},
    {address:   59, name: "target_temperature.h59_hotwater_start",            direction: Dir.Out, group: "hotwater",   scale: 10, min: 5, max: 60, // VV starttemperatur (Medium/normal)
     info: {en: "Charging start temperature for the Medium demand mode", sv: "Starttemperatur för behovsläget Medel"}},
    {address:   63, name: "target_temperature.h63_hotwater_stop",             direction: Dir.Out, group: "hotwater",   scale: 10, min: 5, max: 65, // VV stopptemperatur (Medium/normal)
     info: {en: "Charging stop temperature for the Medium demand mode", sv: "Stopptemperatur för behovsläget Medel"}},
    {address:   58, name: "target_temperature.h58_hotwater_start_large",      direction: Dir.Out, group: "hotwater",   scale: 10, min: 5, max: 70, // Start HW high (Large)
     info: {en: "Charging start temperature for the Large demand mode", sv: "Starttemperatur för behovsläget Stort"}},
    {address:   62, name: "target_temperature.h62_hotwater_stop_large",       direction: Dir.Out, group: "hotwater",   scale: 10, min: 5, max: 70, // Stop HW high (Large)
     info: {en: "Charging stop temperature for the Large demand mode", sv: "Stopptemperatur för behovsläget Stort"}},
    // Kept last, after all three demand modes. The flow-card autocompletes and the pairing lists
    // are ordered by this table, so a boost sitting between "start (Large)" and "stop (Large)"
    // broke the start/stop pairing the reader is following down the list.
    //
    // Nibe's setpoint for the *periodic* anti-legionella charge, and named only for that. It is
    // not what a manual "More hot water" boost aims at: this register read 60.0 while a boost
    // stopped at 58.1 °C.
    //
    // What a boost targets is the Large (luxury) stop point — NIBE's manuals describe menu 2.1 as
    // temporarily raising the pump to luxury hot water, and say luxury uses the immersion heater
    // alongside the compressor. Crucially it is *always* Large, not whichever demand mode (56) is
    // selected at the time, which is what reason.ts measures a finished boost against. Our own
    // measurements cannot confirm the number, because additional heat for hot water is blocked on
    // the test pump, so every boost ends at the compressor's ceiling rather than at a setpoint:
    // 53.4, 54.6, 55.0, then 58.1 with Large at 58.0 and 58.6 with Large at 66.0. The second of
    // those looks like a refutation and is not — the ceiling binds first, so the test is silent.
    //
    // To settle it, set Large BELOW the ceiling (say 54) and run a boost: stopping there proves
    // the target, and unlike every attempt so far the compressor can definitely reach it.
    //
    // Its floor is 55 °C, and the top of its 55..70 range needs the immersion heater — which is
    // exactly what the periodic charge is for.
    {address:   61, name: "target_temperature.h61_hotwater_stop_periodic",    direction: Dir.Out, group: "hotwater", advanced: true,   scale: 10, min: 55, max: 70, // Stopptemp. VV periodisk höjning
     info: {en: "Stop temperature for the periodic anti-legionella hot water charge. It usually needs the immersion heater.",
            sv: "Stopptemperatur för den periodiska legionellakörningen. Den kräver oftast elpatronen."}},
    {address:   94, name: "measure_minute_NIBE.h94_periodtime_pool",          direction: Dir.Out, group: "pool", advanced: true,       scale: 1, min: 0, max: 180, // Periodtid pool
     info: {en: "Maximum pool heating time before switching to heating or hot water", sv: "Längsta tid för poolvärme innan växling till värme eller varmvatten"}},

    // Alarm handling. h22 is a command: write 1 to acknowledge, it reads back 0.
    {address:   22, name: "button.h22_reset_alarm",                           direction: Dir.Out, group: "alarm",      bool: true, writeOnly: true, noAction: true, // Återställ larm
     info: {en: "Acknowledge and reset an active alarm on your heat pump", sv: "Kvittera och återställ ett aktivt larm på din värmepump"}},
    // Registers 196/197 ("on an alarm, lower the room / hot water temperature") are deliberately
    // not mapped. They are install-time pump configuration that fires only during a fault, so
    // they earn a permanent row in every user's pairing list for something nobody automates.
    // Set them on the pump if you want them.

    // The immersion/electric additive heater is a shared resource — it serves heating and
    // hot water (and electric pool assist), so its on/off lives on "main" alongside the
    // additive step (i1029) and power (i1027) readouts, not on the heating device. The
    // per-function permits below (h181 heating, h182 cooling) stay with their function.
    // On Main, with the immersion heater's own readouts, because its true scope is unverified.
    // Nibe titles it "Permit additional heat, HEATING", but Nibe titles have been wrong before
    // (116 is labelled BT50 and is not), and the pump's schedule modes carry a *global* "Block
    // additional heat" alongside "Block compressor" and "Hot water" — so the setting that really
    // governs the immersion is not per-function at all.
    //
    // What is known: 180 read 1 throughout a year in which a schedule had additional heat
    // blocked, so 180 is NOT what the schedule writes; they are separate mechanisms. Whether 180
    // also gates hot water could not be tested, since the immersion is never called for heating
    // in summer. Main claims less than Heating does.
    {address:  180, name: "boolean_NIBE.h180_enable_addition",                       direction: Dir.Out, group: "core",       bool: true, // Tillåt tillsats
     info: {en: "NIBE's permit for the immersion heater, labelled for heating only. A block set in your heat pump's schedule still applies.", sv: "NIBEs tillstånd för elpatronen, märkt för endast uppvärmning. En blockering i din värmepumps schema gäller ändå."}},
    {address:  181, name: "onoff.h181_enable_heating",                        direction: Dir.Out, group: "heating",    bool: true, // Tillåt värme
     info: {en: "Allow heating operation", sv: "Tillåt värmedrift"}},
    {address:  182, name: "onoff.h182_enable_cooling",                        direction: Dir.Out, group: "cooling",    bool: true, // Tillåt kyla
     info: {en: "Allow cooling operation", sv: "Tillåt kyldrift"}},
    // Master hot-water permit (Nibe's own on/off for hot water). OFF disables ALL hot
    // water: the pump then blocks the demand-mode (56) and "More hot water" (697) registers
    // entirely (Modbus "Illegal Function" on read and write), so the boost can't be used
    // either. For "auto off, manual boost only" keep this ON and set the active mode's start
    // temperature very low instead.
    //
    // Also the only observed way to actually abort a hot-water compressor cycle already in
    // progress: writing 697=0 alone clears the boost request (confirmed on a live pump via a
    // since-removed diagnostic trace on the pump's internal minutes-remaining/status registers)
    // but the compressor runs its current cycle to completion regardless — toggling 195 off
    // then back on does stop it. Deliberately not automated anywhere (e.g. clearOnDisable
    // doesn't do this on its own initiative beyond the user's own 195 write): forcing a running
    // compressor off this bluntly, on every boost cancellation, is likely worse for it than the
    // short-cycling protection this cycle completion exists to prevent. A manual, occasional
    // override is a different risk profile than the app doing it silently and routinely.
    {address:  195, name: "onoff.h195_enable_hotwater",                       direction: Dir.Out, group: "hotwater",   bool: true, // Tillåt varmvatten
     info: {en: "Allow hot water. Off disables all hot water, including the More hot water boost", sv: "Tillåt varmvatten. Av stänger av allt varmvatten, även engångshöjningen"}},

    // ---- Offer-all expansion (specs verified against yozik04 s1155_s1255.csv) ----
    // Alarm code (0 = no alarm), a read-only insight beside the reset/alarm-action controls.
    // The pump's alarm *number*. Deliberately mapped to the string `alarm_text_NIBE` rather
    // than a numeric capability: the device turns the code into text via lib/alarms.ts (and
    // also drives the derived `alarm_generic` flag), and a numeric capability would make Homey
    // auto-generate "Alarm code becomes greater/less than" flow triggers, which are meaningless
    // for an unordered fault code. `noAction` because it is read-only.
    {address: 1975, name: "alarm_text_NIBE",                                  direction: Dir.In,  group: "alarm",       noAction: true, // Alarm number
     info: {en: "Active alarm code (0 = no alarm)", sv: "Aktiv larmkod (0 = inget larm)"}},
    // Compressor running status (read-only on/off).
    {address: 1100, name: "status_NIBE.i1100_compressor_status",                    direction: Dir.In,  group: "diagnostics", bool: true, // Compressor status
     info: {en: "Compressor status", sv: "Kompressorns status"}},
    // External pulse energy meter BE6 — only present if such a meter is wired to the pump.
    // Relocated to 396 on the S320/S325. A meter that has counted nothing yet genuinely reads
    // 0, so the band includes it — unlike the room sensor, 0 here is data, not a dead read.
    {address:  398, name: "meter_kwh_NIBE.i398_pulse_energy",                 direction: Dir.In,  group: "electrical",  scale: 100, size: 32, // Pulse energy meter (BE6)
     altAddresses: [396], altPlausible: {min: 0, max: 1_000_000},
     info: {en: "Energy counted by an external pulse meter (BE6)", sv: "Energi räknad av extern pulsmätare (BE6)"}},
    // Photovoltaic / self-consumption accessory (EME 20), on its own `solarpanel`-class
    // device. Mapped to Homey's official energy capabilities so it reports generation to the
    // Energy tab: this is current generation (W), meter_power.solar is cumulative generation
    // (declared as exported via setEnergy). Both read 0 without the accessory.
    //
    // The sub-capability id is deliberate. This register used to be named bare `measure_power`,
    // which is also ACTIVE_POWER_CAPABILITY in roles.ts — the derived live-draw capability every
    // function device carries, and the *base* id Homey's real-time consumption reads. Two
    // different things answered to one string, so registerByName["measure_power"] resolved this
    // solar register while the rest of the app meant the derived one. Harmless in what it
    // produced (a wrong diagnostic line, a duplicated selection write) and one refactor away
    // from not being. The derived capability keeps the bare id because Homey requires it there;
    // this one moves.
    {address: 2176, name: "measure_power.i2176_solar_current",                direction: Dir.In,  group: "solar",       scale: 1, size: 32, // Current power (EME 20)
     info: {en: "Solar power generated right now (EME 20)", sv: "Soleffekt som genereras just nu (EME 20)"}},
    {address: 2180, name: "meter_power.solar",                                direction: Dir.In,  group: "solar",       scale: 10, size: 32, relative: true, // Total energy (EME 20)
     info: {en: "Solar energy generated since this device was added (EME 20)", sv: "Genererad solenergi sedan enheten lades till (EME 20)"}},
    // Hot water circulation accessory (BT70/BT82/BT83 + GP11). Absent → reads except/0.
    {address:   87, name: "measure_temperature.i87_outgoing_hotwater",  direction: Dir.In, group: "hotwater", scale: 10, // Outgoing hot water (BT70)
     info: {en: "Outgoing hot water temperature (BT70)", sv: "Utgående varmvattentemperatur (BT70)"}},
    {address:  174, name: "measure_temperature.i174_hw_comfort_return", direction: Dir.In, group: "hotwater", advanced: true, scale: 10, // Hot water comfort return (BT82)
     info: {en: "Hot water circulation return temperature (BT82)", sv: "Returtemperatur varmvattencirkulation (BT82)"}},
    {address:  175, name: "measure_temperature.i175_hw_comfort_heater", direction: Dir.In, group: "hotwater", advanced: true, scale: 10, // Hot water comfort heater (BT83)
     info: {en: "Hot water comfort heater temperature (BT83)", sv: "Temperatur varmvattenkomfortvärmare (BT83)"}},
    {address: 1063, name: "status_NIBE.i1063_hw_circulation",                       direction: Dir.In,  group: "hotwater", advanced: true,    bool: true, // Hot water circulation (GP11)
     info: {en: "Hot water circulation pump status", sv: "Varmvattencirkulationspumpens status"}},
    // Auto-mode cooling start temperature (sibling of h184/h185); holding register 183.
    {address:  183, name: "target_temperature.h183_auto_start_cooling",       direction: Dir.Out, group: "cooling", advanced: true,     scale: 10, min: -20, max: 40, // Auto mode, start temp cooling
     info: {en: "Outdoor temperature where automatic mode starts cooling", sv: "Utetemperatur där autoläget startar kylan"}}
];
