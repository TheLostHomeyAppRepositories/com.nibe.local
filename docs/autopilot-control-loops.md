# Autopilot heating: the control loops

As built from 2026-11-28 (tasks/heating-model-spec.md Part A). Every loop below acts on the same
thing, the indoor temperature, through the same lever: the outdoor temperature fed to the pump (BT1).

```
fed BT1 = real outdoor − (level + shift)          live.ts cycle()
            │              │       └─ L2 planner (L5 hot water through it)
            │              └─ L1 level b
            └─ L0 pump: heat curve (offset set by L4 Curve check) → supply → house
```

## The loops

| | Loop | Reads | Writes | Pace | State kept |
|---|---|---|---|---|---|
| L0 | **Pump's own curve** | BT1, filtered by the pump | supply temperature | minutes (curve lag ~49 min) | the pump's |
| L1 | **Level** (`level.ts`) | a ring of the last 96 slots: indoor, target, b and shift fed, usable or not (not Simulated/Off/idle, no threshold clamp, no hot water in the slot or the one before, a reading within 5 K of the target) | b, K under the shift | about τ/4: e* = target − mean(ti − x) − γ·b over usable slots at the target in force (x: the ring's fed biases through the house model, worked out whole each slot from a steady start at the ring's oldest slot: no running state), b += clamp(e*, ±2) × H/lever × h × 4/τ, from 48 such slots; a target change moves b by Δtarget × H/lever at once (Away keeps the home's b aside and puts it back exactly at its end; only the level fed is clamped); holds on an implausible sensor, while Away is on, after Away's end until the day's mean is within 1 K of the target (at most 7 days: a heavy house takes longer than 3 to warm back up), and for τ (at most 3 days, and never more than 3 days in any 7) after 12 h with no slot fed or no reading, when the planner's r is 0 too (a thermostat change never holds it: b moves with it; a shorter gap's slots just do not count); warm-up slots for Away's return do not count | b, the ring, the slot b last stepped at, the last target and when it changed, the model b last stepped on: stored, a restart resumes |
| L2 | **Planner** (`planner.ts`, `live.ts replan`) | house model from the current indoor, prices, forecast, busy slots; zero shift holds target − r (r = e* within ±2 K) for the whole horizon | the shift on top of the level, every 15 min | hours, the 24 h horizon; one objective: cost + w·squared deviation + degree-hours off bought back or credited + stored heat short at the end; w is Comfortable's for 24 h after an owner target change (thermostat, Away on or off), then the profile's; firm only at Away's promised return, the warm-up started within the model's lead; without the model's inputs for a slot the plan in force feeds on for up to 2 h, then the level alone (an indoor sensor offline is warned about); a write that does not reach the heat pump (no connection, no answer) is a wait retried every 30 s, shown and warned after 5 min, the bias in force 0 meanwhile (the pump is on its own sensor), its facts read again and the ramp from 0 when it is back; a Modbus exception or a value input 1 does not follow is a failed feed, three in a row end it; a restart while the stored plan still feeds keeps it stored | the plan and the bias last fed, stored for restarts |
| L4 | **Curve check** (`curve-advice.ts`) | daily: b | heat curve offset; moves b by the same supply (`trimShiftFor`) | 3 steady days, 7 days after any change, 30 days after its own | samples, last change |
| L5 | **Hot water** (`orchestrator.ts`) | tank, prices, use | runs; marks the heating plan's busy slots (no heat then) | per run | the round, stored |

The level has one owner, L1. L2 moves heat in time and sizes its catch-up to the gap L1 measures
(r); L4 writes L1's result into the curve (and moves L1's ring with it). Before the model, L2 is a
proportional shift, 2 K per K the day's indoor is under the target, recorded in L1's ring. The Setup hold (L3), the trim's P and I,
`levelPush`, `owedHeat`, `comfortWeight` and the forecast-miss pairs are gone (the heat owed below
the setpoint is now one term of the planner's objective, `comfortPenalty`).

Why: before, four places owned the level at once (the offset, the trim's learned part, the
planner's catch-up and the Setup hold's push), so warmth moved between them and each move looked
like a change in the house (27–28 Nov on the S1155). Spec: tasks/heating-model-spec.md.
