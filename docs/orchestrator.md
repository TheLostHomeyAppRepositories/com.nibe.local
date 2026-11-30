# The orchestrator: one compressor, every function

Status: the shadow is built (2026-11-30, `lib/autopilot/orchestrator-shadow.ts`), not yet on the
heat pump; switch-over is open. Builds on [autopilot-plan.md §2.1](autopilot-plan.md) (the contract:
the orchestrator never writes, it hands each controller per-slot adjustments) and its M5 line (a
per-slot price on compressor time, iterated until the plans agree).

## Why now

- **One compressor, more consumers.** Heating and hot water today; pool and cooling next. Each
  planner today optimises its own part and learns about the others through two special cases:
  hot water's charges become heating's "busy" slots, and heating's pre-heats become a price adder
  for hot water. A third consumer would need its own pair of special cases with each of the others.
- **What turn-taking costs today is small.** The joint replay (`dev/joint-replay.mts`, 27–29 Nov,
  real prices, weather, metered water) puts a holistic hot water timing at 0.2–1.5 % a day, most of
  it bought by letting the tank run lower. So the case for building this is the next consumers and
  the fewer, cleaner rules, not today's kronor.
- **Feasibility leaks.** On 29 Nov hot water kept planning a start the daily limit refused, and
  heating pre-heated for it all evening. Each planner held part of the truth; nobody held all of it.

## The design

### v1

One joint optimisation over every function's state (house, tank, pool) and the compressor, solved
every slot.

**Critique.** A joint dynamic programme over house × tank × pool on a Homey is too heavy and too
hard to explain ("why did it heat the pool at 03:00?" has no one-line answer). It also throws away
two planners that work and have months of tuning, and it couples every function's model errors:
a bad tank estimate would bend heating's plan. Rejected.

### v2

Keep each function's planner. The orchestrator runs a price on compressor time: every slot gets a
**shadow price**, the extra cost of the compressor being busy in it. Each planner plans against the
electricity price plus that shadow price, and reports which slots it would use. Where two want the
same slot, the orchestrator raises that slot's shadow price and they replan; three or four rounds
settle it. This is the M5 line of §2.1, and it is how the `preheatAdders` already work, done
properly.

**Critique.**
- *Does it converge?* Price iteration can oscillate when two consumers keep swapping a slot. Needs a
  damped step and a round cap, and a deterministic tie-break (the pump's own priority: hot water,
  then heating, then pool) so the last round is always valid.
- *What is a heating "use" of a slot?* Heating runs continuously; it doesn't claim slots, it
  delivers more or less. Its demand on a slot is the heat it would deliver there. So a slot isn't
  "taken" by heating; hot water taking it costs heating that slot's heat, bought back later. The
  shadow price for hot water is that buy-back cost, which heating's planner can price exactly
  (replan with the slot busy; the fair-cost difference).
- *Feasibility is still each planner's own.* v2 doesn't fix the 29 Nov leak by itself.
- *Can the owner follow it?* A shadow price is not something to show. Each decision needs a reason
  in the planner's own words ("after the shower peak, while heating coasts").

### v3 (proposed)

v2 with three changes.

1. **Requests, not plans.** Each function hands the orchestrator a **request** every slot:
   - *what it must have*: hard constraints (hot water: the minimum by its deadlines; heating: the
     comfort band; later pool: a temperature by a date);
   - *what a slot is worth to it*: per slot, the cost of losing that slot (heating: the fair-cost
     difference of a replan with it busy, computed on the slots its plan actually uses; hot water:
     the cost of the next-best start);
   - *its rules*: start budget left today, minimum run time, starts it can't make (the lever's
     rules, through the same pure function the lever uses, so they can't drift apart).
2. **Allocation, then plans.** The orchestrator allocates the compressor slot by slot (the lowest
   total of what each function's request says the slot is worth), honouring every hard constraint
   and rule, then each planner plans within its allocation. Only charges the lever would really
   start are allocated, which closes the 29 Nov leak by construction.
3. **One shared state, owned by the orchestrator:** the compressor now (1028), the charge running
   and its target, each function's budget and blocks, and each function's last request. Rebuilt on
   start from the stores and the pump, so a restart changes nothing (the restarts rule).

Heating and hot water keep their levers, writes, persist-before-write and status lines. The
orchestrator still writes nothing.

**Critique of v3.**
- *Cost of computing "what a slot is worth" for heating:* one heating replan per candidate slot is
  too much on the Homey. Use the heating plan's own impulse response (planner.ts already uses one
  for its greedy search): the marginal value of heat in each slot falls out of it at no extra
  replan. Only the slots another function asks for need a value.
- *Allocation can still be greedy-myopic.* Allocating slot by slot can starve a later deadline. The
  allocation runs over the whole horizon (24–36 h), deadlines first, then by value, so a deadline is
  met before cheap slots are given away.
- *Two functions, little gain.* True for heating and hot water on this house (the replay). The
  interface earns its keep when pool arrives; until then it replaces two special cases with one
  mechanism, which is the reason to build it at all now.
