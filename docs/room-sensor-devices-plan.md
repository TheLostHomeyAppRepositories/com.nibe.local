# Room sensors as their own devices: plan

Status: built 2026-12-09, released in 1.5.7 (test channel only; the hardware tests under "Order of work" are still open). Heating's indoor-temperature sources stay at 8 slots for now. Decided: a Room sensor driver with its own pairing view; migration happens only in its Add flow. Supersedes nothing; `docs/indoor-sensor-plan.md` (1.3.0)
is about feeding Homey sensors *into* the pump and stays as it is.

## Why

A NIBE room unit (HTS 40, RMU S40, wireless room sensors) sits in a room, not in the utility room.
Today its temperature is an opt-in capability on the Heating device, so in Homey it lands in the
pump's zone, and its humidity is not exposed at all. jppun's bathroom HTS 40 reads 87–92 %; on the
pump tile that is wrong for the room the pump is in and useless for "bathroom humidity" automations.

As its own device in the right zone, a room unit feeds Homey's zone climate (temperature and
humidity per room) and gets Homey's built-in Flow cards for free.

## Options considered

| Option | Verdict | Consequences |
|---|---|---|
| Room sensor driver with its own pairing view, migration in that Add flow | Chosen | One place for everyone. Reads the slots over the paired pump's connection: no pump search, no detection. Our view explains the move first (only to owners with sensors on Heating), then shows readings. Sensors get no pump settings and stay out of the generic Flow cards. Costs a new driver, one pairing view, cross-driver pump lookups and a "no heat pump yet" check. |
| Room sensor driver with Homey's built-in list, migration chosen in Repair on Main | Rejected | Two places: Repair to choose, then Add to create (Repair cannot create devices). The built-in list shows only name and icon, so the reading must sit in the device name and stays there until renamed. It cannot explain the move. |
| Sensor as a seventh device kind in the Nibe S-series driver | Rejected | Adding a sensor runs the pump's pairing: firmware check, subnet search, 30 s detection, unless that flow is changed for everyone. Sensors show the pump's settings (Energy, Hot water, Alarms, Privacy). About 8 generic Flow cards list sensors. About 70 places branch on the device kind. A sensor's Repair needs a "nothing here" screen. |
| Sensor devices, and keep the capabilities on Heating too | Rejected | No migration code, but the same reading on two devices with two Insights logs. Messy (maintainer). |
| Leave sensors on Heating, add humidity there | Rejected | No new devices, but readings stay in the pump's zone, so Homey's room climate and per-room Flows can't use them. |

Smaller choices inside the chosen option:

| Choice | Picked | Instead of | Why |
|---|---|---|---|
| Which slots become devices | Only slots whose humidity answers | Every answering slot | Slot 2832 is the Modbus BT50 listed as a slot; every unit in scope has humidity |
| Battery | Not shown | Guess from a stale reading | Not readable over Modbus; stale sensor goes unavailable with a reason instead |
| Unit type and name | "Room sensor", owner renames | Name per unit type | Type is not readable over Modbus |
| Several pumps | One list with a heading per pump | A pick-the-pump step | One screen fewer; a pump that doesn't answer shows "Not responding" under its heading |
| No pump paired | First screen says "Add your heat pump first" | Hiding the driver | Homey can't hide a driver from Add device |
| Default selection | All found sensors checked | Only new ones checked | Matches the pump's device picker; unchecking keeps a sensor on Heating |
| Removing old capabilities for good (Release B) | Not planned | Remove after a while | Breaks Flows of owners who never moved |
| Repair on a sensor | None | Slot-changing Repair | Delete and add again; build only if slots turn out to move |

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
  changes slot (no Repair; delete and re-add instead), and it lets the pairing screen skip sensors
  already added. Homey's `data` is fixed at creation, so **if a slot-changing Repair is ever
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

