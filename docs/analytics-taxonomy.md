# Shared analytics taxonomy

**This file is identical in `com.nibe.local` and `com.homevolt.local`. Do not edit one copy alone.**

Both apps report into a single Amplitude project. That only works if a name means the same thing in
both — otherwise a cross-app chart silently mixes incompatible values and the shared project is
worse than two separate ones. This file is the contract. Each app's own `docs/analytics.md` keeps
its privacy prose and links here for names and types.

## Rules

1. **Check this file before adding any property.** A name that already exists keeps its meaning
   *and its type*. A concept that already has a name reuses that name.
2. **If a name does not fit, pick a new one** rather than overloading an existing one. Three
   collisions were shipped and caught only in review: `code` (numeric, Nibe alarm) vs a free-form
   string → `op_state`; `mode` (`pair`/`repair`) vs control mode → `control_mode`; `driver` for a
   concept already called `role`.
3. **`app` is injected at the single `track()` choke point**, spread **last** so a call site cannot
   shadow it. Never pass it manually.
4. **Anything on a poll loop must be edge-triggered.** Homevolt polls every 5 s by default; a
   per-poll event is ~720/hour/device.
5. **Never send a raw command, reading, setpoint, address, or free-text error.** Direction, bucket
   or bounded enum only. One exception: a week's result may be a whole percentage (`saved_percent`,
   `time_in_range_percent`), because a bucket hides the few percent it exists to show.
6. **A property that stops being written keeps its last value forever.** `Identify` uses only
   `.set()`; there is no unset. Renaming a user property orphans the old one permanently.

## Identity

Random UUID per app, minted only after consent, stored as `analytics_device_id`. No `user_id` ever.
Homey sandboxes app settings, so one Homey running both apps is **two** Amplitude users. Per-app
counts are exact; "how many run both" is deliberately unanswerable.

## `role` and `roles`

The same vocabulary at two scopes. `role` is an **event** property — which part of the installation
this event happened on. `roles` is a **user** property — which parts the install *has*.
`role_count` is its length (Amplitude cannot group by array length).

Neither derives from the other: an install that paired a device and never triggered anything emits
no events for that role, and absence of events is not absence of hardware.

| App | `role` values |
|---|---|
| nibe | `main`, `heating`, `hotwater`, `pool`, `cooling`, `solar`, `unknown` |
| homevolt | `battery`, `grid`, `solar` |

`solar` means the same thing in both. `unknown` is a bug, not a real value — treat it as one.
In homevolt, `grid` vs `solar` is decided by device **class**, not driver: the `homevolt-sensor`
driver hosts both the grid sensor and solar sensors paired before solar got its own driver.

## Events

`app` is on every event and omitted from the tables below.

