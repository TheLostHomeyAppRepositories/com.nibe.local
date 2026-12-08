# Hot water estimate: benchmark against a water meter

Date: 2026-12-08. Status: **benchmark done, nothing wired into the app.** Reproduce with
`node dev/hw-estimate-bench.mjs <trace.jsonl> --events --sanity` (options: `--tank 175`, `--mix 39`,
`--gain 1.6`, `--swap`, `--series out.csv`). The trace is not in the repo. A copy is in the side-session
notes folder as `hw-estimate-trace-2026-11-26_12-08.jsonl`.

## Result in one paragraph

The linear model in `usableLitres()` over-reports every draw that crosses BT6 by about 70 litres. It
then reads 25–65 L until the next run, when the tank actually holds 80–170 L. A **sharp-border model**
fixes most of this. It puts BT6 at 0.375 of the tank volume (from the bottom) and, once BT6 has gone
cold, assumes the border sits at 0.45, so 55 % of the tank is still at the top temperature. On
held-out days its error on a crossing draw is 19 L (today: 75 L). Its error on the litres left before
the next run is 15 L (today: 69 L). It has two parameters, both set by tank geometry. They came out
the same under every split and sensitivity tried.

The 8 Dec 20:05 shower (local time) shows the difference. The meter counted 120 L and the reference
says 137 L should remain. Today's model reads 240 → 58 L. The sharp-border model reads 240 → 131 L.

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

Two references, each used only where it holds.

**1. Per-draw fall: meter × mix factor.** A tap mixing to T_mix uses `(T_mix − inlet)/(40 − inlet)`
litres of V40 per litre through the meter: 1.00 at 40 °C, 0.97 at 39 °C (the default) and 0.90 at
37 °C. This is exact for a shower or tap at a known mix temperature and wrong for cold-only use. So
it is scored only on **crossing draws**: draws that start with BT6 hot, take BT6 below half way
between inlet and top within 20 minutes, have no run during the draw and no meter lump. BT6 crossing
proves the tank supplied most of the water. There are 6 such draws. Uncertainty: about ±10 % from the
mix temperature, plus any cold use mixed in (a toilet flush during a shower), which inflates the truth.

**2. Litres left before a run: run energy.** A run refills the tank, so the heat it put in is what
was missing:
`V40 before = V40 after − (kWh / gain) / (1.163e-3 × (40 − inlet))`. V40 after is read from the
sensors when the run ends, when the tank is near uniform. Only completed runs with ≤ 10 L metered
during the run are used. There are 15, two of them with BT7 below 40 (empty).

**The counter reads high.** The pump's hot water heat counter books more than the tank takes.
Calibrated on runs whose starting state the sensors pin down:

| Run (local) | Start BT6/BT7 | Tank took (kWh) | Counter (kWh) | Ratio |
|---|---|---|---|---|
| 6 Dec 17:15 | 8.0 / 20.2 (empty) | 7.6 | 12.5 | 1.64 |
| 2 Dec 17:44 | 9.3 / 35.1 (near empty) | 5.5 ± 0.6 | 9.4 | 1.72 |
| five small top-ups, BT6 near BT7 | — | 0.7–2.0 (lower bounds) | 1.8–4.3 | 1.3–2.5 |

So the gain is 1.6 ± 0.2, with no evidence of a fixed overhead per run. `--gain 1.4` and `--gain 1.8`
are reported below. At the central gain, a typical run's reference is good to about ±15 L. This is
the same effect the doc recorded as 2.00× when the tank volume was derived from the counter. Part of
that 2.00× was draws during runs, and the rest is this gain.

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
litres). The model fit lands on **0.375** under every split, gain and mix tried (0.35–0.40).

## Models

All take tank litres, BT6, BT7 and the learned inlet. None reads the meter.

- **(a) Linear, today.** `usableLitres()` verbatim. The border is interpolated linearly between the
  two sensors, so when BT6 collapses to the inlet the hot share drops to `(BT7 − 40)/(BT7 − inlet)`,
  about 0.28. That is what makes it lose about 70 L on every crossing.
