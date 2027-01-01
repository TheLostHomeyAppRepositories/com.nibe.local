# FAQ

Mostly "why doesn't this match?" questions. The mechanism behind the energy answers is in
[`energy-attribution.md`](energy-attribution.md).

## F-series beta

### What does the F-series beta support?

Choose **Nibe F-series (experimental)** when pairing through a compatible Modbus gateway. Available
readings and controls depend on the pump, accessories and gateway write support. Testing can
start with gateway writes disabled. LOG.SET should include frequently used energy inputs;
other readings update more slowly. See the [F-series guide](f-series.md).

Energy allocation is experimental. F730 testing has shown changing compressor-power readings,
but their watt scaling remains unverified and the tested production counters stayed zero.
COP needs usable production data. Do not treat beta energy figures as a verified meter.

## Heating cutoff

### Why is heating running when it is warmer outside than the heating-stop setting?

In Auto mode, the heating-stop setting is compared with the **average outdoor temperature**.
The current outdoor reading can be above the limit while the average remains below it.
For example, 16.8 °C outside with a 14.8 °C average does not reach a 15 °C heating cutoff.
This cutoff does not apply in Manual mode. From 1.4.2, the S-series operational explanation
uses the average too, and omits the cutoff explanation if that reading is unavailable.

## Homey temperature sensors

### Can I use my own sensors instead of NIBE's room sensor?

Yes, with a pump and firmware supporting external BT50. Open **Heating → Repair → Heating Setup**
and choose **Use your own Homey temperature sensors**. Search by sensor name, room or device type,
or select **Show all**. Rooms follow Homey's order. Choose one sensor or several for an equal average:
three selected sensors each contribute one third. There are no custom weights or floor groups.

The app accepts standard Homey temperature sensors reporting Celsius, including temperature
capabilities on devices such as smoke alarms. It excludes Nibe Live's own readings to avoid a loop.

### What do I change on the pump?

The setup screen guides you through enabling external room sensor BT50 in menu **7.5.9.2**,
assigning BT50 to the intended zone in room sensor / zone settings (**1.3.3 / 1.3.4**),
and selecting it to control heating. Replace the previous controlling sensor if that is your intent.
Menus and support vary by model and firmware; effective BT50 writes were verified on an S1155-16.

Use **Verify settings** in Repair to start updates and check the pump's BT50 reading.
This verifies receipt of the temperature; it cannot prove which zone the pump uses for control.
Pairing saves a pending selection; finish activation in Repair while you can access the pump.

### Does this replace my thermostat or Smart Price Adaption?

No. The app supplies the measured indoor temperature. The pump still controls heating and uses its
existing target temperature and Smart Price Adaption settings. BT50 and the zone's averaged
temperature can differ if the pump combines BT50 with other room sensors.

### Why does the app need permission to access other Homey devices?

The app asks for read-only access to your devices, rooms, Insights, energy and location. It uses it for the
temperature sensors you choose, your electricity meter if you have solar, electricity prices, the weather
forecast and past readings. It cannot control your other devices, and their names, rooms and readings are not
sent as anonymous usage data.

You can choose which devices it may read under **App Permissions** in Nibe Live's app settings in Homey. If you
take away a sensor or meter the app uses, the device shows a warning until you choose another or give access again.

### What happens if a sensor stops reporting?

The app sends the latest temperature to BT50 every 30 seconds after each completed update,
even when the value has not changed. A source's last temperature-change timestamp does not
determine this schedule and does not expire the reading.

Every selected sensor must still be available and have a valid temperature. If a sensor is missing,
unavailable or outside the supported 5–40 °C range, the app stops sending and retries. If updates
keep failing for 5 minutes, it warns you once on the Heating device and in the timeline.
It does not silently drop a room from the average. Homey's availability flag depends on the sensor
app; it is not a guarantee that a battery-powered device is still communicating.

Once activated, updates continue after Repair closes and resume after an app restart. If Homey
or the feed stops for long enough, the pump can raise a BT50 alarm. Do not assume it automatically
returns to the native sensor.