- *Explainability.* Each allocation decision keeps its winning reason ("hot water at 13:15: heating
  had slack until 17:00"), logged, and the Main status line (already in §2.1) says it.
- *Risk to the running tests.* Any change in what heating plans changes the heating test. Hence the
  shadow, below, and no switch-over before the heating test's Comfort week ends.

I see nothing left that blocks v3.

## The shadow: v3 side by side with today

**What it is.** An `OrchestratorShadow` per pump, beside today's `PumpRound`. Every slot it takes
the same inputs the live controllers just used (each function's state, prices, forecast, budgets),
builds the requests, allocates, and logs what it would have done. It writes nothing to the pump,
publishes nothing to the controllers, and never changes a stored value they read.

**Isolation.**
- Called after both controllers have planned and acted in the slot, from the plan round, inside
  its own try/catch: a throw is logged and the shadow skips that slot.
- A time budget per slot (e.g. 300 ms); over it, the slot is skipped and counted.
- Its own log file (`/userdata/orchestrator-shadow-<pump>.jsonl`) and its own store keys; it reads
  the controllers' state only through read-only snapshots.
- An app setting turns it off without a release.

**What it logs, per slot.** The allocation it chose (which function gets the compressor each slot
of the horizon), what today's round did, where they differ and why, the totals it expects (cost,
starts, comfort, tank minimum), and any rule it had to enforce (a start the budget wouldn't allow).

**How it is judged.** Daily, offline, by the joint replay: the actual day (today's logic, measured)
against the shadow's allocation run through the same closed loop on the same prices, weather and
metered water. Per day: total kr, starts, indoor minimum and spread, hot water short. Alongside it,
the replay's own error against the measured day, so its accuracy is visible next to every result.
A "Shadow orchestrator" section in the hot water test log, or its own page.

**When it switches over.** After the heating test's Comfort week, and only when the shadow is ahead
over at least 10 days on cost at equal comfort and hot water delivered, with no more starts. Then it
replaces `PumpRound`'s busy slots and `preheatAdders` in one release, and those two special cases
are removed.

## As built (2026-11-30)

**One pass, no iteration.** With two functions v3 reduces to:
- heating's request: per slot, the heat its free plan (no hot water) delivers there, bought back at
  its buy-back rate and the horizon's mean price, less what that heat costs in the slot
  (`heatingValues`). Negative in a slot dearer than the buy-back;
- hot water's request is its own planner's: the reserve, the draws' deadlines, the start budget
  (`noStartBefore`) and the rescue;
- the allocation is hot water's planner with heating's value as the adder on each slot (in place of
  `preheatAdders`), its end-of-horizon heat valued at the mean adder too (`endAdder`);
- both allocations, today's and v3's, are scored alike: heating replanned around each one's charges
  (`planLive`'s fair cost) plus hot water's electricity, `START_KR` per start, and the heat left at
  the end credited at the same rate. The cheaper is kept (`pick`).

**On the Homey.** Heating hands over its exact `planLive` call (`FeedHooks.plannedWith`), hot water
its step input, published charges and own plan (`HotwaterHooks.replanned`). A minute after heating's
first plan in a slot the round runs once and appends a line to
`/userdata/orchestrator-shadow-<host>.jsonl` (two weeks kept); a differing next charge is logged with
the reason. Both hooks run under a guard: a failure is a log line, never a lost live plan (tested).
App setting `autopilotOrchestratorShadow` = `false` turns it off. About 16 ms a round on a laptop.

**First result, joint replay 27–29 Nov (58 h, real prices, weather and metered water):**

| Profile | Today (sequential) | v3 | Holistic (try ±3 h) |
|---|---|---|---|
| Comfortable | 191.2 kr/day, 6 starts, min 21.83 °C | 192.2, 7 starts, min 21.79 | 190.3, 4 starts, tank short 2.7 kWh |
| Save some | 183.4, 6 starts | 183.1, 5 starts | 181.4, tank short 4.4 kWh |
| Save most | 171.8, 6 starts | 170.4, 5 starts | 170.1, tank short 4.4 kWh |

v3 is within ±0.5 % of today on this house, as the design expected; its gain has to come from the
next consumers. **Known flaw, next loop:** each round's score predicts about 2 kr in favour of the
allocation it keeps, which the closed loop does not realize. Valuing the end heat at the joint cost
(`endAdder`) did not remove it; the likely cause is the one-horizon fair cost, whose comfort penalty
prices heating's lost hour well above what replanning later actually costs. Until that is found,
the logged totals rank the two allocations and are not savings.

## Pool and cooling

- **Pool** is a request like any other: a temperature by a time, a large thermal store with slack,
  low value per slot except near its deadline. It will win cheap night slots from heating's
  pre-heat only when its value says so. The pump's own pool logic (it heats the pool when heating is
  satisfied) is what turn-taking would give; the allocation should beat it on summer days.
- **Cooling** competes with hot water, not heating (they are seasonal). Its request is a comfort band
  like heating's, with the sign reversed.
- Each new function is run through the joint replay before it goes live; its gain is measured, not
  assumed.

## Order of work

1. ~~The request interface and the allocation, pure, with tests (heating and hot water only).~~ Built.
2. ~~The shadow in the app, isolated as above~~ Built; relaunch only with the maintainer's OK.
3. ~~The daily scoring in the replay~~ (`dev/joint-replay.mts`, mode `v3`); the log page is open.
   Then the score's bias above.
4. Switch-over after the heating test, on the evidence; remove the two special cases.
5. Pool, as the first new function on the interface.
