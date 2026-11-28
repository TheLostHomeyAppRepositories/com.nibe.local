# Heating working model: build spec (2026-11-28)

> **Superseded.** What was built is described in
> [docs/autopilot-control-loops.md](../docs/autopilot-control-loops.md), which is the source of truth.
> The forecast-miss learning this spec describes was replaced by the level learning from the house as
> measured (lib/autopilot/level.ts), and the home target since (2026-11-28 review).

Approved by the owner. Background: docs/autopilot-control-loops.md, tasks/todo.md ("Heating:
working model"). Autopilot is unreleased: no migration or back-compat for its stores, settings or
cards. Owner text rules: CLAUDE.md, docs/voice.md, six languages, Dutch informal, German formal.

## Goal

One owner of the level, one planner, one objective. The house holds its target in every profile;
profiles only trade comfort (indoor steadiness) against price. Remove the parts that fought each
other: trim P and I, the Setup hold, levelPush, owed heat.

## Part A: control (lib/autopilot)

1. **Level `b`** (new `level.ts`, pure; replaces `setpoint.ts`'s trim). K of fed-BT1 bias (positive
   = fed colder = more heat), the bias that holds the target at zero price shift. Fed bias =
   `b + shift` (live.ts `cycle`, where `trim` is today).
   - Learns from the planner's own forecast miss: each slot, compare measured indoor with what the
     plan made `MISS_LAG` slots ago (start with 24 = 6 h) predicted for this slot. Keep the last
     24 h of (predicted, measured) pairs; skip slots in a hot water run (busy) and the slot after,
     and slots without a prediction. Mean miss `m` (K indoor, positive = colder than predicted).
   - Before the house model is ready there is no plan: the prediction is the target (miss =
     target − measured), same code path.
   - Update: `b += clamp(m, ±MAX_MISS) · (H / leverK) · hours · SPEED / τ`, where `leverK` is the
     steady indoor kW per K of bias (the model's `lever`, or heatPerSupplyK · local curve gain),
     τ the envelope time constant (default 72 h), SPEED as today's TRIM_SPEED (4). Clamp b to ±15.
     No P term. Pause while the house is outside the clamp windows the actuator imposes
     (`pass_through`, `stop_heating`, `add_heat` limiting the bias): anti-windup.
   - Target changes do NOT move or freeze b (the planner does the jump). Skip learning for 24 h
     after a change larger than 0.2 K only if the miss data are clearly the jump (they are not if
     the prediction followed the new target: predictions already include it, so normally no skip).
   - Stored whole (b, the 24 h pairs, at) so a restart resumes (memory: restarts-resume-plans).
     Start value: if a stored trim exists, its learned part + the last day's mean held push
     (one-time carry-over for the maintainer's house is fine but not required); otherwise the
     house model's comfort bias estimate (trim.ts `comfortBias` with the learned curve) at
     today's outdoor mean, else 0.
2. **Planner predicts the house as it is.** In shift-only mode the zero-shift heat is the heat
   that holds `target − r`, where `r` = the current mean miss `m` clamped to ±1 K (what b has not
   learned yet). So catch-up is sized to the real gap.
3. **One objective** in planner.ts: cost + `w` × heat-weighted squared deviation, symmetric:
   `penalty = w · meanPrice / cop · H · Σ_k (ti_k − target_k)² · SLOT_H` (kWh·K × 1/K), plus the
   end-of-horizon stored-heat difference counted symmetrically. Replaces `owedHeat` and
   `comfortWeight` (delete them). Profile `w` (per K): comfortable 6, save_some 1.5, save_most
   0.4 — starting values to tune on the house; put them in `PROFILE_LIMITS` as `weight`. Keep
   the existing bias limits and the band as a hard bound.
4. **Target changes reached within 24 h**: from 24 h after a target change (thermostat or Away
   start/end) deviation costs the firm weight (the existing FIRM_WEIGHT mechanism for a promised
   Away return). Away return keeps warming ahead as today.
5. **Delete**: trim (setpoint.ts PI, `steer`'s trim, `TrimState`, `shiftTrim` → `shiftLevel`),
   Setup hold (`holdShift`, `flatPrices`, `holding0`, reason `getting_started`), `levelPush`,
   `heldShifts`, `noteHeld`, `owedHeat`/`comfortWeight`. Curve check (curve-advice.ts) samples `b`
   and its handover moves `b` by `trimShiftFor`. Settling (settling.ts): a target change no longer
   restarts Setup ("Started over" goes); days whose target moved are still skipped.
6. **Logs**: hourly heating line adds `level b, miss m (n pairs)`, and `w`; keep the existing
   detail lines (plan expects 3/6/12 h, hot water next 12 h, supply, degree minutes). Daily line:
   yesterday's mean error, indoor spread (max − min), heating cost.

## Part B: curve recommendation and owner text

7. **Curve recommendation** (curve-advice.ts + device.ts + Heating setup): from the house model
   (or a rough fit on Insights-backfilled history while not ready): offset that makes the level
   ≈ 0 at the current target: `steps = round(b_est · curveGain / stepK)`, stepK measured or
   DEFAULT_STEP_K, at most ±MAX_STEPS. Shown in Heating setup's curve step (mock:
   scratchpad curvesetup), applied when Autopilot starts with choice "auto" (b moved by
   `trimShiftFor`), told with "self". Needs ≥ 7 days of history; otherwise today's text.
   Curve check may move the offset during Setup when `b` is beyond ±10 (its range would saturate).
8. **Setup card** (getting_started widget, device.ts `settleWidget`, locales both layers, six
   languages): mocks in scratchpad mock2 and curvesetup. Offsets with sign (+6). No "Started
   over"; a target change keeps the step with the new target ("You lowered the thermostat…").
   No fixed durations ("This usually takes one to two weeks" removed): status uses the card's own
   estimate ("21.9 °C yesterday, done about Sun") when there is one. Done: big "Autopilot is
   running", status "Holding 22.5 °C". Learning after a curve set: status "Raised your heat
   curve +3 → +6", why "Autopilot set the curve from your last two weeks and is now measuring how
   your home warms and cools. Day 1 of about 3." Learning while it only recommends (choice
   self): why names the value. Help page (help/autopilot-heating.html) wording follows.

## Verification

`npm test`, `npm run typecheck`, `npx homey app validate --level publish`. Unit tests for:
level learns from a persistent miss and not from a planned pre-heat; restart resumes level and
pairs; planner with `r` sizes catch-up; symmetric penalty (warm overshoot costs); target change
reached by 24 h with save_most; no Started over; curve recommendation steps. No commits, no
installs, no pump writes.
