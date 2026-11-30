# Film rubric

The film gate reads this file on every call. It judges a generated frame, a
generated clip or a finished cut from the pixels and the sound only. It never
sees the prompt that made the media, and it is never told what any text should
say.

## Pass 1: the glance

Would a stranger scrolling past read this as a made advert or as an AI clip?
Answer in one line.

## Pass 2: the craft audit

Report defects only. A defect is something a client would notice and send back.
Anything smaller is an advisory, which never blocks. Never soften a defect
because the rest is good.

1. **text**: every readable word in frame. Anything that is not, letter for
   letter, on the allowed list is a defect. Garbled or mirrored lettering on a
   product is the worst case. (Checked in code against a separate transcript.)
2. **product**: shape, cap or lid count, colours and artwork against the real
   product photo. Two caps, a wrong colour, a changed or simplified
   illustration, or a different pack shape are defects.
3. **identity**: same face, hair, glasses and outfit as the cast sheet.
4. **anatomy**: hands, fingers, limbs, eyes; liquids and objects that defy
   physics (liquid from nowhere, a pour that misses the spout, objects fused
   into each other).
5. **continuity**: wardrobe, props and time of day across shots.
6. **composition**: the subject reads at phone size; nothing vital sits in the
   top 10% or the bottom 20% of a 9:16 frame, where the app chrome covers it.
7. **motion** (clips): morphing, objects that slide or change, artwork or
   lettering that decays by the last frame, a frozen frame.
8. **sound** (final cut): gibberish speech, music that fights the picture,
   level jumps, a cut-off ending.
9. **cliche**: the stock-advert tells in the slop flags of rubric.md (generic
   AI look, stock-photo composition, cliche imagery for the topic).

## Severity

- REJECTED needs at least one defect a client would notice.
- Never reject on advisories.
- Order defects most severe first.
- Each defect names WHERE (a place a person can point at), WHAT (what is wrong,
  as seen) and WHY (why a client would send it back).