- **(b) Sharp border.** Hot water at the top temperature above a border at volume share `b`, inlet
  below it. `θ6 = (BT6 − inlet)/(BT7 − inlet)`.
  - θ6 1 → 0.5: the border rises from the bottom to BT6, `b = 2·h6·(1 − θ6)`.
  - θ6 < 0.5: BT6 is past the border, which is now hidden between BT6 and BT7, `b = b_hidden`.
  - BT7 falling below its plateau while θ6 < 0.5: the border is reaching the top. `b` ramps to 1,
    reaching it exactly at BT7 = 40 °C, so the figure reaches zero without a jump. The plateau is
    the highest BT7 since the last run, decaying at 0.4 K/h so overnight cooling is not read as a
    draw. This is the only state the model keeps.
  - V40 = `V·(1 − b)·(T_top − inlet)/(40 − inlet)`, plus the lower layer at BT6's temperature while
    BT6 is above 40 (the end of a run).
- **(c) Sharp border + BT6 settle value.** As (b), except that below θ6 = 0.5 how far BT6 has fallen
  toward the inlet places the hidden border, between h6 and a fitted maximum. The idea: a draw that
  only just passed BT6 leaves it at 15–25 °C, a deep one at the inlet. **Rejected.** On the even/odd
  split the fit collapses to an implausible h6 of 0.15, and on the swapped split it collapses back to
  (b). On the hold-out days it is worse than (b) on both checks. With an inlet of about 8 °C, BT6 at
  10 vs 14 °C carries a signal, but too little to place the border reliably.
- **(d) (b) + no-rise ratchet.** Outside a run the figure may not rise. This removes BT6 warming back
  up by conduction after a draw, which otherwise lifts (b) by about 15 L a day with no heat going in.

Parameters were fitted on even local dates by grid search, minimising crossing-draw fall error plus
pre-run error. They were then scored on odd dates, and the split was swapped as a check.

## Benchmark

Default run (gain 1.6, mix 39 °C). MAE and bias in V40 litres. A positive fall bias means the model
reports more water leaving than did.

**Hold-out days (odd dates)**

| Model | Crossing draw fall MAE / bias | Pre-run litres MAE / bias | Drop during a run with no water | Last step to zero | Idle rise / day |
|---|---|---|---|---|---|
| (a) linear, today | 74.5 / +74.5 | 68.5 / −68.5 | 33.5 | 9.3 | 12.3 |
| **(b) sharp border** h6 0.375, hidden 0.45 | **18.9 / +9.1** | **14.7 / −13.7** | 14.3 | 37.1 | 15.5 |
| (c) + BT6 settle | 24.7 / −9.3 | 26.5 / +7.6 | 5.7 | 40.2 | 22.1 |
| (d) (b) + ratchet | 19.0 / +9.0 | 14.7 / −13.8 | 14.3 | 37.1 | **0.0** |

**All days**

| Model | Crossing fall MAE / bias | Pre-run MAE / bias |
|---|---|---|
| (a) linear, today | 72.5 / +72.5 | 72.5 / −69.0 |
| (b) sharp border | 12.9 / +5.8 | 29.2 / −20.2 |
| (d) (b) + ratchet | 12.9 / +5.9 | 29.3 / −20.2 |

**Sensitivity** (hold-out pre-run MAE, linear → sharp border; the fitted h6 / hidden are in brackets):

| | gain 1.4 | gain 1.6 | gain 1.8 | mix 37 °C | mix 40 °C | swapped split |
|---|---|---|---|---|---|---|
| (a) | 56.0 | 68.5 | 78.3 | 68.5 | 68.5 | 73.9 |
| (b) | 12.9 (0.375/0.45) | 14.7 (0.375/0.45) | 22.1 (0.35/0.45) | 12.0 (0.35/0.40) | 17.2 (0.40/0.475) | 31.0 (0.375/0.40) |

