# Parts matching idea

Mechanics spend a lot of time checking whether a replacement part fits a given bike: chain width for the drivetrain, axle standard, rotor mount, bottom bracket shell width and thread.

## Concept
A search box on the staff screen: type the bike's make, model and year, get a list of compatible parts with a stock count. The workshop's own repairs would add facts ("this model has a 68 mm English-thread shell").

## Sketch of data
```
bike_model(id, make, model, year_from, year_to)
standard(id, kind, label)          -- e.g. kind='bb_shell', label='BSA 68'
bike_model_standard(bike_model_id, standard_id)
part_standard(part_id, standard_id)
```

## Why it would help
Last month a wrong bottom bracket was ordered twice in one week. Each wrong order costs about 9 euros of postage and 4 days of waiting.

## Blocker
The structured facts have to come from somewhere. Typing them all in by hand would take months. No source has been chosen: the idea mentions catalogue exports in general terms, but nobody has looked at what a supplier would hand over or on what terms.

Close relative: [[Keyset pagination]] for the list view if it ever gets big.