One custom view of our own, `drivers/nibe_s_sensor/pair/sensors.html`, built the way the existing
screens are: `pair.css` plus the shared `NibeSetup` pieces in `assets/pair/setup.js` (title through
`Homey.setTitle`, intro line in `.pair-hero.setup-hero`, content in `.setup-shell`, `Back` in
`.setup-navigation`). The sensor list copies the look of Homey's own `list_devices` screen, read
from the Homey web app on 2026-12-09: tiles with the device icon, the name at the bottom, a round
blue check and a blue border when selected, grey section labels per pump and Continue pinned at the
bottom. Each tile adds the unit's reading under the name. The explainer reuses Heating Setup's
review list (`.setup-review-list`), with a line icon per row. The explainer and every state
screen below are laid out like the firmware step: "Room sensors" in Homey's header, then art, the
screen's own bold title and a dark intro line at the top of the page. The art reuses the firmware
step's heat pump and badge (`.firmware-art`); a blue check badge means "has a device", as the
picker's check does, and the NIBE red badge (! or +) asks the owner to act. Devices are created with `Homey.createDevice()` from the view. Not Homey's
built-in `list_devices`: that shows a name and an icon only, so the reading would have to live in the
device name, and it cannot say what moving a sensor off Heating changes.

No pump search, no detection: the pump is already paired and connected, so the view reads the 40
slots and their humidity over that connection (a second or two). The first thing the view does is
the check, because nothing stops an owner from choosing Room sensor before they have a heat pump:

