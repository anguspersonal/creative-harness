# Short-form video playbook · prototype scope

## Problem Statement

A director can write “make the hook stronger” for almost any brief. The team needs specific creative choices it can trace to a source, apply to a scene and evaluate on the resulting video.

## Solution

Maintain a curated bank of short-form tactics from sources the team selects. Before storyboarding, retrieve up to three relevant tactics. Give the director the source, the circumstances where the tactic applies and a concrete way to try it. Let the synthetic audience describe what it actually sees.

## User Stories

1. As a researcher, I want to add an article or video with its author, link and passage or timestamp so another teammate can check my interpretation.
2. As a creative lead, I want to distinguish a marketer’s opinion, a campaign case study and a controlled test so I can interpret the evidence.
3. As a director, I want to find tactics by objective, audience context and story moment so the guidance suits the brief.
4. As an editor, I want to know what observable change a tactic suggests so I can apply it to a shot.
5. As a presenter, I want to connect a source to the resulting scene and audience reaction so the creative decision is visible.
6. As an operator, I want the run to finish when the bank has no relevant entry so a new category still works.

## Implementation Decisions

- Curate and pin the team-supplied source bank before the demo. During each run, select only from that snapshot. If no entry fits, record the reason and proceed directly from the brief. Each entry has a stable ID, author, URL, locator, paraphrased tactic, applicable context, evidence type and a visible example. Assign tags such as opening hook, curiosity, pacing, transition or payoff. Record claimed metrics only with the source’s population, platform and measurement window when available.
- Select zero to three entries using the supplied brief and supporting research, generated persona profiles and desired viewer action. Cite a brief detail and a relevant persona motivation or barrier in the fit rationale. Explain why the tactic might hold attention, which viewers may react differently and what audience result would weaken that hypothesis. Record each ID and a short fit reason. Where advice conflicts, choose the entry with the closest applicable context and explain the choice. Pin the entries used by a run for replay.
- Give selected tactics to the storyboard writer. Attach a tactic to a specific shot or transition with an observable intention. For example, “open on the result” could mean starting with a finished café-style drink on a recognizably domestic counter. This example is illustrative until the team supplies a source.
- Give audience reviewers neutral questions such as “Where is this happening?” Keep the tactic, persuasive rationale and expected answer out of the reviewer prompt. Display the source, creative choice and feedback together after judgement.
- Treat attention and retention tactics as hypotheses. Actual retention requires playback analytics from human viewers.

## Testing Decisions

Through the existing brief-to-run entry point, supply a fixture bank with a relevant tactic, an irrelevant one and two conflicting entries. Verify that every selected ID exists, the run gives its fit reason, and the storyboard visibly applies the selected tactic. Inspect the reviewer inputs for leakage of the expected answer. Repeat with an empty bank and check that a playable video and trace still result.

## Out of Scope

Automated web crawling, ranking marketers by follower count, model training and measuring social-platform retention during the hackathon.

## Further Notes

The team supplies the first source links. The hackathon demo needs one decision that is easy to audit from source to scene. [Visual storyboard PRD](visual-storyboard-prd.md)
