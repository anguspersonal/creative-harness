# Visual storyboard and scene generation · prototype scope

## Problem Statement

The current harness submits one starting image and a written shot list for a whole take. When one scene misses the brief, the team needs a way to revise that scene before paying to animate it.

## Solution

Write the whole story first. Generate one editable still per scene, show it in the storyboard and submit it for audience review. Animate each selected still with its scene’s motion instructions. Assemble the clips into a single playable cut.

## User Stories

1. As a director, I want the opening, development and payoff planned together so the final piece tells one story.
2. As a creative lead, I want to see each scene’s purpose, duration and intended action before rendering so I can follow the creative choices.
3. As an editor, I want the same character, product and setting to stay recognizable across shots where the story requires continuity.
4. As a presenter, I want original and revised scene images side by side so viewers can identify exactly what changed.
5. As an operator, I want only the failing scene regenerated so approved work and the time invested in it are preserved.
6. As a judge, I want the chosen still to drive the matching clip so the storyboard decisions are visible in the delivered video.
7. As a submission owner, I want a playable final cut and an auditable trace so I can submit both on time.

## Implementation Decisions

- A scene is one story moment. A keyframe is the editable still that anchors its animation. Propose three scenes for the rehearsal. Each scene has a stable ID, purpose, intended viewer takeaway, duration, starting composition, motion direction and optional playbook reference.
- Write the complete scene order before generating stills. Reuse the winning concept and its visual references. Give each new scene relevant earlier accepted stills and continuity instructions for the product, palette and recurring subjects.
- Before generating the still, give each scene a stated job, a neutral comprehension question and an answer rubric that accepts equivalent meanings. Keep the question and rubric fixed across candidate versions. Render its candidate still and show it to the synthetic audience. Show the simulated continue-watching score and separate comprehension result before deciding whether to regenerate or advance. Use the departing personas’ reasons to target the edit. Compare both versions on the same exposed viewers before locking the selection. Carry forward the continuing viewers from the selected version. Store the chosen version and whether it passed or was retained under the deadline rule. Lock the selection before advancing. The run may reopen one upstream scene within budget if the payoff target becomes unreachable. Re-evaluate the affected sequence before using its revised scores or clips.
- Submit each selected still as its clip’s starting image. Record the mapping from scene to candidate to clip. Choose scene lengths supported by the configured model during rehearsal. Assemble clips in storyboard order with consistent dimensions, playback format and an intentional audio transition between clips.
- Show actual progress as scene images, reviews and clips arrive. Check the assembled cut for timing, visual continuity, intelligible audio and a clear payoff. Show that check beside the storyboard prediction, with a timecode for any discrepancy between an approved still and its animated scene. Preserve the strongest completed playable cut if a later render fails. Mark a run with no playable cut as incomplete.

Save the first playable cut before attempting motion repairs. If an approved visual breaks in animation and time remains for assembly and verification, permit one targeted clip re-render per run. Reassemble, recheck the identified defect and retain the stronger complete cut. Record the choice.

## Testing Decisions

Exercise the normal run entry point with a scripted three-scene storyboard. Force the middle scene to retry. Verify that the opening image is preserved, the replacement image drives the middle clip, and the final timeline contains all three clips in order. Inspect the saved MP4 and trace in the timed rehearsal. Cover clip failure and an expired retry budget. The existing mock video tests are the starting point for these checks.

## Out of Scope

An interactive timeline editor, editing individual encoded frames and unlimited scene retakes.

## Further Notes

For the Minor Figures rehearsal, one possible story moves from a café drink to recreating it at home. Let the director choose the actual treatment from the supplied brief. Approval thresholds and retry decisions belong to the [audience PRD](live-audience-prd.md). Creative guidance comes from the [short-form playbook](short-form-playbook-prd.md).
