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
  They go online just before that release is published, a step in [CLAUDE.md](../CLAUDE.md#releasing). (2026-12-28)

## Technical direction

- **Autopilot tests must run from a fresh checkout.** Keep synthetic house simulations, regression
  cases and their replay helpers here. Separate offline experiments, comparisons against unpublished
  revisions and household captures from the app and its test suite. (2027-01-01)

- **One driver per series with a superset register table.** Across the six S-series register lists, an address
  never changed meaning; models only differ in which addresses exist. (2026-07-21)
- **Modbus stays the transport.** On the S1155 tested, Nibe's local REST API lacked the curve offset and made the
  operating mode read-only. (2026-10-11)
- **Search the Home Assistant community before building on a register.** Nibe's lists say what exists, and a write
  can be acknowledged and discarded. (2026-08-05)
- **Homey's Web API is available to the app.** Athom has approved `homey:manager:api`, so prices, other devices'
  sensors and solar production can be used. (2026-10-15)
- **The app asks for five read-only permissions:** devices, zones, Insights, energy and Homey's location. It changes
  nothing outside its own devices, and works without access to any other device. Setup always says
  where to give access, as a device kept from the app is left out of Homey's list. Losing access to a chosen sensor,
  or to the electricity meter in use, puts a warning on the device. The first update that lists its access only
  reduces rights, so Homey installs it by itself. An update that asks for more stops that until the owner installs it:
  add one only when a feature needs it. (2027-01-01)
- **The app never looks for its own devices in Homey's device list.** An owner who chooses Selected Devices hides
  them from the app too, while their Insights stay readable. Ids and roles come from the SDK. (2027-01-01)
- **One `onoff` per device.** Homey does not let an app choose which of several drives the tile. Other booleans use
  a custom type.
- **The periodic hot water interval is set from Flows only.** It is a number from 1 to 90 days, with no control on
  the device: owners rarely change it. (2026-12-23)
- **S-series pairing opens with five pages on what the app adds:** devices, widgets, energy, Flows and Autopilot, with
  Skip on all but the last. The F-series has no Autopilot or litres of hot water left, so it starts at the software
  step. (2026-12-25)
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
- **Heating goals.** Prioritize comfort holds the steadiest temperature within ±0.5 °C. Balanced (±1.5 °C) saves the
  most at the same daily average. Prioritize savings is Balanced with a lower target temperature on expensive days.
  It replaces a ±3 °C range, which saved little more than Balanced when prices were high all day. (2026-12-26)
- **An expensive day is a calendar day whose average price reaches the owner's price limit,** with grid fees and tax
  where Homey Energy has them. Shorter price peaks are left to the plan. The limit starts where the most expensive
  fifth of the home's own days begins. The lower temperature is a target with ±1.5 °C around it, 20 °C unless
  changed, and a thermostat already set lower stays. (2026-12-26)
- **On an expensive day the thermostat shows the lower target.** Turning it sets the normal temperature, and it then
  shows the lower of the two. Expensive days never count as the home's normal temperature. (2026-12-26)
- **Heating mode waits for the price limit and target before accepting new defaults for Savings.**
  Historical price requests take at least 32 seconds from a cold start. After an error or timeout the owner
  can retry or keep previously saved settings. Leaving cancels further preview work.
  The extra saving in the example uses the house's reduced heat loss. A fixed percentage of the value of
  cooling and reheating overstated it on simulated slab and radiator systems. (2026-12-26)
- **The monthly saving counts what the lower target saves.** It is calculated from the indoor temperature as
  measured and the learned house model, so a house that never cooled adds nothing, and warming it up again counts
  against it. Each day settles the heat owed at midnight. Only two consecutive eligible days may
  price that heat on different days, with equal credit and debit even across months. Require a fit with
  enough days and accuracy, indoor measurements in at least 80% of affected slots and no gap longer than 10 slots.
  The report's other checks still look at the price part alone. (2026-12-26) How steady the learned heat
  retention is does not matter here: it swings from hour to hour, left out every Away day, and moves the
  result by a few percent. (2026-12-28)
- **The heating saving does not count the lower COP.** Moving heat raises the supply temperature and lowers the COP a
  little, so the report shows too high a saving in replays. Correcting it was considered and left. The model's cost
  per day (`old`) shows too low a saving and does not replace it. (2026-12-26)
- **Three temperatures, three names.** Target temperature is what the owner sets, Current target is what Autopilot
  aims for now, and Indoor forecast is what it expects in the hours ahead. Homey's thermostat has one fixed name and
  keeps it. See the word list in [voice](voice.md). (2026-12-26)
- **Hot water goals.** Prioritize comfort never runs out. Balanced rarely does, and explains it when it happens.
  Prioritize savings runs out more often and saves the most. (2026-12-08)
- **The plan card shows what Autopilot does about the price, never the base offset.** Bars are the price's part of
  the shift, past and planned alike. A tap on the chart picks an hour. The BT1 chart and the hour buttons are gone.
  (2026-12-24)
- **The plan card reads price, action, electricity, with indoor in a chart of its own.** Three rows on one time axis,
  hot water stacked in the kWh bars. It replaces one chart that carried all four. The Timeline of steps, the
  hot water drops and the cheap-hour share are gone from the card. (2026-12-25)
- **Heating Setup and Hot Water Setup are lists of rows.** Each row shows a setting and its value and opens a screen
  of its own. Submenus end with Save, the lists with Done. Setup carries no Autopilot logo. Compare modes shows
  where grid fees and tax come from: Homey, or heat pump menu 4.2.5.2 for Smart Price Adaption. (2026-12-25)
- **All modes share one model and one forecast.** A mode changes only how Autopilot reacts. (2026-12-08)
- **The hot water mode carries its own minimum.** Comfort and Balanced keep 40 L, Savings keeps none. There is no
  separate setting. (2026-12-10) Cards and messages never name the level: only Comfort heats as soon as hot water drops
  under it, and a line the tank stays under looks like a fault. A run for it says "Low hot water". (2027-01-01)
- **Autopilot starts hot water at most 10 times a day when it is low, and 4 times as planned.** Each start writes to
  the heat pump's memory. Past the limit it waits for midnight and says so. (2027-01-01, was 6)
- **A setting the heat pump doesn't have never stops hot water Autopilot. A reading that fails does.** NIBE's lists for
  S735, S2125, S320/S325 and S330/S332 have no Allow hot water (195), which was required, so it could not start there.
  Without a hot water switch for Smart Price Adaption (846: S320/S325, S330/S332) its master has to be off. Without periodic
  hot water (65: S330/S332) the owner turns that off on the heat pump. From the lists only, not tried on these models: the
  beta is how we find out. (2027-01-01)
- **Heating setup asks five optional questions about the home.** What heats it and when it was built give the house
  model its start, and only until it has learned once: a later answer never moves a learned model. Area, type and
  fireplace are for analytics, to tell homes apart. Underfloor heating starts as a concrete slab only in a home from
  2000 on. Household stays under Hot water. (2027-01-01)
- **Hot water is planned on hot water over cold, not one store of litres.** Every mode uses the same planner and
  heats in the cheapest hours. They differ in what missed hot water costs, and Comfort also pays to avoid low hot
  water. In the December replay it cost less than each mode's rules before it. The planner before it
  stays for tanks without both sensors. (2026-12-30)
- **The setting is "Hot water mode", like Heating mode.** Its example day shows one usual day: the same two heatings
  in every mode, with more or less hot water left. (2026-12-30)
- **Hot water production stays available.** Autopilot should not block the heat pump to enforce its plan.
  (2026-12-23)
- **Setup says only that Autopilot manages some settings, with a link.** What it sets, and what comes back when it
  stops, is on the Smart mode help page. A list of values read as settings to change. (2026-12-28)
- **Every owner gets their Large stop back when Autopilot stops** (register 62, decided 2026-12-28). Autopilot sets
  it for each heating, so it goes back whatever it reads, also for an owner in Small or Medium. A change made
  while Autopilot runs is not kept, except that the stop stays 3 °C above a Large start the owner has raised. Hot water being heated when Autopilot stops may then go on to the owner's temperature.
- **While Autopilot heats hot water, Small starts at 5 °C and stops at 8 °C** (registers 60 and 64). The heat pump
  tops up hot water when heating catches up and BT6 is under halfway between the two: 26.5 °C with a 48 °C stop,
  6.5 °C now. The owner's values come back when Autopilot stops, and Hot Water Setup warns when either has been changed. While Autopilot
  holds these settings, hot water is heated only when it starts a run. (2026-12-25)
- **Decide whether hot water needs heating before choosing when.** Heating and hot water compete for cheap hours by
  how much useful consumption each can move. (2026-12-19)
- **Autopilot works from the heat pump's own readings.** Homey sensors may improve it, but owners never need extra
  hardware. (2026-12-17)
- **No Simulated mode.** A read-only example day explains the comfort settings. (2026-12-13)
- **Every decision has a one-line reason an owner accepts.** Prefer the explainable rule over a slightly cheaper
  one. (2026-11-19)
- **Remove before adding.** Each control loop, stored state and special case has to earn its place. When a decision
  goes wrong, find the structural cause across all days before proposing a rule. (2026-11-27, 2026-12-17)
- **A restart never changes what heating or hot water does.** Controller state is stored or rebuilt, and
  both plan again as soon as the first readings are in, not at the next quarter hour. Until hot water has planned,
  both count on the run it last planned. (2026-11-27, 2026-12-23, 2026-12-28)
- **Value is judged on measured data from real houses.** Simulations are for unit tests. (2026-11-28)
- **Figures come from the owner's own data and location**, never from a table fitted to one house. (2026-11-21)
- **Away is for a holiday of a week or more**, never triggered by presence. (2026-11-14)
- **While Autopilot heats, the thermostat in Homey is its target.** The app ignores the heat pump's own setpoint
  (register 2505), which steers nothing with the pump's room control off and was seen to change back by itself.
  With Autopilot off, the thermostat follows the heat pump. (2026-12-23)
- **While Away, the thermostat shows the Away temperature**, since that is what the house is heated to. Turning it
  then changes the Away temperature, and the home temperature is back when Away ends. (2026-12-24)
- **The base offset learns from one thing: the indoor temperature as measured.** Colder than the thermostat over the
  last day, a little more heat; warmer, a little less. It replaces a calculated indoor with corrections for price
  shifts, hot water, Away and restarts, each added after the last one got something wrong. Replayed on a
  house's own days, the two held the thermostat equally well. Replaces the decision of 2026-12-25
  that the base offset leaves hot water out. (2026-12-26)
  - A schedule is judged by its warmest temperature held for 6 h or more a day, since those are the hours an owner
    feels. It needs half a day of readings in all.
  - Away does not teach it. A reading more than 5 °C from the target does not count, and no day counts as more than
    0.5 °C off.
  - Accepted: after a schedule is stopped the house is up to 0.5 °C warm for a week or more (up to 1 °C after a very
    deep one), a slab house takes about a day longer to settle at the start, and an Away without an end time leaves
    the house up to 0.2 °C warm for some days.
  - The heat curve check takes no sample from a day with a setback.
- **A steady indoor temperature alone does not mean the sensor has frozen.** On a simulated slab the old
  check stopped planning for 302.5 hours in 20 days. Still require 12 consecutive hours at one target,
  readings within a 0.2 °C span and a mean more than 0.5 °C off target. Compare each plan's first
  15 minutes with the reading for that slot. When the room reads cold, the plan must predict over 0.2 °C
  warmer than measured in at least 36 of the 48 slots. Reverse this for a warm room. This allows for
  occasional errors and hot water runs. Before the first house model, count slots that actually reached
  the profile's limit in the direction of the target.
  A sensor stuck from the start can otherwise demand full heating or coasting for days. (2026-12-26)
  - On a fault return to the offset at the start of those readings, show the missing indoor reading warning
    and suspend planning. Two consecutive readings at least 0.2 °C from the frozen value clear it, even
    during Away and outside the 5 °C learning window. Away never teaches the offset. If the fault lasts
    through the return, the home offset resumes then without advance warm-up.
  - A whole-degree sensor can read the same for more than two days as a slab warms. After a day within
    0.1 °C, let the offset move by at most another degree's worth of heating for gaps of at least 0.5 °C.
    Hold it for smaller gaps. Keep that limit across restarts.
- **During indoor sensor loss, hold the heat that kept the house comfortable.** Once the current plan ends,
  cover the part of hot water interruptions the planner normally makes up. Limit this by the observed
  feed on a day at the same normal target and by the last day's hot water time and outdoor temperature.
  The allowance disappears when hot water stops. The learned offset still uses indoor readings alone.
  (2026-12-26)
- **A hot water run that takes the place of one planned later the same day says "Moved from".** The morning
  message does not name it. (2026-12-31, was: counted as outside the plan)
- **Hot water messages give the reason, never "outside the plan" or "Not planned".** The morning message names an
  extra run with its time and cause: higher use than usual, low hot water, solar excess, or started by the heat
  pump. With no known cause it says nothing. "Higher use than usual" means at least 40 L more than the home's own
  use by that time of day. (2026-12-31)
- **A confirmed thermostat command wins over a temporary dial restoration.** Serialize those operations,
  including across midnight and changes of comfort range. A restart also carries the preceding tank
  observation, the next charge due and heating's price preheats into the first planning round. (2026-12-26)
- **Curve check gives no advice on the heat curve number.** Autopilot makes up for a wrong slope itself: over 22 days
  on a curve with about half the slope the house needed, indoor moved 0.03 °C per °C outdoors. Following such advice
  gains the owner little, and a new number makes the learned curve start over. Each daily fit still keeps the slope
  the house needs and the one its curve gives, to be read again in real cold. (2026-12-25)
- **While Away, the hot water minimum applies from the return**, in every mode: nobody is home to need it before.
  The first evening's use is still hot when Away ends. (2026-12-25)
- **A fall in litres counts as water used only when heat left the tank.** A full tank that cools past 40 °C reads
  0 L with nothing drawn; the hot water plan expects that and heats before the water is needed. (2026-12-25)
- **While Away, Autopilot lowers the heat pump's minimum supply temperature** (register 34) to the Away temperature
  and restores the owner's after. Otherwise the pump starts once the water has cooled below the minimum, whatever
  outdoor temperature it is sent. Allow heating (181) stays on, so the house still heats if Homey stops. A change
  someone else makes meanwhile is left alone. (2026-12-24)
- **The warm-up for the end of Away starts as late as the house model allows**, with 15 % to spare, whatever the
  forecast reaches. The later and harder warm-up took less electricity on the S1155 than an early, gentle one, and
  it eases off in the most expensive hours when there is time. It keeps its start time, planned or under way,
  unless another saves more than 10 % or the house would be late. The speed is each house's own learned model, never a figure from one holiday. (2026-12-24)
- **Hot water use is planned until the home's own evening is over.** Balanced and Prioritize savings plan no more use
  tonight once a shower is unlikely, but only after the hour the evening's last shower is usually done, learned from
  the home's own days. The chance alone cut the plan to no use from 15:00 on a day off. (2026-12-27)
- **Days off are the home's, picked once in setup.** Saturday and Sunday until the owner picks others. One answer for
  the home, shared as solar is: on Main, Hot water and Heating setup, though heating does not use it yet. A day type
  set on Main or by a Flow lasts until midnight, then the default days off apply again, so a Flow only names the
  exceptions. Changing the default days off also refiles past days nothing was set for. (2026-12-28)
- **The Heat pump card shows today from 00 to 24, for every mode.** Indoor temperature with the span of the room
  sensors, then one line each for heating, hot water and price, with a line at the time now and the hours before it
  faded. The next 24 hours from now, tried first, never said where in the day you were. A step or run on another
  day says so under Next. What comes next and who controls what are rows that
  open. A hot water run shows one reason: legionella, then solar excess, then the use expected today, else the reason the plan gives. The Autopilot mark is gone from the card, which is about the heat pump. (2026-12-30)
- **Hot water Autopilot requires hourly prices.** Without them it never plans, and turning it on would only turn Smart
  Price Adaption off. Setup shows it greyed out with the reason. If Homey can't say which price type the home has,
  setup doesn't stop anyone. One already running stays on and its card says what is missing. Heating Autopilot has
  no such requirement: with a fixed price every hour costs the same, and it still holds the temperature. (2027-01-01)
- **The Heat pump card has two views, Timeline and Dial, picked in the widget's settings.** Same day, same figures and same
  rows; Timeline is the default. Without a plan for the day both show the timeline's layout. (2026-12-30)
- **Heating is Boosting, Maintaining or Coasting.** More heat for the price or for the target is one word, less is
  another, in the app, Flows and help. The status ids are unchanged, and the Flow condition matches either reason. (2026-12-30)
- **The Autopilot cards are named Heating Autopilot and Hot water Autopilot.** (2026-12-30)
- **After a start, a card shows each part as it arrives, with a small pixel scene until it is complete.** The line under the
  scene names what comes next and the time left, from how long that took on this Homey the last time. Hot water uses the
  app's own saved readings, so only a day with a gap of over an hour waits for Insights. Hot water's scene is a duel of jokes, in a new order each time. The jokes inside the scenes are in English
  in every language; the line under them is translated. Errors show plainly, without a scene. (2027-01-01)
- **The Hot water card shows a usual day and what a busy day adds.** A busy day is the use that only one in five of
  the home's own days of that type goes beyond, shown as extra litres. Planned heating is outlined, never filled. There
  is no setting for which day to plan for: the modes carry that, and planning for a busier day neither saved money nor
  hot water in a 28-day replay. (2026-12-27)
- **While Away, hot water is heated only for the minimum and for the return.** Heat left at the end of the plan is
  worth nothing with nobody home. With a return time set, the use expected in the first six hours is in the tank by
  then, heated when it is cheapest. (2026-12-23)
- **The weather forecast alone is enough for Autopilot heating**, for as long as it is fresh. Setup offers it as a
  normal choice, and heating used to stop after six hours on it. A chosen outdoor sensor that has given nothing for an
  hour is told on the Heating device, since the forecast then stands in without anything else changing. (2026-12-25)
- **Deleting a device starts it over.** What Autopilot learned with it goes too, so deleting and pairing again also
  clears a fault. Learned data is not kept or moved between devices. (2026-12-25)
- **Legionella is part of a planned hot water run.** The owner picks a temperature and an average interval, with 65 °C
  and 14 days recommended; the heat pump's own interval is no longer read. A planned run goes on to that temperature
  when the extra heat costs little: what it uses now, less what it saves the next run. That is never in the first half
  of the interval, and the more of it that has gone, the more it may cost, up to 1 kWh at the average price. The last
  planned run before it is due always goes there. The next one is due an interval after this one was due, so an early
  run leaves the next interval longer and they average the owner's choice. No interval is planned more than a week
  longer than that. A run that falls short is tried again, and the heat pump's own periodic hot water comes back if
  the interval ends first. It is asked for as an ordinary 2 h run: the one 6 h request on the S1155 waited almost 3 h
  to start. (2026-12-28)
- **Trial diagnostics go to syslog only**, with nothing stored on the Homey. (2026-12-22)
- **Tracing for performance and errors stays in the app, and runs only with a syslog server set.** The app setting has
  no screen. Any other Homey logs as usual and runs no probes. How the app was installed is not asked: that needs the
  permission to view every app. (2027-01-01)
- **Heating and hot water are not planned together.** It was only logged, was due a decision on 21 December, and is
  removed. (2026-12-30)
- **While electricity is expensive, Balanced and Savings put hot water off.** Expensive is above that day's average.
  Balanced waits until the last moment that still covers the expected use, and Savings until it is cheaper, hoping
  the rest is not needed. They wait only with 60 L and 40 L left; under that the plan decides as usual. Comfort does
  not wait. The litres are the same in every home, since most have no water meter to learn from. The start says how
  much was left and expected, and what a wait saved. (2026-12-30)
- **The owner's hot water mode always decides.** A development trial that set the mode by date is
  removed. (2026-12-30)
- **Savings compare what was paid with what the same days would have cost without Autopilot.** Heating is the same kWh
  spread over the day by degrees under 17 °C outdoors. Hot water is the measured kWh at the hours the heat pump would
  have heated by itself: NIBE's factory start and stop for the demand mode the owner had at takeover, the owner's tank
  size, and the hours hot water was used. The S1155's factory temperatures count for every model, which keeps it
  simple. The heat a warmer tank loses is added. The estimated use only sets the hours, since it came to 1.65 times
  the heat the measured electricity gave on 20 December days, and counted as kWh that looked like a saving. The kWh a lower target or Away
  saved are added back, and the warm-up after counts against them. The loss of efficiency is left out.
  Both sides use the fees that applied on the day: a change in Homey Energy later must not look like a saving.
  Legionella days count: the run is needed without Autopilot too, and still gives hot water. So do days the tank ran
  empty: 0 L is a reading, not a gap. Only hours without readings leave a day out, more than two of them.
  (2026-12-28, 2026-12-29)
- **Energy costs shows the last 7 days, the last 30 days and this year**, as whole days up to yesterday, without
  decimals. It says so when Autopilot cost more. Each function shows what it saved on its own row, so one that
  cost more is not hidden by another, and more functions are more rows. The cost without Autopilot is on the help page's example only: next to
  the total it read as a second total, and two bars 2 % apart looked the same. (2026-12-28)
- **Energy costs works with a fixed price too**, without savings: moving use to another hour saves nothing then. A day
  keeps the price it was counted at, and is never compared after a change to dynamic prices. (2027-01-02)
- **The cards say what Autopilot is learning and how much is left.** Until the first plan that is the headline, with what
  each step waits for when the card is opened. Later the plan is the headline and the steps come after it. Done is the
  normal card. Hot water also lists what its plan rests on until enough days are measured. Turning Autopilot on sends one
  Timeline message about what happens next. While it learns there are no graphs and no loader: no plan is on its way.
  (2027-01-02)
- **No standing promotion of Autopilot on daily screens.** (2026-11-23)

## Words owners read

The full guide is [voice.md](voice.md). The parts that apply everywhere:

- The machine is "your heat pump". A "device" is a tile in Homey. (2026-11-14)
- Write "heats hot water", never "charges the tank". (2026-11-21)
- Write "expensive", never "dear". Savings are compared with "without Autopilot". (2026-11-15, 2026-12-28)
- The electric backup is the "immersion heater" (Swedish: elpatron), also where Nibe says additional heat.
  (2026-11-15)
- The heating setting is "Heating mode", with Comfort, Balanced and Savings. It was Comfort range, but Savings also
  lowers the target. "Comfort range" now means only the temperatures. (2026-12-28)
- Feature names keep their owner's spelling in every language, such as Smart Price Adaption. The company is written
  "Nibe". (2026-11-15, 2026-12-10)
- App UI is not a conversation: labels, options and descriptions name the thing. Help pages may explain.
  (2026-12-25)
- Use the phrasing mainstream software uses. A label is two or three words and a hint is one short line.
  (2026-11-15)
- Translate the meaning, as a native speaker would say it. Dutch uses je and jouw. (2026-11-14, 2026-12-11)
- A figure must match what the owner sees in Homey Energy, Insights or another widget. Where it cannot, the label
  says what differs. (2026-11-17)
- A live changelog entry covers everything since the last live version and stays at about 400 characters.
  (2026-12-11)
