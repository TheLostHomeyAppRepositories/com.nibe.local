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

- **One Homey device per unit**, with an id of its own (`<ip>#sensor-<random>`), never the slot:
  Homey's `data` is fixed at creation, and Repair can move a device to another slot. The slot lives
  in the store (`slot: 2808`); pairing filters out sensors by stored slot, not by id.
- **Same `nibe_s` driver**, not a new driver. Reuses pairing discovery, the shared
  `PumpConnection`, `movePump()`/`relocatePump()` (which iterate `driver.getDevices()`), the
  address setting and Repair. A second driver would mean a second "Add device" entry and teaching
  every per-pump loop about two drivers.
- **Device class `sensor`** via `roleClass` (applied at init, so no new mechanism).
- **Capabilities, all official types:**
  - `measure_temperature` (bare) — what Homey's zone climate and the device tile read.
  - `measure_humidity` (bare) — added only if `slot + 330` returns a value at pairing/repair.
  - Nothing else. No `onoff`, no settings beyond the shared Advanced ones.
- **No custom Flow cards.** Homey's own "Temperature changed / is above", "Humidity changed / is
  above" work on official capabilities. Our generic register cards should *not* offer sensor
  devices (they have no register-table entries of their own).
- **Model-agnostic:** a new `ModelProfile.roomSensors?: {base: 2800, slots: 40, humidityOffset:
  330, scale: 10}`. Absent on F-series until someone measures it there; then no sensor devices
  are offered.

### Engine changes

- `Role` gets a non-function kind. Either extend the union with `"sensor"` and guard every
  one-per-role assumption, or (cleaner) add `kind: "role" | "sensor"` and keep `Role` as is.
  Places that assume one device per role (from the code map): `sibling(role)`,
  `movedGroups`, connection lookups of `role === 'main'`, `pairingCandidates`,
  install-profile analytics dedupe, `extraCapabilities` (non-main branch assumes a function role),
  `capabilitySyncPlan`.
- Sensor devices register their slot address(es) with the connection like any subscriber, so the
  poll reads only occupied, paired slots. No register-table entries; the two registers are
  synthesized from the profile config (same pattern as derived capabilities in `roles.ts`).
- Empty slot at runtime (unit removed, slot moved): after a **grace period** (proposal: 10 minutes,
  so a pump restart or a sensor waking late doesn't flap), the device goes **unavailable with a
  reason** ("No room sensor in slot 11 any more. Repair to pick it again."), never shows 0.
- **A different unit landing in the slot cannot be detected**: no register identifies a unit. If
  slots move when units are added, removed or the pump restarts, a sensor device would quietly show
  another room. That makes the slot-stability test the gate for the whole design, not just a step.
- `lib/indoor-sensors.ts` already skips `com.nibe.local` devices when averaging Homey sensors into
  BT50. Keep that: averaging a NIBE unit back into the pump is a loop.

## Pairing UI (`pair/devices.html`)

After the six function devices, a **Room sensors** section, shown only when detection found any:

- One row per occupied slot: checkbox (pre-checked), name field defaulting to "Room sensor",
  and the live reading **"21.4 °C · 41 %"** — the reading is how the owner tells units apart,
  since slot numbers mean nothing to them. Slot number small and secondary.
- Copy, one line: "Move each sensor to its room in Homey after adding it." (Homey puts every device
  from one pairing in the same zone.)
- Detection extends from 8 to 40 slots: 40 reads + one humidity read per occupied slot.
- **Adding sensors later** is the same "Add device → Nibe Live" flow: pairing already filters out
  paired slots, so it shows only sensors not yet added. Repair cannot create devices (SDK docs), so
  the main device's Repair can only point there.

## Repair on a sensor device

One screen: the slots that read now, with their live readings, the current slot marked.
"Pick the sensor this device should show." Same `detect` step first. This is the fix if a slot ever
moves; nothing else to configure.

## Icon

New `drivers/nibe_s/assets/sensor.svg` (and `nibe_f` copy if F gets the feature): a wall-mounted
room unit outline with a small thermometer/droplet, in the style of the existing role icons. Mock
for approval before drawing the final.

## Migration (post-1.0, so it needs one)

Decided by the maintainer on 2026-12-08:

- **New owners:** pairing shows room sensors as separate devices (section above). Heating's
  per-slot wireless capabilities are no longer offered.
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
2. Mocks for approval: the pairing section, the Main Repair migration screen, the sensor Repair
   screen, the icon.
   The sensor tile and Flow cards are Homey's own; review only their copy.
3. Engine: profile config, sensor kind, connection subscription, unavailable reasons. Unit tests for
   the sync plan and pairing candidates; integration test with the fake pump (bounded address space
   gives empty slots for free).
4. Pairing/repair views (`devices.js`, a sensor branch in `features.js`, the Main migration
   screen), six-language copy.
5. Release A as a test release (jppun is the obvious tester: HTS 40 + RMU S40).

## Open questions

- Should Heating's indoor-temperature picker show the sensor devices' names instead of "Wireless
  room sensor 5" once they exist? Nice, cheap (look up `#sensor-<address>`), can come after A.
- Humidity setpoint (997) and HTS enable (998, 1981–1983): pump settings, belong on main if anywhere.
  Out of scope.
