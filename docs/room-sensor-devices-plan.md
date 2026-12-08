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
| Unit present | input `2800 + 2n`, n = 0..39 (40 slots) | exception 1 on an empty slot, so presence is unambiguous |
| Temperature | same register, scale 10 | jppun 2800/2808, own pump 2820 |
| Humidity | `2800 + 2n + 330` (= `3130 + 2n`), scale 10 | jppun HTS 40 3130 = bathroom; RMU S40 3138 followed breathing 41 → 96 % (2026-12-07) |
| Second word | `2801 + 2n`, `3131 + 2n` | mirrors / lags the first; ignore |
| No sensor value | `0x8000` | treat as unavailable, not 0 |

- Slots are not packed and their order follows neither zones (1.3.4) nor menu 5.4: the owner's
  only unit is in slot 11. The RMU S40 uses the same slot table: it pairs wirelessly in menu 5.4 even when the pump powers it.
- No battery, signal or unit serial register exists in any S CSV. A device cannot tell *which*
  physical unit is in a slot, only that one is.
- Unresolved: own pump 3150 reads 31 % while myUplink shows 37 % for "Hela huset". Settle before
  shipping (hand-warm test).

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
| CDS 10 | CO2, temperature, humidity | temperature/humidity presumably | **no CO2 register in any S CSV**; needs a hunt with a CDS 10 owner |
| SRV 10 | radiator thermostat | unknown | an actuator, not a sensor; out of scope for now |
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
- **CO2** becomes `measure_co2` on the device only if a CDS 10 owner's hunt finds it. Same method as
  the RMU S40 humidity (1.5.5): read candidates near the slot blocks, breathe on it, watch.

## Device model

- **One Homey device per occupied slot**, id `<ip>#sensor-<address>` (e.g. `#sensor-2808`),
  `data.role: "sensor"`, `data.slot: 2808`.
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
- Empty slot at runtime (unit removed, slot moved): the device goes **unavailable with a reason**
  ("No room sensor in slot 11 any more. Repair to pick it again."), never silently shows 0.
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
  paired ids, so it shows only sensors not yet added. Homey Repair cannot create devices, so the
  main device's Repair can only point there.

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

A new screen in Main's Repair, shown only when detection finds occupied slots:

1. **Sensors found:** one row per slot with its live reading ("21.4 °C · 41 %"), and whether it is
   already a device.
2. **Impact**, per sensor that is a Heating capability today:
   - "Heating loses *Wireless room sensor 5*. Its Insights history stays with the old capability
     until it is removed and cannot move to the new device."
   - **Flows that use it**, listed by name. Found through `homey:manager:api` (already approved):
     scan `flow.getFlows()` and `flow.getAdvancedFlows()` for cards on the Heating device whose
     `register` argument names the slot capability, Homey cards on that capability, and tokens
     `homey:device:<heating id>|measure_temperature.i28xx_wireless_n`. Each listed Flow needs the
     new sensor device picked by hand; the app does not rewrite Flows (editing owners' Flows is a
     Store-review and trust risk, and a wrong rewrite is worse than a listed one).
   - "No Flows use it" is shown too, so a clean migration reads as clean.
3. **Action:** two steps, because of a constraint to verify first: as far as I know a Homey
   **Repair session cannot create devices**, only a pair session can (`Homey.createDevice` exists in
   pair views). If that holds:
   - Repair records the owner's choice ("migrate slots 1 and 5") in Main's store and says:
     "Add them with Add device → Nibe Live. They will be ready to pick."
   - Pairing then lists exactly those sensors, pre-checked and pre-named from the old capability
     titles.
   - When a sensor device for a slot exists, Heating drops that slot's capability at its next
     `syncCapabilities()` (the override is stripped by `migrateSelection()`), and only then. Until
     the device exists, nothing is removed, so a half-finished migration loses nothing.
   If Repair *can* create devices, steps collapse into one: create, then drop.
4. **Nothing is automatic.** Owners who never open Repair keep their Heating capabilities working.
   A release announcement targets only Heating devices with a wireless override on: one benefit
   ("each room sensor in its own room, with humidity"), one step ("Repair the Main device").

### Retiring the old capabilities

- **Release A** (sensor devices ship): old capabilities keep working where they exist; not offered
  for new selection; Repair-on-Main migration available.
- **Release B** (later, and only after checking analytics or the forum for owners still on them):
  remove the per-slot registers from the table. `syncCapabilities()` drops them; changelog line says
  so and that Flows still using them stop. The Repair impact screen stays useful right up to then.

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
2. Verify whether a Repair session can create devices. Mocks for approval: the pairing section,
   the Main Repair migration screen (with the Flow list), the sensor Repair screen, the icon.
   The sensor tile and Flow cards are Homey's own; review only their copy.
3. Engine: profile config, sensor kind, connection subscription, unavailable reasons. Unit tests for
   the sync plan and pairing candidates; integration test with the fake pump (bounded address space
   gives empty slots for free).
4. Pairing/repair views (`devices.js`, a sensor branch in `features.js`, the Main migration
   screen and its Flow scan), six-language copy.
5. Release A as a test release (jppun is the obvious tester: HTS 40 + RMU S40).
6. Release B later.

## Open questions

- CO2 for the CDS 10: where is it, if anywhere? Needs a CDS 10 owner and a hunt build.
- SRV 10 radiator thermostats: are they in the slot table at all? If so, a slot can hold a thermostat
  reading, and naming it "Room sensor" would be wrong.
- Should Heating's indoor-temperature picker show the sensor devices' names instead of "Wireless
  room sensor 5" once they exist? Nice, cheap (look up `#sensor-<address>`), can come after A.
- Humidity setpoint (997) and HTS enable (998, 1981–1983): pump settings, belong on main if anywhere.
  Out of scope.
