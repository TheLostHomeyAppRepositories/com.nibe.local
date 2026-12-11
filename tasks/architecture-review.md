# Architecture review

Reviewed: `main` at `588ab95` (1.5.9 test), 2026-12-11. No code was changed. This file is the only
thing added to the repo.

Evidence levels:

- **Reproduced**: a scratch test ran the real code and showed the behaviour. The scripts are listed
  at the end.
- **Read**: the code path was followed end to end, not run.
- **Unverified**: depends on Homey or pump behaviour that could not be checked from here.

## Summary

The core design is sound and should stay: one register table drives capabilities, polling, Flow
cards and detection; the model sits behind `ModelProfile`; one connection per pump serialises the
wire; the pure helpers are tested.

Almost every defect found is an instance of one of four habits:

1. **A missed read is treated as a value.** `readRegisterRaw()` resolves `undefined` so a poll never
   fails. Most callers hold their last state. A few treat `undefined` as "off", "idle" or "null",
   and those change device class, fire Flow triggers and misattribute energy.
2. **A pump is an address string.** Its devices find each other by comparing the `address` setting,
   while `data.id` keeps the pairing-time IP. Pump-wide state is copied onto every device by several
   different helpers.
3. **Pairing builds the device in the browser.** The view rebuilds the capability list and the
   stored selection, then calls `createDevice()`. Repair goes through the driver's validator;
   pairing does not, and the two disagree.
4. **Investigation code stays in the poll after the question is answered.** Extra registers are
   read every poll, for every owner, to produce lines only a debug log shows.

`lib/connection.ts` (1681 lines, 66 private fields) and `lib/device.ts` (1882 lines, more than 40)
are large, and `tasks/todo.md` already lists splitting the connection. This review does not
recommend starting that split now. The defects are fixable in place, the device lifecycle and the
pairing payload are not exercised by any test, and 13 tests reach into private fields of exactly
those classes. Part 2 comes before any large move.

Order of work: Part 1 with the tests in Part 2, then Part 3, then the "do" half of Part 4.

### Priority

Nothing in Part 1 is a design-level problem, and most of it is minor. The F-series driver is
experimental and not the focus, so Part 1 is ranked by what an S-series owner meets. The numbering
below is unchanged.

**Worth fixing soon (S-series).** Fixed on 2026-12-11, each with a test; not yet released.

- **3, skipping detection.** Every owner who presses Skip gets Main with 6 of 41 capabilities and
  function devices with none. No rare condition is needed.
- **5, catalogue tank at pairing.** Every new owner who picks a catalogue tank gets no hot water
  estimate until a Repair. No rare condition is needed.
- **1, energy for unmeasured time.** The trigger is rare (a clock step, or a long stretch where the
  power register does not answer), and how often it happens on a real pump is not known. The result
  is a step in Homey Energy and Insights that stays there.
- **7, stale poll after a write.** A write that lands while a poll is in flight fires a false
  off/on pair on Flow triggers. How often that happens on a real pump was not measured.

**Minor on S, fix when nearby.** 4 (needs a moved pump and a second pairing), the S halves of 6 (a
timeout on 3804, hot water litres briefly empty), 8 (indoor feed while the pump is unreachable),
and the Smaller list.

**F-series only or mostly, parked.** 2 (relocation without a model code), 9 (consent setting), 10
(empty probe), and the thermostat flap in 6. Worth doing before F leaves experimental.

Parts 3 and 5 are unaffected: the extra registers are read on every S pump, and the CLAUDE.md drift
misleads work on any driver.

## Part 1: defects

### 1. The energy meter books time that was not measured (reproduced)

`allocateEnergy()` (`lib/connection.ts:1503`) books `average watts × (Date.now() − lastPollTime)`.

- **Wall clock.** A 10 s poll at 2 kW books 0.0056 kWh. The same poll after the clock steps forward
  3 h books 6.00 kWh. A 10 min backward step books −0.333 kWh. Homey Pro clock jumps after a power
  cut or reboot are reported in the community, up to months (sources at the end).
- **No-data stretch.** When every register answers 0xFFFF the poll returns early
  (`lib/connection.ts:1067-1078`) without resetting the integrator. After two hours in that state
  at 2 kW, the first good poll books 4.01 kWh. No clock change is involved.

