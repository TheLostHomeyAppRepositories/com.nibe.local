# dev/ — maintainer tools (not shipped)

This directory is excluded from the built Homey app (see `.homeyignore`). Some tools here
maintain the register and alarm tables; the rest are **probes** — read-only scripts that answer one question
each against a live pump, written when reasoning from the register table had already produced a
wrong answer.

## Workspace checks

Claude and Codex use the same commands from the worktree they are editing. Both need only Git and Node.
Run `git fetch` separately to refresh the cached `origin/main`. These commands never fetch, contact Homey,
probe a pump, run a job or write a report. Keep their output private.

- `npm run context` shows the checkout, local main, cached origin/main, branch owners, recorded trial and
  foundation revisions, plus all doctor findings. Versions come from the commits. Changed file counts
  include individual untracked files. A clean checkout says nothing about the installed build.
- `npm run doctor` exits 1 on broken instructions, unsafe status or packaging rules, or inconsistent
  working file versions in package.json, Compose and app.json. Warnings cover local drift, missing notes,
  stale assignments and explicit supersession notices. Warnings alone exit 0. Context stays readable
  on errors and exits 0. Both exit 2 on invalid usage or an unavailable checkout.
- For JSON use `npm run --silent context -- --json` or `npm run --silent doctor -- --json`.
  In an older worktree, run `node /path/to/updated/checkout/dev/workspace.mjs context` or
  `doctor` from the older tree. The working directory determines which tree gets inspected.

The private source is `STATUS.md` beside Git's common directory. Keep branch names in backticks in
the first column, followed by an optional short commit in parentheses, then Claude or Codex in the
owner column. The briefing recognizes the existing "Running on … Homey … do not disturb" heading,
"trial, build `<sha>`", "Homey trial <sha>", "foundation snapshot <sha>" and "Local S/F endurance"
rows. It points to lines containing "supersedes" for human review. Keep these notes current.
An unknown revision or missing heading gives no clearance to disturb a trial. Read the notes and
check memory separately for decisions, dates and approvals. Neither command can check live state.

## Release checks without a live pump

[Endurance and replay](qualification/README.md) exercise the production poll loop against
loopback simulators or files. Use these while another build owns the real pump.

### Exercise restarts and interrupted writes

Run these tests on Node 22 from the repository root. They simulate Homey and the
pump in memory. The regular suite includes the short version. Exposing the
garbage collector runs 240 lifecycle checks in six batches of 40
instead of the usual single batch. Each batch checks that devices, connections
and capability listeners from earlier batches have been released.

```sh
node --expose-gc --import tsx --test test/device-failures.test.ts test/pump-runtime.test.ts
```

The heap figures describe the local Node process. Measure memory on Homey
separately. The sensor tests use Homey's reported availability. A sensor that
keeps reporting an old value as available cannot be distinguished from a stable
temperature using its last change time alone.

### Check the release package

CI runs a small set of ESLint correctness rules separately from the full Athom
style checks. Homey validation regenerates the manifest. In a clean checkout the
result should match the version in Git. Review any change to `app.json` before
committing it alongside the Compose sources.

Run from the repository root with dependencies installed. Use Node 22 for
validation. CI uses Node 18 for the last command to exercise the compiled app.

```sh
node_modules/.bin/eslint --no-eslintrc --config dev/ci/correctness.json --ext .js,.ts app.ts lib drivers assets/pair
npx --yes homey@4.4.1 app validate --level publish
git diff --exit-code HEAD -- app.json
cmp app.json .homeybuild/app.json
bundle="$(mktemp -d)/nibe-release"
cp -R .homeybuild "$bundle"
npm ci --prefix "$bundle" --omit=dev --ignore-scripts --no-audit --no-fund
node dev/ci/smoke.cjs "$bundle"
```

The smoke test checks the compiled entry points, app and driver startup, Flow
registration and shutdown against a simulated empty Homey. It blocks socket
connections and uses the packaged production dependencies. Device pairing,
live Flows and physical operation still need field tests.

