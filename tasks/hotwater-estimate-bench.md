# Hot water estimate: benchmark against a water meter

Date: 2026-12-08 (v2). Status: **(B) wired into the app in 1.5.8** (`usableLitres()`, `TopPlateau`). Reproduce with
`node dev/hw-estimate-bench.mjs <trace.jsonl> --events`. Options: `--tank 175`, `--mix 39`,
`--gain 1.6`, `--front 33`, and CSV exports `--series`, `--refs`, `--falls`, `--pre`, `--scores`.
The trace is not in the repo. A copy is in the side-session notes folder as
`hw-estimate-trace-2026-11-26_12-08.jsonl`.

## Result in one paragraph

The linear model in `usableLitres()` over-reports every draw that crosses BT6 by about 70 litres. It
then reads 25–65 L until the next run, when the tank actually holds 70–155 L. A **sharp-border model
with one value, B = 0.45**, fixes most of this. Above the border is water at BT7's temperature and
below it is inlet water. BT6 sits at B of the volume from the bottom, and once BT6 has gone cold the
border is assumed to sit at B. Each day was scored with B chosen on the other days
(leave-one-day-out). B came out 0.45 for all 13 days. On a crossing draw its error is 12.7 L (today:
72.5 L). On the litres left before the next run it is 22.1 L (today: 65.6 L). B reads as geometry,
not household behaviour: it is BT6's height plus half the measured hot/cold front.

## Data

1-minute trace, 26 Nov 21:45 – 8 Dec 21:15 local (17,203 rows). Fields used: BT6, BT7, the hot water
heat counter (kWh), priority (20 = hot water run), the house water meter (litres, all water) and the
app's own estimate. The owner's tank is a VPB 200, catalogued as 175 L. The app's learned inlet over
the period is 8.0–8.9 °C (lowest daily BT6 minimum of prior days, as `learnedInletC()` does it).

Two problems with the meter, both handled in the script:

- **Most metered water is cold.** Between two runs the meter often counts 200–400 L while the tank
  holds 175. One 51-minute draw of 175 L did not move BT6 at all (5 Dec 17:43). That rules out a
  meter-chain reference for "litres left".
- **The meter stalls and then books lumps.** For example, it was silent from 13:48 to 18:04 on 6 Dec
  and then booked 221 L in one minute. Any draw with a step above 25 L/min is dropped from per-draw
  scoring.

## What counts as truth

Two references, each used only where it holds. Neither reads either model.

**1. Per-draw fall: meter × mix factor.** A tap mixing to T_mix uses `(T_mix − inlet)/(40 − inlet)`
litres of V40 per litre through the meter: 1.00 at 40 °C, 0.97 at 39 °C (the default) and 0.90 at
37 °C. This is exact for a shower or tap at a known mix temperature and wrong for cold-only use. So
it is scored only on **crossing draws**: draws (gaps ≤ 10 min merged) that start with BT6 hot, take
BT6 below half way between inlet and top, have no run during the draw and no meter lump. BT6
crossing proves the tank supplied most of the water. There are 6 such draws. Uncertainty: about
±10 % from the mix temperature, plus any cold use mixed in (a toilet flush during a shower), which
inflates the truth. On the page the meter point is plotted as the tank's V40 before the draw read as
uniform, minus that fall, so it uses no model either.

**2. Litres left before a run: run energy.** A run refills the tank, so the heat it put in is what
was missing:
`V40 before = V40 after − (kWh / gain) / (1.163e-3 × (40 − inlet)) − front`. V40 after is read from
the sensors when the run ends, when the tank is near uniform. Only completed runs with ≤ 10 L
metered during the run are used: 13 points plus 2 with BT7 below 40 (reference 0).

**The front term (new in v2).** Water between 40 °C and the inlet sits under the border. It needs
heat from the run but counts zero V40, so without the term the reference reads high by that amount.
The front thickness was measured from BT6 transits: about 33 L of water. When BT6 is below θ 0.85,
the term is `33 · (40 − inlet) / (2 · (T_top − inlet))` V40 litres, about 13 L. It removed most of
v1's −20 L bias.

**The counter reads high.** The pump's hot water heat counter books more than the tank takes.
Calibrated on runs whose starting state the sensors pin down:

| Run (local) | Start BT6/BT7 | Tank took (kWh) | Counter (kWh) | Ratio |
|---|---|---|---|---|
| 6 Dec 17:15 | 8.0 / 20.2 (empty) | 7.6 | 12.5 | 1.64 |
| 2 Dec 17:44 | 9.3 / 35.1 (near empty) | 5.5 ± 0.6 | 9.4 | 1.72 |
| five small top-ups, BT6 near BT7 | — | 0.7–2.0 (lower bounds) | 1.8–4.3 | 1.3–2.5 |