The result lands in `meter_power.total` and is persisted. On S the owner can correct the number in
the `cumulativeEnergy` setting; the step already recorded by Homey Energy and Insights stays.

Fix: take the interval from a monotonic clock, clamp a negative interval to zero, and reset
`lastPowerReading` in the no-data branch the way a missing power reading already does (`:1509`).
Do not drop long intervals: a poll can legitimately run until the poll deadline (30 s on S, 120 s on
F), so real intervals reach about 90 s and 180 s.

### 2. Automatic relocation can move a pump onto another Modbus device (reproduced)

`choosePumpCandidate(found, undefined)` returns the only responder (`lib/discovery.ts:53`). A unit
test states this as intended (`test/unit.test.ts:1467`).

- The model code is undefined on every F install: `drivers/nibe_f/profile.ts` has no `pumpInfo`, so
  nothing is ever stored. On S it is rare (Main writes it on every connect), limited to a pump
  without a Main device or one where 1497 does not read.
- After 3 min unreachable a sweep runs. If exactly one other unpaired host answers that one probe
  read with a value strictly inside the plausible range, every device of the pump is re-addressed
  to it. That host accepts TCP, so no further search runs, and Flow writes go to its holding
  registers.
- The sweep repeats every 30 min for the whole outage and reads from every host with the port open.

Fix: without a stored model code, do not move. Tell the owner which address answered and let them
confirm by editing the address. This removes unattended relocation for F owners, which is a shipped
behaviour, so it is a product decision and needs a changelog line.

### 3. Skipping detection creates almost empty devices (reproduced)

`pairingCandidates()` passes `{}` as samples when detection was skipped (`lib/driver.ts:1014`).
`candidateGroups()` marks every non-core capability `detected: false` (`:964`), and `buildDevice()`
stores each as `overrides[name] = false` (`assets/pair/devices.js:231-234`). The log line says
"detection skipped → all enabled" (`lib/driver.ts:1307`).

- Measured: S Main is created with 6 of 41 capabilities (9 after the first sync), every function
  device with 0, and only Main is pre-ticked. F Main gets 2 of 31.
- Repair starts from the stored overrides, so everything shows unticked. Unticking and re-ticking
  each group recovers it.
- `energyGroupEntries()` already has the intended branch (`samples ? … : true`, `:640`). It cannot
  be reached because `{}` is truthy.

Fix: pass `undefined` for skipped detection and treat it as detected in `candidateGroups()` too. The
skip-click event already in analytics shows how many owners this reached.

### 4. Pairing at a moved pump's address offers roles that already exist (reproduced)

`pairingCandidates()` decides what is paired from `getData().id`, which is `<pairing-time ip>#<role>`
(`lib/driver.ts:1015`). Everything else uses the `address` setting.

- After a pump moves from .5 to .77, adding a device at .77 offers all six roles again. Both copies
  of a role attach to the same connection and both book the same kWh.
- A different pump paired later at .5 is offered only the roles the first pump did not use.

Fix: compare on `settings.address` plus role.

### 5. A catalogue tank chosen at pairing gives no hot water estimate (reproduced)

`tankValue()` returns `litres: null` for every tank except Custom (`assets/pair/tank.js:108-111`) and
pairing writes that to the store unvalidated. `capabilitySyncPlan()` needs a numeric `litres`
(`lib/roles.ts:281`), so the capability is not added. The same choice through Repair becomes 175 L,
because only Repair reaches `cleanTankChoice()`.

Fix: run `cleanTankChoice()` over the stored choice at `onInit`. That also repairs devices already
paired this way.

### 6. A register that missed one poll changes device state (reproduced / read)

Three places treat "did not read this poll" as a value:

- **F room thermostat (reproduced).** `roomThermostatActive()` returns `false` when any of its three
  registers is missing, and `onPollComplete()` (`lib/device.ts:1548`) applies it. One missed read,
  or one "sensor unavailable" answer, removes `target_temperature` and changes the device class to
  heater. The next poll adds it back.
- **3804 priority override (reproduced).** `applyEnergyLogPriorityOverride()`
  (`lib/connection.ts:1479`) does nothing when 3804 is missing, so the priority falls back to 1028,
  which reads idle in the state the override exists for. One timeout while heating announces
  `30 → 10 (main)` and then `10 → 30 (heating)`: two false "priority changed" triggers, and that
  interval's energy charged to Main. A read that fails with a Modbus exception is learned as absent
  and does not cause this; only a timeout does.
