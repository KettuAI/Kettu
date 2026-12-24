# Theme benchmark

Measures what a theme costs. It runs the same work in Kettu twice, with the built-in theme and with yours, and shows the difference: at rest, under the pointer, while typing, opening sessions, streaming a reply and scrolling.

```sh
node run.mjs path/to/my-theme
```

You need Node.js 22 or later and an installed Kettu. `run.mjs` is the whole tool and uses nothing from npm, so you can download that one file and run it beside your theme.

Kettu opens in a window of its own, with a temporary home folder, temporary data and a scripted agent. No account and no model is used, and your own Kettu, its sessions and its themes are left alone. Everything temporary is deleted at the end. A run takes about three minutes; `--rounds 1` gives a rough answer in about one. Leave the window in view and close other heavy programs while it runs.

| Option                        | What it does                                                                |
| ----------------------------- | --------------------------------------------------------------------------- |
| `--rounds 3`                  | How often each theme is measured. The table shows the medians.              |
| `--sidebar classic\|activity` | Which sidebar to measure. Try both.                                         |
| `--mode light\|dark`          | Which mode to measure.                                                      |
| `--app <executable>`          | Another Kettu, when it is not in the usual place.                           |
| `--json <file>`               | Saves every number, to compare two versions of your theme.                  |
| `--strict`                    | Ends with an error when something is slow, for a check that runs by itself. |

## Reading the table

`Over` is how much your theme adds to the built-in one. The computer matters less that way, but numbers from two computers still do not compare.

| Row                         | What it measures                                                                             | Good up to | Slow past |
| --------------------------- | -------------------------------------------------------------------------------------------- | ---------- | --------- |
| New session page, idle      | Processor time of the page and of drawing while nothing happens, in percent of one core      | +4 %       | +12 %     |
| Conversation, idle          | The same with a conversation open                                                            | +2 %       | +8 %      |
| Pointer over the sidebar    | Work for one move of the pointer from row to row                                             | +1 ms      | +4 ms     |
| Typing in the composer      | Work for one key                                                                             | +1.5 ms    | +5 ms     |
| Opening a session           | From the press to the frame that shows it                                                    | +15 ms     | +50 ms    |
| Reply streaming in          | Processor time while a reply arrives                                                         | +6 %       | +20 %     |
| Scrolling a conversation    | Work for one turn of the wheel                                                               | +1 ms      | +4 ms     |
| Late frames while scrolling | Frames that came half a frame late or more                                                   | +3 %       | +10 %     |
| Graphics memory of the page | Layers kept for drawing, in a 1300 × 816 window at 2x, where a layer of its size takes 16 MB | +17 MB     | +68 MB    |

`good` is a difference nobody notices, `fair` is worth a look, and `slow` is one people feel. `unsure` means the rounds differ more among themselves than the two themes do: run it again with less open, or with more rounds.

Below the table are your theme's slowest selectors, with how often each was tried and how often it matched, and hints on what was found.

## Common causes

- **An animation that never ends** keeps the page drawing for as long as it is open, however small it is. Let it end after a while, or run it only on hover. Animate `transform` and `opacity`; animating `background-position`, a size, a shadow or a filter is far more work.
- **Container units** (`cqw`, `cqi`) in or around the composer make each key take several style passes. Use a fixed size with a few `@container` steps.
- **Large layers**: an animated or `will-change` element as large as the window takes 16 MB in this window and more in a larger one. Keep them few, and drop `will-change` when nothing moves.
- **A round clip with corners that differ**: `overflow: hidden` or `clip` with a `border-radius` such as `0 0 12px 0` takes a mask as large as the element for each part in it that scrolls. Give all four corners the same radius, or round the part inside instead.
- **A shadow or an outline drawn over the page**, such as an `::after` over the whole window, becomes a layer of its own. Draw it behind the page with `z-index: -1`.
- **`backdrop-filter`** over something that changes or scrolls is drawn again for every frame.
- **Broad selectors**: one that ends in `*`, a tag name or a long `:not()` is tried on every element. End it in the slot, region or class it is for.
- **`:has()`** high in the page is checked again whenever something below it changes. Put it on the smallest element that works.
