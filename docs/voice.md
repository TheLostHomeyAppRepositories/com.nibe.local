# Voice

These rules cover every string an owner can read in Nibe Live: tiles, settings, hints, Flow cards,
pairing and Repair, timeline messages, widgets, help pages, the FAQ and the store changelog. `CLAUDE.md`
points here.

# Part 1. Voice

Part 1 applies to everything an owner reads. Part 2 applies to text inside the app, and wins where the two differ.

## Write like a person explaining it (help pages, FAQ and changelog only)

Text inside the app is not a conversation. Use the rules in Part 2 there.

Imagine telling a neighbour how the thing works. Use normal sentences with a subject and a verb. Say
what it does for them first, then how. Contractions are fine.

> Autopilot heats the tank in the hours when electricity is cheapest, so it's warm when you shower.

Write the fact and stop. Don't set it up for effect, sum it up, or reassure afterwards.

## Say it the way other software says it

For every line, ask how iOS, Google or Homey itself would phrase the same thing, and use that. People
skim stock phrasing without stopping. Homemade phrasing, even friendly or clever phrasing, makes them
stop and parse. The maintainer chose this over a warmer and a terser rewrite (2026-11-15).

| Homemade | Stock |
|---|---|
| Turn it off so Autopilot can work | Turn it off to enable Autopilot |
| Reading the forecast. Takes about a minute. | Loading the forecast. This takes about a minute. |
| See what it would do without affecting the heat pump | Compare heating modes with an example day |
| …so room-sensor control stays off | Requires room-sensor control to be off |
| …so it reports no sensor fault | …to prevent sensor alarms |
| The 14:00 heating is gone | Hot water 14:00 cancelled |
| Fires when… | Triggers when… |
| The day averages 1.62 kr | Today's average: 1.62 kr |

Keep today's sentences where they already read this way. The goal is fewer, more familiar words, not a
new format.

## Avoid the AI voice

Most of the copy in this app was drafted with an AI model, and the model's habits show. The maintainer
has rejected them. Each row has an example from the app and a plain version.

| Habit | From the app | Plain |
|---|---|---|
| Two-fragment headline | "Warm rooms. Your rules." | "Heating" |
| Cute idiom | "Summer, sorted." | "Heating in summer" |
| Contrast pair: "X, not Y", "Not X. Y." | "Close to myUplink. Not identical." | "The figures can differ a little from myUplink." |
| Number hook | "Three things. Every fifteen minutes." | "Every fifteen minutes Autopilot checks prices, your usage and the tank." |
| Short closer | "Two switches. That's it." | Leave the closer out. |
| Reassurance | "Nothing changes.", "same as always", "Nothing to tune." | Say what happens: "Your heat pump keeps its own settings." |
| The app as a person | "Always knows why.", "It speaks your heat pump's language." | "The Hot water device shows why it heats." |
| Hype words | actually, real, really, quietly, genuinely, handled, smart, seamless, simply, just | Leave them out. |
| Verdicts | "Nothing to gain from shifting now" | Say what happens: "Maintaining. No changes planned" |
| "We", "please", "!" | "We've ticked what your heat pump reported.", "You're all set!" | "Ticked items have data from your heat pump", "All set" |
| Em-dash asides and semicolons | "…the tank — if it's cold — …" | Two sentences. |
| Developer words | register, allocator, bias, degree minutes, fed, poll, capabilities | The name of the setting or the reading. |

Headings name the topic, for example "Settings", "How hot water heating is planned" or "When hot water runs
low". They don't take a full stop or a twist.

Keep sensor codes and menu numbers next to the plain words: "the outdoor temperature (BT1)", "On your
heat pump, menu 7.5.9.2." Owners and installers look for them on the display.

## Words