- **Hot water litres (read).** One missed tank sensor read sets the capability to null and forgets
  the previous value (`lib/device.ts:1567`, `:815`). A "dropped below" Flow misses that crossing
  and Insights gets a null.

Fix once, in the connection: it already keeps `lastRaw` across polls and clears it on reconnect.
Count consecutive misses per register and let state decisions read the last value while a register
has missed fewer than about three polls. The three consumers above then hold their state, and a
register that really went away still drops out. The energy integrator keeps using only this poll's
power reading.

Separately, `cleanSelection()` (`lib/driver.ts:728-771`) does not carry `roomThermostat`, so saving
any Repair on an F Heating device removes the thermostat until the next poll (read). The flag is
live pump state and should not live in the user's selection at all.

### 7. A poll already in flight republishes the value a write just replaced (reproduced)

Writes jump ahead of queued reads (`lib/connection.ts:265-281`). The poll dispatches everything it
collected at the end (`:1133-1138`), including values read before the write. Sequence seen:
`write confirmed, readback 1 → poll publishes 0 → next poll publishes 1`.

- Effect on the device (read): the capability flips back and forward again, and
  `capability_turned_off` / `turned_on` and `.changed` Flow triggers fire for a change that did not
  happen. `recentWrites` only mutes a log line.
- Likelihood per write is about poll duration over poll interval, so it is highest on F.

Fix: remember when each register was last written and skip dispatching a value whose read started
before that.

### 8. Indoor sensor feed: no way out when the pump is unreachable, and no freshness check (read)

- Changing the address is refused while the feed is active (`lib/device.ts:1811`). Stopping the
  feed needs a live read of 5986 (`:140`). With the pump at a new IP and no automatic move, both
  fail. Deleting the Heating device only stops the timer; the pump stays configured for external
  BT50. Automatic relocation moves a feeding pump without this check, so the guard is not needed.
- `averageSensors()` ignores the reading's age (`lib/indoor-sensors.ts:33-35`). A battery sensor
  that stops reporting stays available with its last value, and the feed writes that value to the
  pump every 30 s. `docs/indoor-sensor-plan.md` requires a freshness policy; it was not built.

Fix: allow stopping the feed and changing the address while the connection is down. Fail a sensor
whose value has not changed for some hours, through the existing warning path.

### 9. F-series owners cannot withdraw analytics consent in settings (read)

The consent row is shown in F pairing, and the copy says it can be turned off in device settings
(`locales/en.json:154`). The `analyticsConsent` setting exists only in the S compose file. Of
everything here, this is the item Athom review could raise.

Fix: add the Privacy group to `drivers/nibe_f/driver.compose.json`.

### 10. A pairing probe that read nothing counts as a detection (read)

`readNumeric()` turns every error into "did not read" (`lib/detection.ts:140`). Once connected,
`probeHost()` resolves whatever happened, short of an all-ones response. A dropped socket, a wrong
unit ID or a silent gateway produces a normal result with nothing recommended. On F a silent
gateway takes about 11 minutes of timeouts first. The live path already guards this
(`lib/connection.ts:1598`).

Fix: reject when the socket closes and when no register answered.

### Smaller

- **Alarm log (read).** A standing alarm is appended at every app start, because `lastAlarmCode` is
  memory only (`lib/device.ts:1326`). Skip the append when the newest entry has the same code.
- **`movePump()` (read).** It stops at the first failed `setSettings()` (`lib/driver.ts:1089`).
  Devices left behind cannot be moved afterwards because the target is now "in use".
- **Poll interval (read).** `onSettings` calls `refreshPollInterval()` at once
  (`lib/device.ts:1764`), which reads Main's stored setting. The code's own comment at `:1784` says
  Homey still returns the old settings during `onSettings`, and `debugLogging` has an override for
  that; `pollInterval` has none. A changed interval probably applies only at the next reconnect.
- **F meter persistence (unverified).** The F driver declares neither `cumulativeEnergy` nor
  `meter_power.total`, yet F devices carry the meter and persist it with `setSettings()`. A forum
  answer says only declared settings can be used. If Homey rejects the key, F meters restart from
  zero at every app start. Check one F log; either way declare it or keep the meter in the store.
