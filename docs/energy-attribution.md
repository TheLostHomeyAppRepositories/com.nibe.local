# How energy is attributed, and how COP is derived

**This file is the source of truth for the energy/COP business logic.** Update it *before every release*
that touches attribution, the power sources, the role mapping or the COP accumulators — not on every build.
The [README](../README.md) links here and carries the user-facing summary.

Reviewed for **1.9.1** on 2 January 2027: attribution is unchanged. During a defrost the electricity follows the priority, as at any other time. Hardware measurements below
retain their original dates.

## Poll boundaries

The wire trace retains raw readings. Devices, the hot-water run recorder, Flow transitions,
boost resets and energy allocation consume one resolved priority. When 3804 corrects an idle
1028, losing 3804 leaves idle unconfirmed. The gap cannot generate a transition or clear a
boost. Fresh readings can confirm the end. Models that never report 3804 use 1028 alone.
During unknown priority, measured electricity still goes to Main under the existing fallback.
A confirmed transition is reported even without measured power. A reconnect starts a new baseline.

A selection change invalidates pending reads. A reply superseded by a command cannot supply
a fresh value. Changing a production source, editing a function meter, or a counter decrease
starts a new COP window. Existing cumulative energy is preserved. The ratio clears when the
current window has at most 0.1 kWh of measured consumption.

The normal S poll retains priority, power and whole-pump counters. Debug logging adds 13 internal
reads for the hourly comparison and compressor diagnostics. The first hourly boundary starts a
new comparison. F traces use the existing two-hour limit and one background read per cycle.
Neither comparison adjusts a meter. Debug logs include slow poll times, command time through
confirmation, and bounded samples of queue and request times.

## F-series production sources (1.3.6 test)

Pairing/Repair uses the shared source picker: hot water 42437 or EP14 44298,
heating 42439 or EP14 44300. These are documented combined compressor/immersion
production counters. The canonical capability names remain stable; only their read
addresses change. A source switch starts a fresh delta baseline, avoiding a jump
between unrelated lifetime totals; relative display baselines are stored per source.
Compressor-only counters are diagnostic evidence, not substitutes.
EP14 describes one compressor module, not a sum across a multi-module installation;
source scope and actual counter movement must be checked before treating COP as accurate.
A positive counter supports a recommendation even if static during the short scan.
Zero, unavailable or failed reads do not recommend production/COP. Manual selection is
still allowed; zero can be legitimate on a new/reset meter. Readability alone does not
validate thermal-meter hardware or accuracy. Allocation and COP arithmetic are unchanged.

## Missing readings and reconnects (1.2.1)

Unavailable sentinels, negative consumption and non-finite power values are rejected before
integration. A summed source is usable only when every component is present; otherwise the
allocator tries its next source. A poll without power resets the integration baseline, so the
first recovered reading establishes a reference instead of bridging the gap. The same reset
applies while the address answers only 0xFFFF to every register (five or more reads, all all-ones). Elapsed time comes from a
monotonic clock, so a correction of Homey's wall clock between two polls adds or removes no energy.

Disconnects, and a stretch of 0xFFFF answers, reset each function's produced-energy reference as
well as the shared power reference. Energy delivered while disconnected is excluded from function COP, matching the
unobserved electricity interval. Existing accumulated meters and historical samples are retained;
this fixes future samples rather than reconstructing historical gaps.

COP and hot-water estimates are published after all readings for a poll have arrived. Missing
required readings clear the derived value instead of combining old and new inputs. Polls have a
30-second deadline (120 seconds on F-series), and results from retired connections cannot update live meters.

## The problem

The pump reports **one** instantaneous power figure for the whole unit, and separately **what it is currently
busy with**. It does not report per-function consumption in real time. But the app pairs one Homey device per
function, and each of those has to carry its own consumption meter to show up in Homey's Energy tab.

So per-function *used* energy is **attributed**, while per-function *delivered* energy is **measured** — the
pump keeps real counters for heat out, just not for electricity in.

## Attribution — one watt belongs to exactly one device