| Event | Apps | Properties |
|---|---|---|
| `Started App` | both | `app_version` |
| `Ran THEN Card` | both | `card`, `role`, `ok`; `register`, `failure`¹⁵ (nibe) |
| `Checked AND Card` | both | `card`, `role`, `ok`, `result`¹; `register` (nibe) |
| `Fired WHEN Card` | nibe | `card`, `register`, `role` |
| `Clicked Button` | nibe | `view`, `button` |
| `Viewed Setup Screen` | nibe | `screen`, `mode`, `driver_id`; `role`¹¹ |
| `Ended Setup` | nibe | `mode`, `driver_id`, `outcome`, `duration`; `role`¹¹, `last_screen`, `error_step`, `unfinished_before`¹² |
| `Changed Capability` | both | `capability`, `role`; `control_mode`, `applied`, `direction`² (homevolt) |
| `Failed Capability Change` | nibe | `capability`, `role`, `failure`¹⁵ |
| `Changed Device Set` | both | `action`, `role`; `groups_enabled`³ (nibe) |
| `Completed Detection` | both | `mode`, `found_nothing`; `registers_responded`, `registers_total`, `groups_recommended` (nibe); `method`, `found` (homevolt) |
| `Lost Connection` | both | `cause`; `dead_polls`⁴ (nibe); `role` (homevolt)⁷ |
| `Restored Connection` | homevolt | `role`⁷ |
| `Raised Alarm` | both | `code` (nibe); `role`, `op_state` (homevolt)⁵ |
| `Changed Smart Mode` | nibe | `role`, `smart_mode`, `from_smart_mode` |
| `Changed Autopilot Setting` | nibe | `role`, `setting`; `setting_value`⁸ |
| `Changed Day Type` | nibe | `day_type`, `source` |
| `Started Hot Water Charge` | nibe | `started_by`, `simulation`; `charge_reason`⁹ |
| `Blocked Autopilot` | nibe | `role`, `blocked_by`, `simulation` |
| `Changed Autopilot State` | nibe | `role`, `state`, `simulation` |
| `Scored Autopilot Day` | nibe | `role`, `simulation`; hot water: `use_vs_expected`, `fell_below_net`, `ran_cold`, `charges_autopilot`, `charges_device`, `price_vs_day_mean`, `solar_share`; heating: `indoor_off_target`, `hours_outside_range`, `forecast_error`¹⁰ |
| `Scored Autopilot Week` | nibe | `role`, `autopilot_mode`, `days_run`, `days_compared`, `learning_step`; `saved_percent`, `price_spread`, `still_missing`, `days_watched`; heating: `time_in_range_percent`, `indoor_off_target`, `forecast_error`, `plans_dropped`, `drop_reason`; hot water: `days_below_net`, `days_ran_cold`, `charges_autopilot`, `charges_device`¹³ |
| `Reached Autopilot Milestone` | nibe | `role`, `milestone`, `days_since_start` |
| `Changed Heat Curve` | nibe | `changed_by`, `curve_direction`, `curve_steps`; `curve_reason`¹⁴ |
| `Suggested Heat Curve` | nibe | `curve_reason`, `curve_direction`, `curve_steps` |
| `Lost Device Access` | nibe | `role`, `access_to`¹⁶ |
| `Restored Device Access` | nibe | `role`, `access_to`¹⁶ |

¹ `result` is present only on success. When the listener throws, `ok: false` and no `result` — nothing
was evaluated. Intentional in both apps.
² `direction` only when `applied: true` on `target_power`.
³ Only with `action: 'reconfigured'`.
⁴ Only with `cause: 'watchdog'`.
⁵ `role` is homevolt-only here on purpose. In nibe the alarm register lives only on the `main`
device, so `role` would be a constant — a property with one value is noise, not a dimension. In
homevolt any of the three roles can report an unrecognised operating state.
⁷ `role` is homevolt-only on the connection events for an architectural reason, not an oversight. In
homevolt each device polls and tracks its own reachability, so the failure *has* a role. In nibe the
event comes from `PumpConnection`, which is shared per host and is not a Homey device at all — there
is no role at that layer to report, and inventing one would be a lie.
⁸ Absent for `away_temperature`, `price_limit`, `expensive_day_target`, `legionella` and `days_off`: a setpoint, a
price or the home's own days, so only the change is sent.
⁹ Only with `started_by: 'autopilot'`.
¹⁰ Once a day per function, and only for a day watched at least 20 h. A property that cannot be
worked out that day is absent, not zero.
¹¹ In Repair, the device being repaired. In pairing, only on a screen that sets up one device.
¹² `error_step` only when a step failed, whatever the outcome. `unfinished_before` only on the first
pairing that adds a device after such attempts.

¹³ Once a week per function and mode. `saved_percent` only from three compared days. A property that
cannot be worked out is absent, not zero.
¹⁴ Only with `changed_by: 'autopilot'`.

**Autopilot events are edge-triggered** (rule 4): a setting only when its value changed, a block
once per reason, a state once per change. In-memory edges mean an app restart re-tells the current
state once. `Scored Autopilot Day` is the one daily event and `Scored Autopilot Week` the one
weekly: ratios against the home's own expectation, never an amount or a time (rule 5).

¹⁵ On `Ran THEN Card` only with `ok: false`.
¹⁶ Access to another Homey device, taken away in Homey's App Permissions. Not the connection to the app's own
device, which is `Lost Connection`. Kept over restarts, so each loss is told once.

**Not instrumented, deliberately:** Flow *trigger* run listeners. Homey calls them once per
subscribed Flow, so wrapping them counts subscriptions rather than fires. The exception is nibe's
`hotwater_volume_dropped_below` and Autopilot cards, whose fires other events already tell: there
`Fired WHEN Card` is sent once per Flow that starts. Homevolt's one trigger
(`battery_status_changed`) is auto-run by Homey from `setCapabilityValue()` on a custom capability,
so it has no listener at all.

