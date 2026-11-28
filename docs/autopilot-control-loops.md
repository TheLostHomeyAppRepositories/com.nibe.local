# Autopilot heating: the control loops

As built from 2026-11-28 (tasks/heating-model-spec.md Part A, then the home target from the review the same day, then the running bias response that replaced the holds). Every loop below acts on the same
thing, the indoor temperature, through the same lever: the outdoor temperature fed to the pump (BT1).

```
fed BT1 = real outdoor − (level + shift)          live.ts cycle()
            │              │       └─ L2 planner (L5 hot water through it)
            │              └─ L1 level: b (home target) + (target − home) · H/lever
            └─ L0 pump: heat curve (offset set by L4 Curve check) → supply → house
```

## The home target

The level is about the **home target**: the thermostat in force for the most of the last two days
outside Away, the owner's normal (`level.ts` `retarget`, `homeOf`). A scheduled setback (a change
that comes back within about a day) and Away leave the home target and b alone: the level fed is b
moved by the bias the target in force needs, `(target − home) · H / lever` (`fedLevel`), and the
planner holds the target in force from there. A change that holds about a day becomes the new home
target and moves b once by `Δhome · H / lever`. Until two days of setpoints have been seen, the
home target is the one in force. The level's gap, the Curve check's samples and verdicts, the start
recommendation and Setup's "you lowered/raised the thermostat" all read the home target.

## The loops

| | Loop | Reads | Writes | Pace | State kept |
|---|---|---|---|---|---|
| L0 | **Pump's own curve** | BT1, filtered by the pump | supply temperature | minutes (curve lag ~49 min) | the pump's |
| L1 | **Level** (`level.ts`) | a ring of the last 96 slots: indoor, target in force, the level fed (a setback's part included) and the shift, usable or not (not Simulated/Off/idle, no threshold clamp, no hot water in the slot or the one before, a reading within 5 K of the target), and the bias response x | b, the bias for the home target, K under the shift | b closes e* in about τ/4 with the model, τ before it: e* = home − mean(ti − x) − γ·b over every usable slot the response has stepped through, whatever its target (the level fed carries the setback, so ti − x is the same house at no bias), b += clamp(e*, ±2) × H/lever × h × 4/τ, from 48 such slots. x is a running state (the model's curve, air and mass under the bias fed), stepped once a slot with the bias the pump actually had: the slot's feed, 0 in a slot the feed idled in or test-ran (the pump on its own sensor), the bias last fed in a slot the app missed. So the mass Away, an outage or a gap took is in x, not in e*: nothing holds. Before the model, the steady form (x = γ·fed bias) on the home target's slots. A new home target moves b at once by Δhome × H/lever; a setback and Away do not move it (only the level fed follows them, clamped). A curve offset change, by Curve check, the start curve or the owner, moves b, the ring and x together (`handOver`). b holds only on an implausible sensor and while Away is on | b, the ring, x and the bias last fed, the slot b last stepped at, the setpoints of the last two days, the home target, the last new value's slot, the model b last stepped on: stored, a restart resumes exactly |
| L2 | **Planner** (`planner.ts`, `live.ts replan`) | house model from the current indoor, prices, forecast, busy slots; zero shift at the level fed holds target in force − r (r = e* within ±2 K) for the whole horizon | the shift on top of the level, every 15 min | within a day: r's catch-up acts at once, where b takes about τ/4; one objective: cost + w·squared deviation + degree-hours off bought back or credited + stored heat short at the end; w is Comfortable's for 24 h after the thermostat moves to a value it has not had in the last two days (a change that may be a new normal; a recurring setback opens it only its first night, Away never), else the profile's; firm only at Away's promised return, the warm-up started within the model's lead; without the model's inputs for a slot the plan in force feeds on for up to 2 h, then the level alone (an indoor sensor offline or a forecast missing is told as such); a write that does not reach the heat pump (no connection, no answer) is a wait retried every 30 s, shown and warned after 5 min, the bias in force 0 meanwhile, its facts read again and the ramp from 0 when it is back; a Modbus exception or a value input 1 does not follow is a failed feed, three in a row end it; a restart while the stored plan still feeds keeps it stored | the plan and the bias last fed, stored for restarts |
| L4 | **Curve check** (`curve-advice.ts`) | hourly: b (the home target's) and the day's outdoor mean; the day's last sample stands; no sample on a day with Away | heat curve offset; moves b and the ring by the same supply (`trimShiftFor`) | 3 steady days, 7 days after any change, 30 days after its own | samples, last change |
| L5 | **Hot water** (`orchestrator.ts`) | tank, prices, use | runs; marks the heating plan's busy slots (no heat then) | per run | the round, stored |
| — | **Setup scoring** (`settling.ts`), an observer | each day's indoor mean against its time-weighted thermostat (a schedule's day counts); a day with Away in it or the day the home target changed is skipped | Autopilot Setup's card and timeline, nothing the loops read | daily | the scored days, the home target last seen |

The level has one owner, L1. L2 moves heat in time and sizes its catch-up to the gap L1 measures
(r): r acts within the day, b over about τ/4, so a gap is closed first by the shift and then taken
over by b. L4 writes L1's result into the curve (and moves L1's ring with it). Autopilot's first
start sets b to the house model's estimate at the offset in force and, with "auto", writes the start
recommendation and hands b over to it the same way (never on a later start, never during Away); an
offset the owner changes on the pump hands b over too. Before the model, L2 is a proportional shift,
6 K per K the day's indoor is under the home target, recorded in L1's ring, with b integrating
beneath it at a quarter of its pace: the two together are damped (slab and radiator within 0.3 K
from day 4, never 0.2 K above, in the closed-loop test). Setup scoring only watches. The Setup hold
(L3), the trim's P and I, `levelPush`, `owedHeat`, `comfortWeight` and the forecast-miss pairs are
gone (the heat owed below the setpoint is now one term of the planner's objective, `comfortPenalty`).

The status names what the plan's shift is for: its catch-up part, (H/lever)·r, the bias that would
close r for good, against the rest, the price part. The larger names it: **Warming up** or
**Coasting** (towards the thermostat), or **Pre-heating** / **Easing off** (for a price) as before;
under 0.25 K, Holding. Warming for Away's return is all pre-heat. Hot water keeps its charges out of
heating's price pre-heats only (`priceShift`), never out of a catch-up.

Why no holds: the gap used to run the ring's biases through the model from a steady start, which
after Away or an outage read the cold mass as a level error (b to its clamp after a deep Away,
1.8 K off after a 2-day outage), so b held for τ after a gap and until the house was back after
Away, under caps of their own. The running response carries the mass through those days, so the
gap reads the level and the holds, their caps and their state are gone.

Why: before, four places owned the level at once (the offset, the trim's learned part, the
planner's catch-up and the Setup hold's push), so warmth moved between them and each move looked
like a change in the house (27–28 Nov on the S1155). Spec: tasks/heating-model-spec.md.
