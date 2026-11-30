# Organizer-style brief intake and rehearsal · prototype scope

## Problem Statement

The team gets its hidden briefs twenty minutes before the submission deadline. A rehearsal that supplies camera directions, personas or preselected creative ideas would conceal how much work the harness still has to do under that deadline.

## Solution

Accept a supplied brief in the format of the organizer examples. Use its product or company, URL when supplied, description and any stated objective as the starting point. Minor Figures is one optional rehearsal input. [Example](demo-brief.md)

## User Stories

1. As an operator, I want to pass a short brief through the same entry point as a hidden brief so I can time the actual workflow.
2. As a creative lead, I want the brief to specify the desired viewer action so I can judge the finished video against it.
3. As a teammate, I want the input to leave the concept, audience panel and shots open so I can see what the harness contributes.
4. As a presenter, I want a retained run with its video and trace so I can replay an actual decision during the demo.
5. As the submission owner, I want a timed rehearsal so I know how many briefs and retries fit before the deadline.

## Implementation Decisions

Preserve the supplied brief in the trace. Any company research enriches its context. Distinguish sourced product facts and inferred audiences or objectives from the organizer’s words.

## Testing Decisions

Run the same brief intake on unrelated organizer examples. Include a brief with a broad company description and one with a specific product. Confirm downstream choices stay grounded in each supplied brief. From a clean start, pass in the rehearsal brief, record time to a playable video and its matching decision trace, and verify both open. The proposed target is 15 minutes for a single rehearsal run, reserving five minutes for inspection and submission. Time a second brief from a different category to establish whether multiple hidden briefs fit the available concurrency. These are targets awaiting a timed run.

## Out of Scope

Predicting the actual hidden brief, prescribing the creative treatment and manually patching the rehearsal video.

## Further Notes

The easiest qualitative check is to show the result to a teammate who has not read the objective and ask what the video invites them to do. If the answer is only “buy coffee,” the team has learned something the audience score alone cannot tell it.
