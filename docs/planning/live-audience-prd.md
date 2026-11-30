# Live synthetic audience review · prototype scope

## Problem Statement

A whole-video score arrives too late to steer an individual shot. During a demo the team also needs to show why a particular viewer might lose interest, which visual changed as a result, and whether the change helped.

## Solution

Start audience selection as soon as the brief arrives, in parallel with concept generation. For the four-hour build, propose three editable storyboard keyframes representing the opening, development and payoff. Generate and review each in sequence. Show the candidate, audience reactions, threshold and decision while the run is active. Animate accepted keyframes as clips and assemble them in order. Inspect the assembled video before choosing the final output.

The current video integration returns a completed take. It gives the harness no opportunity to replace an encoded frame inside a running generation request. A storyboard keyframe is a practical unit the harness can genuinely regenerate. The team has chosen the scene still as the review unit.

## User Stories

1. As a creator, I want the harness to infer ideal customer profiles (ICPs) from the product and campaign objective so the audience fits each new brief.
2. As a presenter, I want to see which brief detail supports each inferred ICP so I can explain the selection.
3. As a creator, I want different relevant contexts and motivations represented so disagreement is visible.
4. As an editor, I want each persona to rate what is visible in the current frame in the context of earlier accepted frames so the feedback respects the story so far.
5. As a viewer of the demo, I want scores and decisions to appear as work completes so I can follow a live run.
6. As an editor, I want a failed keyframe regenerated using the panel’s specific evidence so I can compare two versions of the same moment.
7. As a creator, I want accepted frames retained so a local revision preserves earlier creative decisions.
8. As an operator, I want retries bounded and incomplete reviews identified so the system can finish under deadline.
9. As a judge, I want to inspect both the chosen video and the recorded decisions so I can tell why the harness chose it.

## Implementation Decisions

