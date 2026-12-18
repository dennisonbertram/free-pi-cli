# Common design failures: check every part against each

## Typography
- **Too many sizes.** A component should use two or three sizes from the type scale, no more. Every size used must be a token.
- **Text too small for a phone.** Body text under 13 px and secondary text under 12 px get hard to read on a phone. Tap targets need text that is readable at arm's length.
- **Weight doing the work that size or colour should.** Bold everywhere flattens the hierarchy. Use one heavy element per group, usually the title or the primary button.
- **Line height.** Tight line height on wrapped text looks cramped (aim for about 1.3–1.5 on body text). Loose line height on single-line labels makes stacked labels drift apart.
- **Truncation.** Check every truncated string with `scrollWidth > clientWidth`. An ellipsis on the key word ("or a new charac…") means the layout is wrong, not the copy.
- **Orphans and awkward wraps.** A single word on the last line, or a label that wraps at one width but not another.
- **Inconsistent case and punctuation** across sibling labels (Title Case next to sentence case, trailing periods on some items only).

## Spacing and white space
- **No rhythm.** Gaps between sections should come from one scale and repeat: 16, 16, 16, not 14, 18, 12. Measure every gap between sections.
- **Cramped.** Text touching the edge of its container, or less padding than the gap between items, so the container feels tight.
- **Too much.** Large empty areas that separate things that belong together, or that push the main action below the fold on a phone.
- **Proximity.** A label must sit closer to the thing it labels than to anything else. A caption closer to the next row than to its own photo reads as belonging to the wrong item.
- **Uneven padding.** The left padding differs from the right, or the top from the bottom, with no reason.

## Alignment and indentation
- **Centring.** Measure the space on both sides of every centred element and container (left vs right, top vs bottom). Compare `left` with `viewportWidth - right`. A difference of more than 1 px is visible. Do this at every width, because an element centred on desktop is often pushed to one side on a phone by a fixed margin, a scrollbar or a max-width.
- **Edge-to-edge on phones.** At phone width, a card should either fill the column with equal side margins or line up with the text column. A fixed max-width that leaves a gap on one side only is a defect.
- **Shared edges.** Text, inputs, dividers and buttons in one column should share the same left edge. Check the x-values: a 2 px offset is visible.
- **Captions flush with their image.** Text under a photo should align to the photo's edge, not be nudged in by a stray padding.
- **Indentation means nesting.** Only indent something that is a child of what is above it. An indent with no parent looks like a mistake; a child that is not indented looks like a sibling.
- **Vertical centring.** In a row, the icon, text and button should share one centre line. Compare the vertical centres.
- **Baselines.** Text in neighbouring elements of different sizes should sit on the same baseline when they are read as one line.
- **Grid consistency.** Tiles in a grid should have equal widths, equal gaps across and down, and equal caption heights, so rows stay level.

## Visual hierarchy
- **One primary action** per card or screen. Secondary actions should be quieter: outline, text link or muted colour.
- **Weight matches importance.** The thing the user must decide should be the most prominent part. Filters, sort menus and settings should be quieter than the choices themselves.
- **Box in a box.** A bordered or filled panel inside a bordered card adds noise. Prefer spacing, a divider, or no container.
- **Repeated information.** The same fact shown twice (a heading repeated inside the card, a "Selected: X" line under a selected X).
- **Progressive disclosure.** Rarely used controls (all filters, every option) belong behind "See all" or similar, not in the first view.

## Legibility and the subject
- **Never put text over the subject.** Names, badges or gradients over a face or product hide what the user is choosing. Put captions below the image.
- **Crop for the subject.** Portraits need `object-position: top` (or similar) so faces are not cut off. Check that every image's subject is fully visible at the smallest width.
- **Contrast.** Text and its background must meet WCAG AA (4.5:1 body, 3:1 large text). Check muted text on tinted surfaces and text on images.
- **Selected state readable without colour.** Use a ring plus a check, not a colour shift alone.

## Border radii
- **Radius must fit the size.** A large radius on a small element turns it into a circle or pill when it should be a rounded rectangle. A 24 px radius on a 40 px tile looks like a capsule. Scale the radius to the element.
- **Nested radii.** An inner element's radius should equal the outer radius minus the padding between them. A same-radius child inside a parent looks pinched at the corners.
- **One family per role.** Inputs, dropdowns and buttons that sit together should share a shape (all pills, or all the same rounded rectangle). Mixed shapes in one row look unfinished.
- **Rings and focus outlines** should follow the element's radius, and an offset ring needs the offset colour to match the surface behind it.

## Consistency across states and widths
- **Every state uses the same layout.** Hover, selected, expanded and answered states should not shift other elements by a few pixels.
- **Phone width.** Chips should wrap (or scroll with a visible cue). Nothing should overflow horizontally, and nothing should stack into an unreadable column.
- **Dark and light.** Borders and muted text that work in one theme often disappear in the other.
- **Hard-coded values.** Colours, sizes and radii that are not tokens drift from the rest of the product. Replace them with the project's tokens.

## Copy inside the layout
- **Labels short enough for a phone.** "Home & Food (8)" becomes "Home". Counts belong in "See all 30", not on every chip.
- **Names that are understood by a first-time user**, the same name for the same thing everywhere, and no internal jargon.