```mermaid
flowchart TD
    A["Poll the pump — every 10 s by default, one shared socket"] --> B{"Total power<br/>register 2305, else 2166"}
    B -- "neither answers" --> X["Nothing is attributed<br/>meters hold, COP accumulators pause"]
    B -- "watts" --> C{"Operating priority<br/>register 1028"}
    C -- "10, but 3804 names<br/>an active function" --> V["Corrected role<br/>(register 3804)"]
    C -- "10, and 3804 agrees<br/>or doesn't answer" --> M["Main"]
    C -- "unknown code" --> M
    C -- "20" --> HW["Hot water"]
    C -- "30" --> HE["Heating"]
    C -- "40" --> PO["Pool"]
    C -- "60" --> CO["Cooling"]
    V --> HW
    V --> HE
    V --> PO
    V --> CO
    HW --> P{"Is that device paired?"}
    HE --> P
    PO --> P
    CO --> P
    P -- "no" --> M
    P -- "yes" --> D
    M --> D["kWh for this interval<br/>mean of the last two power readings × elapsed time"]
    D --> E["Credited to that one device<br/>every other device is told 0 W and 0 kWh"]
    E --> F["Energy used — meter_power.total<br/>integrated from 2305"]
    E --> G["Current power — measure_power<br/>read from 2166, else 2305"]
```

The load-bearing property is the **winner-takes-all** step. Nothing is split proportionally and nothing is
estimated, so the sum across the paired devices is the pump's own total *by construction*, as long as Main is paired.
Without Main, idle draw and the draw of any unpaired function is counted nowhere. Consequences:

- **Main is the remainder, not the total.** Main is charged when priority reads 10 and 3804 doesn't name an
  active function otherwise, when 1028 does not answer in that poll, when the code is one we don't recognise, and when the function that *is* running
  has no paired device. It is not "the whole pump" — the whole pump is the sum of all five.
- **1028 can read idle while the pump is genuinely running something (0.9.14).** Confirmed live: three
  demand-driven heating cycles (degree minutes crossing the compressor-start threshold, real compressor draw,
  the 1577 produced-energy counter advancing) all landed with 1028 stuck at 10 throughout. An undocumented
  second register in the energy-log block, **3804**, correctly named the active function the whole time —
  independently corroborated against myUplink's own "Priority" reading, which agreed with 3804 within about a
  second of the transition, not with 1028. `applyEnergyLogPriorityOverride()` corrects 1028's raw value itself,
  once, in `poll()`, before the tile, the `priority_changed` trigger, the reset rules and the allocator each
  read it — one correction point rather than four independent judgment calls. Only overrides an *idle* 1028
  reading; an active one (20/30/40/60) is never touched — a live "More hot water" boost had 1028 and 3804 agree
  in the same poll, so there's no evidence to act on that direction. Absent on S2125, S320/S325 and S330/S332
  (per third-party register dumps) — a no-op there, same as 1028-only behaviour before this release.
- **An unpaired function quietly folds into Main.** The app logs a warning, at most once every 5 minutes per
  function, so it doesn't go unnoticed, but the energy still lands on Main.
- **If neither power register answers, nobody is charged.** The meters stand still rather than guessing.
- **The power source is 2305, the energy log's own reading**, with 2166 as fallback. 2305 exists on every
  S-series model, so all of them now integrate the same register — before 0.9.13 an S1155 used 2166 and an
  S2125 used 2305, giving them different error characteristics for no good reason. See below for why 2305
  won on measurement.
- **Interval length doesn't matter.** The trapezoid uses the actual elapsed time, so a slow poll
  integrates correctly rather than dropping energy. A gap with no power reading is not counted (see
  "Missing readings and reconnects").

## COP — two different derivations

```mermaid
flowchart TD
    subgraph MAIN["Main — both sides are the pump's own books"]
        A1["Delivered: lifetime counter 3821"]
        A2["Used: lifetime counter 3823"]
    end
    subgraph FN["Heating / Hot water / Pool / Cooling"]
        B1["Delivered: per-function counter 1575 / 1577 / 1579 / 1581<br/>accumulated only across intervals the allocator could measure"]
        B2["Used: this device's own attributed meter<br/>the same intervals, by construction"]
    end
    A1 --> R
    A2 --> R
    B1 --> R
    B2 --> R
    R["Rolling 30-day ratio<br/>snapshot every 6 h, oldest dropped past 30 days<br/>published only once the used delta exceeds 0.1 kWh"]
```

