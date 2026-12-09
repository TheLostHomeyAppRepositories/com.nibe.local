# Working plan

Three things are live. Everything else that used to be here has shipped — the history is in the
commits and in the **Releases** table in [`README.md`](../README.md), the durable rules are in
[`CLAUDE.md`](../CLAUDE.md), and the design write-ups are under [`docs/`](../docs).


## Room sensor devices (build, 2026-12-09)

Spec: `docs/room-sensor-devices-plan.md`. Hardware tests in its "Order of work" are still open.

- [x] `ModelProfile.roomSensors` (S: base 2800, 40 slots, humidity +330, scale 10)
- [x] `PumpSubscriber.role` may be `null`; poll interval ignores sensors
- [x] `PumpConnection.readRoomSensors()` for pairing
- [x] `lib/sensor-device.ts`, `lib/sensor-driver.ts`, `drivers/nibe_s_sensor/` (compose, icon, images)
- [x] `movePump`/`relocatePump` reach sensors (devices of every driver at the address)
- [x] Heating: drop a slot capability once its sensor device exists (at start); retire the 8 slot
      registers for new selection (pairing never offers them, Repair only shows a ticked one)
- [x] Pairing view `sensors.html` + `assets/pair/sensors.js`, six languages
- [x] Tests: slot plan, Heating drop, retired registers, integration sensor against the fake pump
- [x] typecheck, tests, `homey app validate --level publish`; code review
- Not in this build: Heating's indoor-temperature sources stay at 8 slots (plan says 40)

## 0.9.15 — pre-1.0 audit, staged and not yet published

A full audit of the codebase and architecture ahead of 1.0. Everything below is committed and
stamped; what remains is the publish itself.

**Four runtime defects fixed.** In rough order of how badly they would have read on the forum:

- A pump that stopped answering while holding the TCP connection open was **invisible, forever**.
  `readRegisterRaw()` resolves `undefined` rather than rejecting, so the poll chain never failed —
  which made the recovery path behind its `.catch` unreachable dead code, sitting under a comment
  claiming it handled exactly this. No reconnect, no `setUnavailable()`, no log line: the device
  looked online with frozen values. Now two consecutive empty polls drop the socket and reconnect.
  Covered by an integration test against a server that accepts but never answers; verified it
  fails without the fix.
- **Writes could be starved behind a poll.** Serializing the wire fixed collisions and introduced
  unbounded head-of-line blocking: a poll enqueues ~100 requests and each can take the 5 s jsmodbus
  timeout, so a flow action could wait minutes while Homey's own timeout reported failure. Writes
  now take a priority lane; the one-at-a-time guarantee is unchanged.
- **`readRegister()` ignored the resolved alternate address** while `writeRegister()` honoured it —
  and every write-then-verify flow card uses the pair. Latent rather than loud today (only the
  night-chill register both writes and has an alternate), but it was one numeric alternate away
  from telling users a successful write had failed.
- **A device setting was persisted on every poll** — tens of thousands of flash writes a day across
  four devices, forever. Debounced to 0.01 kWh steps, flushed on `onUninit`.

Plus: repair now reports capabilities it failed to apply instead of returning success regardless;
three flow triggers no longer fire unhandled rejections; the enum reverse-lookup gives a real
message instead of a bare TypeError.

**Dead weight removed.** Two orphan flow cards that had shipped in 0.9.13 *and* 0.9.14 with no
matching register; two orphan capability types; three dead enum maps (the measured 697 facts moved
onto the register itself rather than deleted); `groupsForRole()`; the unused `crc` dependency;
three unreferenced assets; ~11 dead locale keys. Locales are now at full six-language parity in
both layers — de/nl/no/da had been missing the operating-mode enum and the pairing sensor prompt.

**One rename, and it must be pre-1.0.** The solar EME 20 power register was literally named
`measure_power` — the same string as the derived live-draw capability every function device
carries. Renamed to `measure_power.i2176_solar_current`, carried by `renamedRegisters`. **Solar
owners need to run Repair.**

