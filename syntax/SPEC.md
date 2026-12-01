# Board syntax — v0

A plain-text format for whiteboard state. It has two jobs:

1. **An LLM reads it** and immediately understands what is on the board and how it is laid out — no spec needed.
2. **A renderer draws it** (our Excalidraw-based viewer), so it carries enough geometry to reproduce the board.

v0 is deliberately small. We will iterate on it against real outputs.

## Example

```
board 1280x800

"System Architecture" @40,30 330x40

rect "Web App" @60,330 180x90 [fill=blue]
rect "Backend" @320,120 520x560 [dashed]
  rect "API Gateway" @360,180 200x80 [fill=violet]
  rect "Auth Service" @600,180 200x80
  rect "Orders Service" @480,420 220x80
ellipse "Postgres" @960,300 200x110 [fill=green]

"Web App" -> "API Gateway" : "HTTPS"
"API Gateway" -> "Auth Service" : "verify JWT"
"Orders Service" -> "Postgres" : "SQL"
```

## Rules

- **Quoted text is exactly what is on the board.** Anything in `"..."` is the literal text (escapes: `\"`, `\\`, `\n`). Everything else is structure.
- **Indentation (2 spaces) means "visually inside".** A child is drawn inside its parent.
- **Order is reading order**: the screen is split into full-width bands top-to-bottom, bands into columns left-to-right (real layout columns become `group`s), then rows within each.
- **Geometry is optional and comes last on a line**: `@X,Y WxH` — top-left corner and size, origin top-left. Converted screens are normalised to a **1000-wide** board (`board 1000x645`), so numbers read as rough thousandths of the width. Omitted → the renderer auto-lays it out.
- **Text is the identifier.** Edges refer to shapes by their quoted label. When that can't work (an endpoint has no label, or two share one), *every* endpoint gets an `#id` instead, so an edge list never mixes the two: `ellipse #n3 "3" ...`, then `#n3 -- #n2`. A `#` followed by a space starts a comment.

## Statements

