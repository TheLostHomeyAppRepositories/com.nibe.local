# Product decisions

What has been decided, so no agent or contributor has to rediscover it. Each entry states the decision and the
reason, with the date it was made. When a decision changes, edit the entry and its date. Rules about code are in
[`CLAUDE.md`](../CLAUDE.md). Design detail is in the other files in this folder.

This repository is public: nothing about a particular home, its people or its network belongs here.

## Scope and releases

- **S-series first.** The F-series driver is experimental. Rank findings by their effect on S-series owners.
  (2026-12-11)
- **Merging to `main` is separate from preparing a release.** Version bumps, announcements and publishing are
  their own request. (2026-12-21)
- **Autopilot is unreleased, so it needs no migration.** Released capabilities, registers and stored selections
  do. (2026-11-15)
- **The help pages in `help/` ship with Autopilot.** They stay off `main` until then. (2026-12-12)

## Technical direction

- **One driver per series with a superset register table.** Across the six S-series register lists, an address
  never changed meaning; models only differ in which addresses exist. (2026-07-21)
- **Modbus stays the transport.** On the S1155 tested, Nibe's local REST API lacked the curve offset and made the
  operating mode read-only. (2026-10-11)
- **Search the Home Assistant community before building on a register.** Nibe's lists say what exists, and a write
  can be acknowledged and discarded. (2026-08-05)
- **Homey's Web API is available to the app.** Athom has approved `homey:manager:api`, so prices, other devices'
  sensors and solar production can be used. (2026-10-15)
- **One `onoff` per device.** Homey does not let an app choose which of several drives the tile. Other booleans use
  a custom type.
- **The periodic hot water interval is set from Flows only.** It is a number from 1 to 90 days, with no control on
  the device: owners rarely change it. (2026-12-23)
- **Setup screens are cards of rows, and the screen's name is Homey's own title.** Pairing and Repair share the same
  rows for zones, sensors, tanks and features. A setting's explanation is one short line under its card.
  (2026-12-25)
- **Select features marks what Homey can do with a reading:** R, R/W or W. Features without data are listed last under
  one caption. (2026-12-25)
- **User-triggered actions throw on failure**, with the setting's name in the message, so Homey shows the error.
  Background reads recover on their own.
- **The power limit is held by the heat pump.** The app reads it, stores nothing and never changes it on its own.
  Setting the limit and turning it on are separate Flow cards, and it is logged in Insights without a capability.
  (2026-12-31)
- **Repair marks new features.** A register added after 1.0 carries the version that first had it. The mark shows only
  what the heat pump has and the device lacks, and goes away when Repair is saved after a scan. (2026-12-31)
- **Advanced readings and settings are off until chosen.** What most owners have no use for is listed under Show
  advanced in Repair, never in pairing, and only when the scan found it. Repair shows the value the scan read. The
  hot water start and stop temperatures stay standard, since price Flows use them. (2026-12-31)
- **A reading that becomes advanced stays on the devices that have it**, where it was. The split decides only what a
  new pairing starts with. (2026-12-31)
- **Two answers place every reading and setting: can it be changed, and is it advanced?** A standard reading shows on
  the device and in Insights. A standard setting has a control on the device and a Flow card. An advanced reading
  shows only in Insights, and an advanced setting only has its Flow card. Exceptions carry a reason in
  `dev/readings.mjs`, and [readings.md](readings.md) lists everything. (2026-12-31)
- **Incoming water is an advanced reading.** The app learns the temperature for the litres estimate either way, and the
  capability adds its history in Insights. (2026-12-31)
- **The maintainer answers both for every new capability** before it is added: standard or advanced, and R or R/W. The answers
  are recorded, and a test fails without them. (2026-12-31)
- **Room sensor regulation active (register 202) is removed.** It read on while room control was off on an S1155
  with zones. Room control is read from 2978. Mention the removal in the changelog: a Flow that checks it no longer
  finds it on. (2026-12-31)