## The probes

Each script's header states the question it answers and what was believed before it was written,
so start there rather than here. All of them take a host (default `10.136.1.93`) and open their
own Modbus connection — **the pump accepts a single client, so a running `homey app run` loses
its connection while a probe runs** and reconnects by itself afterwards.

| script | the question |
|---|---|
| `probe-room.mjs` | which registers carry indoor temperature and its setpoint — and which *write shape* the pump accepts |
| `probe-immersion.mjs` | why the immersion heater never fires during hot water charging |
| `probe-power.mjs` | what input 2727 "Current power" actually reports |
| `probe-power-split.mjs` | should per-function energy integrate 2166 or 2305 |
| `probe-energylog.mjs` | what the energy-log block (2283-2305) means, and can it replace the allocator |
| `analyse-energylog.mjs` | hour by hour, does the pump's own per-function split add up to its own total (reads a `homey app run` log, not the pump; works only on logs from 1.3.6 or earlier, since 1.3.7 removed the hourly energy-log lines it parses) |
| `hw-estimate-bench.mjs` | which hot water (V40) model matches a house water meter and run energy (reads a 1-minute tank trace, not the pump); see `tasks/hotwater-estimate-bench.md` |

**Why these are probes and not registers.** A probe reads things the app has no reason to poll —
configuration, permits, ladders, alternate addresses. Adding a register to answer a one-off
question puts a permanent capability on every user's device to settle a question that was asked
once. Three of the probes above refuted a hypothesis that had already been argued from the CSVs and
sounded right; that is what they are for.

## check-nibe.mjs

Part of every release: what has NIBE changed since we last looked? It reads the published S-series register
lists and NIBE's own release notes, and prints:

1. Registers that are new, gone, renamed or rescaled. A `*` marks one the app uses.
2. The same name at two addresses on one model, where the app uses only one of them. The other may be the one
   that moves, which is how an S2125 could show a pump speed of 0% (GitHub issue 10).
3. The release notes of every software version since the last one gone through.

```sh
npm run check:nibe               # exits 1 when there is something to go through
npm run check:nibe -- --accept   # records the current versions as gone through
```

`dev/nibe-reviewed.json` holds what has been gone through: checksums of the lists, the latest software version
and a note per pair from point 2. A note that starts with `Open:` is shown every time until it is settled. The
lists themselves are not stored here. Reading the release notes needs `pdftotext` (`brew install poppler`).

It cannot see a menu text that changed without a line in the release notes. For those we have the
`Failed Capability Change` event and what owners write.

## audit-registers.mjs

Cross-checks the app's register table against Nibe's per-model Modbus register CSVs. It does
four things — the first two look CSV → app, the last two look app → CSV:

1. **Semantic-collision check** — flags any address the app uses whose *meaning* differs
   across S-models. The single superset register table is only safe while this stays empty
   (as of 2026-07-21 it is: models differ by which addresses exist, not what they mean).
2. **Unmapped-register list** — registers present in the CSVs but not yet mapped in
   `registers.ts`, so you can see what's available to add when a user asks. This is how new
   registers get added: pick one off the list, add a curated row to `registers.ts` + the
   compose entry (the usual 3-place flow). There is deliberately **no** codegen/pipeline.