So the gain is 1.6 ± 0.2, with no evidence of a fixed overhead per run. `--gain 1.4` and `--gain 1.8`
are reported below. At the central gain, a typical run's reference is good to about ±15 L.

**BT7 standing loss**, measured over 16 idle stretches of 2.5–7.8 h with no water and no run:
0.25–0.5 K/h, median 0.34 K/h. That is 69 W on 175 L, consistent with the 79 W recorded in
[docs/hot-water-estimate.md](../docs/hot-water-estimate.md).

## Where BT6 sits

NIBE's VPB S200 manual gives the sensor order (BT7 at the top, then FR1, QM22, BT5, BT6 lowest) but
no heights. The VPB S200 is 1500 mm tall and holds 176–178 L. The drawing shows BT6 lower on the
S300 than on the S200. Source: VPB S200/S300 User and Installer Manual, CHB EN 2411-3, ch. 3–4.

Measured from the data: on a crossing draw that starts from a full tank, the hot litres out of the
tank when BT6 passes half way give BT6's share of the volume directly. Five draws gave **0.29, 0.39,
0.42, 0.42 and 0.52**. These read high because BT6 lags 1–2 minutes behind the water (10–20 metered
litres). Median 0.42. The front is about 33 L thick (BT6's transit from hot to cold, in metered
litres), so the border BT6 reports is half a front, about 0.09 of the volume, below where hot water
ends. The benchmark's B = 0.45 sits where those two put it: the smallest draw the sensors can see.
v1 fitted BT6's height (0.375) and the hidden border (0.45) separately; with the front corrected,
leave-one-day-out puts both at 0.45, so one value is enough.

## Models

All take tank litres, BT6, BT7 and the learned inlet. None reads the meter.
`θ6 = (BT6 − inlet)/(BT7 − inlet)`.

- **(a) Linear, today.** `usableLitres()` verbatim. The border is interpolated linearly between the
  two sensors, so when BT6 collapses to the inlet the hot share drops to `(BT7 − 40)/(BT7 − inlet)`,
  about 0.28. That is what makes it lose about 70 L on every crossing.
- **(B) Sharp border, one value.** Hot water at BT7's temperature above a border at volume share
  `b`, inlet below it.
  - θ6 1 → 0.5: the border rises from the bottom to BT6, `b = 2·B·(1 − θ6)`.
  - θ6 < 0.5: BT6 is past the border, which is now hidden between BT6 and BT7, `b = B`.
  - BT7 falling below its plateau while θ6 < 0.5: the border is reaching the top. `b` ramps to 1,
    reaching it exactly at BT7 = 40 °C, so the figure reaches zero without a jump. Ramp margin
    `min(0.5, (top − 40)/2)` K. The plateau is the highest BT7 since the last run, decaying at
    0.4 K/h so overnight cooling (measured 0.25–0.5 K/h) is not read as a draw. This is the only
    state the model keeps.
  - V40 = `V·(1 − b)·(T_top − inlet)/(40 − inlet)`, plus the lower layer at BT6's temperature while
    BT6 is above 40 (the end of a run).
- **(b) Two values**, BT6 height h6 and hidden border separately. Chose h6 = border = 0.45 on all 13
  folds, so it collapses to (B).
- **(c) + BT6 settle.** Below θ6 0.5, how far BT6 has fallen toward the inlet places the hidden border.
  **Rejected:** it scores worse on both checks, and its chosen values differ on 3 of 13 folds.