- **F discovery label (read).** An already-paired F pump's probe is read as an input register
  (`lib/driver.ts:1227`); it is a holding register. The pump is listed without its temperature.
- **`applySelection()` has no mutual exclusion (inferred).** Repair, the thermostat sync, the indoor
  feed and group handovers each read, change and store the selection. Two interleaved runs can
  overwrite each other. One promise chain per device would serialise them and replace the
  `thermostatSync` field.
- **Mirror listener (read).** A writable mirror's listener is registered only if the capability
  exists at `onInit` (`lib/device.ts:1083-1087`). Pool `target_temperature` enabled later in Repair
  does nothing until the app restarts.
- **Unhandled rejection (read).** `announcePriorityChange()` (`lib/connection.ts:1348`) calls
  subscribers inside a `.then` with no catch. Only the process-level handler in `app.ts` saves it.

## Part 2: tests to add with Part 1

The pure modules are covered at 96 to 100 percent. The parts that changed most are not:

- **Device lifecycle.** `onInit`, `setValue`, `checkTrigger`, `updateAlarm` and the rename and
  handover migrations are never called by a test (47 of 105 functions in `device.ts`). Every test
  that feeds a register stubs `setValue`. Add one fake Homey device with capability, store and
  settings maps, then a test that runs `onInit` from a stored legacy fixture and one that runs a
  register through the real `setValue`.
- **Pairing payload.** `onPair`, `pairingCandidates`, `candidateGroups` and `deviceTemplate` never
  run (38 of 60 functions in `driver.ts`). The view tests use a hand-written payload. Build the
  fixture from the real driver. Defects 3, 4 and 5 are each one assertion on that output.
- **Both profiles.** The register-table invariants import the S table only
  (`test/unit.test.ts:24`). F passes them today when run by hand. Loop them over both profiles and
  pin F's writable registers as an explicit list.
- **Declared settings.** A test that every setting key the engine writes is declared by each driver
  that uses it. It would have caught defect 9 and the F meter question.
- **Small invariants.** `pair/detect.html` equals `repair/detect.html` (CLAUDE.md calls this
  testable; nothing tests it). Every F Flow card ID starts with the prefix; the current check
  `sIds.has(flowPrefix + id)` cannot fail. Locale parity on `locales/`, which is what ships and has
  96 keys the tested layer lacks.
- **Suite time.** 250 tests run in under 7 s. The 3 minutes are one file waiting on the 5 s poll
  floor, the 5 s request timeout and the 6 s probe interval. Splitting that file needs no
  production change and brings the wall time to about a minute.
- **Private state.** 13 tests build a connection with `Object.create()` and assign private fields.
  They have to move to the public surface before any class is split, or a rename silently stops
  them testing anything.

## Part 3: remove

- **Hourly energy-log comparison.** `reportEnergyLogSteps()` and its six state fields
  (`lib/connection.ts:1192-1309`), `onEnergyLogHour()` and `compareDelivered()`
  (`lib/device.ts:1596-1694`), and the 11 internal registers in `profile.energyLog`. Every S pump
  reads them every poll and the only output is debug lines. If the question is closed, delete it.
  If it is open, read those registers only while debug logging is on. The interface comment at
  `lib/connection.ts:117-120` says devices steer their meter onto these values; they do not.
- **Humidity hunt.** Turning on debug logging on any S pump starts a two-hour capture over 574
  extra addresses (`drivers/nibe_s/diagnostic-registers.ts:118`), built to find the RMU S40
  humidity. `docs/room-sensor-devices-plan.md` records that as found. It fills the diagnostic
  report with lines unrelated to the owner's problem. Drop `hunt`, and clear the stored
  `fDiagnosticSummary` once it has been logged.
- **Dead profile fields.** `readOnly` (set by no profile, checked in four places) and
  `role.priorityRawOff` (required, read nowhere). `addressBase` stays: detection uses it to carry
  F's address mode.
- **Dead handler and keys.** `get_detection` in `onPair`, and about ten locale keys with no reference
  in any language (eight under `hotwater.*` from the removed auto-measure design,
  `pair.tank.inlet_hint`, and `pair.devices.analytics_desc`).
