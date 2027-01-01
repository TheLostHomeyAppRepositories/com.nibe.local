# Release announcements

Optional short Homey timeline messages, bundled with the app. No external service or analytics.

## Preparing a release

Always ask the user whether a release should include a timeline message, including patch releases,
unless they have already explicitly decided for that release.
Use a short benefit followed by a concrete setup step. Homey already shows the app version elsewhere.

Set `CURRENT_ANNOUNCEMENT` in `lib/release-announcements.ts` to an `Announcement`:

- `id`: a unique, stable feature-release identifier. Keep it across patches and copy edits.
- `snippets`: short messages, each with `text.en` and translated language keys (English fallback).
- A snippet added in a patch, after its announcement has shipped, gets an `id` of its own. It is
  then handled separately: an owner who already got the announcement still gets that snippet, once.
- Optional `driverIds` and `roles`: both filters must match the same paired device. Omit them for
  general app news (still requires at least one paired device).

Keep only the latest announcement. Set it to `null` when no announcement should be active.
Translate into the app's supported languages before enabling a release message.

## Delivery

App startup launches delivery in the background. It waits for the app's drivers to start and uses their paired devices,
not Homey's device list, which leaves them out where the owner has limited the app's devices. No live pump
connection is needed. If a driver doesn't start within a minute, the next app start tries again. Matching snippets are combined into one notification;
multiple pumps/devices don't duplicate snippets. A persisted list of handled IDs prevents repeat delivery
on normal restarts, patches and rollbacks. A snippet with its own `id` is tracked by that ID, the rest
by the announcement's. Fresh installs and unrelated devices consume the ID silently,
so adding a device later doesn't produce stale release news. Skipping releases produces only current news.

Notification errors are logged and retry on the next app start. Delivery and settings persistence are not
an atomic transaction: a crash after Homey accepts a notification but before its ID is saved can repeat it.
This is a timeline entry; phone push behavior follows Homey's notification settings.

## Announcement in 1.9.0

`1.9.0-autopilot` has one snippet, for S-series Heating and Hot Water: Autopilot is off until the owner chooses it
in Repair. It replaces `1.6.4-power-limit`, which only reached the test channel, so the power limit is in the
changelog for everyone coming from live 1.6.3.

Autopilot (beta) can now plan your heating and hot water around electricity prices. To turn it on, run Repair on your Nibe Heating or Nibe Hot Water device and choose Autopilot under Smart mode.

## Announcement in 1.6.4

`1.6.4-power-limit` has one snippet, for S-series Main: the power limit has to be selected in Repair
before its Flow cards work. The app cannot tell which heat pumps offer it before Repair has run, so
every S-series Main owner gets it. The New marks, clearer Flow names and usage data are in the changelog.

You can now limit how much power your heat pump uses, for example when electricity is expensive. Run Repair on your Nibe Main device and select Power limit, then set it from Flows.

## 1.6.3

No Timeline message is active. The changelog covers pairing and Repair, the refactor, address
changes and the new interval card. Existing Flows keep working without an upgrade step.

## Announcement in 1.6.1

`1.6.0-update` keeps its ID and gains a second snippet, for the ERS readings 1.6.1 added. The
snippet has its own ID, `1.6.1-ers`. An owner coming from live 1.5.1 gets both snippets in one
message. An owner who already received the 1.6.0 message gets the ERS snippet alone.

### S-series Main device

If you have an ERS, Main can now show the speed of both fans and how much heat it recovers. Run Repair on your Nibe Main device to add them.

The app cannot tell which heat pumps have an ERS before Repair has run, so every S-series Main owner
gets it. The four Flow-only settings and the "Heat recovery is less than" card are in the changelog.
All six languages, each written from the meaning.

## Announcement in 1.6.0

The active `1.6.0-update` replaces `1.5.0-update` and covers everything since live 1.5.1 (test-only
1.5.2–1.5.9). Room sensor devices are the one change that needs a step from the owner in a place
they would not look, so they are the only snippet. Fan mode, BT25/BT71, BT22/BT23 and the heat curve number
cards are in the changelog; a write to 104 from Homey had no recorded hardware result at release.

### S-series heating device

Your NIBE room units and wireless room sensors can now be their own devices, with temperature and humidity, in the room they are in. Add them under Add device → Nibe Live → Room sensor.

The app cannot tell which pumps have a room unit, so every S-series Heating owner gets it. All six
languages, each written from the meaning.

## Announcement in 1.5.0

The active `1.5.0-update` replaces `1.4.7-update` and covers everything since live 1.4.8 (test-only
1.4.9–1.4.11). The ventilation and Flow card snippets are gone: 1.4.7 delivered them, and anyone skipping
from earlier gets only current news. The 0xFFFF fix needs nothing from the owner, so it has no snippet.

### S-series heating device

Your Heating thermostat can now follow one NIBE wireless room sensor, and on pumps with several zones you choose which zone it sets. Run Repair on your Nibe Heating device to set it up.

Both features live on the same Repair screen (Heating Setup), so they share one snippet and one step.
S-series only: the zone setpoints and wireless slots are in the S register table. All six languages.

## Announcement in 1.4.7

The active `1.4.7-update` replaces `1.4.5-update` (never live) and summarises everything since 1.4.2. It leads with
the ventilation move, because it breaks Flows; the 1.4.4 night-cooling snippet is gone, since night cooling is no
longer on the heating device.

### Heating and cooling devices, both drivers

IMPORTANT: Ventilation has moved to your Nibe Main device. Fan speed, fan mode, air temperatures and night cooling are now on Main. Pick the Main device again in Flows that use them.

### S-series heating device

New Flow cards react when the heat curve displacement, operating mode or fan mode changes. Add them to a Flow from your Nibe devices.

A new ID because the content changed materially: 1.4.4 test users were told night cooling moved to heating, and
must now hear it moved to Main. All snippets are in all six languages.

## Announcement in 1.4.5

The active `1.4.5-update` replaces `1.4.4-setting-triggers` and summarises everything since 1.4.2,
so owners who were on 1.4.2 get one message. It keeps the two 1.4.4 snippets (S-series heating and
cooling, unchanged) and adds one untargeted snippet for every owner:

### All devices

Keep your heat pump's software up to date: older versions can report wrong energy and COP figures. Approve updates in the myUplink app or on the pump, then run Repair on your Nibe devices.

Owners already shown the 1.4.4 message on the test channel see its two snippets again; the
new ID is what lets 1.4.2 owners receive them at all. All snippets are in all six languages.

## Announcement in 1.4.4

The active `1.4.4-setting-triggers` replaces `1.4-feature-update`. Both snippets target
S-series only and are combined into one message for an owner with both devices.

### Heating device

New Flow cards react when the heat curve displacement, operating mode or fan mode changes. Add them to a Flow from your Nibe devices.

### Cooling device

Night cooling has moved to your Nibe heating device. Pick that device again in Flows that switch night cooling.

The cooling snippet goes to every cooling-device owner, not only those who used night cooling:
the app cannot see which Flows use a card. Both snippets are translated into all six languages.

## Announcement in 1.4.1

The then-active `1.4-feature-update` replaces the 1.3.3 tips. It targets owners by driver,
combining both snippets into one message for owners with both series.

### S-series

More control in Flows: dedicated setting cards and SG Ready controls where supported and configured. Explore the new Nibe Flow cards; existing Flows keep working.

### F-series

Experimental F-series support has improved readings and energy recommendations. Run Repair on your Nibe devices to review the available features.

Both snippets are translated into all six supported languages. Keep the ID stable across
subsequent patches so users receive this feature announcement only once.