## Event properties

| Property | Type | Values | Apps |
|---|---|---|---|
| `app` | string | `com.nibe.local`, `com.homevolt.local` | both, injected |
| `app_version` | string | manifest version | both (`Started App` only) |
| `role` | string | see above | both |
| `card` | string | Flow card id | both |
| `register` | string | Modbus register as a capability id | nibe |
| `ok` | boolean | did the run listener throw | both |
| `failure` | string | why a change did not go through: `refused` (the device answered no), `not_sent` (stopped before it was sent), `not_confirmed` (sent, but not read back), `superseded` (a newer change or a reconnect came first). Never the error text or the value | nibe |
| `result` | boolean | what an AND card evaluated to | both |
| `capability` | string | Homey capability id | both |
| `control_mode` | string | `homey`, `partner` | homevolt |
| `applied` | boolean | was the write acted on — `false` only for a `target_power` write rejected because the mode was not `homey`. A mode write is always acted on, so `true` | homevolt |
| `direction` | string | `charge`, `discharge`, `idle` | homevolt |
| `action` | string | `added`, `removed`, `reconfigured` | both |
| `groups_enabled` | string[] | feature groups left on | nibe |
| `mode` | string | `pair`, `repair` | both |
| `method` | string | `mdns`, `manual` | homevolt |
| `found` | number | devices found | homevolt |
| `found_nothing` | boolean | ran but identified nothing | both |
| `registers_responded` | number | registers that answered | nibe |
| `registers_total` | number | size of the app's register table for this pump family — the denominator for `registers_responded`⁶ | nibe |
| `groups_recommended` | string[] | feature groups detection suggested | nibe |
| `cause` | string | `watchdog`, `socket_close` (nibe); `poll_failed` (homevolt) | both |
| `dead_polls` | number | consecutive empty polls before the watchdog tripped | nibe |
| `code` | **number** | Nibe alarm code, as reported | nibe |
| `op_state` | **string** | firmware operating state the app does not recognise | homevolt |
| `view` | string | which of the app's own web views | nibe |
| `button` | string | which button | nibe |
| `screen` | string | one screen of pairing or Repair, from a fixed list in the app. Finer than `view`: one web view can hold several | nibe |
| `last_screen` | string | a `screen`, the last one open | nibe |
| `driver_id` | string | the Homey driver being paired or repaired: `nibe_s`, `nibe_f`, `nibe_s_sensor`. Not a `role` | nibe |
| `outcome` | string | `saved`, `closed` (nothing saved), `failed` (nothing saved, and an error was the last thing shown) | nibe |
| `error_step` | string | the last step that failed in the run, from a fixed list in the app. Never the error text | nibe |
| `duration` | string | `under_1_min`, `1_5_min`, `5_15_min`, `over_15_min` | nibe |
| `unfinished_before` | number | pairings on this Homey closed without adding a device, before the owner was asked about sharing | nibe |
| `smart_mode`, `from_smart_mode` | string | `off`, `spa`, `simulation`, `autopilot` — the internal `test` is sent as `simulation` | nibe |
| `simulation` | boolean | Autopilot ran as a simulation: it planned and reported but wrote nothing | nibe |
| `setting` | string | `reserve`, `solar_live`, `solar_forecast`, `comfort_range`, `away_temperature`, `household`, `outdoor_sensor`, `away`, `days_off`, `price_limit`, `expensive_day_target`, `hotwater_mode`, `heat_curve`, `legionella`, `home` | nibe |
| `setting_value` | string | `reserve`: `off`, `20`, `40`, `60`, `other`; `comfort_range`: `off`, `comfort`, `balanced`, `save`, `custom`; `hotwater_mode`: `comfort`, `balanced`, `save`; `heat_curve`: `auto`, `self`; the rest: `on`, `off` | nibe |
| `day_type` | string | `working`, `free`, `away` — the type in force after the change | nibe |
| `source` | string | `flow`, `device`, `away` — what changed the day type | nibe |
| `started_by` | string | `autopilot`, `device` | nibe |
| `charge_reason` | string | `cheap`, `before_use`, `reserve`, `surplus` | nibe |
| `blocked_by` | string | `spa_on`, `hot_water_off`, `smart_control`, `daily_limit`, `no_prices`, `room_control`, `immersion_only`, `cooling`, `no_outdoor`, `feed_failed` | nibe |
| `state` | string | `learning`, `holding`, `preheating`, `easing_off`, `warming_up`, `coasting`, `paused`, `off` — Autopilot heating's status | nibe |
| `use_vs_expected`, `price_vs_day_mean` | string | `<0.5`, `0.5-0.8`, `0.8-1.25`, `1.25-2`, `>2` | nibe |
| `indoor_off_target`, `forecast_error` | string | `<0.3`, `0.3-0.7`, `0.7-1.5`, `>1.5` (K, mean absolute) | nibe |
| `solar_share` | string | `0`, `<50%`, `>=50%` | nibe |
| `fell_below_net`, `ran_cold` | boolean | tank under the safety net / top under 40 °C that day | nibe |
| `charges_autopilot`, `charges_device`, `hours_outside_range` | number | small counts, over the day or week scored | nibe |
| `autopilot_mode` | string | the mode the days ran in: heating `off`, `comfort`, `balanced`, `save`, `custom`; hot water `comfort`, `balanced`, `save`. Not `mode`, which is `pair` or `repair` | nibe |
| `days_run`, `days_compared`, `days_watched`, `days_below_net`, `days_ran_cold` | number | 0–7: whole days in the mode; those with a savings comparison; those watched at least 20 h; those with the tank under the minimum; those with its top under 40 °C | nibe |
| `saved_percent` | number | whole percent, cost against the same use with prices ignored. Negative when it cost more | nibe |
| `price_spread` | string | `<10%`, `10-25%`, `25-50%`, `>50%`: an hour's usual distance from the day's average price | nibe |
| `time_in_range_percent` | number | whole percent of the watched time indoor was in the comfort range | nibe |
| `plans_dropped` | string | `0`, `<10%`, `10-25%`, `>25%`: share of the week's heating plans where the cheapest shift found was not used | nibe |
| `drop_reason` | string | `costs_more`, `outside_range`: why most of those were dropped | nibe |
| `learning_step` | string | heating `learning`, `settling`, `calibrating`, `done`; hot water `learning`, `done` | nibe |
| `still_missing` | string[] | what heating's learning waits for: `accuracy`, `days`, `stability` | nibe |
| `milestone` | string | `learned`, `settled`, `settling_stopped`, `setup_done`, `first_saving` | nibe |
| `days_since_start` | number | whole days since the function first ran Autopilot | nibe |
| `changed_by` | string | `autopilot`, `undo`, `other` (by hand, from a Flow, from another app) | nibe |
| `curve_reason` | string | `start`, `check` | nibe |
| `curve_direction` | string | `up`, `down` | nibe |
| `curve_steps` | number | offset steps moved, at most 10. Never the offset | nibe |
| `access_to` | string | `indoor`, `outdoor`, `meter`: what the app read from the device it lost access to. Never which device | nibe |