- **(d) + no-rise ratchet.** Outside a run the figure may not rise. No accuracy gain; only removes the
  idle creep (today's model creeps 12 L/day too). **Rejected** for simplicity.
- **(e) Border learned per house** from the energy reference over the owner's past runs. No gain on
  held-out days and it inherits the counter gain, which is unexplained. **Rejected.**

## Benchmark

Leave-one-day-out over 13 days: for each day, each family picks its value on the other days, then
scores that day. Default gain 1.6, mix 39 °C, front 33 L. MAE and bias in V40 litres. A positive fall
bias means the model reports more water leaving than did. Slope and r are the reported fall against
the metered fall.

| Model | Crossing fall MAE / bias | Slope | r | Pre-run MAE / bias | Drop during a run | Last step to zero | Idle rise / day | Chosen |
|---|---|---|---|---|---|---|---|---|
| (a) linear, today | 72.5 / +72.5 | 0.3 | 0.89 | 65.6 / −61.6 | 33.5 | 9.3 | 12.3 | – |
| **(B) one value** | **12.7 / +4.1** | 0.3 | 0.64 | **22.1 / −8.5** | 17.2 | 37.1 | 14.5 | 0.45 ×13 |
| (c) + BT6 settle | 16.4 / +2.2 | 0.4 | 0.51 | 26.6 / −1.4 | 13.4 | 38.4 | 16.7 | 3 of 13 folds differ |
| (d) + ratchet | 12.7 / +4.1 | 0.3 | 0.64 | 21.8 / −8.8 | 17.2 | 37.1 | 0.0 | 0.45 ×13 |
| (e) learned per house | 13.3 / +5.8 | 0.3 | 0.55 | 25.4 / −8.9 | 15.3 | 29.7 | 15.4 | 0.40 ×13 |

**Sensitivity**, (B) crossing / pre-run MAE. B chosen stayed 0.40–0.50 throughout.

| | gain 1.4 | gain 1.8 | front 0 | front 50 | mix 37 °C | mix 40 °C |
|---|---|---|---|---|---|---|
| (B) | 13.7 / 26.1 | 18.2 / 23.4 | 18.3 / 26.2 | 13.6 / 22.7 | 13.7 / 22.5 | 15.5 / 23.5 |
| (a) pre-run | 55.7 | 73.4 | – | – | – | – |

Notes:

- **Falls are nearly constant (slope 0.3) for both models.** Once BT6 is cold, neither model knows
  how far past BT6 the draw went: a 70 L and a 135 L shower both read as about 100–120 L. (B) is
  right on average; today's model is wrong by 70 L every time. This is the limit of two sensors.
- **Pre-run errors are about ±50 L per point with BT6 cold.** The border the energy reference
  implies ranged 0.28–0.69 across 8 such runs. It correlates loosely with BT6's settled temperature,
  which is what (c) tried, and (c) lost.
- **Draws that never reach BT6** are invisible to any two-sensor model until they do. Not scored:
  the meter cannot separate their hot and cold water.
- **Drop during a run.** The column is the largest one-minute fall during a run while the meter
  stood still for 5 min. For (B) that 17 L is a shower: 30 L were metered in the 15 min before, and
  the meter had stalled. On runs with no water used, (B) never dips more than 4 L (pass 3).
- **Last step to zero (37 L)** is an artifact of the 1-minute trace: one case, a 19 L/min bath on
  2 Dec 17:43 took BT7 from 41.6 to 38.3 °C in one sample. The model is continuous in BT7, and the
  app polls every 10 s, so the step it shows is about a sixth of that.

## Draw table (crossing draws)

Local time. Truth = metered litres × (39 − inlet)/(40 − inlet).

| Start | Meter L | BT6 before/min | BT7 before/after | Truth | (a) | (B) |
|---|---|---|---|---|---|---|
| 28 Nov 22:28 | 106 | 47.0 / 12.1 | 48.1 / 47.4 | 102 | 183 | 99 |
| 29 Nov 10:11 | 112 | 46.6 / 11.6 | 48.3 / 47.6 | 108 | 176 | 98 |
| 29 Nov 14:44 | 70 | 44.5 / 16.8 | 50.7 / 48.3 | 68 | 166 | 106 |
| 29 Nov 17:34 | 137 | 51.4 / 12.5 | 51.7 / 50.0 | 133 | 184 | 122 |
| 5 Dec 07:36 | 92 | 49.1 / 15.9 | 49.5 / 49.3 | 89 | 171 | 101 |
| 8 Dec 17:35 | 130 | 49.0 / 9.5 | 51.6 / 49.8 | 126 | 182 | 124 |

## Before-run table

Energy reference at gain 1.6, front corrected. "Implied B" is the border that would make (B) match.

| Run start | BT6 | BT7 | kWh | Reference | Implied B | (a) | (B) |
|---|---|---|---|---|---|---|---|
| 28 Nov 15:46 | 34.8 | 48.8 | 3.8 | 148 | – | 129 | 150 |
| 29 Nov 00:00 | 14.7 | 46.6 | 5.1 | 117 | 0.46 | 41 | 113 |
| 29 Nov 15:31 | 16.8 | 48.3 | 7.5 | 98 | 0.56 | 52 | 98 |
| 30 Nov 00:01 | 17.9 | 46.1 | 3.4 | 138 | 0.34 | 42 | 80 |
| 30 Nov 18:30 | 11.1 | 48.4 | 8.5 | 70 | 0.69 | 45 | 122 |
| 2 Dec 04:30 | 33.5 | 43.0 | 2.3 | 161 | – | 58 | 144 |
| 2 Dec 17:45 | 9.3 | 35.1 | 9.4 | 0 | – | 0 | 0 |
| 2 Dec 20:00 | 15.6 | 46.9 | 3.8 | 135 | 0.37 | 43 | 118 |
| 3 Dec 00:00 | 21.4 | 45.8 | 4.2 | 150 | 0.28 | 46 | 114 |
| 3 Dec 19:16 | 37.1 | 45.0 | 2.4 | 154 | – | 120 | 163 |
| 5 Dec 05:15 | 33.5 | 45.8 | 4.2 | 142 | – | 90 | 146 |
| 6 Dec 17:16 | 8.0 | 20.2 | 12.5 | 0 | – | 0 | 0 |
| 6 Dec 22:46 | 21.8 | 48.8 | 3.6 | 157 | 0.30 | 65 | 120 |
| 7 Dec 21:16 | 9.5 | 44.4 | 6.5 | 110 | 0.44 | 24 | 81 |
| 8 Dec 06:01 | 47.4 | 49.3 | 4.3 | 194 | – | 220 | 216 |

## Recommendation

Replace the interpolation in `usableLitres()` with **(B), one value B = 0.45**, plus the BT7 plateau
for the ramp to empty. No ratchet, no per-house learning.

Before wiring it in:

1. **Per tank type: B only.** B is where BT6 sits plus half the front, so it belongs to the tank
   catalogue in `drivers/nibe_s/profile.ts`. Everything else is not tank-specific: the 40 °C mix,
   the learned inlet, the 0.4 K/h plateau decay and the 0.5 K ramp margin. 0.45 is measured on a VPB
   200 only. VPB 300/500 place BT6 lower per NIBE's drawing, so their B is likely smaller;
   integrated-tank models (S1255, VVM S320) are unknown. Until another owner's trace exists, 0.45 is
   the default for every tank, "Other tank…" included.
2. **Restarts.** The plateau is lost on restart. Rebuilding it as the current BT7 is safe: it can
   only delay the ramp by one cycle, never raise the figure.
3. **Tests to change.** "VPB 200 uniform at 50 °C → 229.3 L" still holds (θ6 = 1 gives b = 0). The
   "a real shower moved it 6.4 L" and "20-minute draw 58.9 L" figures will change.
4. **Docs.** Update [docs/hot-water-estimate.md](../docs/hot-water-estimate.md) "The model" and
   "Known warts". The claim that the linear model "under-reports a draw in progress" is reversed once
   BT6 crosses.

## Open

- **One house, 12 days: 6 crossing draws, 13 pre-run points.** B was stable across every fold and
  sensitivity, but rests on few events. A second VPB owner's trace would test it most.
- **The hidden border is the irreducible error.** After a draw past BT6 the real border is anywhere
  from 0.28 to 0.69 of the volume, and two sensors cannot tell where. Only BT5 (address 2014, absent
  on the S1155 probed) or a flow figure could do better.
- **Counter gain 1.6.** Measured, not explained. It is only a calibration input here.

## Pass 3: 10 Dec, trace to 10 Dec 11:07

Same script, 13.5 days (18,850 rows, 34 runs, 6 crossing draws, 15 before-run points). (B) scores
13.9 L across draws and 21.8 L before runs, against 15 L on the shorter trace. Today's model:
72.5 and 64.6.

**Where the before-run error comes from.** Every large miss is a run that started with BT6 cold,
where the border the energy reference implies ranges 0.28 to 0.69. Four of the five runs added since
2 Dec imply 0.28–0.37, so (B) reads them 17–36 L low; 30 Nov 18:30 (0.69) reads 52 L high. The
misses go both ways and do not follow BT6's settled temperature.

Variants tested, all leave-one-day-out:

| Variant | Across draws | Before runs | Step to empty | Verdict |
|---|---|---|---|---|
| (B) one value, 0.45 | 13.9 | 21.8 | 37.1 | kept |
| (F) BT6 height and hidden border fitted apart, border allowed below BT6 | 16.5 | 21.4 | 37.1 | no gain |
| (G) hidden border learned from the house's own runs, no lower clamp | 13.6 | 22.2 | 29.7 | no gain |
| (c) gradual border placed by BT6's settled value | 14.5 | 24.9 | 38.4 | worse, as on the short trace |
| (H) no BT7-fall term | 16.0 | 19.8 | 101.2 | the litres no longer reach zero gradually |
| (I) (B) plus a hold: litres never fall during a run | 13.9 | 21.8 | 37.1 | removes nothing real, hides showers during runs (below) |

So the before-run error is the limit of two sensors, not a wrong value: with BT6 cold nothing in the
readings says how far past it the last draws went, and no fixed or learned border does better. The
37 L step to empty is still the one 2 Dec bath seen at 1-minute resolution (see above).

**The hold in (I) is rejected** (`--hold` prints the per-run table). The 17 L drop it removes was a
shower, not the coil: 30 L were metered in the 15 min before that step, and the meter had stalled
for the last 5. On the 18 runs with no water used, (B) never dips more than 4 L (median 0). What
the hold does do: on 4 of 34 runs, all with 87–112 L of water used, it kept the litres 37–69 L too
high for 15–36 minutes, until the run ended.

## BT6 position on other NIBE tanks (10 Dec, from drawings)

No NIBE document gives pocket heights in mm. These are read off the installer manuals' component
drawings, so each is ±0.05. B (drawing) is the share of the volume below BT6; B (expected setting)
adds the +0.15 the VPB 200 shows between its drawing and its fitted 0.45 (the mixed layer and
reading error), which is an assumption until another tank is measured.

| Tank | Volume | BT6, share from the bottom (drawing) | Expected setting | Versus 0.45 |
|---|---|---|---|---|
| VPB 200 | 176–178 L | ~0.30 | 0.45 (fitted) | – |
| VPB 300 / VPBS 300 | 270–282 L | ~0.30 | ~0.45 | fits |
| VVM S320 (built-in) | 176–178 L | ~0.33, pocket hidden, low confidence | ~0.48 | fits |
| VPB 500 | 486 L | ~0.44, in the coil zone | ~0.59 | **at the limit**: 0.45 may no longer beat today's model |
| VVM S325, S1255/S1256 | – | not found | – | unknown |

Sources: VPB/VPBS installer manual pp. 8–9, 15–16; VPB 500/750/1000 sheet p. 4; VVM S320 installer
manual p. 11 (assetstore.nibe.se). A boards.ie owner of a VPB 300 puts BT6 about two thirds of the
way down, consistent with ~0.3. Notes with links: side-session notes, `nibe-tank-sensor-heights.md`.
The earlier reading above that BT6 sits lower on the S300 than on the S200 is not borne out here.
So the first reports worth asking for are from VPB 500 owners, then the S1255 and VVM S325.

## Calibrating other tanks

The energy reference needs only the pump's own data, so any owner's runs can calibrate B for their
tank. The app logs one line a day on the hot water device (`lib/hotwater-runs.ts`), for example:

`Hot water day: tank vpb200 175 L, inlet 8.4 °C, shown 62–215 L, 1 complete run: 06:03 30 min,
BT6/BT7 15.0/45.0 → 48.0/49.0, BT6 min 15.0, 4.2 kWh, showed 110 L`

Each run gives the tank state just before and after it, the hot water counter's advance (register
1575, which includes the immersion heater) and the litres the app showed when it started. A
diagnostic report from an owner with another tank therefore carries a week or more of calibration
points. Runs whose BT6 minimum dips well below the starting BT6 had water drawn during them and are
left out, as the benchmark did with the meter. A run already going at an app restart is not logged. When the app stops, the day so far is logged as
"Hot water so far today (app stopping)", and the first line after a start reads "Hot water day
(since app start HH:MM)", so a restart loses only a run that was going at that moment.
The line stays on the Homey; nothing is sent to analytics, because the consent text promises that
readings are never included.

**Each run's own calibration (10 Dec).** The line now ends each run with up to two numbers, worked
out by `runCalibration()` the way this benchmark does and used for nothing else:

- `counter ratio 1.70`: on a run that started with no water above 40 °C, how much more the pump's
  counter booked than the tank took. 1.6 here (1.70 and 1.90 from the app's own recorder on this
  trace; the hand calibration above gave 1.64 and 1.72).
- `implies B 0.37`: on a run that started with BT6 cold and BT7 hot, where the border sat, at ratio 1.6.

How to read a report. Showers during a run push `implies B` up, and with BT6 already cold the app
cannot see them: on this trace the runs with 17–112 L metered during them read 0.56–1.0, the clean
ones 0.26–0.59 (median 0.37). So read the lower half of a tank's runs, not the mean. On this tank
that lower half sits about 0.08 under the B = 0.45 the benchmark fits, so another tank's B is its
clean median plus about 0.08. A tank whose clean runs centre near 0.50 or above (B near 0.58) is the
case where the current setting stops beating today's model.

The recorder takes "after" as the last sample within 3 minutes of the stop, as the benchmark does:
the tank kept warming 0.7 K over the first 4 minutes, and later samples catch the next draw.
