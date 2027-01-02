# What the app measures, and what it deliberately doesn't

**This file is the source of truth for what this app sends and why.** Update it *before every release*
that adds, removes or changes an event, a property, or the consent flow — not on every build. If you add
a `track()` call without adding a row here, the next person cannot answer "what does this app send?"
without reading the whole codebase, which is the exact question this file exists to close.

> **For names and types, [`analytics-taxonomy.md`](analytics-taxonomy.md) is the source of truth.**
> That file is the cross-app contract — it is byte-identical in `com.nibe.local` and
> `com.homevolt.local`, which both report into one Amplitude project, so a property name means the
> same thing and has the same type in both or the shared project is worse than two separate ones.
> **Check it before adding or renaming any event or property, and never edit it in one repo alone.**
> This file keeps the privacy prose, the consent flow, and the call sites; it does not get to invent
> a name.

Last verified against the code: **1.9.0** (events, properties, call sites and the consent flow).

## Why there is any of this

This app is a fork maintained by one person against **one** physical pump, an S1155. The register map,
which registers exist, which alarms fire and whether detection works at all all differ per model. None
of that can be learned from a forum thread, because the people whose setup works never post.

So the questions the telemetry exists to answer are narrow and specific:

1. **Which models are out there?** (`pump_model_code`)
2. **Which of the six function devices do people actually create?** (`roles`)
3. **Which features within each function?** (`features_<role>`, `capabilities_<role>`, `power_limit`)
4. **Where does setup fail or get abandoned?** (`Viewed Setup Screen`, `Ended Setup`, `Completed Detection`, `Clicked Button`)
5. **Does Autopilot work in homes other than ours?** How owners set it up, how often it
   acts or is blocked, and how well its plan matched the day (see [Autopilot](#autopilot) below).

Everything else in the event list earns its place by serving one of those five. This is not engagement
analytics, and it should not grow into it.

## Consent — the part that matters

Nothing is collected without an explicit opt-in. There is no "legitimate interest" reading of this,
no soft default, and no dark pattern.

```mermaid
flowchart TD
    A["App starts — app.ts onInit"] --> B{"analytics_consent === true?"}
    B -- "no (the default)" --> C["Return before the SDK is touched.<br/>No init, no client, no anonymous id minted,<br/>nothing on the wire."]
    B -- "yes" --> D["Mint/read anonymous UUID<br/>Create client for this grant"]
    D --> E["track() calls do something"]
    C --> F["track() calls are no-ops"]
    G["Owner opts in at pairing, in app settings<br/>or under Privacy on an S device"] --> H["homey.settings 'set' event"]
    H --> I["refreshConsent()"]
    I --> B
    J["User unticks"] --> H
    I -. "on withdrawal" .-> K["Close the gate, cancel the pending profile<br/>and block uploads from this client"]
```

- **Opt-in, unticked by default.** Both pump drivers read the stored choice before displaying
  the device picker. A failed or timed-out lookup offers Retry. Replies from an expired request
  are ignored. The final review shows the checkbox and an expandable description of the data.
  Adding devices saves a changed choice first. If device creation fails, that choice still applies
  and a retry skips the write unless the owner edits it again.
- **One choice per installation.** Both series can use **More → Apps → Nibe Live → Configure**.
  S-series pump devices also show the same checkbox under **Privacy**. The Homey setting
  `analytics_consent` is authoritative. Drivers mirror changes to devices with that control.
- **Withdrawal** closes the event gate, cancels the pending profile, and opts the client out.
  The pinned SDK checks opt-out when it accepts events. The app also checks the current grant
  immediately before the SDK sends a batch or retries it. Granting consent again creates a fresh
  client. Old queues stay blocked. An upload already in flight cannot be recalled.
- **SDK upgrades** must preserve the upload check. The transport subclasses the HTTP implementation
  bundled with the pinned Node SDK. Check that import, the retry path and the consent tests on upgrades.
- **Granting is also immediate**, but the box is answered on the last pairing step. Until then
  [`SetupRun`](../lib/setup-run.ts) holds that run's events in memory. Agreeing in the same run sends
  them with the times they happened. Declining or closing the view forgets them, and agreeing later in
  app settings does not bring them back.
- **Pairings that never reach the question** are counted on the Homey, in the app setting
  `setup_unfinished`. The number leaves the Homey only as `unfinished_before`, when a later pairing adds
  a device with consent given. A pairing that adds a device sets it back to zero either way.

### Where the data goes

**The EU.** `lib/analytics.ts` sets `serverZone: 'EU'`, so events go to
`https://api.eu.amplitude.com/2/httpapi` and are stored in Amplitude's EU instance
(`analytics.eu.amplitude.com`). No transfer to a third country.

This is stated explicitly in the code because **the SDK default is `US`**
(`https://api2.amplitude.com/2/httpapi`). Leaving it unset does two bad things at once: it ships EU
users' data to the US, *and* it silently breaks ingestion, because an Amplitude ingestion key is
scoped to its project's region and the US endpoint rejects an EU key. Do not remove the option
thinking it is redundant.

### One project, several apps

The ingestion key is **shared with `com.homevolt.local`** and with any future Homey app: one
Amplitude project serves all of them, and an **`app` property on every event** (plus a matching user
property) separates them again. That is the whole reason `app` exists.

It is read from `manifest.id`, never hardcoded, so no app names itself and a third one gets the
separation for free. In `track()` it is merged **after** the caller's properties, so a call site can
never shadow it — `app` has to be authoritative, because every cross-app chart filters on it and one
mislabelled event is one attributed to the wrong product.

**Do not mint a per-app key.** Amplitude charts cannot span projects, so splitting the key would
permanently foreclose every cross-app question — and you would not find that out until the first
time you wanted to ask one.

One consequence worth knowing: `analytics_device_id` lives in each app's own Homey settings, so a
Homey running both apps is **two** anonymous profiles, not one. Per-app counts are exact; "how many
people run both" is not answerable, by construction.

### The only identifier

A random `crypto.randomUUID()`, stored as `analytics_device_id`, minted on first use *after* consent.
Not the pump IP, not a serial, not a model, not anything derived from the home. It exists solely because
Amplitude requires a `device_id` or `user_id` per event.

## What is never sent

This list is as load-bearing as the event table. Adding anything here is a decision, not a detail.

| Not sent | Why |
| --- | --- |
| **Register readings** | Temperatures, degree-minutes and power draw are a timestamped record of when the compressor ran and when someone showered — occupancy inference. `Fired WHEN Card` carries the card and register name and stops there. |
| **IP addresses, subnet, discovery results** | Network shape is not a product question. |
| **Pump serial** | Identifying. `pump_model_code` answers the model question without it. |
| **Alarm descriptions** | Only the numeric `code` — it is the model's own identifier and is language-independent. |
| **The home's own figures** | Hours the house holds heat, tank litres and people in the household go as one of three or four groups, never the figure. Of the daily habits only the choice made in setup goes, such as showers mostly in the morning, never an hour or a weekday. They tell a weak result from a hard house. |
| **Device names, zone names, Flow names** | User-authored, frequently personal. |
| **A model *name*** | `pump_model_code` is the raw register 1497 value, deliberately unmapped: the code→name mapping varies by model and firmware, and guessing would poison the data this exists to produce. Map it in Amplitude, where a wrong guess is reversible. |

> **Caveat on IP — the one thing this app does not fully control.** Nothing in the code sends an IP
> address, but the events are posted *from the hub*, so Amplitude sees the household's public IP as
> the request origin and may derive coarse geolocation from it (`location_lat`, `location_lng`,
> `country` appear in the project taxonomy by default). That is Amplitude's behaviour, not this
> app's, and it is why `timezone` is sent explicitly — an IP-derived country is a side effect,
> whereas timezone is a stated, auditable choice. If IP-derived geo is unwanted, the Node SDK
> accepts an `ip` override per event and it can be suppressed at the `track()` choke point.

## The events

Thirteen names with rich properties, rather than one event name per Flow card. The S-series has over 50 action cards
alone; a name each would produce a taxonomy nobody can use.

The three Flow events are named after **Homey's own WHEN / AND / THEN wording**, not Amplitude's
trigger/condition/action vocabulary — a Homey user reading a chart should recognise the row of the
Flow it refers to. (They were briefly called `Fired Flow Trigger`, `Evaluated Flow Condition` and
`Ran Flow Action`; those names are retired in Amplitude and carry only pre-rename test data.)

| Event | Fires when | Properties | Call site |
| --- | --- | --- | --- |
| `Started App` | App boots | `app_version` | [`app.ts`](../app.ts) `onInit()` |
| `Clicked Button` | A click on one of the buttons listed under Notes | `view`, `button` | [`registerAnalyticsHandlers`](../lib/driver.ts) via `track_ui` |
| `Viewed Setup Screen` | A screen of pairing or Repair opens. Drawing the same screen again is not a new view | `screen`, `mode`, `driver_id`; `role` | [`SetupRun.screen`](../lib/setup-run.ts) via `setup_screen` |
| `Ended Setup` | Once per pairing or Repair, however it ends | `mode`, `driver_id`, `outcome`, `duration`; `role`, `last_screen`, `error_step`, `unfinished_before` | [`SetupRun.end`](../lib/setup-run.ts) |
| `Changed Capability` | A slider/toggle moved from outside the app — tile, mobile app, web API — **after** the write succeeds | `capability`, `role` | The capability listeners in [`lib/device.ts`](../lib/device.ts), the mirrors' included |
| `Failed Capability Change` | The same, when the change did not go through | `capability`, `role`, `failure` | `changeByHand` in [`lib/device.ts`](../lib/device.ts) |
| `Ran THEN Card` | Any per-register action card or one of the 3 generic ones runs | `card`, `register`, `role`, `ok`; `failure`⁷ | [`PumpFlows.tracked`](../lib/pump-flows.ts) |
| `Checked AND Card` | Any condition card is evaluated, except `hotwater_volume_below` and `heat_recovery_below`⁵ | `card`, `register`, `role`, `ok`, `result`¹ | same wrapper |
| `Fired WHEN Card` | A trigger actually fires, except `alarm_occurred`, which `Raised Alarm` reports | `card`, `register`, `role` — **never the value** | [`lib/device.ts`](../lib/device.ts), the [hot water crossing listener](../lib/pump-flows.ts) and Autopilot's cards in [`registerFlows`](../lib/driver.ts)⁶ |
| `Raised Alarm` | A new alarm appears (not one already standing at startup, and not a code for normal operation such as defrosting) | `code` | [`lib/device.ts`](../lib/device.ts) |
| `Completed Detection` | A detection pass finishes **or fails**, in pairing or repair | `mode`, `found_nothing`, `registers_total`; `registers_responded`, `groups_recommended`² | [`trackDetection` and `trackFailedDetection`](../lib/driver.ts) |
| `Changed Device Set` | A device is added, removed, or reconfigured via Repair | `action`, `role`; `groups_enabled`³ | [`lib/device.ts`](../lib/device.ts) and [`onRepair`](../lib/driver.ts) |
| `Lost Connection` | An established connection drops unexpectedly. Failed reconnect attempts during the same outage are not events (they were before 2026-09-24, one per retry) | `cause` (`watchdog` / `socket_close`); `dead_polls`⁴ | [`lib/connection.ts`](../lib/connection.ts) `onClose()` |

¹ `result` is present **only on success**. When the run listener throws, the event carries `ok: false`
and no `result` — nothing was evaluated, so there is no boolean to report. Do not build a chart that
assumes every `Checked AND Card` has a `result`.
² Only on the **success** path. A detection that threw carries no samples and no recommendations, so
both are omitted rather than sent as zero — see the note below.
³ Only with `action: 'reconfigured'`. The `added` and `removed` events come from the device's own
`onAdded`/`onDeleted` and carry `action` and `role` only.
⁴ Only with `cause: 'watchdog'`, and only when consecutive empty polls tripped it. A poll that overran
its deadline also reports `watchdog`, without `dead_polls`. A `socket_close` has no poll count to report.
⁵ `hotwater_volume_below` and `heat_recovery_below` (1.6.1) are registered outside the `tracked()` wrapper and emit nothing.
⁶ Autopilot's triggers are tracked in their run listeners, once per Flow that starts, and carry no
`register`. What happened is already told by `Started Hot Water Charge` and `Changed Autopilot State`;
these say whether anyone has a Flow on it. Its action and condition cards use the same `tracked()`
wrapper as the rest, also without `register`.
⁷ Only with `ok: false`.

### Property glossary

These descriptions are also set on the properties in Amplitude itself, so the UI explains itself.
**Keep the two in sync** — if you change one, change the other.

| Property | Meaning |
| --- | --- |
| `app` | **Which Homey app sent this** — `com.nibe.local`, `com.homevolt.local`, … Present on *every* event, merged in at the `track()` choke point from `manifest.id`. One Amplitude project serves several apps; this is what separates them. Filter on it in any chart that is about one product. |
| `role` | **Which pump function this happened on** — `main`, `heating`, `hotwater`, `pool`, `cooling`, `solar`. The headline dimension: it is what makes "was this run on Heating or on Hot water?" answerable. `unknown` means the device could not be read and is a bug, not a real function. |
| `card` | The Homey Flow card id — generic (`set_numeric_value`) or per-register (`target_temperature.h59_hotwater_start.set`). |
| `register` | The Modbus register acted on, named as its capability. `priority_changed` sends the literal `priority`; `hotwater_volume_dropped_below` sends none. The `i`/`h` prefix is the address type: `i` = input (read-only sensor), `h` = holding (writable setting). |
| `ok` | Whether the card's run succeeded. `false` = it threw, usually because the model lacks that register or the value was out of range. A card with a high false rate is a model-compatibility bug. |
| `failure` | Why a change did not go through. `refused`: the heat pump answered no. `not_sent`: the app stopped it first, for example because another setting has to be on. `not_confirmed`: it was sent, but the new value did not read back. `superseded`: a newer change or a reconnect came first. Never the error text or the value. A setting with many of these is worth a look before an owner writes in. |
| `result` | What an AND card evaluated to — i.e. whether the Flow carried on past that row. Absent when `ok: false`: a listener that threw evaluated nothing. |
| `view` / `button` | Which web view, and which button in it. |
| `screen` / `last_screen` | One screen of pairing or Repair, from `setupScreens` in [`lib/setup-run.ts`](../lib/setup-run.ts). Any other name is dropped. |
| `driver_id` | Which Homey driver is being set up: `nibe_s`, `nibe_f` or `nibe_s_sensor`. |
| `outcome` | `saved`: a device was added, or Repair changed something. `failed`: nothing was saved and an error was the last thing shown. `closed`: nothing was saved otherwise. |
| `error_step` | The last step that failed during the run, also when it was solved afterwards. Never the error text. |
| `duration` | How long the run was open: `under_1_min`, `1_5_min`, `5_15_min`, `over_15_min`. |
| `unfinished_before` | Pairings on this Homey closed before the consent question, without a device added. |
| `capability` | The capability changed by hand. |
| `code` | The Nibe alarm code, numeric and language-independent. |
| `mode` | `pair` (first setup) or `repair` (changing an existing device). |
| `registers_responded` / `registers_total` | Detection coverage on this pump. `registers_total` is a static profile fact and is always sent; `registers_responded` needs samples, so it is absent on a failed pass. |
| `groups_recommended` / `found_nothing` | What detection recommended; `found_nothing` names the outright failure. `groups_recommended` is absent on a failed pass. |
| `action` / `groups_enabled` | `added`/`removed`/`reconfigured`; `groups_enabled` (the groups left switched on) accompanies `reconfigured` only. |
| `cause` / `dead_polls` | `watchdog` (socket open, pump silent) vs `socket_close` (connection dropped); `dead_polls` (how many empty polls preceded it) accompanies `watchdog` only. |

### Notes on individual events

**`Started App`** carries `app_version` and nothing else. It used to also send
`prompt_version: 'BA400.4'`, a marker from the Amplitude setup wizard that scaffolded this
integration; it had no product meaning and has been removed. Do not reintroduce it.

**`Clicked Button`** is one event for every button, distinguished by `view`/`button`, so
"how often is detection skipped?" is a filter rather than a separate event name. It covers the
**pairing and repair views only** — the app-settings page ([`settings/index.html`](../settings/index.html))
emits no click events. Changing consent in either settings view is never tracked.

| `view` | `button` |
| --- | --- |
| `detect_pair`, `detect_repair` | `retry`, `skip` |
| `pair_devices` | `add` |
| `repair_features` | `save`, `expand_group`, `show_advanced` |
| `repair_power_limit` | `on`, `off` |
| `setup` | `app_permissions`: the link about a sensor or meter that is not in the list |

The views run inside Homey's app, not in the app process, so they can never reach the SDK. They report
via `Homey.emit('track_ui', …)` to a handler in the driver
([`assets/pair/detect.js`](../assets/pair/detect.js), [`devices.js`](../assets/pair/devices.js),
[`features.js`](../assets/pair/features.js) and [`setup.js`](../assets/pair/setup.js)).

**`Viewed Setup Screen` and `Ended Setup`** cover both pump drivers and the Room sensor driver. The
views report each screen by name, and pairing also reports whether Homey added the device, which only
the view knows. The driver sees the rest itself: a request that throws sets `error_step` to its name
(`ip_address_entered`, `selection_done`, …). Three steps have names of their own: `detection`,
`discover_none` (the search ran and found no heat pump) and `create_device`.

| `screen` | Where |
| --- | --- |
| `intro`, `firmware`, `backup`, `ip_address`, `detect`, `devices` | Pairing, in this order. `intro` and `backup` on the S-series only |
| `detect`, `features` | Repair, in this order |
| `setup_tasks`, `review` | Both: Device Setup and the last screen |
| `heating_zone`, `heating_indoor`, `heating_sensors`, `heating_check`, `heating_checked`, `heating_handover` | Heating Setup |
| `heating_smart`, `heating_home`, `heating_mode`, `heating_curve`, `heating_curve_facts`, `heating_outdoor`, `heating_expect`, `heating_compare`, `heating_interrupted`, `heating_summary` | Heating Setup with Autopilot |
| `hotwater_tank` | Hot water Setup |
| `hotwater_smart`, `hotwater_household`, `hotwater_mode`, `hotwater_legionella`, `hotwater_review`, `hotwater_summary`, `hotwater_compare` | Hot water Setup with Autopilot |
| `home_summary`, `days_off`, `solar` | Main Setup, and the same screens opened from Heating and Hot water |
| `smart_mode` | Pool and Cooling |
| `sensors_intro`, `sensors_list`, `sensors_none`, `sensors_all_added`, `sensors_no_pump`, `sensors_no_answer` | Room sensor pairing |

To see how often Repair is used, count `Ended Setup` with `mode: repair`. `Changed Device Set` counts
only the runs that saved.

**Room sensor devices** (`nibe_s_sensor`, 1.5.7) send only the two setup events above, and only with
consent already given: their pairing view has no consent box. There is no event on add or remove and no
entry in `roles` or `role_count`.

**`Ran THEN Card` / `Checked AND Card`** come from the shared `tracked()` wrapper in
[`lib/pump-flows.ts`](../lib/pump-flows.ts). Per-register cards inherit this behaviour.
The legacy S-series interval cards keep their saved card IDs and report the current register name
`target_days_NIBE.h66_periodic_hw_interval`. The chosen interval stays private.
The two conditions `hotwater_volume_below` and `heat_recovery_below` have independent listeners.
A failed run is tracked with `ok: false` and the error is rethrown untouched.

**`Fired WHEN Card`** is bounded by how `checkTrigger` works: it fires only for **bool and enum**
registers (27 of the S-series table's 144), plus a register with its own `<name>.changed` card
(`checkChangedTrigger`): operating mode (237), return fan step (1037) and heat curve displacement (30).
The writable fan mode (104, since 1.5.6) has no `.changed` card; as an enum it fires the generic
`capability_changed` only.
All three move in steps, so each fires once per change. Never give a `.changed` card to an analog
register. The generic `capability_changed` card is deprecated in their favour but still fires for
existing Flows, so a change to 237 or 1037 is tracked under both card names.

**The one trigger that is not a register**, and the one place that bound had to be defended by hand:
`hotwater_volume_dropped_below` fires from the litres-of-hot-water estimate, which is a derived
*analog* value recomputed on every poll. A tank cooling overnight steps down a litre at a time for
hours, so tracking each fall would have emitted hundreds of events a day — a firehose by the standard
of the paragraph above, and a breach of the shared taxonomy's rule that anything on a poll loop must
be edge-triggered. The device therefore offers every fall to Homey but tracks nothing; the event is
sent from the card's **run listener** in [`lib/pump-flows.ts`](../lib/pump-flows.ts), only when the value
actually crosses the threshold a user configured. So the count means "a Flow fired", which is what
the event name claims, and is naturally rare.

Note this card carries **no `register`** — there is no register behind it. The property is optional
on this event for exactly that reason. The other hundred or so — the continuous analog values polled every
10 s, temperatures and degree-minutes and watts — emit nothing at all. This is why "track every Flow
call" is a few hundred events a day rather than the ~250k/day a naive reading of the poll loop would
suggest. **If `checkTrigger` ever starts firing for analog registers, this event becomes a firehose** —
check here first.

Trigger *cards* also have run listeners, but Homey calls those as a filter for every Flow subscribed to
the card. Tracking there would count subscriptions, not fires, which is why the wrapper skips
`kind: 'trigger'` and the instrumentation lives at the fire site instead.

**`Completed Detection`** is the highest-value row in the table — it is the only thing that reports
whether detection works on hardware the maintainer does not own. `found_nothing` is named explicitly
rather than left to be inferred from a zero.

It fires from **two** paths, and the difference matters when reading a chart:

| Path | `found_nothing` | `registers_responded` / `groups_recommended` |
| --- | --- | --- |
| The pass returned a result | `true` only if nothing was recommended | present |
| The pass **threw** | always `true` | **absent** |

The failure path exists because it was previously missing: a detection that threw sent nothing, so the
hardest failure there is — the probe never completing on a model the maintainer cannot test — was
indistinguishable in Amplitude from a detection the user never started. The two omitted properties are
absent rather than zero on purpose: a rejected promise carries no samples, and a `registers_responded: 0`
would collide with a real and different measurement (a pass that *completed* and got no answers). Split
the two paths in a chart by whether `registers_responded` is set. The error message is never sent — it is
unbounded free text.

## Autopilot

Autopilot is the app's own planner for heating and hot water, and the part of the app that most
needs evidence from many homes: one house and one tank cannot say whether a plan holds in a bigger
house, a smaller tank or a family of six. Eleven events, all edge-triggered:
none fires on the 30 s feed cycle or the 15-min slot timer unless something changed.

`simulation` (boolean) is on every event an Autopilot run causes: the Smart mode internally called
`test` is "Simulation" to the owner, and analytics uses that word everywhere — `smart_mode: 'simulation'`
— never `test` or `test_run`. A simulation plans and reports but writes nothing, so its events are
what Autopilot *would* have done.

| Event | Fires when | Properties | Call site |
| --- | --- | --- | --- |
| `Changed Smart Mode` | A function's stored Smart mode changes: Repair, Verify, or SPA switched on at the pump taking over | `role`, `smart_mode`, `from_smart_mode` | [`lib/device.ts`](../lib/device.ts) `storeSmartMode()` |
| `Changed Autopilot Setting` | An Autopilot setting changes value | `role`, `setting`; `setting_value`¹ | `setHousehold()`, `setHotwaterComfort()`, `setCurveChoice()`, `setLegionella()`, the Comfort range and Away temperature listeners and `setAutopilotProfile()` in [`lib/device.ts`](../lib/device.ts); `solar_save`, `days_off_save`, `set_outdoor_sensor` and `setAway()` in [`lib/driver.ts`](../lib/driver.ts) |
| `Changed Day Type` | A day-type change is logged — not a nightly Flow setting what is already set | `day_type`, `source` | [`lib/driver.ts`](../lib/driver.ts) `storeDayType()` |
| `Started Hot Water Charge` | A charge starts: one Autopilot started (in a simulation, would have), or one your device started itself | `started_by`, `simulation`; `charge_reason`² | [`lib/autopilot/hotwater-controller.ts`](../lib/autopilot/hotwater-controller.ts) `chargeStarted()` |
| `Blocked Autopilot` | Something outside Autopilot stops it acting, once per reason | `role`, `blocked_by`, `simulation` | hot water: `startCharge()` (the lever) and `step()` (no prices) in `hotwater-controller.ts`; heating: `trackHeating()` in [`lib/device.ts`](../lib/device.ts) |
| `Changed Autopilot State` | Heating's status changes. Not while it is starting: waiting for the first outdoor temperature (at most 5 minutes, and not a `no_outdoor` above), or for the model, the forecast or an indoor temperature (at most 15) | `role`, `state`, `simulation` | [`lib/device.ts`](../lib/device.ts) `trackHeating()`, from `showHeatingStatus()` |
| `Scored Autopilot Day` | Once a day per function: see below | see below | hot water: `scoreDay()` with the morning message; heating: `scoreHeatingSlot()` when a new local day starts |
| `Scored Autopilot Week` | Once a week per function and mode, from Wednesday: see below | see below | [`reportResults()`](../lib/device.ts), from [`weekScores()`](../lib/autopilot/results.ts) |
| `Reached Autopilot Milestone` | Once per learning step: see below | `role`, `milestone`, `days_since_start` | `reportResults()`, from `newMilestones()` |
| `Changed Heat Curve` | The heat curve offset changes while Autopilot runs heating | `changed_by`, `curve_direction`, `curve_steps`; `curve_reason` only for `autopilot` | [`heating-curve-control.ts`](../lib/autopilot/heating-curve-control.ts) |
| `Suggested Heat Curve` | Autopilot asks the owner to change the offset, because they chose to do it themselves | `curve_reason`, `curve_direction`, `curve_steps` | same |
| `Lost Device Access` | The owner no longer gives the app access to a Homey sensor or electricity meter it uses (App Permissions). Once per loss, also over restarts | `role`, `access_to` | [`lib/device.ts`](../lib/device.ts) `checkAccess()` |
| `Restored Device Access` | That loss is over: access is back, or the app no longer uses the device | `role`, `access_to` | same |

`access_to` is `indoor`, `outdoor` or `meter`, never which device. Several indoor sensors lost together are one
event. Compare the homes with a loss against those with `indoor_sensors` above 0 or `outdoor_sensor` set; there is
no such count for the meter.

¹ `setting` → `setting_value`: `solar_live`, `solar_forecast`,
`household` and `home` (answered or cleared), `outdoor_sensor` (a sensor chosen or cleared), `away` (the home's Away, `role: 'main'`) → `on`/`off`;
`comfort_range` (Heating mode) → `off`, `comfort`, `balanced`, `save`; `hotwater_mode` → `comfort`, `balanced`, `save`;
`heat_curve` → `auto` (Autopilot sets the offset) or `self`. `away_temperature`,
`expensive_day_target`, `price_limit`, `legionella` and `days_off` carry **no** `setting_value`: they are a setpoint, a price or the home's
own days, so only the fact that they changed is sent. The setup
choices themselves go with the install, [below](#user-properties); the hour of the shower, which evenings are busy, which days are
off and which sensor was picked are never sent. `reserve` and the user property `autopilot_reserve` are no
longer sent since 2026-12-10: the hot water minimum follows the comfort and is not the owner's to set.
Both names stay in the shared taxonomy with their meaning, and Amplitude keeps the last value it got.
² `charge_reason` (`cheap`, `before_use`, `reserve`, `surplus`) only with `started_by: 'autopilot'`. A
charge your device started has no Autopilot reason to give. The owner-facing reasons `room` (tank too full
for the cheaper hours before) and `loss` (heat would have waited too long) are sent as `before_use`:
both mean the charge is not the cheapest of its window, and the shared taxonomy keeps four values. Not `reason`: that name was removed from
`Lost Connection`, where it carried raw error text, and the old values are still in Amplitude.

`state` is heating's status as the owner sees it: `learning`, `holding`, `preheating`, `easing_off`,
`warming_up` (catching up to the thermostat), `coasting` (settling down to it), `paused`, `off`.

`blocked_by` covers hot water's lever (`hot_water_off`, `spa_on`, `smart_control`, `daily_limit`),
a plan with no prices (`no_prices`), and heating's waits (`spa_on`, `room_control`, `immersion_only`,
`cooling`, `no_outdoor`, `feed_failed`). Heating's `no_model` is learning, which is a `state`, and
`mode_off` is the owner's choice, so neither is a block. A skip that is not a block (the tank already
hot enough) leaves the last block standing; a successful start clears it, so the next block is told again.

**Edges and restarts.** Each edge is kept in memory, so an app restart tells the current heating
`state` (and a standing block) once more. That is one event per restart, and it is a true statement
of the state at that moment.

### The daily summary — a new kind of data

`Scored Autopilot Day` is the first event that describes what *happened in the home* rather than
what someone did in the app, so it is worth being plain about it. Once a day per function, it sends
how the day went **as ratios against the home's own expectation**: never litres, °C, kWh, prices or
times, and nothing from which a timeline of the day could be rebuilt. "Used 1.25–2× what Autopilot
expected" says Autopilot's profile was off; it does not say how much hot water anyone used or when.
A day is scored only when at least 20 hours of it were watched, so a first start or a long stop
reports nothing rather than part of a day. A restart costs only the time the app was down.

| Function | Property | Values | Meaning |
| --- | --- | --- | --- |
| hot water | `use_vs_expected` | `<0.5`, `0.5-0.8`, `0.8-1.25`, `1.25-2`, `>2` | Yesterday's learned draw over what its day type's profile expected |
| hot water | `fell_below_net` | boolean | The tank went under the comfort's minimum (40 L; never under Prioritize savings) |
| hot water | `ran_cold` | boolean | The tank top went under 40 °C |
| hot water | `charges_autopilot`, `charges_device` | count | Charges started by Autopilot / by your device since the last morning message |
| hot water | `price_vs_day_mean` | ratio buckets as above | Mean price at the charges over the window's mean price |
| hot water | `solar_share` | `0`, `<50%`, `>=50%` | Share of the charges that ran on solar surplus |
| heating | `indoor_off_target` | `<0.3`, `0.3-0.7`, `0.7-1.5`, `>1.5` | Mean absolute indoor − comfort, K, over the day's slots |
| heating | `hours_outside_range` | count | Hours indoor was outside the Comfort range |
| heating | `forecast_error` | same buckets | Mean absolute miss of the plan's 6 h indoor prediction |
| both | `role`, `simulation` | | |

Hot water's day runs from one morning message to the next (that is when it summarises yesterday)
and its tank low points are kept with the plan, so they survive a restart. Heating's day is the
local calendar day, from the saved comfort log, and is scored only from slots the plan ran in — Comfort range
Off and no house model yet score nothing. A property that cannot be worked out (no learned day,
no prices, no predictions yet) is left out rather than sent as zero.

### The weekly result

`Scored Autopilot Week` says what each mode delivered. One event per function and mode, so a week with
four days in Balanced and three in Savings sends two. A day belongs to a mode only when it ran in it
from midnight to midnight, with Autopilot on; a day the mode changed belongs to none. The modes are kept
over time from the version that added this, so earlier days are not reported.

A week is sent from the Wednesday after it, because a day's comparison is often final only a day or two
later. It is sent once, and marked as sent without consent too: agreeing later sends at most the last
week. The savings refresh runs it, hourly with dynamic prices and every six hours without.

| Property | Values | Meaning |
| --- | --- | --- |
| `autopilot_mode` | mode ids | The mode those days ran in |
| `days_run` | 1–7 | Whole days in it |
| `days_compared` | 0–7 | Those the Energy costs card can compare too |
| `saved_percent` | whole number | (Cost without Autopilot − cost) ÷ cost without, over the compared days together. The card's own sums (`withoutCost()`), for one function. From three days |
| `price_spread` | `<10%`, `10-25%`, `25-50%`, `>50%` | How much prices varied: there is little to save on a flat day |
| `learning_step`, `still_missing` | see the taxonomy | Where the function is in its first weeks, and what learning waits for |
| `days_watched` | 1–7 | Days watched at least 20 h, which the rest is counted over |
| `time_in_range_percent`, `indoor_off_target` | heating | Share of the time in the comfort range, and the mean distance from the target |
| `forecast_error` | heating | How far the indoor forecast made 6 h before missed, on average, in the buckets of the daily summary |
| `plans_dropped` | heating: `0`, `<10%`, `10-25%`, `>25%` | Share of the plans, one each 15 minutes, where the cheapest shift found was not used |
| `drop_reason` | heating: `costs_more`, `outside_range` | Why most of those were dropped: no cheaper than no shift, or indoor would leave the range. Absent when none was |
| `days_below_net`, `days_ran_cold`, `charges_autopilot`, `charges_device` | hot water | As in the daily summary, counted over the days |

**Reading it.** Homes choose their mode, so a difference between modes is also a difference between homes.
Compare homes with similar `price_spread`, and weigh by `days_compared`: an average of percentages
gives a mild week the same say as a cold one.

### Learning, until it delivers

`Reached Autopilot Milestone` gives `days_since_start` for each step, counted from the day the function
first ran Autopilot. Days it was off since then count too. A function that ran before this was added
sends none.

| `milestone` | Reached |
| --- | --- |
| `learned` | Heating: the house model is ready, and heat starts moving to cheaper hours. Hot water: five full days of use learned |
| `settled` | Heating: indoors held the target two days in a row |
| `settling_stopped` | Heating: 21 days scored without settling |
| `setup_done` | Heating: the heat curve is checked |
| `first_saving` | The first seven compared days in a row that saved something together. The answer to "when does it deliver" |

A home that never gets there sends no milestone: `learning_step` and `still_missing` in the weekly result
show where it stands.

## User properties

The install as a *shape*, not a stream. Sent with `Identify` from
[`reportInstallProfile()`](../lib/analytics.ts), debounced 5 s so six devices finishing `onInit` together
produce one identify rather than six.

| Property | Example | Answers |
| --- | --- | --- |
| `app` | `"com.nibe.local"` | Which Homey app this profile belongs to — the shared project's separator |
| `pump_model_code` | `"55"` | Which models are in the wild, named in [the model list](heat-pump-models.md) |
| `firmware` | `"9385"` | Which firmware, for register-map differences |
| `roles` | `["cooling","heating","hotwater","main"]` | Which functions people use |
| `role_count` | `4` | Convenience for segmenting (Amplitude cannot group by array length) |
| `features_<role>` | `features_heating: ["heating","energy"]` | Which features within each function. Since 1.4.7 `ventilation` reports under `features_main`, not `features_heating` |
| `capabilities_<role>` | `capabilities_hotwater: ["measure_temperature.i8_warmwater_top", …]` | Which individual features each device carries. The names only, as Homey has them, up to about 1.5 kB for Main |
| `power_limit` | `true` | Whether the heat pump's own power limit is set from Homey. Never the limit. Absent until the pump has answered |
| `app_version` | `"1.0.1"` | Version segmentation |
| `homey_version` | `"12.4.1"` | Which Homey software versions are in the field |
| `homey_platform` | `"local"` / `"cloud"` | Homey Pro vs Homey Cloud (i.e. behind a Bridge) |
| `homey_platform_version` | `2` | With `homey_platform`, identifies the hub generation |
| `timezone` | `"Europe/Stockholm"` | The country signal |
| `language` | `"sv"` | Which of the six shipped languages are actually used |
| `units` | `"metric"` | Whether an imperial user would ever hit unit bugs |
| `smart_mode_heating`, `smart_mode_hotwater` | `"autopilot"` | Each function's Smart mode, same values as `smart_mode`. Only where the install has that device |
| `heating_mode`, `hotwater_mode` | `"balanced"` | The Heating mode (`off`, `comfort`, `balanced`, `save`) and Hot water mode (`comfort`, `balanced`, `save`). Sent only while Autopilot runs the function; a value from before it was turned off stays, so filter on `smart_mode_<function>` too |
| `solar_live`, `solar_forecast` | `true` | The home's two solar switches, once answered in setup |
| `day_type_source` | `"calendar"` | `set` when the owner or a Flow set a day type, `calendar` when weekends decide |
| `house_holds_heat` | `"48-96h"` | How long the house holds heat, as learned: `<24h`, `24-48h`, `48-96h`, `>96h`. Once the model is ready, while Autopilot runs heating |
| `tank_size` | `"150-200"` | The hot water tank in litres: `<150`, `150-200`, `201-300`, `>300`. While Autopilot runs hot water |
| `home_heating` | `"radiators"` | What heats the home, as answered in Heating setup: `radiators`, `underfloor`, `both`. All five questions are optional: one not answered is not sent |
| `home_built` | `"1960_1979"` | `before_1960`, `1960_1979`, `1980_1999`, `from_2000` |
| `home_area` | `"150_199"` | Heated area in m²: `under_100`, `100_149`, `150_199`, `from_200` |
| `home_type` | `"detached"` | `detached`, `terraced`, `apartment` |
| `home_fireplace` | `"sometimes"` | How often a fireplace or stove is used: `never`, `sometimes`, `often` |
| `household_size` | `"3-4"` | People in the home, as answered in setup: `1-2`, `3-4`, `5+`. While Autopilot runs hot water, as the next five |
| `shower_time` | `"morning"` | When the household mostly showers on a working day: `morning`, `evening`, `both`, `varies`. Never the hour |
| `free_day_use` | `"evening"` | When most hot water goes on a free day: `morning`, `daytime`, `evening` |
| `busy_evenings`, `days_off_count` | `2` | How many weekdays were marked as busy evenings and as days off. Never which |
| `legionella_days` | `14` | Days between legionella runs: 7, 14, 21 or 28 |
| `heat_curve` | `"auto"` | `auto` when Autopilot sets the curve's offset, else `self`. While Autopilot runs heating, as the next three |
| `indoor_sensors` | `1` | How many Homey sensors give the indoor temperature, 0 for the heat pump's own |
| `outdoor_sensor` | `true` | Whether a Homey sensor gives the outdoor temperature |
| `expensive_days` | `true` | Whether the target is lowered on expensive days |
| `widgets` | `["day_plan","overview","savings"]` | Which of the app's dashboard widgets this Homey shows. Each widget's endpoint notes its id when asked (only with consent; stored as id → last shown, saved at most daily); one not shown for 14 days drops out; sent only when the set changed. Homey gives an app no read of the dashboards themselves (Missing Scopes). Widget ids only: never a dashboard's name, layout or the device a card shows |
| `widget_count` | `3` | Length of `widgets` |

**`roles` is the same vocabulary as the per-event `role`, at install scope.** `role` says which part of
the installation an event happened on; `roles` says which parts the install *has*, and `role_count` is
its length because Amplitude cannot group by array length. Neither derives from the other — an install
that paired a Cooling device and never triggered a Flow on it emits no `role: 'cooling'` event, and
absence of events is not absence of hardware. These were called `functions` and `function_count` until
two unrelated words for one concept caused real confusion; the cross-app taxonomy settled on `role`.

> **The old names are orphaned, not gone.** Amplitude's `Identify` only ever `.set()`s — there is no
> unset — so every profile that reported before the rename keeps its last `functions` and
> `function_count` values forever. In the UI they are permanently stale properties. Prefer `roles`;
> treat the old pair as pre-rename data only, and expect the same trap on any future user-property
> rename.

`homey_platform` + `homey_platform_version` are reported **raw, not mapped to a product name**.
`local` + `2` is a Homey Pro (Early 2023) and `cloud` means Homey Cloud behind a Bridge, but that
mapping is Athom's to change and would rot here — same reasoning as `pump_model_code`. Both are
documented as `undefined` on older Homey software; the SDK says to assume `local` and `1`, and
[`hostFacts()`](../lib/driver.ts) uses exactly those documented defaults rather than guessing.

**Country comes from `timezone`, deliberately.** Every zone that matters resolves to one country, and
it avoids embedding an IANA→ISO table that goes stale. `language` and `units` are locale, not
location — plenty of Swedish users run Homey in English, so do not read country off them.

These are user properties rather than event properties on purpose. The questions are cross-sectional —
*"of the S1255 installs, how many run cooling?"* — and that is a segmentation, not an event count. As
event properties they would only describe whichever event happened to carry them.

Re-sent whenever the shape may have changed: a device added or deleted, a Repair applied, the power
limit set up or removed, a Smart mode, solar switch or day type changed, or
`updatePumpInfo()` finally getting an answer from the pump (which is when the model code first becomes
known — at `onInit` there is no model yet).

## Error reports

Errors go to Sentry, not to Amplitude, under the same choice: no consent, no reports, and the SDK is not even
loaded. [`lib/error-reports.ts`](../lib/error-reports.ts) sends three kinds, as the tag `kind`:

| `kind` | What it is |
| --- | --- |
| `crash` | An error that stopped the app. It waits in `/userdata/last-crash.json` and is sent at the next start, marked with the version that crashed. |
| `rejection` | A rejected promise nobody handled. |
| `caught` | A `TypeError`, `ReferenceError` or `RangeError` the app caught and logged. These are faults in our code. A pump that does not answer is not sent. |

Each error is sent once per app run, at most 20 in all. A report holds the error's type and text, the stack (file,
function and line), the app version, the Node version, whether dev logging is set on the Homey, and the same random
identifier as above. `clean()` builds it from those fields alone, so nothing the SDK adds by itself gets out.

The text of an error can quote anything, so links, addresses and e-mail addresses are always removed, and quoted
words and numbers too unless it is one of the three faults above, whose text names our own properties.

The project is in Sentry's EU region (Germany). Sentry looks up a town from the sender's IP address and keeps it, so a
report gives `0.0.0.0` as its address, and neither the address nor the town is stored.

Turning the choice off closes the client, blocks anything still queued and deletes a crash that was waiting.

## Where the code lives

The client, consent and the install profile are in [`lib/analytics.ts`](../lib/analytics.ts). Pairing
and Repair report through [`lib/setup-run.ts`](../lib/setup-run.ts). Everything else is a single
`track(...)` line at a call site.

`track()` is fire-and-forget by design: it is called from poll chains, Flow run listeners and capability
listeners, none of which should wait on a network round trip. Failures are logged rather than swallowed,
but can never reject into the caller.

**To remove error reports:** delete `lib/error-reports.ts`, its calls in `app.ts` and `@sentry/core` from `package.json`.

**To remove analytics entirely:** delete `lib/analytics.ts` and `lib/setup-run.ts`, drop `@amplitude/analytics-node` from
`package.json`, and remove the `track`/`initAnalytics`/`refreshConsent` imports and call sites listed in
the tables above. The consent UI goes with it: the consent block in both pump drivers' `pair/devices.html`, its handling
in `assets/pair/devices.js` and `assets/pair/setup.js`, the `analyticsConsent` setting in
`drivers/nibe_s/driver.compose.json`, and the locale keys `pair.devices.analytics` and
`pair.setup.analytics_*`.

## Sharp edges

- **The Sentry SDK is `@sentry/core`, not `@sentry/node`.** The Node package adds tracing, hooks into every request
  the app makes and is 64 MB unpacked against 15. Homey's CLI ships a dependency whole, whatever `.homeyignore` says.
- **The SDK is `@amplitude/analytics-node`, not `@amplitude/unified`.** Unified is browser-only — every
  one of its dependencies is a `-browser` package needing `window`/`document`/`localStorage`. There is
  no autocapture and no Session Replay server-side; do not add them back by swapping the package.
- **The API key is hardcoded** in `lib/analytics.ts`. It is an ingestion key and public by design, but
  move it to an env var if this repo ever gains environment machinery. **The key and `SERVER_ZONE`
  move together** — a key from a US project will not authenticate against the EU endpoint.
- **Athom review will ask what the app sends and where.** Point them here, and keep the
  `README.md` privacy note in sync.
## External temperature actions and setup revision

BT1's Flow action reuses the consent-gated `Ran THEN Card` event. Temperature values are not sent.
The automatic BT50 feed writes directly through the shared connection and emits no analytics events.
Sensor inventory, selected device/capability IDs, room names, temperatures and feed diagnostics are
local only. The standalone BT50 Flow card was removed to avoid a competing writer.

Pairing consent now appears once at final review after Device Setup. It remains unchecked unless
previously granted. The explanation leads with the single-developer/one-pump rationale and explains
model compatibility, setup reliability and feature prioritization, followed by concrete sent/not-sent
examples and the existing device settings → Privacy withdrawal route.
