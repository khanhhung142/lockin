# UI gate

A UI ticket is not `done` when the fields merely exist.
It is done when it is **correct AND readable**.
All fields present but visually cluttered is a gate failure, not a pass.

Run this gate inside the implementer subagent, before it reports done. Two parts:

## 1. Design quality (the anti-clutter gate)

If the feature dir has a `design-rules.md` (or the spec names one), it is the contract - enforce it. Otherwise invoke the `ui-ux-pro-max` skill and apply its standards (`design-taste-frontend` stays available as `/design-taste-frontend` for a landing or marketing page).

The ticket fails the gate unless the screen passes all of:

- **Hierarchy**: one clear primary action/number per view; secondary info visually subordinate (size, weight, colour), not competing. A wall of equal-weight fields is a fail.
- **Grouping & spacing**: related fields grouped with whitespace; unrelated ones separated. No dense uniform grid of inputs.
- **Progressive disclosure**: detail that isn't needed at a glance moves to a drill-through / secondary screen with a link, not crammed onto the main view.
- **Consistency**: matches the existing screens' tokens - spacing scale, type scale, colours. No new ad-hoc styles.
- **States**: empty, loading, and error states exist and are not ugly.

## 2. Visual verify - inside the ticket, not trailing it

- Screenshot the screen you changed where your change shows, and compare it to the wireframe/design frame for this ticket. Be picky about pixels. Pick the views from what you changed, not a fixed matrix:
  - copy or strings: each locale the app ships, at desktop width;
  - layout, spacing or wrapping: desktop (1440px) and phone (390px);
  - anything whose fit depends on text length (axis or tick labels, label collisions, wrapping, truncation, overflow): every locale the app ships, a width sweep from the narrowest supported width to 1440px (about every 40px), and the longest content the data allows; measure the boxes in the browser (`getBoundingClientRect`, a gap or overflow assert) instead of judging two screenshots.;
  - colour, borders or a new style: light and dark;
  - otherwise: desktop, light, the default locale.
- A fix round or a polish ticket proves only the case its box names: the screen it changed, the default locale plus the longest one, and the width it broke at.
  The full locale and width matrix of the views above runs once, in the final suite (step 5.5), not again in every fix round.
  Write that light set into `tests.sh` yourself; the orchestrator never edits `tests.sh`.
- The screen runs on the ticket's own mock if the real backend isn't ready yet - do the mock-based visual check now; leave only the real-backend smoke for when the backend half lands, and note it explicitly as the one deferred criterion.
- Any mismatch or clutter = fix before reporting done. Do not defer visual fixes.
