# CLAUDE.md

Project instructions for every coding agent, Claude and Codex alike. `AGENTS.md` is a symlink to this file, so
both tools read the same text. Edit `CLAUDE.md`; never replace the link with a copy.

## Shared state between agents

More than one agent works on this repository, often at the same time. Nothing counts as known until it is in one
of these places. An agent's private memory is a convenience, never the only record.

| What | Where |
|---|---|
| Rules and architecture | this file |
| Product decisions and why | [docs/decisions.md](docs/decisions.md) |
| Work in progress | `STATUS.md` in the **main checkout**, outside git. From any worktree: `"$(git rev-parse --path-format=absolute --git-common-dir)/../STATUS.md"` |
| What is done | commits on `main` and [docs/releases.md](docs/releases.md) |
| The maintainer's preferences, private facts, latest decisions | their memory server (`search_memory`, `add_memory`) |

**At the start** read the main checkout's `STATUS.md`, run `git fetch` and search memory for the topic.
Run `npm run context` for the shared briefing. It includes the warnings and errors from `npm run doctor`.
Both work offline before installing dependencies. Check any flagged lines against [decisions](docs/decisions.md)
and memory. A newer dated decision wins. Report a conflict you cannot settle by date.
See [workspace checks](dev/README.md#workspace-checks) for older worktrees and exit codes.

**At the end:** commit, then update your row in `STATUS.md`: state, commit, next step, and what is unverified.
Record a new product decision in `docs/decisions.md`. If you cannot write to `STATUS.md`, say so in your reply.

- One agent per branch. Check the owner in `STATUS.md` before you commit to a branch you did not create.
- Edit only your own row, and re-read the file right before you write it.
- "Done" means merged to `main` with CI's checks passing. Until then say "built", "tested" or "installed".
- This repository is public. Addresses, device ids, logs from a home and anything about its people stay out of it.

Rules that hold for every agent:

- Never install on or restart the maintainer's Homey, write to the heat pump, publish or push without a yes for
  that specific action. An earlier yes does not carry over.
- Before changing anything a running trial measures, say what it does to the trial and wait.
- Show a rendered mock before building our own views. For Homey-drawn surfaces, show the copy as text.
- App UI is not a conversation. Labels, options and descriptions name the thing ("Compressor status",
  "Automatic"). No "Let…", "Whether…", "How strongly…", no "I" or "for me", no narration of what the app is doing.
  This applies to mocks too. Read [docs/voice.md](docs/voice.md), Part 2, before writing any text an owner sees.
- Review your own diff before reporting. Stage explicit paths, never `git add -A`: the tree may hold others' work.
- Never poll through the `homey` CLI. Every call reaches Athom's cloud and the account gets rate limited.

## What this is

A Homey (smart home platform) app that talks directly to Nibe S-series heat pumps over Modbus TCP on the local
network (bypassing Nibe's MyUplink cloud). It is a fork of [Jan Sparud's Nibe S-series
app](https://github.com/sparud/net.sparud.nibe_s) with
cumulative energy consumption added. Homey SDK v3, written in TypeScript.

## Commands

- `npm run build` — compile TypeScript (`tsc`) into `.homeybuild/`.
- `npm run typecheck` — `tsc --noEmit` over the app **and** `tsc -p tsconfig.test.json` over `test/`. The second
  half matters: `npm test` runs through `tsx`, which strips types without checking them, so the test suite is
  otherwise compiled by nothing. `tsconfig.json` excludes `test/` because its `outDir` is the shipped bundle.
- `npm run lint` — ESLint over `.js`/`.ts` using the `athom` config (`eslint-config-athom`).
- `npm test` — `node --test` over `test/*.test.ts` via `tsx`. Unit tests for the decode helpers, register-table
  invariants, role/selection logic, the capability-sync plan and the alarm tables, plus integration tests that
  run the real `PumpConnection` against an in-process `jsmodbus` fake pump (`test/integration.modbus.test.ts`).
  The fake pump can be given a bounded address space so reads past the edge behave like a register a model
  doesn't have, and a bare `net.Server` that accepts but never answers stands in for a wedged pump.
  **It takes ~3 minutes** — the integration tests wait on real timers rather than a fake clock.
- `homey app run` — run the app on a local/linked Homey for live testing (requires the `homey` CLI, `npm i -g homey`,
  and `homey login`). Tests cover the logic; anything about a *real* pump's register behaviour still has to be
  verified against hardware.
- `homey app validate` — validate `app.json`/compose files before publishing.

`npm run lint` fails repo-wide on pre-existing style (the codebase is 4-space, `eslint-config-athom` wants 2);
untouched files fail identically. [CI](.github/workflows/ci.yml) runs a separate set of correctness rules.

Working in a git worktree? `node_modules` is gitignored, so a fresh worktree has none and `homey app install`
fails its dependency check. `worktree.symlinkDirectories` in `.claude/settings.local.json` symlinks it from the
main checkout for new worktrees. Beware: that makes `node_modules` **shared**, so run `npm install` in a
worktree only when its `package.json` genuinely diverges — and then give it a real directory, not the symlink.

### Releasing

Review these together when preparing a release:

1. `version` in `.homeycompose/app.json` **and** `package.json`.
2. `homey app build` to regenerate `app.json` (never hand-edit its version).
3. A user-facing entry in `.homeychangelog.json` — all six languages the app ships (`en`, `sv`, `nl`,
   `de`, `no`, `da`; there are many Dutch users), quoting Flow cards by their translated titles, written for a pump owner, not
   a developer. **Keep it to a few sentences.** It is a store listing, not release notes: name what
   changed for the owner and anything they must do, and stop. Register numbers, measurements, evidence
   and mechanism belong in the README row and `docs/`, which is where anyone who wants them will look.
   0.9.13 shipped a ~500-word wall nobody read — the detail was right, the venue was wrong.
4. A row in the **Releases** table in `docs/releases.md` — the engineering view: what changed and why it
   mattered. This is where register numbers, measurements and rejected alternatives belong. `README.md` is
   user-facing and deliberately carries none of it; don't add a release section back to it.
5. `docs/energy-attribution.md` if the release touched attribution, the power sources, the role mapping or
   the COP accumulators — it is the source of truth for that logic, carries the diagrams, and states which
   version it was last verified against. Bump that line even when nothing else in it changed. Add a Q to
   `docs/FAQ.md` if the release changes something a user would otherwise write in to ask about.
6. `docs/analytics.md` if the release added, removed or changed a tracked event, a property, or the
   consent flow — it is the source of truth for what the app sends, and the answer to give Athom review
   when they ask. A `track()` call added without a row there is invisible to the next reader.

   **Before adding or renaming any event or property, read `docs/analytics-taxonomy.md`** — the
   cross-app contract, byte-identical in `com.nibe.local` and `com.homevolt.local`, which report into
   one shared Amplitude project. A name that already exists keeps its meaning *and* its type; a
   concept that already has a name reuses it. If a name does not fit, mint a new one rather than
   overload an existing one. **Never edit that file in one repo alone** — port the change to both, or
   the contract silently stops being one. Renaming a *user* property also orphans the old one in
   Amplitude forever (`Identify` only `.set()`s; there is no unset), so it is a one-way decision.

7. For every release, **ask the user whether to include a timeline message**, unless they have
   already explicitly decided for that release. This includes patch releases; do not silently skip them. Use one benefit and
   one concrete next step per snippet, target only relevant drivers/devices, and translate the copy.
   Configure only the latest announcement in `lib/release-announcements.ts`; keep its ID stable across
   patches and copy edits. A snippet added in a patch gets an `id` of its own, so owners who already
   got the announcement still get it. See `docs/release-announcements.md` for delivery rules and current release copy.

8. **Before publishing the first release with Autopilot, put the help pages online.** The app links to them, and until
   then the links lead nowhere. Ask the maintainer first. Update the `gh-pages` branch with one commit holding only `help/`
   (never this branch's code), switch GitHub Pages on from that branch, `/`, and open every page the app links to.
9. `npm run check:nibe`, and go through what it prints: what NIBE has changed in the register lists and
   the S-series release notes since the last release. Look for a new or renamed menu, a setting that got
   new values, and a register the app uses that moved. Then record the versions with
   `npm run check:nibe -- --accept`. See [dev/README.md](dev/README.md#check-nibemjs).

Per release, not per build — these are documentation, not generated artifacts.

Verify with `npm run doctor`, `npm run typecheck` and `npm test`. Follow [CI](.github/workflows/ci.yml)
for correctness lint, pinned Homey validation, manifest comparison and isolated package startup.

## Architecture

### Homey Compose

`app.json` is a generated/derived file — do not hand-edit the `capabilities`/`flow` sections that come from
`.homeycompose/`. The actual sources of truth are:

- `.homeycompose/app.json` — app-level manifest (id, version, author, category, etc.)
- `.homeycompose/capabilities/*.json` — custom capability *type* definitions (e.g. `measure_enum_NIBE`,
  `curve_mode_NIBE`, `hotwater_demand_NIBE`). These define UI component, units, icon, getable/setable — not the
  per-register instances.
- `.homeycompose/locales/*.json` — top-level app translations (English/Swedish).
- `drivers/nibe_s/driver.compose.json` — per-device capability *instances* (e.g.
  `measure_temperature_NIBE.i1_outside`) plus their `capabilitiesOptions` (title, decimals, units per instance).
- `drivers/nibe_s/driver.flow.compose.json` — flow card definitions (triggers/actions/conditions) used generically
  across all registers via autocomplete arguments (see below), not one flow card per register.

Homey's compose build step merges these into `app.json`. Run `homey app build`/`homey app validate` (via the
`homey` CLI) rather than editing `app.json` directly.

### Engine in `lib/`, model in `drivers/`

The app is written for more than one pump family, so nothing model-specific lives in the engine:

- **`lib/`** is the whole implementation — `device.ts`, `driver.ts`, `connection.ts`, `detection.ts`,
  `discovery.ts`, `registers.ts` (types + pure helpers), `roles.ts`, `profile.ts`, `alarms.ts`.
- **`drivers/nibe_s/`** is the S-series *model*: the register table, `profile.ts`, `reason.ts`, and two
  10-line subclasses. `drivers/nibe_s/device.ts` and `driver.ts` are literally
  `class NibeSDevice extends NibePumpDevice { profile = sProfile }` and nothing else.
- **`ModelProfile`** ([lib/profile.ts](lib/profile.ts)) is the seam between them, and is now more
  load-bearing than the register table: it carries the registers, the role config (power sources,
  priority mapping, per-function produced registers), the transport defaults, the alarm table, the
  detection rules, the mirrors, `displayOrder`, `renamedRegisters` and the compose surface.
  `makeProfile()` precomputes the derived catalog (`registerByName`, `pickerPrimary`).

So a register table is reached as `this.profile.registers`, never imported directly by the engine.

### The register table is the core data

Capabilities, polling, flow cards, read/write behavior and feature detection are all driven by a single
array, `registers: Register[]`, in [drivers/nibe_s/registers.ts](drivers/nibe_s/registers.ts). Each entry
maps one Nibe Modbus register to one Homey capability:

```ts
{ address: 1, name: "measure_temperature.i1_outside", direction: Dir.In, group: "core", scale: 10 }
```

- `direction: Dir.In` → Modbus *input* register (read-only, sensor data). `Dir.Out` → Modbus *holding* register
  (read/write, settings). This maps to `readInputRegisters` vs `readHoldingRegisters`/`writeSingleRegister`.
- `group` — the feature group the register belongs to. The list is `groupIds` in
  [lib/registers.ts](lib/registers.ts) plus `core`: `core`, `heating`, `hotwater`, `pool`, `cooling`,
  `ventilation`, `groundsource`, `electrical`, `solar`, `energy`, `alarm`, `diagnostics`, `statistics`.
  `core` registers are always enabled; the rest follow the user's feature selection (see below). Groups
  also decide which *device* a register lands on — see `roleGroups` in [lib/roles.ts](lib/roles.ts).
- `info` — required `{en, sv}` one-liner explaining what the register is; shown under each capability in the
  pairing/repair features view (deliberately inline here rather than in the locale files so a register is fully
  described in one place). The view also badges each capability as "Adjustable" vs "Insight only" based on
  `isAdjustable()` (`Dir.Out` and not `noAction`).
- `scale` — divide raw register value by this to get the real value (e.g. temperature in tenths of a degree).
- `enum` — raw value maps to a human-readable string (see `returnairMap`, `priorityMap`, `modeMap` near the
  top of the file). Pickers declare `pickerValues` instead — a curated shortlist of the values the capability
  offers, which is not the register's real domain.
- `bool` — register is a 0/1 on/off flag, exposed as an `onoff` capability and drives the
  `capability_turned_on`/`capability_turned_off` flow triggers.
- `picker` — exposes the raw value as a string for a dropdown-style settings capability (used alongside a
  numeric/enum capability that represents the same underlying register for a different UI purpose — several
  registers, e.g. address `26` and `30`, `56`, `92`, `109`, `5351`, intentionally appear twice in the table:
  once as a `measure_*`/`onoff` capability and once as a picker-style capability).
- `min`/`max` — valid range enforced when writing via the `set_numeric_value` flow action.
- `advanced` — a reading or setting most owners have no use for: off until chosen under Show advanced in
  Repair, and never part of pairing. A device that already carries one keeps it (`keepInstalled()`); one added
  later is hidden on the device: a reading is kept in Insights, a setting has its Flow card
  (`hiddenOnDevice()`). Every reading and setting is listed in [docs/readings.md](docs/readings.md), generated
  by `npm run docs:readings`; a test fails when one breaks the rule without a reason in `dev/readings.mjs`. `foundWith` names a register that
  has to be found first, for one that answers 0 on models without the part.
- `noAction` — register is read/displayed but excluded from the generic `set_numeric_value` flow action.

Capability *names* generally follow the convention `<capability_type>.<i|h><register_address>_<description>` — `i`
prefix = input register, `h` prefix = holding register (mnemonic, not enforced by code). Most types are custom
(`*_NIBE`, defined under `.homeycompose/capabilities/`), but registers that map onto Homey's official capability
types (`measure_power`, `meter_power`, `measure_current`, `target_temperature`, `onoff`) use the official type as
the prefix instead — this is what makes the device show up in Homey's Energy tab, so prefer an official type over a
custom `_NIBE` one whenever a register's semantics genuinely match it (e.g. don't use `meter_power` for a value
that resets periodically instead of counting up for the device's lifetime — Homey's Energy engine assumes
monotonically increasing counters).

**Before adding a capability, ask the maintainer two things: is it standard or advanced, and is it R or R/W?**
Suggest an answer for each with a reason, and wait. The same goes for changing either on an existing one. Record the
answers in `dev/readings-answers.json`, then run `npm run docs:readings`. Never fill in an answer nobody gave: the test
in `test/readings.test.ts` fails without one, in CI too.

When adding a new register/capability, you generally need to touch three places kept in sync:
1. Add the `Register` entry (with a `group`, and `since` set to the version it ships in, for the New mark in
   Repair) in `drivers/nibe_s/registers.ts`.
2. Add the capability name to `drivers/nibe_s/driver.compose.json` (`capabilities` array + `capabilitiesOptions`).
3. If it's a new capability *type* that isn't an existing official Homey type or `*_NIBE` type, add a definition
   under `.homeycompose/capabilities/`.

`checkConfig()` in [lib/driver.ts](lib/driver.ts) runs at driver init and logs a warning for any register
missing from the compiled `capabilities` array or `capabilitiesOptions` (from `driver.compose.json`) —
check the logs after changes here. The compose `capabilities` array is the *superset* of what a device can
have; each actual device carries only the subset matching its role and feature selection.

Unit tests enforce the parts that are cheap to get wrong: every register present in the compose superset,
every custom capability type having at least one instance, every Flow card resolving to a live register, and
no register name colliding with a derived capability name.

### One pump, several devices: roles

A physical pump is paired as up to **six** Homey devices, one per function
([lib/roles.ts](lib/roles.ts)): `main`, `heating`, `hotwater`, `pool`, `cooling`, `solar`. This is the
app's headline feature, not an implementation detail — it is what lets a user automate "hot water" without
also getting every heating register on the same tile.

- `roleGroups` maps each role to the feature groups it carries. `main` owns `core` plus the
  diagnostic/statistic/electrical/groundsource groups and, since 1.4.7, `ventilation` (it serves every
  function, and a moved group's stored selection is handed over by `movedGroups`); `energy` is shared by every
  heat-producing function.
- `roleClass` gives each device a Homey device class (`heatpump`, `thermostat`, `waterheater`,
  `airconditioning`, `solarpanel`). The comments there record why each one — they were argued out against
  real tile behaviour, so read before changing.
- `functionRoles` (heating/hotwater/pool/cooling) each carry a slice of the pump's electricity via the
  allocator, plus a COP. `solar` is a producer, so it gets neither.
- Some capabilities are **derived, not registers**: `meter_power.total`, `measure_power`,
  `measure_cop_NIBE.total`/`.rolling`, `alarm_generic`. They are synthesized in `roles.ts` and excluded from
  register-table reconciliation. Their names share a namespace with register names — a unit test enforces
  that no register name collides with one, after the solar power register was literally called
  `measure_power`.
- `capabilitySyncPlan()` computes what a device should carry and the add/remove diff to get there. It is
  split out of `syncCapabilities()` precisely so it can be tested.

### Feature selection, detection and per-device settings

Devices don't get all capabilities — the user picks which devices to create and which feature groups they
carry (plus optional per-capability overrides) during pairing, and can change the selection later via the
device's **repair** flow (device menu → Repair):

- The selection is stored on the device as store value `selection` (`{ groups: {heating: true, ...},
  overrides: {"cap.name": bool} }`). `isRegisterEnabled()` in `registers.ts` resolves it; **a missing selection
  means everything enabled**, which is both the upgrade path for pre-existing devices and the "skip detection"
  default.
- `syncCapabilities()` in [lib/device.ts](lib/device.ts) reconciles the device's capabilities with the
  selection at `onInit` and after repair — it also removes capabilities that no longer exist in the register
  table at all, so dropping a register from the table is self-cleaning on running devices. It returns the
  capabilities that failed; `applySelection()` throws on them so a **repair reports what went wrong instead
  of claiming success it didn't have**. At `onInit` the failures are logged only — there is nobody to tell.
- [lib/detection.ts](lib/detection.ts) samples every register 5× over ~30s and recommends groups whose
  registers *moved* (or, failing that, read plausible non-zero values — e.g. pool temp in a sane range).
  `probeHost()` opens its own short-lived socket for pairing; repair reuses the device's live connection via
  `device.probeForDetection()`. Detection also resolves `altAddresses` (a register that lives elsewhere on
  some models) and records user-chosen `sources` into `Selection.addresses`.
- Read-only informational settings (firmware, pump model, alarm log) are **not** capabilities — they are
  written to `label` settings declared in `driver.compose.json` `settings` from `lib/device.ts`.

**1.0 has shipped, so the pre-1.0 hard cut is over.** Through 0.9.x a capability rename or removal was done by
changing the name in `registers`/`driver.compose.json` and nothing else, on the argument that a handful of
test-channel users is exactly who a hard cut is for. 1.0 was the stated line and the app is past it: **a rename
now needs a migration**, because a stored `selection` is keyed by register name, so a bare rename loses that
register's resolved address, not just its override. `renamedRegisters` + `migrateSelection()` are the mechanism —
they already run at `onInit` alongside `syncCapabilities()`, so a carried rename costs one table entry and no
Repair. A *removal* still needs nothing: `syncCapabilities()` drops capabilities that no longer exist in the
register table, and that is self-cleaning on running devices. What removal does need is a changelog line when it
takes a Flow card with it.

These sharp edges apply either way:

- **Don't delete a capability *type* definition (`.homeycompose/capabilities/*.json`) in the same release as a
  rename away from it.** A device that still has an instance of that type attached will have *every* capability
  operation in `onInit` fail (not just the orphaned one) as soon as the type becomes completely undeclared anywhere
  in the app — the SDK can't resolve a capability whose type it doesn't know, and every subsequent Homey RPC error
  in that `onInit` call confusingly echoes the *first* failure. Keep the old type declared for a release or two
  after devices have had a chance to migrate off it.
- **`addCapability()` alone does not apply `driver.compose.json`'s per-instance `capabilitiesOptions`** (title,
  decimals) for official capability types — it only applies the base type's built-in defaults (e.g. `measure_power`
  defaults to the generic title "Power"). Push the declared options explicitly with `setCapabilityOptions()` right
  after adding a capability (see `ensureCapabilityOptions()` in `device.ts`, which cheaply skips the call once
  options already match, since `setCapabilityOptions()` is documented as expensive).
- **A capability's Insights log display name is snapshotted once, the first time that exact capability ID is ever
  added, and never changes again** — not via `setCapabilityOptions()`, and not by removing and re-adding the same
  capability ID (Homey reattaches to the existing log rather than creating a fresh one). If a log was ever created
  with a wrong/generic name, the only fix is a genuine rename to a brand new capability ID.

### Flow cards are generic, not per-register

Rather than one flow card per register, `driver.flow.compose.json` defines a small set of generic cards
(`set_numeric_value`, `enable_feature`, `disable_feature`, `numeric_value_comparison`, `feature_enabled`,
`capability_changed`/`capability_turned_on`/`capability_turned_off`) that take a `register` autocomplete argument.
`registerAutofillFlow()` in [lib/pump-flows.ts](lib/pump-flows.ts) wires each card's autocomplete listener and its run
listener. The predicates deciding which registers each card offers are **named and exported** as
`flowPredicates` in [lib/registers.ts](lib/registers.ts), and the test asserting that a `noAction` register is
never writable imports those same predicates — it used to re-declare its own copies, which meant changing the
shipped predicate left the test green. Autocomplete is always AND-ed with the device's current feature
selection. Enum registers instead get dedicated per-register
action/condition cards named `<capability_name>.enum` (registered dynamically in `onInit`, driven by
`actionSpecs`/`conditionSpecs` built from the flow compose file), since enums need a `mode` autocomplete rather than
a free-form value.

**New cards are per setting, not generic.** The generic write cards (`set_numeric_value`,
`enable_feature`, `disable_feature`) and the generic `capability_changed` trigger are `deprecated`:
hidden from new Flows, still run for existing ones. A register gets a card by adding a compose entry
under its suffix; the code that runs it is shared: `.set`, `.enum` (a picker or enum, action or
condition), `.onoff`, `.reset`, `.changed` (trigger, fired by `checkChangedTrigger()` with a mode
label or a number) and `.compare` (less/greater-than condition for a numeric picker). Give
`.changed` only to registers that move in steps, never an analog reading (see `docs/analytics.md`).
A numeric picker (heat curve, displacement) gets a `.set` number card, not only `.enum`: a
dropdown argument cannot take a Flow variable. Its `.enum` action is deprecated.

### Connection and device lifecycle (`lib/connection.ts`, `lib/device.ts`)

**One `PumpConnection` per pump host, shared by that pump's devices.** `connections` is a module-level
`Map<string, PumpConnection>`; `PumpConnection.get(host, ...)` returns the existing one, and devices
`attach()`/`detach()` so the last one out destroys the socket. Five devices of one pump therefore share one
socket and one poll over the *union* of their registers (`unionRegisters()`); two pumps at different IPs get
two independent connections.

- [lib/pump-runtime.ts](lib/pump-runtime.ts) supplies the Modbus link and clock. The unit
  tests in [test/pump-runtime.test.ts](test/pump-runtime.test.ts) drive both through a manual
  clock and an in-memory link. Keep loopback tests for real TCP framing and timeouts.
- Each frequent poll publishes an immutable [observation](lib/pump-observation.ts).
  Use `poll.raw(name)` and `poll.has(name)` in completion handlers. Background reads update
  the cache separately. A value from an older poll cannot fill a gap in a new observation.
- [lib/pump-command.ts](lib/pump-command.ts) checks register access, prerequisites and
  confirmation. A write-only mailbox returns an acknowledgement. Retry only the readback.
  The automatic BT50 feed verifies the effective input separately while it owns the setting.
  Explicit commands run in order. A queued priority reset yields to an explicit command
  on the same resolved address, including either control for register 697. After an
  uncertain boost, the same pump session reads the duration before repeating a request.
- [Alarm transitions](lib/alarms.ts), [tank observations](lib/tank-state.ts) and
  [meter and COP state](lib/energy-state.ts) work without Homey. The device handles
  persistence, capabilities and Flow triggers. Pass a missing interval through to the
  state object so a stale temperature or heat counter cannot bridge a gap.
- Connects to `getSettings().address` (the IP entered during pairing), port 502 (Modbus).
- Polls every **10 s** by default (`POLL_SECONDS_DEFAULT`), user-settable 5–60 via the Advanced setting.
  Main owns the setting; function devices inherit it.
- [IndoorFeed](lib/indoor-feed.ts) owns BT50 activation, retry timing, pause and handover.
  The device supplies Homey storage, sensor reads and pump delivery with effective-input verification.
- [resolveSetup](lib/pump-setup.ts) resolves pairing previews, creation, Repair and stored
  selections. Restore keeps the existing store shape and avoids writes on an unchanged selection.
- [PumpWire](lib/pump-wire.ts) serializes requests on a single link. A write colliding with a
  poll's read batch was measured to cause batches of read failures. It has **two lanes**: writes jump ahead
  of queued reads, because a poll enqueues ~100 requests at once and each can take up to the 5 s jsmodbus
  timeout, so a user's write would otherwise wait minutes.
- **Watchdog**: `readRegisterRaw()` resolves `undefined` rather than rejecting, so a poll chain never fails.
  If two consecutive polls read *nothing at all*, the connection logs un-gated, marks subscribers down and
  drops the socket to force a reconnect. Without it, a pump that stopped answering while holding the TCP
  connection open left devices looking online with frozen values, indefinitely and silently.
- On `close`: devices marked unavailable **with a reason** (`ConnectionProblem`: connecting /
  unreachable / refused / silent / searching → `connection.*` locale keys), told once per reason rather
  than once per attempt. Every attempt gets a fresh socket via `openSocket()` with a 10 s connect
  timeout; retries back off 5 → 10 → 20 → 30 → 60 s. An outage logs its first failure, any change of
  error, a reminder every 10 min and the reconnect — never one line per attempt, which once filled a
  whole diagnostic report.
- **The pump's address can move.** After 3 min of failed connects the connection asks one device
  (`searchForPump()`, main preferred) to have the driver sweep the subnet (`relocatePump()`, reusing
  pairing discovery). It moves the pump only when exactly one unpaired responder matches the stored
  model code (`heatpump_type`, register 1497), see `choosePumpCandidate()`; otherwise nothing changes.
  Host names are never replaced. A user edit of `address` on any device moves every device of that pump
  (`movePump()`), since a pump's devices are keyed by address.
- `setValue()` writes the capability and fires the relevant trigger (`checkTrigger`) only when the value
  actually changed.
- Writable capabilities get a `registerCapabilityListener` that writes to the Modbus register and re-triggers
  flow cards. `readRegister()` and `writeRegister()` both resolve the register's address through the stored
  `Selection` — they must stay symmetric, since every write-then-verify Flow card uses the pair.
- The energy allocator, the 1028/3804 priority override and the hourly energy-log reconciliation all live in
  `connection.ts` too. See [docs/energy-attribution.md](docs/energy-attribution.md), which is the source of
  truth for that logic.

### Autopilot (`lib/autopilot/`)

Autopilot plans heating and hot water after electricity prices, weather and the home's own use. S-series only
(`autopilotFeed` and `autopilotHotwater` in the profile). It runs on the Homey; the pump keeps its own guards.

- **One choice per function.** [smart-mode.ts](lib/autopilot/smart-mode.ts) stores Off, Smart Price Adaption or
  Autopilot on the function's device, so NIBE's planner and ours never steer the same compressor. Heating and hot
  water each have a mode: Comfort, Balanced or Savings
  ([presets.ts](lib/autopilot/presets.ts), [hotwater-comfort.ts](lib/autopilot/hotwater-comfort.ts)).
- **Everything runs in 15-minute slots** ([prices.ts](lib/autopilot/prices.ts)). Prices, weather and Insights are
  fetched by the gateway modules (`lib/gateway*.ts`); planners are pure and take their inputs as arguments.
- **Heating.** [collector.ts](lib/autopilot/collector.ts) keeps the history and refits the house model
  ([house.ts](lib/autopilot/house.ts), [model.ts](lib/autopilot/model.ts)) hourly, in a worker because Homey stops an
  app that stays above about 150 MB. [planner.ts](lib/autopilot/planner.ts) moves heat in time.
  [live.ts](lib/autopilot/live.ts) feeds the pump an outdoor temperature (BT1, 5217) of the real one plus the
  *base offset* plus the *shift*. The [base offset](lib/autopilot/base-offset.ts) holds the thermostat; the shift
  follows price. Charts for owners show the shift only.
- **Hot water.** [hotwater-learner.ts](lib/autopilot/hotwater-learner.ts) learns use by hour and day type,
  [hotwater-layers.ts](lib/autopilot/hotwater-layers.ts) plans the runs and
  [hotwater-lever.ts](lib/autopilot/hotwater-lever.ts) starts them: the Large stop (62), then More hot water (697).
  [hotwater-plan.ts](lib/autopilot/hotwater-plan.ts) decides, [hotwater-texts.ts](lib/autopilot/hotwater-texts.ts)
  words it and [hotwater-controller.ts](lib/autopilot/hotwater-controller.ts) runs it.
- **Settings Autopilot borrows go back.** [hotwater-takeover.ts](lib/autopilot/hotwater-takeover.ts) and
  [hotwater-ownership.ts](lib/autopilot/hotwater-ownership.ts) store the owner's values before the first write and
  restore them when Autopilot stops. A new borrowed register needs both halves. The pump's own hot water start is
  held low meanwhile, so hot water is not heated while the app is stopped.
- **One compressor.** [orchestrator.ts](lib/autopilot/orchestrator.ts) lets hot water plan first and heating plan
  around it. The home's day type and Away ([day-type.ts](lib/autopilot/day-type.ts)) are app settings, shared by all.
- **A restart must not change what heating or hot water does.** Persist or rebuild every piece of controller state.
- **Savings** ([report.ts](lib/autopilot/report.ts), [savings.ts](lib/autopilot/savings.ts)) compare what was paid with
  the same days without Autopilot. The method is in [decisions](docs/decisions.md) and `help/savings.html`.
- **Widgets.** `widgets/` is generated from `dev/widgets/`: edit there and run `npm run widgets`. What each card
  shows is in [device-widgets.ts](lib/autopilot/device-widgets.ts).
- **Logs.** A development build can stream plans and readings to a syslog server ([dev-syslog.ts](lib/dev-syslog.ts)).
  Store builds never do.

### Pairing & repair (`lib/driver.ts` + `pair/`/`repair/` views)

**Pairing and repair use different final steps, because they answer different questions.**

Three-step pairing: `ip_address` (auto-discovery + manual fallback; the chosen IP becomes part of device
`data.id`, as `<ip>#<role>`, plus the `address` setting) → `detect` (runs `probeHost()` with a progress bar;
skippable) → **`devices`** (which of the six role devices to create, pre-checked from the recommendation;
creates each with its filtered `capabilities` list and `selection` store value).

Repair (`onRepair`) is per-device and reuses `detect` → **`features`** (group checkboxes for that one device,
expandable to per-capability overrides).

So the view files are:

- `drivers/nibe_s/pair/` — `ip_address.html`, `detect.html`, `devices.html`
- `drivers/nibe_s/repair/` — `detect.html`, `features.html`

Homey requires repair view HTML to live under `repair/`, so **`detect.html` is duplicated in both and the two
copies must stay byte-identical** (a unit-testable invariant if it ever drifts). `features.html` exists only
under `repair/` and `devices.html` only under `pair/` — there is nothing to keep in sync for those. The shared
logic is in `assets/pair/detect.js`, `devices.js` and `features.js` (plus `assets/pair/pair.css`); the views
differ through the `mode` field the driver returns from `get_context`.

"Discovery" ([lib/discovery.ts](lib/discovery.ts)) is a subnet sweep, not a protocol: Modbus
TCP has no announcement mechanism and Nibe S-series pumps don't advertise via mDNS/SSDP, so the `ip_address` view
asks the driver to scan the Homey's /24 (from `homey.cloud.getLocalAddress()`) for open port 502 and verifies each
responder by reading input register 1 (outdoor temperature) — a plausible value marks it as a pump and doubles as
the label shown in the list. Already-paired IPs are excluded. This only works when Modbus TCP is enabled on the
pump (menu 7.5.9) and Homey shares the subnet, hence the manual IP field stays.

### i18n

Two separate locale layers: `locales/*.json` (top-level app store listing text) and `.homeycompose/locales/*.json`
(compose-merged into `app.json`, used for in-app strings like enum labels via `this.homey.__(...)`).

The app ships **six** languages — `en`, `sv`, `de`, `nl`, `no`, `da` — and `app.json` advertises all six in its
`description`, so a missing key shows a German user English. Both layers currently have full parity across all
six; keep it that way when adding user-facing strings. Note the compose step *merges into* `locales/` but never
prunes it, so a key removed from `.homeycompose/locales/` lingers there until deleted by hand.

Only two i18n keys are built dynamically — `groups.<id>` and `pair.evidence.<name>`. Everything else is a
literal, so an unreferenced key really is dead.