Notes on the columns:

- **Draws that never reach BT6.** These are not in the table because the meter cannot separate their
  hot and cold water. Every model scores about 25–30 L there, almost all of it cold water in the
  truth. No two-sensor model sees these draws until they reach BT6. That is the floor of this sensor
  set, not a fault of either model.
- **Drop during a run.** 30 Nov 17:14: BT6 dips 39 → 37 as the run starts, and linear drops 33 L
  where the sharp border drops 14 L. Draws during a run are excluded from this column because their
  falls are real.
- **Last step to zero.** The one case is 2 Dec 17:43: a 19 L/min bath took BT7 from 41.6 to 38.3 °C
  in one minute, so every model steps to zero there. The sharp border steps 37 L because it still
  counts the water above BT7 as full-temperature right up to 40 °C. Physically about 15–20 L left in
  that minute. It is continuous in BT7 (no jump at a fixed reading, unlike the lumped model the doc
  retired); the step is the sensor moving 3 K in one sample. Narrowing it would need a guess at the
  temperature above BT7.
- **Bias.** The sharp border reads about 14–20 L **below** the energy reference before a run. That
  is the cautious direction for Autopilot. The cause is the hidden-border share: the real border
  after a draw past BT6 sits anywhere from 0.2 to 0.6 of the volume by the energy reference, and 0.45 is the best single value.

## Draw table (crossing draws)

Local time. Fall = estimate before − estimate 20 minutes after the meter stops (or the minute before
the next run). Truth = meter × 0.97. "h6 seen" = BT6's measured share of the volume.

| Start | Min | Meter L | BT6 before/min | BT7 before/after | h6 seen | Truth | (a) | (b) |
|---|---|---|---|---|---|---|---|---|
| 28 Nov 22:28 | 17 | 106 | 47.0 / 12.1 | 48.1 / 47.4 | 0.29 | 102 | 183 | 100 |
| 29 Nov 10:11 | 12 | 112 | 46.6 / 11.6 | 48.3 / 47.6 | 0.42 | 108 | 176 | 99 |
| 29 Nov 14:44 | 39 | 70 | 44.5 / 16.8 | 50.7 / 48.3 | – | 68 | 166 | 111 |
| 29 Nov 17:34 | 61 | 137 | 51.4 / 12.5 | 51.7 / 50.0 | 0.42 | 133 | 184 | 122 |
| 5 Dec 07:36 | 19 | 92 | 49.1 / 15.9 | 49.5 / 49.3 | 0.39 | 89 | 171 | 102 |
| 8 Dec 17:35 | 17 | 130 | 49.0 / 9.5 | 51.6 / 49.8 | 0.52 | 126 | 182 | 126 |

Linear reports 166–184 L leaving on every one, whatever the real size. Its fall is set by "BT6 went
cold" alone.

## Before-run table

Energy reference at gain 1.6. "Meter ref" is the meter chain since the last run, shown to make the
cold-water problem visible.