### How do I return to the pump's own sensor?

First restore the native sensor as the zone's controlling sensor and disable external BT50 on the
pump. Then choose **Use the heat pump’s native temperature sensor** in Heating Setup.
The app checks that external BT50 is disabled before stopping its feed.

### Can the thermostat show one of my NIBE wireless room sensors?

Yes, since 1.5.0 on S-series. Open **Heating → Repair → Heating Setup** and keep the pump's native
sensor: each wireless sensor is listed with its current reading, next to the pump's average. The pump
gives the sensors no names, and its order matches neither the zone list nor menu 5.4, so the reading
is how you tell them apart. To give a sensor its own device, with humidity, see the next question.

### Can a room sensor be its own device, in the room where it is?

Yes, since 1.6.0 on S-series: **Add device → Nibe Live → Room sensor**, after your heat pump is
added. Each room unit or wireless room sensor that reports humidity is listed with its reading, and
each becomes a device with temperature and humidity that you place in its room. Sensors you picked to
show on the Heating device move to their new devices when the app restarts. Their history up to then
stays on Heating, and Flows that used them need the new device. The thermostat's own temperature on
Heating does not change.

### Where are the external supply and return temperatures (BT25, BT71)?

On the Heating device, as External supply (BT25) and External return (BT71), on S-series pumps that
have those sensors fitted. BT25 exists on the S1155/S1255, S1156/S1256 and SMO S40, and BT71 on the
S1155/S1255 and SMO S40. Most pumps have neither, so they are off until detection finds them: open
**Heating → Repair** and let it detect the pump. Each is ticked when its sensor reads a temperature.

### Can I see the supply air and outdoor air temperatures of my ERS (BT22, BT23)?

Yes, since 1.6.0, on the Main device as Supply air (BT22) and Outdoor air (BT23), next to Extract air
(BT20) and Exhaust air (BT21). They exist only with an ERS heat recovery unit, so they are off until
detection finds them: open **Main → Repair** and let it detect the pump. Confirmed on an S1155
with an ERS S10. The S735 keeps these sensors at other addresses and does not show them yet; a
diagnostic report from an S735 with Debug logging on tells us which.

### What else does the app show for an ERS?

Since 1.6.1, on Main: the live speed of both fans, Extract air fan (GQ2) and Supply air fan (GQ3), in
percent, and **Heat recovery**. Run **Main → Repair** to add the fan speeds. Heat recovery appears by
itself once Extract air (BT20), Supply air (BT22) and Outdoor air (BT23) are all on the device.

Heat recovery is how much of the temperature gap between outdoor air and the air leaving your rooms
the supply air has closed: (BT22 − BT23) / (BT20 − BT23). With 22 °C extract air, 8.8 °C outdoor air
and 20.8 °C supply air it reads 91 %. It shows no value while outdoor air is within 5 °C of the
extract air, where there is too little difference to measure. It reads near 0 % while the bypass is
open. Some ERS installations have no BT23, and then there is no figure.

Four settings are changed from Flow cards on Main and have no control on the device: **Night cooling start temperature**,
**Bypass cut-out temperature**, **Bypass during heating** and **Humidity set point**. Run
**Main → Repair** to add them. Repair ticks the first three where your heat pump has them. Tick
Humidity set point yourself if you have an HTS 40: the heat pump reports a set point whether or not
a humidity sensor is fitted, so the app cannot tell. The condition card **Heat recovery is less
than** lets a Flow react to a clogged filter or frost protection. It is also true while the bypass
is open, when the figure is near 0 %.

Fan speed per mode and the lowest extract air temperature are not in the app. The first is your
installer's ventilation adjustment and the second protects the heat exchanger from freezing.

### My pump has two zones. Which one does the thermostat set?

The one you choose. On pumps with two or more zones, Heating Setup first asks which zone the
thermostat sets. Pick the zone whose room sensor controls the heating (menu 1.3.3). Until 1.5.0 the
thermostat always set zone 1, which on some pumps is a zone that only displays.