| State | What the view shows |
|---|---|
| No heat pump paired | A faded, dashed heat pump (no badge: there is nothing to tap). "Add your heat pump first", one line on why (sensors are read through it) and where ("Add it with Nibe S-Series", the driver's name as Homey shows it). No button: Homey's ✕ closes, as in the other views. |
| Only pump not answering | The heat pump with a red ! badge. "Your heat pump is not responding", with Retry pinned at the bottom (`pair.detect.retry`). |
| Several pumps | One list, a heading per pump (model and address), its sensors under it. No pick step; a pump that does not answer shows "Not responding" under its heading while the others list normally. |
| No slot with humidity | A dashed sensor with a red + badge. "No room sensors found. Connect one in menu 5.4 on your heat pump." No button. |
| Sensors on Heating today | An explainer screen first, before the list (below). Skipped when no listed sensor is on Heating. |
| Sensors found | One card per slot with humidity that isn't a device yet: name, live reading, checkbox. |

Add works as `devices.html` does today: `Homey.createDevice()` per checked sensor, then
`Homey.done()`. What Homey shows after that is Homey's flow, not ours, so the view does not ask for
rooms or tell the owner to move devices.

**Explainer screen**, shown only when at least one listed sensor is on Heating today:

- Title "Your sensors get their own devices", one line: "Two of your room sensors show on your
  Heating device. Adding them here gives each its own device."
- Three rows: Readings move ("Heating stops showing them after the app restarts. Sensors you
  leave out stay." Heating drops them at its next `syncCapabilities()`, which runs at start;
  maintainer chose that over an immediate sync, 2026-12-09), History stays on Heating (Insights up to today), Flows need the new device (update Flows
  that use these readings on Heating).
- Continue (the existing `pair.setup.next` label) goes to the list. Replaces the old "On Heating" badge and the note under the list,
  which said too little (maintainer, 2026-12-09).

- Each sensor stores its own pump's address, and its id carries it (`<ip>#sensor-<slot>`), so slot 5
  on two pumps are two devices; `movePump()` moves a pump's sensors with it.
- New devices are named "Room sensor"; a sensor that is on Heating today keeps that capability's
  title ("Wireless room sensor 5") and shows "Moves from Heating" as the row's `<small>` line.
  New sensors have no small line.
- Add with nothing checked shows the existing "Select at least one device to add."
  (`pair.devices.select_one`).
- All found sensors start checked, like detected devices in the pump's device picker.
- Copy, one line under the title: "Choose the sensors to add."

## Repair on a sensor device

None at first. If a slot moves, the owner deletes the sensor device and adds it again. Build a
Repair screen only if that turns out to happen (the slot-stability test says how likely).

## Icon

New `drivers/nibe_s_sensor/assets/icon.svg`, approved by the maintainer on 2026-12-09: Cooling's
thermometer with an outlined drop for humidity in place of the snowflake.

```svg
<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
    <path d="M28 34 a8 8 0 0 1 16 0 v30 a14 14 0 1 1 -16 0 Z" fill="none" stroke="#111111" stroke-width="5" stroke-linejoin="round"/>
    <circle cx="36" cy="76" r="9.5" fill="#111111"/>
    <rect x="32" y="62" width="8" height="14" fill="#111111"/>
    <path d="M72 18 C80 32 84 39 84 44 A12 12 0 0 1 60 44 C60 39 64 32 72 18 Z" fill="none" stroke="#111111" stroke-width="4.5" stroke-linejoin="round"/>
</svg>
```

Why this one:

- The function icons show what a device is for (thermometer, drop, sun), not the hardware. Only
  Main shows the machine.
- The pump can't tell which unit sits in a slot (THS 10, RMU S40 or HTS 40), so an icon drawn
  from one product would be wrong for owners of the others. Drafts of all three were rejected
  for that reason.
- The drop is outlined so it isn't read as Hot water's solid drop.

## Migration (post-1.0, so it needs one)

Decided by the maintainer on 2026-12-08: migration happens in one place, the sensor driver's Add
flow. No Repair step on Main: a Repair that removes capabilities followed by a separate Add step is
too messy, and Repair cannot create devices anyway ("when repairing the `Homey.createDevice()`
method is not available", Apps SDK, Pairing → Repairing).

What exists today on a Heating device:

1. `measure_temperature.i28xx_wireless_n` opt-in capabilities (slots 1–8): Insights logs, and
   possibly Flows (our generic numeric cards with a `register` argument, Homey's own
   "temperature changed" cards on the capability, or the capability used as a Flow token).
2. Heating's own `measure_temperature` with `addresses.measure_temperature` pointing at a wireless
   slot (jppun: 2808). That is "which sensor the pump regulates on".

**(2) is untouched.** Heating keeps its indoor-temperature source and the `sources` choice; extend
that list from 8 to 40 slots. "What the pump regulates on" and "the temperature in the bathroom"
are different questions.

**(1) moves when the owner adds the sensor:**

1. Add device → Nibe Live → Room sensor opens with the explainer screen (see Pairing), then lists
   the slot checked, with "Moves from Heating" under its name. No Flow scan: knowing their
   Flows is the owner's job (maintainer, 2026-12-08).
2. Once a sensor device exists for a slot, Heating drops that slot's capability at its next
   `syncCapabilities()` (`migrateSelection()` strips the override). Not before, so nothing is lost
   if the owner closes the flow. An unchecked sensor stays on Heating.

New owners never see the per-slot capabilities: Heating no longer offers them. Owners who never
open the flow keep them working. Default names can repeat ("Room sensor" twice); that is normal in
Homey when units can't be told apart.

### Retiring the old capabilities

- **Release A** (sensor devices ship): old capabilities keep working where they exist; not offered
  for new selection; adding the sensor device moves it.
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
2. Mocks for approval: the sensor pairing view (every state) and the icon. The sensor tile and Flow
   cards are Homey's own; review only their copy.
3. Engine: `lib/sensor-device.ts`, the `nibe_s_sensor` driver, `Role | null`, cross-driver
   `pumpDevices`. Unit test for the slot probe and synthetic registers; integration test attaching a
   sensor subscriber to the fake pump (bounded address space gives empty slots for free).
4. The pairing view, six-language copy.
5. Release A as a test release (jppun is the obvious tester: HTS 40 + RMU S40).

## Open questions

- Should Heating's indoor-temperature picker show the sensor devices' names instead of "Wireless
  room sensor 5" once they exist? Cheap (look up the sensor device by stored slot), can come after A.
- Humidity setpoint (997) and HTS enable (998, 1981–1983): pump settings, belong on main if anywhere.
  Out of scope.