- **Every release checks NIBE's register lists and release notes** with `npm run check:nibe`, and changes that fail
  on a device are counted by kind, so a renamed or changed setting shows up before an owner writes in. (2026-12-31)
- **Smart Price Adaption uses the heat pump's own level names.** The device shows the names; Flow cards take a number,
  so a variable works, with the names in the hint. Turning heating on returns to the last level. (2026-12-31)
- **Never give a cause the app cannot read.** A power limit is not named as the reason for a stopped compressor,
  because no register says so. (2026-12-31)

## Autopilot

- **The name is Autopilot in every language**, in code and docs too.
- **Heating is steered by the outdoor temperature sent to the heat pump (BT1).** The curve offset and an indoor
  (BT50) bias are not alternatives. (2026-10-15)
- **Three modes: Prioritize comfort, Balanced, Prioritize savings.** Custom may return later as an opt-in with
  explicit warnings. (2026-11-28)
- **Heating goals.** Prioritize comfort holds the steadiest temperature within ±0.5 °C. Balanced (±1.5 °C) and
  Prioritize savings (±3 °C) save the most at the same daily average. (2026-12-04)
- **Hot water goals.** Prioritize comfort never runs out. Balanced rarely does, and explains it when it happens.
  Prioritize savings runs out more often and saves the most. (2026-12-08)
- **All modes share one model and one forecast.** A mode changes only how Autopilot reacts. (2026-12-08)
- **The hot water mode carries its own minimum.** Comfort and Balanced keep 40 L, Savings keeps none. There is no
  separate setting. (2026-12-10)
- **Hot water production stays available.** Autopilot should not block the heat pump to enforce its plan.
  (2026-12-23)
- **Decide whether hot water needs heating before choosing when.** Heating and hot water compete for cheap hours by
  how much useful consumption each can move. (2026-12-19)
- **Autopilot works from the heat pump's own readings.** Homey sensors may improve it, but owners never need extra
  hardware. (2026-12-17)
- **No Simulated mode.** A read-only example day explains the comfort settings. (2026-12-13)
- **Every decision has a one-line reason an owner accepts.** Prefer the explainable rule over a slightly cheaper
  one. (2026-11-19)
- **Remove before adding.** Each control loop, stored state and special case has to earn its place. When a decision
  goes wrong, find the structural cause across all days before proposing a rule. (2026-11-27, 2026-12-17)
- **A restart never changes what heating or hot water does.** Controller state is stored or rebuilt. (2026-11-27)
- **Value is judged on measured data from real houses.** Simulations are for unit tests. (2026-11-28)
- **Figures come from the owner's own data and location**, never from a table fitted to one house. (2026-11-21)
- **Away is for a holiday of a week or more**, never triggered by presence. (2026-11-14)
- **Trial diagnostics go to syslog only**, with nothing stored on the Homey. (2026-12-22)
- **No standing promotion of Autopilot on daily screens.** (2026-11-23)

## Words owners read

The full guide is `docs/voice.md`, on the Autopilot branch until that merges. The parts that apply everywhere:

- The machine is "your heat pump". A "device" is a tile in Homey. (2026-11-14)
- Write "heats hot water", never "charges the tank". (2026-11-21)
- Write "expensive", never "dear". Savings are compared with "before Autopilot". (2026-11-15, 2026-11-26)
- The electric backup is the "immersion heater" (Swedish: elpatron), also where Nibe says additional heat.
  (2026-11-15)
- Feature names keep their owner's spelling in every language, such as Smart Price Adaption. The company is written
  "Nibe". (2026-11-15, 2026-12-10)
- Use the phrasing mainstream software uses. A label is two or three words and a hint is one short line.
  (2026-11-15)
- Translate the meaning, as a native speaker would say it. Dutch uses je and jouw. (2026-11-14, 2026-12-11)
- A figure must match what the owner sees in Homey Energy, Insights or another widget. Where it cannot, the label
  says what differs. (2026-11-17)
- A live changelog entry covers everything since the last live version and stays at about 400 characters.
  (2026-12-11)