**Main's COP is authoritative.** Both inputs are pump counters that advance together, so it will reconcile
with myUplink over the same window.

**A function COP inherits whatever error the attribution has** — currently under 1%, see below.

### Why the accumulator gate exists

An S2125 owner reported hot water at **COP 14.96** and cooling at **10.17** while Main read a correct ~3.0.
The cause was a baseline asymmetry, not a bad reading: the per-function *delivered* counter runs whenever the
pump runs, but the *used* meter only advances while the allocator can measure. A numerator covering months
was being divided by a denominator covering hours — 40 ÷ 2.64 = 15.15, essentially the reported figure.

Since 0.9.12 the app accumulates delivered heat in `copProducedAccum`. A step now requires
two consecutive observations with both electrical power and a valid production counter.
During a power gap, even a valid counter cannot establish the next baseline. The first
complete poll after a gap, restart or source change establishes that baseline. A negative
step starts a new history at the reset counter. These rules apply to new readings and
leave existing totals intact. The app saves changes of at least 0.01 kWh and flushes
smaller changes on orderly shutdown.

Main needs none of this — its two inputs are already aligned with each other.

### Why COP can be blank

Three separate reasons, all deliberate:

- the 30-day window needs a snapshot to compare against, so it is blank on a fresh pair and after the upgrade
  that discarded the poisoned pre-0.9.12 samples;
- the value is withheld until more than **0.1 kWh** has been used in the window, because a 0.02 kWh sliver
  divides into nonsense;