**A gate, at last.** `.github/workflows/ci.yml` runs typecheck (app *and* tests), tests, and
`validate --level publish`. The test suite had never been type-checked — `tsx` strips types without
checking — and had three real type errors. `tsconfig.json` now pins `strict` explicitly and stops
sweeping in `dev/*.mjs`.

**Tests: 94 → 101.** New guards so the deleted things cannot come back (every flow card resolves to
a live register; every capability type has an instance; no register name collides with a derived
capability name), the watchdog test, and the first coverage of the capability-sync decision every
existing device runs through at init and after every repair — extracted as `capabilitySyncPlan()`
so it could be tested at all.

`CLAUDE.md`'s Architecture section was rewritten: it had been describing the layout of two
refactors ago, including a `staticRegisters`/`updateStaticSettings()` feature that does not exist.

Still open:

- [ ] `homey app publish`
- [ ] decide whether 1.0 is next. The audit's remaining recommendation — splitting the 1,341-line
      `PumpConnection`, whose seams are clear (`energy/diagnostics`, `energy/allocator`,
      `modbus/transport`) — is deliberately **after** 1.0: it touches the comments that encode
      irreplaceable live measurements and buys nothing a user can see.

## 0.9.14 and 0.9.13 — published, running with other users

Published and live. **This is the release that ends the single-install era** — see the rename
section in `CLAUDE.md`, which no longer permits a hard cut now that renames land on pumps that
are not ours.

**It breaks, and that is measured rather than assumed.** Against 0.9.12 the compose capability
set goes 105 -> 102: **15 removed, 12 added**, several of them renames of the same register onto
a new type (`boolean_NIBE.i1063_hw_circulation` -> `status_NIBE.i1063_hw_circulation`,
`measure_enum_NIBE.h237_operating_mode` -> `operating_mode_NIBE.h237_operating_mode`,
`measure_temperature.i26_inside` -> root `measure_temperature`). So **Repair is needed on every
Nibe device**, not just Heating. Flows pointing at a renamed setting must have it picked again,
and their Insights history starts fresh. Stated in the changelog in both languages.

The publish-time trap in `CLAUDE.md` — deleting a capability *type* in the same release as a
rename away from it, which breaks every capability operation in `onInit` — is checked and clear:
two type files were added (`operating_mode_NIBE`, `status_NIBE`) and none deleted, so every
orphaned instance still resolves.

What is in it:

- the Heating device becomes a real thermostat, reading the register that actually regulates
- **energy meters move to register 2305**, the source the pump uses for its own hourly books —
  measured to be exactly what myUplink publishes. The live tile stays on 2166, which is unfiltered
- operating mode becomes settable, which matters because the immersion permit only applies in
  Manual
- six capabilities that showed one setting twice collapse to one each
- three crash classes fixed: read-only registers offered as switches, a picker handed a value
  outside its list, and a picker that also carried an enum decoding to the label
- capabilities have a declared reading order per device — applied to the list the pairing picker
  submits, which is what a device stores and renders; ordering the manifest alone did nothing
- the Hot Water tile follows "Allow hot water" again. A tile's on/off appearance *is* its quick
  action, so pinning "More hot water" to that slot had silently cost it the state
- pump-side changes are logged, so a schedule or a panel edit is visible rather than silent
- indoor setpoint (2505) writable, room sensor resolved at pairing, Pool a thermostat, Smart
  Price Adaption exposed — mechanism and evidence from halderex's PR #5

Done:

- [x] push — `feature/room-control` and `main` both at `f71d36f` on origin, fast-forwarded
      (no merge commit). Gate on that exact tree: 90/90 tests, `validate --level publish` clean
- [x] `homey app publish`

Still open, and now with an audience:

