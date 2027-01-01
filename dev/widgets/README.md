# Homey dashboard

Edit the shared `card.js` and `card.css`, or the chart and card modules alongside them, then run `npm run widgets` and commit the generated pages.
Each Homey widget needs its own standalone page. `npm run widgets:check` checks for drift.
Translations live in the dashboard section of each Homey Compose locale.

A normal build offers Heat pump, Heating Autopilot, Hot water Autopilot and Energy costs.
Five deprecated IDs serve compact cards to existing dashboard placements.
Homey keeps these placements, so older dashboards may have duplicates.

Run `npm run widgets:dev` to validate a temporary build with Plan vs actual.
The build copies working versions of tracked files, dependencies and the local environment if present.
Stage new app files first. The temporary directory is removed afterwards.

Only when you intend to replace the app running on the selected Homey, run
`npm run widgets:dev -- install`. A regular Homey install omits Plan vs actual.