| Run start | BT6 | BT7 | Meter since | kWh | Meter ref | Energy ref | (a) | (b) |
|---|---|---|---|---|---|---|---|---|
| 28 Nov 15:46 | 34.8 | 48.8 | 109 | 3.8 | 130 | 161 | 129 | 164 |
| 29 Nov 00:00 | 14.7 | 46.6 | 213 | 5.1 | 17 | 131 | 41 | 113 |
| 29 Nov 15:31 | 16.8 | 48.3 | 126 | 7.5 | 110 | 111 | 52 | 98 |
| 30 Nov 00:01 | 17.9 | 46.1 | 196 | 3.4 | 34 | 152 | 42 | 80 |
| 30 Nov 18:30 | 11.1 | 48.4 | 155 | 8.5 | 72 | 83 | 45 | 122 |
| 2 Dec 04:30 | 33.5 | 43.0 | 107 | 2.3 | 83 | 176 | 58 | 152 |
| 2 Dec 17:45 | 9.3 | 35.1 | 279 | 9.4 | 0 | 51 | 0 | 0 |
| 2 Dec 20:00 | 15.6 | 46.9 | 86 | 3.8 | 127 | 148 | 43 | 118 |
| 3 Dec 00:00 | 21.4 | 45.8 | 105 | 4.2 | 108 | 164 | 46 | 114 |
| 3 Dec 19:16 | 37.1 | 45.0 | 165 | 2.4 | 35 | 168 | 120 | 170 |
| 5 Dec 05:15 | 33.5 | 45.8 | 177 | 4.2 | 47 | 156 | 90 | 156 |
| 6 Dec 17:16 | 8.0 | 20.2 | 395 | 12.5 | 0 | 20 | 0 | 0 |
| 6 Dec 22:46 | 21.8 | 48.8 | 275 | 3.6 | 0 | 169 | 65 | 120 |
| 7 Dec 21:16 | 9.5 | 44.4 | 345 | 6.5 | 0 | 125 | 24 | 81 |
| 8 Dec 06:01 | 47.4 | 49.3 | 41 | 4.3 | 176 | 194 | 220 | 218 |

The rows with BT6 cold (≤ 22 °C) and BT7 hot are the ones that matter. The energy reference ranges
from 83 to 169 L there, linear reads 24–65 L, and the sharp border 80–122 L. The 2 Dec 17:45 row (BT7
35.1) shows the energy reference's own error near empty: it reads 51 L for a tank with no water
above 40 °C.

## Recommendation

Replace the interpolation in `usableLitres()` with **(b), the sharp border**, with **h6 = 0.375** and
**b_hidden = 0.45**. Add the plateau state for the empty ramp. Add the no-rise ratchet **(d)** if the
creeping line on the owner's Insights chart matters. It changes no accuracy figure.

Before wiring it in:

1. **Per tank type.** h6 and b_hidden depend on where the BT6 pocket sits in that tank. Everything
   else is not tank-specific: the 40 °C mix, the learned inlet, the 0.4 K/h plateau decay (an upper
   bound on standing loss) and the 0.5 K ramp margin. The values above are measured on a VPB 200
   only. The catalogue in `drivers/nibe_s/profile.ts` would carry them per entry. VPB 300/500 place
   BT6 lower per NIBE's drawing, which means a smaller h6. Integrated-tank models (S1255, VVM S320)
   have an unknown geometry. Until another owner's trace exists, the honest default for every tank
   is the VPB 200 pair, with "Other tank…" using it too.
2. **The ratchet needs a second release.** As written it releases only on priority 20. The immersion
   heater heating the tank outside a hot water run would be held down. Release it also when BT7 rises
   more than 1 K above its value when the hold started.
3. **Restarts.** The plateau and the ratchet are lost on restart. Rebuilding from the sensors (plateau
   = current BT7, no hold) is safe. A restart then cannot raise the figure, only stop it falling for
   one cycle.
4. **Tests to change.** The doc's "VPB 200 uniform at 50 °C → 229.3 L" still holds (θ6 = 1 gives
   b = 0). The "a real shower moved it 6.4 L" and "20-minute draw 58.9 L" figures will change and
   should be re-measured with this trace.
5. **Docs.** Update [docs/hot-water-estimate.md](../docs/hot-water-estimate.md) "The model" and
   "Known warts". The claim that the linear model "under-reports a draw in progress" is reversed once
   BT6 crosses: it over-reports by about 70 L.

## Open

- **One house, 12 days, 6 crossing draws, 15 usable runs.** The parameters are stable across splits
  but rest on few events. A second month of this trace, and any second VPB owner, would tighten
  b_hidden most.
- **The hidden-border position is the irreducible error.** After a draw past BT6 the real border is
  anywhere between 0.2 and 0.6 of the volume, and two sensors cannot tell where. Only BT5 (address
  2014, absent on the S1155 probed) or knowing the draw volume could do better.
- **Counter gain 1.6.** Measured, not explained. It is only a calibration input here.