### What does Set outdoor temperature BT1 do?

This Heating Flow action sends one outdoor-temperature reading. It is separate from the automatic
indoor feed. A successful Flow action confirms the write was accepted, not that the pump is using
it. Enable Modbus TCP/IP in menu **7.5.9**, then enable **Outdoor temperature (BT1)** under
**7.5.9.2 — External sensor inputs**. Enabling Modbus alone is not enough. See the
[README setup steps](../README.md#set-outdoor-temperature-bt1). The wired-sensor fallback and loss-of-feed
behaviour are not verified; do not assume stopping a Flow restores the physical sensor.

### Where did the hot-water tank settings move?

Open **Hot Water → Repair → Hot Water Setup**. Pick your tank from the catalogue, enter a custom
tank size, or choose not to estimate hot water. **Save changes** saves directly.

## Numbers that don't match myUplink or the pump

### Should the app agree with my pump's own display?

For temperatures, pressures, speeds, states and settings — yes, exactly. Those are read straight from the
pump's registers with no arithmetic. If one disagrees with the pump's own menu, that's a bug worth reporting.

Energy and COP are a different story; see below.

### Where did fan speed, fan mode and night cooling go?

To the **Nibe Main** device, since 1.4.7. Ventilation serves heating and hot water alike, so it sits on Main next to
the other whole-pump settings. Your on/off choice for ventilation moved with it. Flows that used these cards on the
heating or cooling device need the Main device picked again; history from before the update stays on the old device.

### Can I change the fan mode from Homey?

Yes, since 1.6.0, on the S1155/S1255, S1156/S1256, S320/S325 and S735 with ventilation. The **Nibe
Main** device has a **Fan mode** control, and the **Set fan mode** Flow card does the same from a
Flow: Normal or Speed 1–4. Speed 1–4 goes back to Normal after the return time set on your heat
pump, as it does when you pick a speed on the pump itself.

### Do I need to update my heat pump's software?

Yes, before pairing if you can. Many registers the app uses only exist on recent firmware, and older
firmware has been seen booking several times too much delivered energy: one S1255 showed a hot-water COP
near 9 until a firmware update, after which its counters matched the pump's own hourly log within 1%.
Updating later works too; run **Repair** on each device afterwards so the app checks what the pump now
offers. The COP is a 30-day average, so readings from before the update take a month to roll out.

### Why doesn't my energy total match MyUplink?

Counters are **baselined when you add the device**, so everything reads "since you paired it" rather than
since the pump was installed. That's deliberate — it's what lets the per-device figures reconcile with each
other — but it means the absolute numbers will never equal MyUplink's lifetime totals.

The *change* over a given window should agree. Compare a day or a week, not the raw totals.

### My solar panels show up in the Energy tab but with no production figure

Fixed in **1.1.4**. The Solar device was publishing its live output under a name only the device's own
tile could read, so Homey's Energy tab listed the device but had no production value to show. The tile
was right the whole time — it was the Energy tab that saw nothing. Updating the app fixes it; there is
nothing to change on the pump or in the device settings.

Note that the solar energy total counts from when you added the device, not from when the panels were
installed — same as every other energy figure in this app. Your pump's own lifetime total stays
visible in MyUplink and in the pump's menus.

### Why does Main show so little energy used?

Because Main is the **remainder**, not the whole pump. It carries standby draw plus any function you haven't
paired a device for. The pump's true total is the sum across all your Nibe devices, which is exactly what
Homey's Energy tab adds up.

On Main the meter is titled **Idle energy**; on the other devices it is **Energy used**.

### How does the app work out how much electricity heating, hot water and cooling each used?

Your pump has one electricity meter, not four. What it does publish is its **total power right now** and
**what it is currently working on**. So every few seconds the app asks both questions, works out the energy
used since it last asked, and puts all of it on whichever function the pump named. Standby goes to Main.

Because each moment is charged to exactly one function, the four devices always add up to the pump's real
total — that's what Homey's Energy tab shows.

Delivered heat works the other way round: the pump *does* count that per function, so those figures are read
straight off the pump and are exact.

### My heating device shows energy produced but 0 kWh used, even though it's genuinely heating

A bug, fixed in **0.9.14**. The register the app relies on for "what is the pump currently working
on" (1028) was observed reading **idle** throughout a real, demand-driven heating cycle — degree
minutes crossing the compressor-start threshold, real compressor draw, the produced-energy counter
advancing the whole time. With 1028 saying idle, every watt of that cycle was booked to Main instead
of Heating, which is exactly this symptom: energy *produced* (read straight off the pump, so still
correct) with 0 kWh *used* on the device that actually did the work.

The app now cross-checks 1028 against an undocumented second register, confirmed independently
against myUplink's own reading, and corrects the mistake when it happens — see
[`energy-attribution.md`](energy-attribution.md) for the mechanism. It only ever corrects an idle
reading; if 1028 already says a function is active, that's trusted as-is. Not available on every
model — S2125, S320/S325 and S330/S332 don't expose the second register, so they fall back to 1028
alone, same as every release before this one.

### Why not use the pump's own per-function energy figures instead?

The pump does keep them — but it publishes them **once an hour, for the hour that just ended**. That's too
late to be useful for the thing most people want it for:

- **Electricity pricing moves faster than that.** With hourly or 15-minute tariffs, knowing at 15:00 what hot
  water cost between 14:00 and 15:00 puts the cost in the wrong price slot. Homey can't go back and rewrite an
  hour that has already passed, so being late can never be repaired afterwards.
- **There'd be no live power reading at all.** The pump publishes no "right now" figure per function, so the
  power shown on each device tile would simply not exist.
- **Everything would move in hourly steps** rather than while things are actually happening.

So the app uses the live method — and then checks itself against the pump's hourly figures every hour, which
is the best of both: timely numbers, continuously audited against the pump's own books.

**How well does that hold up?** Within about **1%** of the pump's own hourly figure on measured hot-water
cycles, across two different pump models. That is the reason it's left alone rather than nudged toward the
hourly numbers — and since the pump's hourly figures have been measured to be exactly what myUplink shows,
it is also roughly how close to myUplink you should expect to land.

**What you give up.** Per-function electricity is a very good estimate, not a meter reading, so it won't tie
out to the last decimal against myUplink. And if Homey restarts or loses contact with the pump, the
electricity used while it wasn't watching is never counted — the pump kept counting, the app couldn't. Both
are the price of having numbers that arrive while they still matter.

### I compared for ten minutes and it's wildly wrong.

Compare over a day. The pump's lifetime counters move in 0.1 kWh steps and settle about an hour behind its
own internal hourly log, so a short comparison can look catastrophic while both figures are perfectly fine.
A single 0.1 kWh tick can represent several hours of quiet accumulation.

### The app and myUplink show different power right now.

Both are probably right. This app reads the pump directly every 10 seconds (5–60, set on the Main device); myUplink goes via Nibe's cloud
and can lag by minutes. They won't be in step moment to moment.

### Can I see this hour's energy, like menu 3.1 on the pump?

No. The pump computes it — that's the filling bar in the menu — but publishes no Modbus register for it.
Checked three ways: every "hour" title across all six S-series register maps, Nibe's published symbol list,
and the myUplink Homey device. Modbus offers only the *previous completed* hour.

## COP

### Why is my COP blank?

One of three reasons, all intentional:

- the rolling 30-day window needs an earlier snapshot to compare against, so it's blank on a fresh pair;
- the value is withheld until more than 0.1 kWh has been used in the window, because a tiny sliver of
  consumption divides into nonsense;
- a function that never runs — a pool you don't have — never crosses that threshold, and showing nothing is
  more honest than showing zero.

### Which COP should I trust?

**Total COP on Main.** Both sides of it are the pump's own counters, so it reconciles with myUplink over the
same window. A per-function COP divides a measured delivered figure by an attributed used figure, so it
inherits the attribution's error — small, but present.

### Why 30 days and not lifetime?

A lifetime average stops moving. A 30-day window tracks the season, so you can actually see the effect of a
setting change or a cold snap.

### My hot water COP was 15. What happened?

A bug, fixed in **0.9.12**. The delivered counter ran whenever the pump ran, while the used meter only
advanced when the app could measure — so a numerator covering months was divided by a denominator covering
hours. Both sides now advance over identical intervals. The affected history is discarded rather than
migrated, so COP is blank for a while after upgrading and then rebuilds correctly.

### Why did hot water availability or COP briefly go blank?

The app needs fresh readings from the same poll to estimate hot water availability.
After a gap it waits for fresh temperatures before showing the estimate or checking for a drop
below your Flow threshold. COP also needs enough measured energy to calculate a new ratio.

### How does the app know how much hot water I have left?

You tell it which tank you have, and it reads the tank's two temperature sensors.

**The arithmetic.** "Hot water available" is litres of **40 °C** water — the same thing NIBE prints
on its tank datasheets, and what you actually care about, since 175 litres at 55 °C is a lot more
than 175 litres of shower. The app works out how much of the tank is still above 40 °C from where
the warm/cold boundary sits between the two sensors, and how hot that part is. That is also why the
figure can read higher than your tank holds: it is not measuring how full the tank is, it is
measuring how much showering is in it.

**Setting it up.** Open the Hot Water device, run **Repair**, and pick your tank. One entry per
family — you do not need to know whether yours is copper, stainless or enamel, because that changes
the answer by about 2 %. Without a tank there is no estimate.

**Why you have to tell it.** The app did originally work the size out by itself, from the heat the
pump reported against how far the sensors rose. Tested on a real pump with a known 176 L tank it
measured 436 L. A charge only stops when the bottom sensor reaches its target, so any hot water used
*during* the charge just makes it run longer — and that extra heat is indistinguishable from a
bigger tank. Charges usually start because someone is using hot water, so this is the normal case.

**Treat it as a good guide, not a gauge.** Two sensors is not many for a whole tank. Once a shower
has cooled the bottom sensor, the app cannot see exactly how much hot water is left above it, so the
figure can be 20 L or so out until your heat pump next heats hot water. Since 1.6.0 it is three to five
times closer to what a water meter measured than before.

### It went to zero but the tank is not empty.

That is correct. "Hot water available" counts water you could still shower in at 40 °C. Once the
hottest water in the tank is below 40, there is none — even though the tank is full of 39 °C water
that is perfectly good for washing up.

### Hot water available is blank, or the capability is missing.

If it is missing, no tank has been chosen yet — run **Repair** on the Hot Water device.

If it is present but empty, the pump has not reported both tank temperatures yet; that clears on the
next poll.

### Where did the periodic hot water interval go?

On S-series pumps, open a Flow and choose **Set periodic hot water interval** on your hot water
device. Enter a whole number from 1 to 90 days. The interval is available in Flows only.
Your current interval stays in place and Flows saved with the old dropdown keep working.

### Why does a hot water boost heat past my stop temperature?

Because a boost temporarily promotes the pump to its **Large** hot water mode and charges to
*that* stop temperature, whatever mode you normally run. NIBE's manuals describe menu 2.1 "More
hot water" as temporarily raising the pump to luxury hot water, and measurement agrees: on an
S1155 in demand mode Small (stop 48 °C), with Large set to 68 °C, a boost ran to **68.4 °C**.

So the setting that decides how hot a boost gets is **Hot water stop (Large)** — even if Large is
not the mode you use day to day.

### My boost stops well short of that. Why?

Almost certainly because the immersion heater is not available, and the compressor alone cannot
get there.

The compressor has a hard ceiling — it must condense several degrees hotter than the tank, and
a heat pump cannot push past a certain discharge temperature. Expect roughly **55–60 °C** in the
tank on the compressor alone, less when the source is cold. Above that the immersion heater has
to make up the difference, and there are two common reasons it does not:

- **Operating mode is Auto.** The immersion tick box in the pump's menu 4.1 — the app's **Allow
  immersion heater** — only applies in mode **Manual**. In Auto the pump decides for itself, and
  the setting is ignored. You can switch mode from the Main device.
- **A schedule is blocking it.** Each schedule mode has a **"Block additional heat"** switch
  covering heating and hot water alike. It is not readable over Modbus, so the app cannot show
  you it.

Measured on an S1155: five boosts in a row stopped at 53–59 °C with the immersion drawing 0 W,
first because a schedule had blocked it for a year and then because Auto mode ignored the permit.
With both cleared and the mode set to Manual, the immersion ran to its full **7 kW** and the same
boost reached 68 °C.

### Why doesn't cancelling "More hot water" stop the compressor?

On S-series pumps, **More hot water** is the same setting as in menu 2.1.
Turning it on requests a boost of up to two hours. **Allow hot water** controls whether the
pump may produce hot water at all.

Turning off **More hot water** cancels the *request* immediately — measured live, the pump's own internal minutes-remaining
and status registers both reset within one poll of switching the boost off. What it doesn't do is
interrupt a compressor cycle that has already started; the pump finishes that cycle regardless.
That's normal short-cycling protection, present on essentially every heat pump, not a bug here.

Toggling **Allow hot water** off and back on does force a running cycle to stop — that was
confirmed too — but the app doesn't do this for you automatically. Forcing a running compressor
off that bluntly, on every boost cancellation, is likely worse for it than letting the current
cycle finish. It's left as something you choose to do occasionally, not something the app does
silently and routinely on your behalf.

## Setup and connectivity

### Where did night cooling go?

Since 1.4.7 it is on the **Nibe Main** device, with fan speed and fan mode. It only runs the
exhaust air fan, so pumps that cannot cool never had a Cooling device to find it on. A Flow that
switched it on the Heating or Cooling device needs the Main device picked again. If it is missing,
run **Repair** on the Main device and tick ventilation.

### Can I run this and myUplink at the same time?

Yes. myUplink is a cloud service and never touches Modbus. What you *can't* do is point a second **Modbus**
integration at the pump — it accepts one client at a time.

### Autodetect didn't find my pump.

Modbus TCP has no announcement mechanism and Nibe pumps don't advertise themselves, so "discovery" is a sweep
of your Homey's subnet for port 502. It only works when **Modbus TCP is enabled on the pump (menu 7.5.9)**
and the Homey is on the same subnet. Otherwise enter the IP manually — that path always works.

### My devices say "Can't reach the heat pump".

Nothing answered at the pump's address. Usually either the router gave the pump a new IP address, or
the pump dropped off the network (Wi-Fi is the usual suspect). The app retries on its own, less often as
the outage goes on (up to once a minute). After three minutes it also searches your Homey's subnet for
the pump. If it finds exactly one candidate, it suggests the address in a notification. Two pumps
of the same model can give the same answer, so the app waits for you to confirm.

Check the IP on your pump or router. Edit **IP address** on one of the pump's devices. The other
devices, including room sensors, follow it. A **DHCP reservation** in your router can keep the
address stable.

If Heating supplies BT50, return control to the NIBE sensor and disable external BT50 on the pump
first. In **Heating → Repair** confirm the handover. If the old address is unreachable, use
**Pause updates while offline** after restoring the native sensor. After the move, verify the
feed in Repair before relying on Homey temperature updates again.

"Refused the connection" is different: something is at that address, but Modbus TCP is off
(menu 7.5.9 on S-series).

"Answers, but returns no heat pump data" means something at that address speaks Modbus but returns
nothing a pump would, which used to show as -1 on every capability. Check the address is the pump's own
rather than another device's, and that Modbus TCP is on (menu 7.5.9). The log records what that
address turned out to be.

### A capability sits blank forever.

Your model probably doesn't implement that register. Turn on **Debug logging** in the device's settings,
under **Advanced**: it names every register that has failed, with its address, and restates them after you enable it —
so a log you send for support contains the cause even though the failure happened hours earlier.

### Why does a setting say the pump did not confirm it?

The app checks the pump’s value after a change from a device or Flow. A confirmation error
means the pump may have accepted the change but the app could not verify it.
Check the current reading before trying again.

### How do I limit how much power my heat pump uses?

On an S-series pump, open the Main device, choose **Repair** and select **Power limit** under **Energy**. It is listed when
your heat pump has the function. Two Flow cards then work: **Set power limit** and **Turn power limit on or off**. The
heat pump keeps the limit until it is turned off, also while Homey is offline.

The lowest limit is 1,100 W and the pump counts in steps of 100 W. A limit below what the compressor needs
stops it, and heating and hot water with it. **Insights** shows the limit, and 0 while it is off.

If Repair says that AUX from Modbus is used for another function, set it to **Not used** in menu 7.4 on
the heat pump first. If **Power limit** is not listed, or Repair says that your heat pump doesn't offer it, update its software.

### Why did a Flow action fail with a Modbus error?

The pump refuses writes it considers invalid — most often "Illegal Function", which usually means the
feature is disabled. The classic case: turning **Allow hot water** off makes the pump block the demand-mode
and **More hot water** registers entirely. The app now logs the exception name and the full response, so the
log says which of these it was.

## Privacy

### What does "Share anonymous usage data" actually send?

Which pump model and firmware you have (as the code the pump itself reports), which of the six devices you
created — Main, Heating, Hot water, Pool, Cooling, Solar — which features you enabled on each, which Flow
cards and buttons get used, whether the power limit is set up, which screens you see when you add or Repair a
device and whether that worked, and whether the connection to your pump drops. If something in the app breaks, it sends
the error and where in the code it happened, with names, addresses and numbers taken out.
Plus your Homey's version, model, timezone and language. With Autopilot it also sends how well it works: how
often it changes the heat curve, how long it took to learn, and once a week per mode the savings in percent, how
much of the time indoors was in the comfort range, how far the indoor forecast missed, how often a plan was
dropped, and how many days hot water ran low. So that a result can be compared with similar homes, it also sends how long
your home holds heat and your setup choices, in broad terms: the size of the tank and the household (1–2, 3–4, or 5 and
up), what heats your home, when it was built, its size and type and how often you use a fireplace,
whether you mostly shower in the morning or the evening, how many evenings are busy and how many days you have off,
how often legionella runs, how the heat curve is set, and whether you use room or outdoor sensors.

It does **not** send any reading from your pump — no temperatures, no power, no amounts, no clock times. That is a
deliberate line, not an oversight: a timestamped log of when your compressor ran and when someone showered
would say a great deal about when you are home, and it answers none of the questions the data exists to
answer. It also sends no IP address, no pump serial, no device or Flow names, and nothing that identifies you.
The only identifier attached is a random number generated on your Homey.

### Why does the app want this at all?

It is maintained by one person with one heat pump. Whether a feature works on an S1255, an S320 or an S2125 —
or whether detection finds anything at all on them — is otherwise guesswork, because the people whose setup
works never post about it. Knowing which models and functions are actually out there is what decides where
effort goes.

### How do I turn it off?

Open **More → Apps → Nibe Live → Configure** and untick **Share anonymous usage data**.
S-series pump devices also have this option under **Privacy** in device settings. The choice
applies to the entire installation, including F-series devices. Sharing is off by default.

### Where is the data stored?

In the EU. The app sends to Amplitude's European servers and the data is held in their EU instance; it is not
transferred outside. Errors go to Sentry's servers in Germany. [docs/analytics.md](analytics.md) lists every single event and property, and everything
deliberately excluded.
