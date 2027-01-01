# Heat pump models and their model codes

NIBE S-series heat pumps report their model as a number in input register 1497 (`Heat pump type`). NIBE's register lists
give no names for the numbers, so this list is built from what owners report. The app shows the number in Main →
Advanced settings → Heat pump, as Model code, with the number from register 1496 as Firmware version.

Add a row only when an owner has told us the model in words. Never guess one from a neighbouring number.

| Model code | Model | Indoor unit | Firmware version in the app | Software version on the heat pump | Source |
| --- | --- | --- | --- | --- | --- |
| 32 | S2125 | VVM S320 | | | [Issue 10](https://github.com/lovethyresson/com.nibe.local/issues/10) |
| 55 | S1155 | – | 1039 | | Debug log |
| 56 | S1255 | – | 536 (old software) | | [Release 1.4.5](releases.md) |

65535 is not a model. It means that something other than a heat pump answered, or that the heat pump gave no data.

## Models without a code yet

Owners have used the app on these, but their code is not known: S735, S1156.

No owner reports at all yet: S1256, S320, S325, S330, S332 on their own.

## Open questions

- Do sizes of one model (S1155-6, S1155-12) share a code?
- With an outdoor unit and an indoor unit, which of the two does the code describe?
- Does a software update ever change the code?