| Concept | Use | Don't use |
|---|---|---|
| The machine | your heat pump | the pump, your device, the unit |
| A Homey tile | the Heating device, the Main device | "device" for anything else |
| The feature | Autopilot | smart heating |
| Smart mode | Autopilot, Smart Price Adaption or Off, where supported | Offering Live or Simulated as a choice |
| Where it's switched on | Smart mode, a step in Heating setup or Hot water setup | Smart mode setup, Heating Setup |
| Heating mode | Heating mode: Comfort, Balanced, Savings. Hot water mode has the same three | Mode alone, Prioritize comfort, Prioritize savings |
| What heating is doing | Boosting, Maintaining, Coasting (sv Värmer mer, Håller, Drar ner) | Pre-heating, warming up, easing off, holding |
| Comfort range | The temperatures the heating mode plans within, as in "Time in comfort range today" | Comfort range as the setting's name |
| Hot water mode | How much hot water it keeps: Plenty, Enough for a usual day, Lowest cost | A separate minimum setting or a guarantee of available litres |
| Heating hot water | heat hot water, heating (sv värmer varmvatten, uppvärmning). "Tank" only for the physical tank: picking its model or size (2026-11-21) | charge, charging, charging run, heating the tank, laddning. Keep "boost" only for More hot water |
| Autopilot's three outdoor readings | Outdoor temperature measured (sensor or forecast), Outdoor temperature sent (BT1), Outdoor temperature shift (BT1 offset). "Outdoor shift" only as a chart legend | Real outdoor, Shift °C, nudge |
| The temperature the owner sets | Target temperature (sv Måltemperatur) | set point, comfort temperature |
| The temperature Autopilot aims for now: the lower one on an expensive day, or the Away temperature | Current target (sv Aktuellt mål). "Target" alone on a chart of other hours or past days | Target temperature |
| The indoor temperature Autopilot expects in the hours ahead | Indoor forecast (sv Inomhusprognos). "Indoor (estimate)" for past days that were calculated | Forecasted indoor, projected |
| Room regulation | room-sensor control | room control, room sensor regulation |
| NIBE's price feature | Smart Price Adaption (NIBE's menu 4.2.5 spelling, in every language, no ™). "Smart Price" only as a short column header | Smart price adaption, Smart Price Adaptation, a translated name |
| Price | cheap, cheapest hours, expensive, most expensive hours, cost more | dear, dearest, pricey, pricier |
| Holiday setting | Away, for a holiday of a week or more | Away for a day out |
| A day off | day off | holiday |
| Hot water | hot water | domestic hot water, DHW, tap water |
| Hot water demand modes | Small, Medium, Large, Smart control | small, medium, large, smart control, Smart Control |
| NIBE's other names | myUplink, Smart Energy Source, SG Ready, More hot water | MyUplink, myuplink (except in the web address), SG ready |
| Homey's names | Homey, Homey Pro, Homey Energy, the Energy tab, Insights, Flow, Advanced Flow, Flow card, Repair, Timeline | timeline, flow, advanced flow, insights |
| Electric backup: the element, the operating mode and the settings about it (180, 185, 679) | the immersion heater word: immersion heater / elpatron / elektrisch element / Elektroheizpatrone / elkolbe / elpatron. The mode is "Immersion heater only", even where NIBE's display says so (maintainer, 2026-11-15) | additional heat / tillsats / bijverwarming / Zusatzheizung / tilleggsvarme / tilskud, additive heater, electric addition |
| Heat curve | heating curve, curve offset (NIBE's words, menu 1.30.1 and 1.1.1) | heat curve, heat curve offset, displacement |
| Outdoor | outdoor temperature (BT1) | outside temperature |
| Flow card picker | setting, or reading for sensors | register |
| How often it reads | update interval | poll interval |
| Volume | 40 L | 40 l |
| The maker | NIBE (the app is Nibe Live) | Nibe for the company |

Quote names exactly as the screen shows them, in sentence case: "Heating setup", "Hot water setup",
"Device setup", "Smart mode", "More hot water". NIBE's and Homey's own names keep their owner's
spelling: "Smart Price Adaption", "Smart control", "Timeline".

## Other languages

English comes first. The translations follow once the English is settled. The translation findings are
parked in the appendix of the review.

# Part 2. App UI format

## App UI is not a conversation

Text on a screen labels things. It does not talk to the owner (maintainer, 2026-12-25). This covers
titles, options, descriptions, hints and status text in pairing, Repair, settings, widgets and tiles.

- **Name the thing.** Start with the noun. Leave out "Let…", "Whether…", "How strongly…", "How long…".
- **An option is a state, never a line of dialogue.** No "I", "me", "for me" or "myself".
- **Use the standard terms:** Automatic, Manual, On, Off, Not available, Required by, Automatically disabled.
- **Don't narrate.** A setup screen shows settings. What Autopilot is doing now belongs on the widget and the device.
- **Don't explain the drawing.** "Those with a grey tick…" means the design has to change.
- **Say it once.** No heading that repeats a row, and no description that repeats its title.
- **Use a sentence only for an instruction, a consequence or an error.** Keep it short and impersonal.

| Conversational | Interface |
|---|---|
| Let Smart Price Adaption act on hot water | Smart Price Adaption for hot water |
| How strongly the electricity price is allowed to move hot water charging (1-4) | Effect of electricity price on hot water (1–4) |
| Whether the compressor is running | Compressor status |
| Those with a grey tick are used by Autopilot and stay on | Required by Autopilot |
| Hidden while Autopilot runs | Automatically disabled with Autopilot |
| Adjust it for me / I'll do it myself | Automatic / Manual |
| You switched these off | Disabled |
| Letting your home settle to 22.5 °C (on a setup screen) | Leave it out |

## Format

People glance at the app and read the help pages. Text on a tile, a widget, the timeline or a Flow card
gets one look, so keep it to the one line a person reads. The help pages, the FAQ and the changelog use
full sentences.

These rules apply on top of Part 1 to text inside the app. The maintainer approved them on 2026-11-15, and
rejected a terser "state · fact" format for every line the same day.

1. **Labels end without a full stop.** That covers titles, buttons, legend items and list rows.
   Hints, status messages, empty states and timeline bodies are sentences and end with one.
2. **A short status can carry its reason after " · "**, as the app already does: "Next: hot water 22:00, to
   56 °C · Cheapest hours". Don't force other lines into that shape.
3. **A hint is one sentence, two at most**, and about 90 characters in English so the German still fits
   on a phone. The first sentence says what the setting does. Reasons and edge cases go on the help page.
4. **A button says what happens when you press it**, like "Check my heat pump".
5. **An error says what's wrong, then how to fix it.** Give the fix as an instruction with the place to
   do it: "No NIBE data at this address. Check the IP and that Modbus TCP is on (menu 7.5.9)."
6. **Put the number where the eye lands first.** "Tank 120 L now · never below 40 L".
7. **Flow cards follow Homey's guidelines.** Card titles have no parentheses or colons, and "to" goes
   before every value: "Set outdoor temperature BT1 to [[value]] °C". Leave out a hint that only
   repeats the title. A trigger hint starts with "Triggers when".
8. **Check the length before adding a line.** If a hint has to explain a concept before the owner can
   use the screen, change the screen instead. Show the state or draw it, and put the explanation on
   the help page.
9. **A sentence is a whole sentence.** Where a hint needs one, keep the subject and the verb: "The expected
   line shows once Autopilot has learned your house." Labels and descriptions are noun phrases.

Timeline messages lead with the decision, then the reason, then the numbers. A changelog entry is a few
sentences about what changed for the owner and anything they need to do. The details go in
`docs/releases.md`.

## Before it ships

1. For text in the app, ask whether it would fit in iOS Settings. If it sounds like someone talking, rewrite it.
   For help pages, read it aloud.
2. Search the text for `not `, ` — `, `;`, `That's`, `Nothing`, `actually`, `real`, `we`, `please`,
   `dear`, `pric`, `device`, `pump`, `register`, `Simulation`.
3. Check that every name matches the screen it points to.
4. If it runs longer than a line, look for a visual or an on-screen state that could replace it.
