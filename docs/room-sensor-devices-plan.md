# Room sensors as their own devices: plan

Status: proposal, 2026-12-08. Nothing built. Supersedes nothing; `docs/indoor-sensor-plan.md` (1.3.0)
is about feeding Homey sensors *into* the pump and stays as it is.

## Why

A NIBE room unit (HTS 40, RMU S40, wireless room sensors) sits in a room, not in the utility room.
Today its temperature is an opt-in capability on the Heating device, so in Homey it lands in the
pump's zone, and its humidity is not exposed at all. jppun's bathroom HTS 40 reads 87–92 %; on the
pump tile that is wrong for the room the pump is in and useless for "bathroom humidity" automations.

As its own device in the right zone, a room unit feeds Homey's zone climate (temperature and
humidity per room) and gets Homey's built-in Flow cards for free.

## What the pump gives us (measured, not assumed)

| What | Where | Evidence |
|---|---|---|
| Slot answers | input `2800 + 2n`, n = 0..39 (40 slots) | exception 1 on an empty slot; but an answering slot is not always a unit (below) |
| Temperature | same register, scale 10 | jppun 2800/2808, own pump 2820 |
| Humidity | `2800 + 2n + 330` (= `3130 + 2n`), scale 10 | jppun HTS 40 3130 = bathroom; RMU S40 3138 followed breathing 41 → 96 % (2026-12-07) |
| Second word | `2801 + 2n`, `3131 + 2n` | mirrors / lags the first; ignore |
| No sensor value | `0x8000` | treat as unavailable, not 0 |

- Slots are not packed and their order follows neither zones (1.3.4) nor menu 5.4: the owner's
  only unit is in slot 11. The RMU S40 uses the same slot table: it pairs wirelessly in menu 5.4 even when the pump powers it.
- **Not every answering slot is a unit.** On the maintainer's S1155 slot 17 (2832) answers with a
  temperature equal to BT50 (input 26) at every read (21.6 on 2026-12-07; 22.6 four times on
  2026-12-08 while 2820 read 22.4), has no humidity (3162 answers exception 1), and input 116 (CS1
  average) is exactly the mean of 2820 and 2832. Modbus BT50 is enabled on that pump (input
  5986 = 1). So 2832 is where the pump lists its Modbus-fed BT50 as a room sensor, not a physical
  unit. **Rule: a slot becomes a sensor device only if its humidity (`slot + 330`) answers.** Every
  unit in scope (THS 10, RMU S40, HTS 40) has humidity; a temperature-only slot is BT50 or an
  out-of-scope unit and is not offered. Still to confirm on a pump without Modbus BT50 that no
  temperature-only slot appears there.
- No battery, signal or unit serial register exists in any S CSV. A device cannot tell *which*
  physical unit is in a slot, only that one is.
- Unresolved: own pump 3150 reads 27–31 % while myUplink shows 37 % for "Hela huset". The Homey
  myUplink device has shown exactly 37 % and room 21.3 °C since 2026-12-07 while the pump's values
  moved, so those two myUplink fields may be stale or a different source. Settle with a hand-warm
  test on 2820/3150.

## Which units (menu 5.4, "Connect wireless units", up to 40 per system)

NIBE's S-series room accessories all land in the same slot table. NIBE's own per-installation
register exports name the slot by the unit that sits in it (S1156 export: `2800 Temperature: HTS 1`,
`2802 Temperature: THS10 1`, `3132 Humidity: THS10 1`; S2125 export: `2800 Temperature: RMU S40`,
`3130 Humidity: RMU S40`).

| Unit | Measures | In the slot table | Notes |
|---|---|---|---|
| THS 10 | temperature, humidity | yes (S1156 export) | battery, wireless |
| RMU S40 | temperature, humidity; has a display | yes (S2125 export, jppun slot 5) | wireless, powered by the pump or USB; up to 32 per system |
| HTS 40 | temperature, humidity | yes, as "HTS n" (jppun slot 1) | wired humidity sensor; HTS 1–4 enabled by 998/1981–1983 |
| CDS 10 | CO2, temperature, humidity | temperature/humidity presumably | out of scope for now (2026-12-08); no CO2 register in any S CSV |
| SRV 10 | radiator thermostat | unknown | out of scope for now (2026-12-08) |
| RPP 10 | Wi-Fi repeater plug | no | nothing to show |

- **The unit type is not readable over Modbus**, as far as measured: the export labels come from the
  installation, and holding 2780–2899 on the maintainer's S1155 (read 2026-12-08) are a value table
  and settings, not per-slot type codes. So devices are named "Room sensor" and the owner renames.
  If a type register turns up later, use it for the default name and icon.
- **Battery is not exposed over Modbus**, as far as measured: no S CSV has a battery register, and
  a full read-only input scan of the maintainer's S1155 (one wireless unit, slot 11) answers only
  2820/2821 (temperature) and 3150/3151 (humidity) around the slot blocks; nothing else answers
  between 2700 and 3800. Battery level stays in myUplink. No `measure_battery`, and no
  `alarm_battery` guessed from a stale reading either: a slot that stops updating goes unavailable
  with a reason instead.