- [ ] watch it. Stability on other people's pumps is what decides 1.0 vs 0.9.14
- [ ] reply to [issue #4](https://github.com/lovethyresson/com.nibe.local/issues/4) — halderex's
      myUplink cross-check measured the energy log against parameter 25138 on the same pump in the
      same hour, 0.930 against 0.93, which is what justified moving the meters to 2305
- [ ] ask Erik (S2125) for a debug log once published — the hourly attribution check will show
      how the split behaves on a pump where 2305 is the only power source

## F-series — experimental driver in progress

The `codex/f-series-diagnostics` branch adds a shared-engine F-series driver with automatic
feature detection, a curated register superset from seven model exports, gateway address
selection, and improved remote diagnostics. See [F-series support](../docs/f-series.md).

Remaining validation: compare readings on the volunteer's F730, then independently test
MODBUS 40 through a TCP bridge and other F models. Reviewed controls, conditional Heating rendering and experimental allocation/COP are included;
compressor scaling, production availability and scope still require real-pump validation.

- [x] Document F-series energy limits in the README: allocation covers
      compressor and immersion consumption by operating priority. Main may show zero or very
      little because fans, circulation pumps, controls and inverter losses are not accounted
      for. Zero on Main does not mean zero standby electricity, and the function allocations
      are not a complete whole-pump electricity breakdown. Match the wording to the final
      validated implementation.

F-series handover checklist: [owner tests](../docs/f-series-user-test.md).

- [x] Incorporate F730 gateway follow-up: LOG.SET fast baseline, one slow background parameter per poll, two detection passes, observation-only debug dumps, delayed simulator mode. Hardware cache freshness remains to verify.

## Connection stability and IP changes (2026-09-24)

Triggered by diagnostic 70825e9c ("Tappar ofta kommunikation"): 4 min of `EHOSTUNREACH` every 8 s
to 192.168.1.29 — the pump was not on the LAN at that address (DHCP move or Wi-Fi drop).

- [x] 7. One reconnect path: every attempt goes through `openSocket()` (fresh socket + client).
- [x] 4. Connect timeout (10 s) on the live socket; a silently dropped SYN no longer takes ~2 min.
- [x] 5. Backoff 5 → 10 → 30 → 60 s; log the first failure and any change of error, then one
      summary every 10 min; log the reconnect with attempts + duration.
- [x] 6. Fan out `onConnectionDown` only on up→down (or when the problem kind changes), not per attempt.
- [x] 3. `setUnavailable(message)` explaining why (unreachable / refused / silent / searching), 6 languages.
- [x] 2. Address change in settings moves every device of the pump; refuse an address another pump uses;
      indoor-feed guard becomes pump-wide.
- [x] 1. Auto-relocation: after 3 min of connect failures, sweep the subnet (existing discovery);
      exclude every paired address; keep candidates whose model code (1497) matches the stored
      `heatpump_type` when known; move the pump only if exactly one remains. Rescan every 30 min
      while still down. Logged un-gated either way.
- [x] Tests: backoff/timeout/dedup (integration), relocation choice (unit), pump-wide move (device harness).
- [x] Docs: FAQ entry, releases row, CLAUDE.md connection section.

**Review.** All seven items done; `Lost Connection` now fires only on real drops (it fired on every
failed retry). Tests added for backoff/quiet logging/single down, the connect timeout, the search
trigger and window, candidate choice, the pump-wide settings move, relocation and BT50 ownership.
Shipped as part of 1.3.6, combined with the F-series work: one changelog entry, one releases row. Not verified against a real pump changing address; the sweep is the pairing
discovery code, which is.

## Room sensor devices — decisions to remember (2026-12-08)

Plan: [`docs/room-sensor-devices-plan.md`](../docs/room-sensor-devices-plan.md).

- [ ] **Release B is a future problem, not planned.** Once sensor devices ship, Heating's per-slot
  `measure_temperature.i28xx_wireless_n` capabilities stay in the table for owners who never
  migrate. Removing them breaks those owners' Flows; revisit only with a reason to remove.
- [ ] Gate before building: slot stability with two units (add, remove, pump restart).
- [ ] Confirm on a pump without Modbus BT50 (5986 = 0) that no temperature-only slot appears.