- **Persona bank.** Before the event run, cache a manageable subset from a pinned revision of Nemotron-Personas-UK, retaining source record identifiers, attribution and license. At run time infer up to three ICPs with a supporting phrase from the brief for each. Select 1,000 distinct matching personas using relevant interests, work or lifestyle context. Show a short fit reason, label inferred attributes, and retain the same panel for all revisions. Report weak matches explicitly, especially if the brief targets a market outside the UK. The dataset supplies synthetic profiles. The vision model supplies the reactions. [Locai Labs article](https://huggingface.co/blog/locailabs/nemotron-personas-uk) · [NVIDIA dataset card and license](https://huggingface.co/datasets/nvidia/Nemotron-Personas-UK)
- **Audience mix.** Set the opening segment proportions from the supplied brief and label inferred proportions. Draw the cumulative opening waves so each broadly reflects the intended mix. Once a scene is selected, only its continuing viewers are eligible for the next scene. Sample later waves from that surviving mix and display how it changed.
- **Audience waves.** Expose 100 distinct eligible viewers, expand to 500, then to 1,000, capped by the eligible population for this scene. Advance a passing wave by adding fresh identities. On failure revise immediately and compare the replacement with the same exposed viewers, using fresh responses without revealing prior judgements. Count one recorded response per persona and candidate, including across batched requests, retries and reconnects.
- **Surviving audience.** Start with 1,000 distinct matched profiles. Once a scene version is selected, only the personas who continued on that version can enter the next scene. Prior rejected candidates are counterfactuals and do not remove viewers from the selected cut. Record who exited, the cited visual reason, and drop-off by ICP with counts and percentages.
- **Live scores.** Show scene hold (continue votes divided by valid responses on this candidate), scene comprehension (valid answers meeting its stated job divided by valid answers), and cumulative retention (confirmed survivors at the selected milestone divided by the original 1,000). Display missing responses separately from swipe-away votes. Label partial waves provisional and report actual coverage when time expires.
- **Pre-production decision.** Set separate thresholds for hold and comprehension based on the scene job. Before animation, use failed viewers’ reasons to change the still, then rescore it. Show the before-and-after result, including regressions. Before generation, identify where the main message of the brief is delivered. Passing the retention goal requires at least 800 of the original 1,000 simulated viewers to reach that payoff. For the three-scene rehearsal, set a 90% hold threshold for each of the two transitions leading to it. With exactly 900 and then 810 viewers continuing, cumulative simulated retention is 81%. Check comprehension of the payoff separately.
- **Comprehension.** Before generating each candidate, record a neutral question and a rubric for the scene’s job. Keep both fixed across revisions of that scene and keep the answer rubric hidden from viewers. Accept equivalent meanings. The rehearsal comprehension threshold is 80%.
- **Wave completion.** Display hold and comprehension among valid respondents alongside confirmed counts out of all exposed viewers. For a wave of N exposed viewers, a pass requires at least ceil(N × hold threshold) confirmed continuations where hold applies, and ceil(N × comprehension threshold) confirmed correct interpretations. A missing or invalid reply supplies no affirmative evidence. If outstanding responses could still change the result, keep collecting them. If either threshold has become mathematically unreachable, use the available feedback to revise. At timeout, mark an unresolved wave inconclusive and preserve the strongest completed cut.
- **Upstream revision.** If completed results make 800 unreachable, permit one upstream revision per run within the remaining render budget. Use drop-off evidence to choose the edit. Re-evaluate the affected sequence with the correct incoming viewers and recompute downstream totals. Preserve the prior completed cut. At the deadline, export the strongest completed cut and report its measured simulated outcome. A partial wave by itself cannot establish that the target is unreachable.
- **Final video.** Each approved or explicitly retained image must actually condition its corresponding animation. Assemble clips in storyboard order. Check the rendered opening, transitions and payoff for visual drift or continuity breaks, and retain the strongest completed cut under the remaining time budget. Preserve a playable earlier cut if a later render fails.
- **Final screen.** Show the actual count of simulated viewers who reached the predefined payoff during storyboard testing, the original audience size and the measured percentage. Beside it, play the exported cut and show the rendered-video check. Link discrepancies to the scene, its selected still and the corresponding time in the video. Keep the storyboard result attributable to the tested stills.
- **Live display.** Extend the existing run events and polling UI. Show the inferred ICPs and matched personas, active keyframe, expected and received scores, pass line, and pass, retry or override event. Show the rejected and replacement thumbnails side by side with the cited reason. Persist candidate IDs, source persona IDs, scores, thresholds, prompts, timestamps, cost and final choices for replay. Label replay and mock runs distinctly. Only display reactions once they have been returned.
- **Timing.** Three scenes reaching all 1,000 viewers on two candidates each would require up to 6,000 persona-candidate evaluations before any upstream revision and downstream replay. Evaluations can be batched. Benchmark one whole wave including image transfer, inference, validation and display before setting the latency budget. Track separately the number of distinct personas, valid individual responses and model requests.

Save the first playable cut before attempting motion repairs. If an approved visual breaks in animation and time remains for assembly and verification, permit one targeted clip re-render per run. Reassemble, recheck the identified defect and retain the stronger complete cut. Record the choice.

## Testing Decisions

For 100 exposed personas, 85 valid replies and 80 confirmed continuations, display 94.1% respondent hold and 80/100 confirmed. Keep the 90% hold gate pending while enough replies remain. Test the exact passing boundaries of 90 confirmed continuations and 80 correct interpretations, plus timeout and impossible-to-pass cases. Use a fixture with multiple audience segments to verify the opening wave mix and that later waves follow the surviving mix. Test a legible carton on a passing still that becomes unreadable in motion: the final screen should preserve the storyboard result and flag the rendered scene. Use a deterministic fixture to verify wave counts and identities, correct score denominators and progress during voting. Check that 900 then 810 continuing viewers yields 81% cumulative retention, and that 760 surviving a fully evaluated opening can trigger at most one upstream revision. Exercise a high-interest frame that fails its comprehension check, a successful revision and insufficient responses. Verify that the selected version drives animation and that replay reconstructs each decision. Measure live throughput and the full run time on unfamiliar inputs before claiming the 20-minute window is achievable.

## Out of Scope

Individual 24/30 fps encoded-frame regeneration, continuous live access to provider internals, a representative market survey, and claims about measured human retention or conversions.

## Further Notes

First establish that one failed keyframe can be replaced and that its replacement visibly reaches the final video. Then expand to the three-moment story and the presenter view. The earlier local experiment critiques samples after a take has rendered. Treat it as prior work for persona feedback and traces. The proposed pre-animation decision is a new workflow.