- **CDS 10 and SRV 10 are out of scope** (maintainer, 2026-12-08): no CO2, no thermostat control. If either fills a slot, it shows
  up like any other unit, with whatever temperature and humidity it reports.

## Device model

- **One Homey device per unit**, id `<ip>#sensor-<slot>`. Safe only because a sensor device never
  changes slot (no Repair; delete and re-add instead), and it lets the built-in `list_devices` hide
  sensors already added. Homey's `data` is fixed at creation, so **if a slot-changing Repair is ever
  added, switch to an id of its own with the slot in the store** (the critique's point 1).
- **One sensor driver per pump series**, but any number of pumps: each sensor stores its pump's
  address like the pump devices do.
- **A second driver, `nibe_s_sensor`** (decided 2026-12-08 after comparing both against the code;
  see "Engine changes"). Homey's "Add device → Nibe Live" then lists "Room sensor" next to the pump.
- **Device class `sensor`**, set in the sensor driver's compose file.
- **Capabilities, all official types:**
  - `measure_temperature` (bare) — what Homey's zone climate and the device tile read.
  - `measure_humidity` (bare) — added only if `slot + 330` returns a value at pairing/repair.
  - Nothing else. No `onoff`, no settings beyond the shared Advanced ones.
- **No custom Flow cards.** Homey's own "Temperature changed / is above", "Humidity changed / is
  above" work on official capabilities. Our generic register cards should *not* offer sensor
  devices (they have no register-table entries of their own).
- **Model-agnostic:** a new `ModelProfile.roomSensors?: {base: 2800, slots: 40, humidityOffset:
  330, scale: 10}`, and the device class in `lib/sensor-device.ts`. No `nibe_f_sensor` until someone
  measures the slots on an F pump; then it is a 10-line subclass, like `nibe_s`.

### Engine changes: a second driver, not a sensor kind in `nibe_s`

Compared against the code (2026-12-08). A "sensor" kind inside `nibe_s` breaks or touches ~30 sites
that read `Role` as "a pump function": `capabilitySyncPlan`/`registersForRole` would strip
`measure_temperature`/`measure_humidity` on every init (a sensor has no role registers);
`collectInstallProfile` spreads `roleGroups[role]` and throws for a sensor; `onRepair`'s
`groupInfo` indexes `roleGroups[role]`; `extraCapabilities` would add `meter_power.total`; every
pump-setting mirror (tank, alarms, firmware, consent, debug logging, poll interval,
`syncToSiblings`) would write to every sensor. And two things no guard fixes: Homey's settings form
is per driver, so every sensor would show the pump's Energy, Hot water, Poll interval, Firmware and
Privacy settings; and the generic Flow cards without a capability filter would list sensors.

A second driver avoids all of it:

- **`lib/sensor-device.ts`** (~80 lines): `PumpConnection.get(host, sProfile, transport)` (same
  profile object, or `get()` throws), `attach(this)`, two synthetic registers named
  `__sensor.<address>` (unique names: `unionRegisters()` keys by name, and a sensor register called
  `measure_temperature` would overwrite Heating's), `onRegisterRaw` → `setCapabilityValue`, and an
  empty slot noticed in `onPollComplete(readNames)` (a failed read never reaches `onRegisterRaw`),
  unavailable after the grace period. Being a wanted register gives an empty slot the 5-minute
  retry, not a permanent "absent".
- **`PumpSubscriber.role`** becomes `Role | null`. The `role === 'main'` lookups and the energy
  subscribers already skip a non-match. `desiredPollSeconds` must ignore sensors (without Main it
  takes the lowest any subscriber asks for).
- **`pumpDevices(host)`** collects from every driver, as `pairedAddresses()` already does. That alone
  makes `movePump()`/`relocatePump()` reach sensors; the sensor gets a `reconnectTo()`.
- **Transport** (port, unit id, address mode) is stored on the sensor at pairing: whichever device
  starts first opens the connection. A later port/unit-id change on the pump's devices does not
  reach sensors (`syncToSiblings` is per driver); have `movePump()` copy it, or accept it.
- **Untouched:** `roles.ts`, `capabilitySyncPlan`, the energy allocator, Flow cards, analytics
  dedupe, `checkConfig`, `displayOrder` and every settings mirror. `indoor-sensors.ts` already skips
  every `com.nibe.local` driver.
- Pairing cannot cross drivers: `Homey.createDevice` creates a device of the driver whose pair
  session runs. So the pump's own pairing does **not** offer sensors; the owner adds them with
  Add device → Nibe Live → Room sensor (same step migration needs anyway).
- `lib/indoor-sensors.ts` keeps skipping `com.nibe.local` devices when averaging Homey sensors into
  BT50: averaging a NIBE unit back into the pump is a loop.

## Pairing (the sensor driver)

Homey's built-in `list_devices` → `add_devices` templates: no HTML or JS of our own.

- For each paired pump (`getDriver('nibe_s').getDevices()`), read the 40 slots and their humidity
  over the existing connection; offer every slot **with humidity** that isn't already a device.
- The built-in list shows a name and an icon only, so the reading has to be in the offered name
  ("Room sensor 21.4 °C · 41 %") for the owner to tell units apart. That name then sticks until
  renamed; proposal: offer it that way and accept the rename, or use a custom list view later if
  it reads badly. Decide at the mock.
- Sensors chosen in Main's Repair (migration) come pre-selected, named after the old capability.
- Copy, one line: "Move each sensor to its room in Homey after adding it."

## Repair on a sensor device

None at first. If a slot moves, the owner deletes the sensor device and adds it again. Build a
Repair screen only if that turns out to happen (the slot-stability test says how likely).

## Icon

New `drivers/nibe_s_sensor/assets/icon.svg`: a wall-mounted
room unit outline with a small thermometer/droplet, in the style of the existing role icons. Mock
for approval before drawing the final.

## Migration (post-1.0, so it needs one)

Decided by the maintainer on 2026-12-08:

- **New owners:** add room sensors as their own devices (Add device → Nibe Live → Room sensor).
  Heating's per-slot wireless capabilities are no longer offered.
- **Existing owners:** the **Repair of the main device** shows the room sensors it finds, what
  migrating to sensor devices changes, and **which Flows will be affected**, before anything changes.

What exists today on a Heating device:

1. `measure_temperature.i28xx_wireless_n` opt-in capabilities (slots 1–8): Insights logs, and
   possibly Flows (our generic numeric cards with a `register` argument, Homey's own
   "temperature changed" cards on the capability, or the capability used as a Flow token).
2. Heating's own `measure_temperature` with `addresses.measure_temperature` pointing at a wireless
   slot (jppun: 2808). That is "which sensor the pump regulates on".

**(2) is untouched.** Heating keeps its indoor-temperature source and the `sources` choice; extend
that list from 8 to 40 slots. "What the pump regulates on" and "the temperature in the bathroom"
are different questions.

### The Repair step on Main

Homey's docs settle it: "when repairing the `Homey.createDevice()` method is not available"
(Apps SDK, Pairing → Repairing). Repair cannot create devices, so migration is two steps:

1. **Repair on Main** shows the room sensors found, each with its live reading, and what migrating
   changes: "Wireless room sensor 5 moves off Heating to a device of its own. Its Insights history
   stays behind. Flows that use it need the new device." No Flow scan: knowing their Flows is the
   owner's job (maintainer, 2026-12-08). The owner ticks the sensors to migrate; Repair stores the
   choice on Main.
2. **Add device → Nibe Live** lists those sensors pre-checked and pre-named from the old capability
   titles. When a sensor device exists for a slot, Heating drops that slot's capability at its next
   `syncCapabilities()` (the override is stripped by `migrateSelection()`), and only then. Until the
   device exists nothing is removed, so a half-finished migration loses nothing.

Nothing is automatic. Owners who never open Repair keep their Heating capabilities working. Default
device names can repeat ("Room sensor" twice); that is normal in Homey when units can't be told
apart.

### Retiring the old capabilities

- **Release A** (sensor devices ship): old capabilities keep working where they exist; not offered
  for new selection; Repair-on-Main migration available.
- **Release B** (removing the per-slot registers for good) is a future problem, not planned
  (maintainer, 2026-12-08; noted in `tasks/todo.md`). Keeping 8 opt-in registers costs little;
  removing them breaks Flows for owners who never migrated.

Also:

- **Unmerged Autopilot branches** read Heating's bare `measure_temperature` only, so they are not
  affected. Re-check when they merge.
- `docs/analytics.md` / `docs/analytics-taxonomy.md`: if analytics should count sensor devices or
  migrations, read the taxonomy first and port any new property to both repos.

## Order of work

1. **Tests on real hardware** (blocking):
   - Slot stability with the owner's two units: connect a second unit, restart the pump, remove a
     unit; check the first unit's slot each time.
   - Own pump 31 % vs myUplink 37 %: hand-warm test on 2820/3150.
2. Mocks for approval: the Main Repair migration screen and the icon. The sensor pairing list,
   tile and Flow cards are Homey's own; review only their copy.
   The sensor tile and Flow cards are Homey's own; review only their copy.
3. Engine: `lib/sensor-device.ts`, the `nibe_s_sensor` driver, `Role | null`, cross-driver
   `pumpDevices`. Unit test for the slot probe and synthetic registers; integration test attaching a
   sensor subscriber to the fake pump (bounded address space gives empty slots for free).
4. The Main Repair migration screen, six-language copy.
5. Release A as a test release (jppun is the obvious tester: HTS 40 + RMU S40).

## Open questions

- Should Heating's indoor-temperature picker show the sensor devices' names instead of "Wireless
  room sensor 5" once they exist? Cheap (look up the sensor device by stored slot), can come after A.
- Humidity setpoint (997) and HTS enable (998, 1981–1983): pump settings, belong on main if anywhere.
  Out of scope.