- a function that never runs (a pool you don't have) never crosses that threshold, and showing nothing is
  more honest than showing zero.

## Measured vs attributed, per figure

| Figure | Where it comes from | Trust |
|---|---|---|
| Current power, per function | attributed from total power + priority | estimate |
| Energy used, per function | integrated + attributed | estimate, measured under 1% off |
| Energy used, Main | the remainder — idle, unknown codes, unpaired functions | estimate |
| Energy delivered, per function | pump counters 1575/1577/1579/1581 | the pump's own figure |
| Total produced / consumed, Main | pump counters 3821/3823 | the pump's own figure |
| Total COP, Main | 3821 ÷ 3823 | both sides the pump's own |
| Per-function COP | pump counter ÷ attributed meter | one side attributed |

## Why 2305 rather than 2166

Measured against the pump's own per-function hourly figures, on two models:

| | 2166 | 2305 |
|---|---|---|
| S1155 hot water ×3 | −3.3%, −2.9%, −3.0% | 0.0%, +0.8%, +0.1% |
| S735 hot water ×2 | −8.5%, −5.0% | −0.1%, +3.1% |
| S1155 heating ×3 | −0.8%, −4.2%, −3.0% | +1.6%, −2.6%, −3.0% |
| S735 idle | 10 W — misses the exhaust-air fan | 50 W — matches the pump's books |

2166 runs consistently low on hot water on both models, and on an exhaust-air unit it does not see the
continuously-running fan at all, understating standby several-fold.

**Those percentages are what a user sees.** halderex measured Modbus 2293 against myUplink parameter 25138 on
the same S735 in the same hour — **0.930 vs 0.93, exact**. The energy log is not merely *like* what myUplink
publishes, it *is* the same accounting. So aligning to the log aligns to the app users check us against.

A corollary worth keeping for support: if a per-function figure disagrees with myUplink, that is an
attribution problem on our side, not two meters disagreeing. There is no longer a "different sources" excuse.

**The live tile does not use 2305.** The two are different jobs, and Homey keeps them separate: the driver
declares `meterPowerImportedCapability`, so totals come from the meter and `measure_power` is display only —
Homey never derives one from the other, so nothing is made inconsistent by sourcing them apart.

2305's lag costs nothing over an hour but everything on a tile: measured on a ramp it read **920 W where 2166
read 1621 W**, so a tile fed from it would show about half the real draw through every compressor start. So
the meter integrates 2305 and the tile reads 2166, with 2305 as the tile's fallback — a pump without 2166
(S2125, S320/S325, S330/S332) gets exactly what it had before.

One residual nothing explains: on one S1155 heating hour both registers read *identically* (0.398) and both
sat 3% below the pump's book. Two sources agreeing with each other and disagreeing with the log is a
different phenomenon from the hot-water deficit.

## How accurate the attribution actually is

Measured on the maintainer's S1155, and independently corroborated on an S735.

| Method | Result |
|---|---|
| Direct, instrumented — a 2.35 kWh boost-forced hot-water cycle against the pump's own hourly books (2026-08-02) | **−0.8%** |
| Shadow monitor over a full day | −5.3% |
| Reconstruction from the hourly energy log | −6.5% |
| S735, 1.24 kWh boost-forced cycle, cross-checked against MyUplink (halderex, 2026-08-01) | matched, COP 2.86 |

An earlier **+37%** figure was an artefact and has been retracted: it compared against register 3823, which
lags the pump's hourly log by about an hour and quantises to 0.1 kWh steps. The result was impossible on its
face — one function claiming more than the whole pump used — and a debt-based corrector built on it was
backed out. Three independent measurements agree the real error is small and *negative*.

At each `:00` the app still reads the pump's own per-function hourly figures and, with debug logging on, logs an attribution check
against what the allocator credited. **It compares only — it never corrects the meter.** That is what
produced the −0.8% figure, and it stays measurement-only until there is a reason to act on it.

## Delivered counters are not always trustworthy (1.4.3)

The per-function COP assumes the pump's delivered counter (1575/1577/1579/1581) is right. On one ground-source S-series (model code 56, firmware 536, 3821/3823 absent) it is not: 1575 rose ~53 kWh in a day whose hot-water electricity the hourly log booked at ~3–4 kWh, while the allocator's used figure matched that log within 0.5%. The COP error is then entirely in the numerator, and Main has no Total COP to compare against.

With debug on, each function device now logs at every `:00` step what the hourly log booked as *produced* next to how far its delivered counter moved, with running totals. Read the totals, not single hours (counter lag and 0.1 kWh steps). Observation only — nothing is corrected yet.

## Known warts

- **`meter_power.total` has a per-device title**: "Idle energy" on Main, where it holds only the remainder,
  and "Energy used" on the function devices (`energyTitle()` in `lib/roles.ts`, set at pairing and at start).
  The Insights log keeps the name it was first created with — an Insights log's display name is
  snapshotted the first time the id is ever added and can never be changed afterwards.
- **The pump knows its current-hour energy and won't tell us.** Menu 3.1 shows a filling bar, but no Modbus
  register publishes it. Checked three ways: every "hour" title across all six model register maps, Nibe's
  published symbol list, and the myUplink Homey device. The hourly log registers hold the *previous completed
  hour* and step at `:00`.

## Related notes

- [`tasks/todo.md`](../tasks/todo.md) — the working plan and the resolved verdict on correction.
- [`tasks/todo-halderex.md`](../tasks/todo-halderex.md) — external S735 verification.
- [`tasks/s735-energylog-verification.md`](../tasks/s735-energylog-verification.md) — the full write-up.


## Experimental F-series build (2026-09-12)

F-series now uses this same allocator and rolling COP machinery with alternative summed inputs
43375 + 43084, then 43141 + 43084. Both members must read; one missing component invalidates
the source group. Function production uses 42437/42439/42441/42443 where available. This is an
experimental estimate excluding auxiliary electricity, with an unresolved F730 compressor
scaling report, not a verified whole-pump meter. Main has no synthesized Total COP.
See [F-series research and build limits](f-series.md). S-series source selection is unchanged.

The F-series owner test build also logs raw/decoded energy snapshots once per minute for a
bounded two-hour debug window. Control writes and room-thermostat rendering share the engine;
neither changes the electrical source definitions above.

### F-series 1.3.5 source-unit correction (2026-09-20)

Both inverter compressor inputs, 43141 and 43375, now decode raw ×10 W (57 becomes 570 W),
matching the corrected Python nibe definitions. Immersion 43084 is unchanged. Source order,
priority allocation and COP calculations are unchanged. This corrects future accumulated
energy; it does not rescale existing history. The two-hour diagnostic sweeps never feed
additional reads into accounting. Production candidates remain diagnostic until validated.