| Statement | Form | Notes |
|---|---|---|
| Header | `board WxH` | Board size. Optional, first line. |
| Shape | `rect\|ellipse\|diamond\|note\|frame [id] ["label"] [@X,Y WxH] [style]` | The label is the shape's own text. If the shape has children, the label is its title (drawn top-left); otherwise it's centered. |
| Image | `image [@X,Y WxH]` | A photo/illustration. Can contain text drawn over it (indented children). |
| Group | `group [@X,Y WxH]` + indented children | An invisible layout column (e.g. left nav / feed / sidebar). Only structure: nothing is drawn. |
| Icon run | `icons N [@X,Y WxH]` | A row of N icons (toolbars, action bars). |
| Icon | `icon [@X,Y WxH]` | A small symbol. We can't tell *which* symbol without a vision model; position (e.g. just left of a label) carries the meaning. |
| Table | `table [@X,Y WxH] cols X1,X2,… [grid] [header] [size=N]` + indented rows `"a" \| "b" \| ""` | Rows and columns of cells, exact. `cols` are the column x positions; rows are spaced evenly over the height. `[grid]` = drawn with rules (spreadsheet-style), `[header]` = first row is a header. In the live stream a changed cell names its row and column: `~ "$410,000" -> "$520,000" (row "Marketing", col "Tools")`. |
| Code | `code [@X,Y WxH] [from N]` + indented quoted lines | A code block: exact lines, indentation kept (leading spaces inside the quotes). `from N` = the first line number when the editor shows a gutter. Detected from line-number gutters, or from several signals together (code characters/keywords, monospace, a tinted panel). |
| Text | `"text" [@X,Y WxH] [style]` | Free text. Font size is implied by height ÷ lines. |
| Edge | `A -> B [: "label"] [style]` | `->`, `<-`, `<->` arrows; `--` plain line. `A`/`B` are a quoted label or an `#id`. `[guess]` = inferred from a label sitting between two shapes (the line itself wasn't seen; direction unknown). |
| Comment | `# ...` | Ignored. |

**Style** is an optional bracket list: `[fill=blue stroke=red dashed]`.
Text flags: `[?]` (OCR wasn't confident: treat the quoted text as approximate), `[badge=N]` (a small count next to it, e.g. unread notifications), `[bold]` (heavier strokes than the screen's normal text, often meaning selected/active or a heading) and `[icon]` (an icon sits just left of the text, as in nav menus).
Colors are names — `black gray red pink violet blue cyan teal green yellow orange` — or hex `#rrggbb`.

## Whiteboard kinds and the layout contract

Two shapes exist mainly for whiteboards that people and agents write:

| Statement | Form | Notes |
|---|---|---|
| Note | `note #id "text" @X,Y WxH [fill=…]` | A sticky note: text top-left, wrapped. For definitions and explanations. Yellow unless `fill=`. |
| Frame | `frame #id "Title" @X,Y WxH` | A titled section. Its title is drawn in the 24 px strip just above its top edge; it holds whatever lies inside it (moving it moves them). |

Text can carry an id (`#note1 "text" @…`), and `[size=N]` fixes a font size.

**The layout contract**: how a board renders, so whoever writes it knows what
will be seen (`viewer/src/board/layout.ts` implements it; the renderer and the
layout check both use it):

- **Nothing renders outside its box.** Text is wrapped to its box's width and
  shrunk until it fits (labels from 20 px, notes from 16 px, free text from its
  height, edge labels 14 px; `[size=N]` fixes it). A box that is too small
  gives tiny text, never a bigger box.
- **Room for a label**: rect and note = the box minus 10 px (notes 20 px);
  ellipse = about 71 % of width and height; diamond = half of width and height.
  Short labels or big shapes for ellipses and diamonds.
- **Edges** are straight, border to border on the line between the two
  centres, label at the middle; they cross whatever lies between.
- **Sizes**: text is about 7–8 px per character and 20 px per line at 14–16 px.

`checkBoard` reports what breaks the contract in a reader's eyes, each with a
size that would fix it: text squeezed below 11 px or not fitting, overlapping
elements, elements sticking out of a frame or covering its title, elements off
the board's width, edge labels longer than their arrow, edges running through
other shapes. Agents get these after every whiteboard edit, and can look at the
board (`whiteboard_view`).

## Geometry levels

The converter can write three levels (`--geometry`):

- `full` (default): every element has `@X,Y WxH`. Needed to render the board faithfully.
- `boxes`: only shapes, tables and groups keep geometry; text and icons rely on nesting and order. About a third fewer characters.
- `none`: structure and text only. Lightest; what an LLM usually needs to *understand* a screen.

## Example: a converted UI fragment

```
rect @2,52 168x572
  icon @18,75 19x18
  "Overview" @39,72 81x22
  icon @17,110 25x19
  "Reports" @37,107 64x22
rect @202,266 750x312 [stroke=gray]
  "Recent orders" @219,281 124x20
  table @213,323 554x180 cols 214,323,527,698 [size=17]
    "Order" | "Customer" | "Amount" | "Status"
    "#1042" | "Jane Cooper" | "$120.00" | "Shipped"
```

## Live stream (video / screen capture)

A changing screen becomes a stream of timestamped events:

```
@00:00 KEY
board 1000x625
… full snapshot …

@00:03 Δ
~ "$48,210" -> "$49,105"
@00:06 Δ
+ row "#1043" | "Robert Fox" | "$310.00" | "Pending"
@00:09 Δ
~ "Pending" -> "Shipped" (row "#1041")
```

- `KEY`: a full snapshot (first frame, or when so much changed that a list of changes would be harder to read).
- `Δ`: only what changed. `~ old -> new` changed in place (a table cell names its row), `+` added (printed with its position), `-` removed, `>` moved (new position). Edges appear as `+`/`-` edge lines.
- Seconds where nothing changed produce nothing. Icons, icon runs and groups aren't announced.
- A change is announced only if it still holds in a second frame shortly after (default 0.5 s): a cursor crossing a label or a card mid-drag is never announced.
- Consumers can always read the current full state (`state.board`), so nobody has to replay deltas.
- A live capture (`capture/`, macOS) adds what was said, in time order with the board events:
  `@00:12 SAY them "Let's ship the release on Friday."` — `them` = the call's audio, `me` = the microphone.

## Open questions (to iterate on)

- Should geometry be absolute, or relative to the parent? Relative may read better for nested content.
- Are coordinates useful to the LLM at all, or should we add position words (`@top-left`)?
- Container title: label vs. first child text — the vision pipeline can't always tell them apart.
- Font size / emphasis: is height enough, or do we want `[size=28]` / `[bold]`?
- Stable ids for deltas (once video arrives).