`code` and `op_state` are separate names on purpose: one is a number, one a free-form string, and one
property cannot usefully be both.

⁶ Not "registers attempted" — a known imprecision on the repair path, where detection can probe a
device-specific subset but the reported figure is still the whole profile's table. Described as the
denominator so it matches the value actually sent; tightening it would change a shipped number.

**Removed:** `prompt_version` (an Amplitude setup-wizard marker, no product meaning) and `reason` on
`Lost Connection` (raw `Error.message` — unbounded, and near-constant in practice since the fetch
helper returns `null` and loses the underlying cause before the event is built). **`reason` stays
retired**: its free-text values are still in Amplitude, so a charge's reason is `charge_reason`.

## User properties

Sent by `Identify` from `reportInstallProfile()`, debounced 5 s so several devices initialising at
once collapse into one call.

| Property | Type | Source | Apps |
|---|---|---|---|
| `app` | string | `manifest.id` | both |
| `app_version` | string | `manifest.version` | both |
| `roles` | string[] | the `role` values this install has — a **deduplicated, sorted set**, so `role_count` is comparable across apps even where one role can have two devices | both |
| `role_count` | number | length of `roles` | both |
| `firmware` | string | device firmware, raw | both |
| `homey_version` | string | `homey.version` | both |
| `homey_platform` | string | `local`, `cloud` | both |
| `homey_platform_version` | number | platform generation | both |
| `timezone` | string | IANA zone — **the country signal** | both |
| `language` | string | locale, **not location** | both |
| `units` | string | metric / imperial | both |
| `pump_model_code` | string | heat-pump type register, unmapped | nibe |
| `features_<role>` | string[] | feature groups on per role | nibe |
| `capabilities_<role>` | string[] | capability ids on the device with that role | nibe |
| `power_limit` | boolean | the heat pump's own power limit is set from Homey. Whether, never how much | nibe |
| `battery_packs` | number | count of battery packs | homevolt |
| `rated_capacity_kwh` | number | summed pack capacity | homevolt |
| `rated_power_w` | number | summed inverter rated power | homevolt |
| `control_mode` | string | `homey`, `partner` | homevolt |
| `smart_mode_heating`, `smart_mode_hotwater` | string | same values as `smart_mode` | nibe |
| `heating_mode`, `hotwater_mode` | string | same values as `setting_value` for `comfort_range` and `hotwater_mode`. Set only while Autopilot runs the function, so read it together with `smart_mode_<function>` | nibe |
| `autopilot_reserve` | string | same values as `setting_value` for `reserve` | nibe |
| `solar_live`, `solar_forecast` | boolean | the home's two solar switches | nibe |
| `day_type_source` | string | `calendar`, `set` | nibe |
| `house_holds_heat` | string | `<24h`, `24-48h`, `48-96h`, `>96h`: how long the house holds heat, as learned | nibe |
| `tank_size` | string | `<150`, `150-200`, `201-300`, `>300`: the hot water tank, litres | nibe |
| `home_heating` | string | `radiators`, `underfloor`, `both`: what heats the home, as answered in setup, like the next four | nibe |
| `home_built` | string | `before_1960`, `1960_1979`, `1980_1999`, `from_2000` | nibe |
| `home_area` | string | `under_100`, `100_149`, `150_199`, `from_200`: heated area, m² | nibe |
| `home_type` | string | `detached`, `terraced`, `apartment` | nibe |
| `home_fireplace` | string | `never`, `sometimes`, `often`: how often a fireplace or stove is used | nibe |
| `household_size` | string | `1-2`, `3-4`, `5+`: people in the home, as answered in setup | nibe |
| `shower_time` | string | `morning`, `evening`, `both`, `varies`: when the household mostly showers on a working day | nibe |
| `free_day_use` | string | `morning`, `daytime`, `evening`: when most hot water goes on a free day | nibe |
| `busy_evenings`, `days_off_count` | number | 0–7: weekdays marked so. How many, never which | nibe |
| `legionella_days` | number | `7`, `14`, `21`, `28`: days between legionella runs | nibe |
| `heat_curve` | string | same values as `setting_value` for `heat_curve` | nibe |
| `indoor_sensors` | number | Homey sensors used for the indoor temperature; 0 is the heat pump's own | nibe |
| `outdoor_sensor` | boolean | a Homey sensor gives the outdoor temperature | nibe |
| `expensive_days` | boolean | the target is lowered on expensive days | nibe |
| `widgets` | string[] | the app's own dashboard widgets on any of the Homey's dashboards — a **deduplicated, sorted set** of widget ids. Each widget reports itself when shown; one not shown for 14 days drops out. Absent until one has been shown | nibe |
| `widget_count` | number | length of `widgets` | nibe |

`timezone` is the country signal; `language` is locale and must not be read as location. Model and
firmware codes are sent **raw**, never mapped to marketing names — the mapping varies by firmware and
a wrong guess in the app is unfixable, whereas a wrong guess in Amplitude is reversible.

## Never sent

Readings and measurements; setpoints in watts; assembled console commands; IP addresses, subnets,
wifi SSIDs; serial numbers and discovery hostnames; device, zone and Flow names; alarm description
text.

Amplitude sees the household public IP as the request origin and may derive coarse geography. That
is Amplitude's behaviour, not something either app sends; the Node SDK accepts a per-event `ip`
override at the `track()` choke point if it ever needs suppressing.