- **`Dockerfile.test`.** It does not copy `app.json`, which a test requires, and nothing uses it.
- **Stale comments.** `lib/device.ts:1032-1036` and `lib/driver.ts:695-697` describe the removed
  auto-measured tank. `app.ts:20-22` and `lib/analytics.ts:59-70` describe a settings-page consent
  toggle that no longer exists, and say queued events are dropped on opt-out; the SDK checks
  opt-out only when an event enters.

## Part 4: restructure

### Do

- **One answer to "which devices are this pump".** `Driver.pumpDevices(host)` exists and spans all
  three drivers (`lib/driver.ts:1062`). `device.ts` repeats the same filter twelve times
  through `as any[]`, against its own driver only, and mirrors pump-wide settings with three
  helpers plus inline loops. Use one typed helper and one function that writes a pump-wide setting.
  Give the device a typed interface for the driver methods it calls through `as any`
  (`relocatePump`, `movePump`, `diagnoseNoData`, `syncInstallProfile`); a rename there compiles
  today and fails only during an outage.
- **Pairing builds the device on the server.** After defects 3 to 5 are pinned by tests: one handler
  takes the picker's choices and returns the final `createDevice()` payloads, built by
  `deviceTemplate()` and validated by the `cleanSelection()` that Repair uses. `buildDevice()` in
  the view goes, with the duplicate range checks that exist only because pairing is unvalidated.
- **Feature state out of `selection`.** `cleanSelection()` is a whitelist, so the tank's inlet, the
  feed's address override and `roomThermostat` are each patched back by hand after it runs. The
  next feature that stores state there will be dropped by a Repair. Keep the selection for what the
  user selected.
- **S addresses out of the engine.** The indoor feed has 5986, 26, 116 and
  `external_temperature.h5987_bt50` as literals in `lib/device.ts:45-188`, with English-only
  errors, and `lib/connection.ts:391` names the 3804 register. Both become profile fields. Setting
  `indoorSensorFeed: true` on another family today would read and write S addresses on it.
- **F thermostat wiring.** It is declared through both `roomThermostat` and `mirrors`, and two
  listeners are registered for the same capability (`lib/device.ts:946`, `:1087`). Keep one.

### Only when something forces it

- **Allocator as a pure function.** Worth doing when the connection is next split. The defects in
  it are fixable in place and testable today in the style of the scratch tests.
- **Diagnostics behind an observer.** About a fifth of `connection.ts`. Measure again after Part 3;
  two of the largest pieces are removed there.
- **Hot water glue, alarm log, meter and COP out of `device.ts`.** Working code with no defect that
  needs the move. Do each when next touched.
- **Grouping the F gateway knobs in the profile.** A rename across both profiles and every fixture.
  The one-line part is worth taking: derive `slowDetection` from `detection.requestIntervalMs`.
- **A persisted pump ID.** The full answer to habit 2. It needs a migration of every stored device
  and cannot be reversed. If defect 4 or the `movePump()` stranding returns in another form, that
  is the signal.

## Part 5: docs and guardrails

- **CLAUDE.md** is loaded into every session as instructions and now describes a one-driver,
  S-only app. It does not mention `nibe_f`, `nibe_s_sensor`, the indoor feed, analytics or ten
  `lib/` modules. Statements that would cause a wrong change:
  - "Only two i18n keys are built dynamically, so an unreferenced key is dead." There are at least
    five families (`connection.*`, `pair.sensors.*` and enum labels as well).
  - "New cards are per setting; the generic cards are deprecated." True for S only. F ships only
    generic cards.
  - "Moves the pump only when exactly one responder matches the stored model code." See defect 2.
  - "Hourly energy-log reconciliation." It compares and corrects nothing.
  - "Unit tests enforce every custom capability type having an instance." That test was removed on
    purpose, and the same file says retired types must stay declared.
  - Three-step pairing and the view list. It is four steps with more shared scripts.
- **`docs/analytics.md`** and **`docs/pairing.md`** state they were verified against 1.1.1 and
  0.9.15. **`tasks/todo.md`** still lists 0.9.15 as unpublished.
- **Release checks as tests.** Version equal in the three manifests, changelog entry in six
  languages, `docs/releases.md` row, view `emit` names matching handler names. About 60 lines.
- **A correctness-only lint step.** `no-floating-promises`, `no-misused-promises`, `await-thenable`
  and `eqeqeq` run with what is already installed and give 7 hits, one of them the unhandled
  rejection above.