3. **Per-model coverage** — which mapped registers are *absent* from each model, plus a
   separate list of the **engine-critical** ones (power sources, priority, the total and
   per-function energy counters, each role's primary on/off). A register missing on some
   models is normal for a superset table; a missing *engine-critical* register is a silent
   feature outage and needs either a fallback or detection that marks the feature unsupported.

   > This check exists because it was missing. The app shipped with register 2166
   > "Instantaneous used power" as its only power source — and 2166 does not exist on
   > S320/S325, S330/S332 or S2125. On those models the energy allocator had nothing to
   > integrate, so per-function energy and every COP stayed permanently empty. Only the
   > CSV → app direction was checked, so nothing flagged it.

4. **Declared size vs CSV width** — Modbus reads whole 16-bit words, so `u8`/`s8`/`u16`/`s16`
   all live in the app's default 16-bit register and only 32-bit values span two words and
   need `size: 32`. Nibe orders 32-bit values low word first, so reading one word of a 32-bit
   register silently returns the correct value *until it exceeds 65535* — which is exactly why
   these go unnoticed. Treat a mismatch on a counter (hours, kWh) as a real bug; on a bounded
   reading (watts, amps, degree minutes) it is latent, and worth a comment either way.

### Usage

```sh
npm run build                 # the script reads the compiled register table
node dev/audit-registers.mjs  # optionally: node dev/audit-registers.mjs --all
```

### CSVs (git-ignored, not committed)

Drop the yozik04/nibe model CSVs into `dev/csv/` (tab-separated, as published):

    dev/csv/s1155_s1255.csv
    dev/csv/s2125.csv
    dev/csv/s320_s325.csv
    dev/csv/s330_s332.csv
    dev/csv/s735.csv
    dev/csv/s1156_s1256.csv

Source: https://github.com/yozik04/nibe/tree/master/nibe/data (GPL-3.0 — kept out of this
repo on purpose; fetch locally). Column order: Title, Register type, Register(id), Division
factor, Unit, Size, Min, Max, Default.

**The Size column has two encodings.** The older exports (`s1155_s1255`, `s1156_s1256`,
`s735`) spell the type out — `u8`/`s8`/`u16`/`s16`/`u32`/`s32`. The newer ones (`s320_s325`,
`s330_s332`, `s2125`) use a numeric code, which the audit script maps as:

| code | 1 | 2 | 3 | 4 | 5 | 6 |
|------|---|---|---|---|---|---|
| type | `s8` | `s16` | `s32` | `u8` | `u16` | `u32` |

Derived by comparing registers that appear in both styles: 1028 Priority is `u8` there / `4`
here, register 1 (outdoor temp) is `s16` / `2`, and 1575 (hot water energy) is `u32` / `6`.
A few rows in the newer files carry the spelled-out form anyway (3821/3823), so the parser
accepts both. Anything else — including the blank `-` — is treated as unknown and skipped.

## fetch-alarms.mjs

Regenerates `lib/alarm-codes.json` from NIBE's own alarm-code database — the only public
source that maps a Nibe alarm *number* to text. Nibe's Modbus documentation and the
open-source register libraries all list the alarm register with no enum.

```sh
node dev/fetch-alarms.mjs
```

**The two series use different numbering.** 284 codes exist in both lists and all but one of them mean
different things (438 = "lost connection to wireless device" on S, "temporarily overheated
inverter" on F; 163 = "incorrect phase sequence" on S, "high condenser in temperature" on F).
Each profile therefore names its own series (`alarm: {series: 's'}`) and the lookup is
series-scoped. Applying the wrong table is worse than having none.

Output per code: `sv` (NIBE's own wording, authoritative), `en` (translated), and `advice`
(NIBE's cause/suggested-action text, Swedish only — it runs to paragraphs, so we surface it
verbatim and link to the source rather than machine-render it).

English is produced by phrase substitution over the `DICTIONARY` in the script, with
hand-written entries in `dev/alarm-en.json` for the Swedish compound nouns it can't reach.
The script prints anything that still looks Swedish; **the S-series list is clean, the
F-series still has about 110 titles to translate**, although the F driver shipped in 1.3.2.

### F-series register audit

See [F-series support](../docs/f-series.md) for the seven export filenames and gateway conventions.
Run `node --import tsx dev/audit-f-registers.mjs` to check the curated F table against those local exports.

## F-series simulator

`node dev/f-series-simulator.mjs --host 0.0.0.0 --port 1502 --mode modbus40`
serves a synthetic F730-like pump for Homey pairing. See [setup, scenarios and limits](../docs/f-series.md#first-build-and-simulator).
