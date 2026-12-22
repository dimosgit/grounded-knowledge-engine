---
tags: [learning, statistics, course]
created: 2026-03-22
aliases: [sampling notes]
---
# Sampling and bias (course week 3)

Notes from an online introductory statistics course.

## Core points
- A **sample** is useful only if every member of the population had a known chance of being picked. Size cannot repair a bad selection rule.
- **Selection bias**: asking only people who answer the door. A survey on the shop counter reaches people who already came in.
- **Survivorship bias**: studying the bikes that arrive for repair tells you nothing about why other bikes never arrive.
- **Non-response bias**: if 12% reply and they are the angry ones, the mean is shifted no matter how big the mailing list.

## Numbers worth remembering
- Margin of error for a proportion near 50%: about 1/sqrt(n). n = 100 gives roughly ±10 points; n = 1000 gives ±3.
- Halving the margin needs four times the sample.

## Exercise I did
Took 60 past booking rows at random (using `ORDER BY random() LIMIT 60`) to estimate the share of jobs longer than one slot. Result 27%, so the margin is around ±13 points, too wide to change anything. The full table gave 31%.

## Takeaway
Before collecting, write the question and who is missing from the answer. I should do this before any customer questionnaire for the cooperative.