- **Tag live releases.** `tasks/lessons.md` prescribes `git log <last-live-tag>..HEAD`; the last tag
  is `v0.9.3`.
- **Languages.** The app ships six. Register descriptions, role names and derived-capability
  titles in TypeScript are `{en, sv}` (205 objects against 9 with German), and 49 of 58 thrown
  errors in `lib/` are English literals. Thrown errors are what an owner reads in a dialog, so
  localise those first.

## Considered and not proposed

- **Generating compose JSON from the register table.** A third generator layer; the copy is written
  per card in six languages and tests keep the two in step.
- **Keying the connection on host plus transport.** Transport settings reach sibling devices
  asynchronously, so devices of one pump can briefly disagree, and each would get its own socket
  and its own allocator. Log a mismatch in `get()` and keep the key.
- **Dropping long integration intervals.** It would discard real energy on slow polls.
- **Splitting the wire queue from the poller.** They share the generation counter and the watchdog,
  and no defect was found there.
- **Moving the inline `{en, sv}` strings to locale files.** Keeping `info` next to the register is
  a good choice. Widening the type would keep it.

## What holds up

- The register table as the single source for capabilities, polling, Flow cards and detection.
- `ModelProfile` as the seam. F was added without forking the engine.
- One serialised connection per pump, with a write lane, a generation counter that discards stale
  work across reconnects, and a watchdog for a pump that holds the socket and stops answering.
- Logic split into pure functions for testing: `capabilitySyncPlan()`, `flowPredicates`,
  `cleanTankChoice()`, the poll plan, the hot water maths.
- Promise handling: every statement-level capability, store, settings and trigger call in `lib/`
  carries a catch.
- Consent: nothing is initialised and no ID is created before consent. No address, name or reading
  is sent.
- Socket hygiene in discovery and probing. Timers are stopped on uninit and delete.
- The integration tests run the real connection over real TCP against an independent fake pump.
- CI content, and comments that record the measurement behind a decision.

## Not verified

- Whether Homey accepts undeclared setting keys (F meter).
- How often one register misses one poll on real pumps. Defect 6 depends on it.
- Whether Homey returns old settings during `onSettings` in the current firmware (poll interval).
- Whether the hourly energy-log question is closed.
- `measure_number_NIBE` (F room factor) has no `units`. A recorded gotcha says that fails at
  install; a later diagnosis may have superseded it. One F Heating log would settle it.
- Whether a real inverter or gateway answers the relocation probe in range. The mechanism is
  reproduced; the neighbour is not.

## How this was checked

- Four area reviews (pairing, model layer and F, peripheral modules, tests and docs) plus a full
  read of `connection.ts`, `device.ts`, `roles.ts` and the S profile. Each reported claim that is
  used here was checked against the code.
- A first draft went to an independent reviewer asked to falsify it. Changes that came out of it:
  - Withdrawn: "dropped intervals" as a fix for defect 1; `addressBase` as dead; the claim that the
    allocator cannot be tested without a fake pump; a false "More hot water" reset under defect 6
    (the app's recorded evidence says 1028 reads 20 during a boost); connection keying on transport.
  - Added: the no-data energy gap, the stale poll after a write, the poll interval, selection
    serialisation, the mirror listener.
  - Shrunk: the restructuring, from six sequential steps to five small ones and five deferred.
  - Defects 3, 4 and 5 moved from read to reproduced.
- Scratch tests, run from the repo root with `node --import tsx --test <file>`:
  - `/private/tmp/claude-503/s/001155009726/scratchpad/repro.test.ts`
  - `/private/tmp/claude-503/s/001155009726/scratchpad/repro2.test.ts`
  - `/private/tmp/claude-503/s/001155009726/scratchpad/critic/conn.test.ts`
  - `/private/tmp/claude-503/s/001155009726/scratchpad/critic/d3d7.test.ts`

  That folder is temporary. Copy them out if they are wanted as the start of the Part 2 tests.

## Sources

- https://community.homey.app/t/homey-pro-time-travel-to-4-months-in-the-past/84665
- https://community.homey.app/t/incorrect-date-and-time-over-two-weeks-skew/104108
- https://apps.developer.homey.app/the-basics/devices/settings
- https://community.homey.app/t/setsettings-results-in-error-invalid-setting-type/132380
