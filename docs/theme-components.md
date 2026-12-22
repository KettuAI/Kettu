# Theme Components Reference

<!-- Written from src/shared/theme-components by reference.test.ts. After changing a component, run
     `pnpm vitest run src/shared/theme-components/reference.test.ts -u`. -->

A format 2 theme can draw parts of the interface itself. For each part it holds `components/<part>.html`, a template, and `components/<part>.css`, its style. Kettu fills the template with the part's data, keeps the style to that part, and still does everything a press does. A template to start from stands with each part below, with its style next to it in Kettu's source under `src/shared/theme-components/kettu/`. A part a theme leaves out is drawn by Kettu, and so is one whose template has a mistake; Kettu names the file and the line.

```html
<div class="deck">
  <k-each of="limits" as="limit">
    <div class="dial" k-action="usage" data-level="{limit.level}">
      <k-ring value="{limit.used / 100}" size="38" width="4" level="{limit.level}" />
      {limit.label} {limit.used | percent}
    </div>
  </k-each>
  <span k-if="cache.state == 'ending'">{cache.left | clock}</span>
</div>
```

## Templates

- **`{…}`** in text and attributes shows a value. Paths (`cache.left`, `limits[0].used`), numbers, `'text'`, `+ - * / %`, `== != < > <= >=`, `&& || !`, `a ? b : c`, and formats after `|`. A missing value shows nothing.
- **`k-if="…"`** on any element shows it only while the expression holds.
- **`k-each of="…" as="…"`** repeats what is in it.
- **`k-action="…"`** makes an element do what the part offers under that name. On anything but a `<button>` Kettu adds the role and the keys. A menu's own element also has `data-popup-open` while it is open.
- **`k-fold="1"`** hides an element while there is no room for all of it, `1` first.
- **Elements** are the usual ones of text and layout, `button`, `img` with a `src` in the package's `assets/`, and SVG shapes. There is no script, no link, no form field and no address outside the package. `style` takes no `url()`.
- **Styles** match only inside the part, and `:scope` is the element around it, which has `data-mode="light"` or `"dark"`. Animations keep to the part too. Use Kettu's tokens, such as `var(--ink)`, so one template suits light and dark, and `var(--ui-scale)` to follow the user's interface size.
- Every part also has `lang` (language of the interface, such as `en` or `zh-CN`) and `mode` (`light` or `dark`).

### Formats

| Format | What it makes |
| --- | --- |
| `percent` | `62` → `62%`; `percent(1)` keeps one decimal |
| `round` | `81.6` → `82`; `round(1)` keeps one decimal |
| `number` | A count in full, `84200` → `84,200` |
| `tokens` | A count of tokens, short, in the unit the user chose: `84.2K` |
| `money` | US dollars: `$4.20` |
| `bytes` | A size: `1.2 MB` |
| `clock` | Seconds as a clock: `4:32`, `1:02:03` |
| `span` | Seconds in their two largest units: `5d 19h` |
| `short` | Seconds in the largest unit alone: `5d` |
| `time` | A moment as the time of day: `14:32` |
| `date` | A moment as a day: `Dec 21` |
| `ago` | A moment as how long ago: `12 min ago` |
| `upper` | In capitals |
| `lower` | In small letters |
| `min` | `min(100)`: at most 100 |
| `max` | `max(0)`: at least 0 |
| `repeat` | `'▮' \| repeat(8)`: the text eight times |
| `pad` | `pad(3)`: at least three characters, filled at the front |
| `cut` | `cut(12)`: at most twelve characters, with `…` |
| `join` | `names \| join(' · ')`: a list as text |

### Ready-made shapes

| Element | Attributes | What it is |
| --- | --- | --- |
| `<k-icon>` | `name`, `size`, `width` | An icon by its Hugeicons name, such as `Timer02`; `width` is its stroke |
| `<k-ring>` | `value`, `size`, `width`, `gap`, `level` | A ring filled to `value`, 0 to 1; `gap` leaves it open at the bottom |
| `<k-bar>` | `value`, `width`, `height`, `level` | A bar filled to `value`; without a `width` it takes the room there is |
| `<k-steps>` | `value`, `count`, `level` | `count` blocks filled to `value` |
| `<k-arc>` | `value`, `size`, `width`, `level` | A half circle filled to `value` |
| `<k-spark>` | `values`, `width`, `height` | A line through a list of numbers |
| `<k-space>` | – | Takes the room left over in a row |
| `<k-part>` | `name`, `size` | Places a part Kettu draws itself, listed with each component |
| `<k-each>` | `of`, `as` | Repeats what is in it for each entry of a list, with `index`, `first` and `last` |

`level` is `ok`, `mid`, `high` or `full`. Colors are `--k-ok`, `--k-mid`, `--k-high`, `--k-full` and `--k-track`, which a theme sets on any element around them.

## Composer

### `composer.foot`

The row under the composer: place, branch, speed, cache, limits and context.

| Field | Type | What it is |
| --- | --- | --- |
| `project` | text | Name of the project; missing in a session without one (may be missing) |
| `host` | text | Name of the computer when it is another one (may be missing) |
| `branch` | group | Branch the session works on, and what changed on it (may be missing) |
| `branch.name` | text | Its name |
| `branch.changed` | number | Files changed and not committed |
| `branch.added` | number | Lines added in them |
| `branch.removed` | number | Lines removed in them |
| `branch.ahead` | number | Commits not pushed |
| `branch.behind` | number | Commits not pulled |
| `error` | text | What went wrong with the last message (may be missing) |
| `running` | flag | Whether the agent is working |
| `speed` | group | Output speed, once a reply was measured (may be missing) |
| `speed.rate` | number | Tokens per second of the latest reply |
| `speed.recent` | numbers | Tokens per second of the latest replies, oldest first |
| `cache` | group | Prompt cache, for agents that tell when it ends (may be missing) |
| `cache.state` | text | `warm`, `ending` or `expired` |
| `cache.left` | number | Seconds left |
| `cache.ttl` | number | Seconds it lasts in all |
| `cache.tokens` | number | Tokens in the cache |
| `limits` | list | Plan limits of the account in use |
| `limits[].id` | text | Window, such as `five_hour` |
| `limits[].label` | text | Name of the window in the language of the interface |
| `limits[].used` | number | Percent used, 0 to 100 |
| `limits[].left` | number | Percent left, 0 to 100 |
| `limits[].level` | text | `ok`, `mid`, `high` or `full` |
| `limits[].reached` | flag | Whether nothing is left |
| `limits[].resetsIn` | number | Seconds until it resets (may be missing) |
| `limits[].resetsAt` | number | When it resets, in milliseconds (may be missing) |
| `tightest` | group | The limit with the least left (may be missing) |
| `tightest.id` | text | Window, such as `five_hour` |
| `tightest.label` | text | Name of the window in the language of the interface |
| `tightest.used` | number | Percent used, 0 to 100 |
| `tightest.left` | number | Percent left, 0 to 100 |
| `tightest.level` | text | `ok`, `mid`, `high` or `full` |
| `tightest.reached` | flag | Whether nothing is left |
| `tightest.resetsIn` | number | Seconds until it resets (may be missing) |
| `tightest.resetsAt` | number | When it resets, in milliseconds (may be missing) |
| `context` | group | Context window (may be missing) |
| `context.used` | number | Tokens used |
| `context.size` | number | Tokens it holds |
| `context.percent` | number | Percent used, 0 to 100 |
| `context.level` | text | `ok`, `mid`, `high` or `full` |
| `hit` | number | Percent of the latest request read from the cache (may be missing) |
| `accounts` | list | Every account with plan limits, the one in use first |
| `accounts[].name` | text | Name of the account or its agent |
| `accounts[].agent` | text | Agent, such as `claude-code` |
| `accounts[].plan` | text | Plan, such as `Max` (may be missing) |
| `accounts[].current` | flag | Whether this session uses it |
| `accounts[].used` | number | Percent used of its tightest limit |
| `accounts[].left` | number | Percent left of its tightest limit |
| `accounts[].level` | text | `ok`, `mid`, `high` or `full` |
| `accounts[].resetsIn` | number | Seconds until that limit resets (may be missing) |

| Action | What a press does |
| --- | --- |
| `usage` | Opens the context window and the plan limits |
| `cache` | Opens the prompt cache |
| `speed` | Opens the output speed |
| `limits` | Opens the usage page at the plan limits |

| Part | What Kettu draws |
| --- | --- |
| `place` | Computer and project, with their menus |
| `branch` | Branch or worktree, with its menu |
| `agent` | Mark of the agent |

| Layout | Values |
| --- | --- |
| `at` | `composer`, `window.bottom` |
| `show` | `false` leaves it out |

To start from:

```html
<div class="row">
  <k-part name="place" />
  <k-part name="branch" />
  <span class="error" k-if="error" role="alert" title="{error}">{error}</span>
  <k-space />
  <button class="link" k-if="speed" k-action="speed" k-fold="2">
    <k-icon name="DashboardSpeed02" size="13" />
    <span>{speed.rate | round}<small> tok/s</small></span>
  </button>
  <button class="link" k-if="cache" k-action="cache" data-state="{cache.state}">
    <k-icon name="Timer02" size="13" />
    <span k-if="cache.state != 'expired'">{cache.left | clock}</span>
  </button>
  <button class="link" k-if="context || tightest" k-action="usage">
    <span class="hit" k-if="hit" k-fold="1"
      ><k-icon name="Database01" size="12" />{hit | percent}</span
    >
    <span class="limit" k-if="tightest" data-level="{tightest.level}" k-fold="3">
      {tightest.label}
      <k-bar value="{tightest.used / 100}" width="28" level="{tightest.level}" />
      {tightest.used | percent}
    </span>
    <span class="context" k-if="context" data-level="{context.level}">
      <k-ring value="{context.percent / 100}" size="14" level="{context.level}" />
      {context.percent | percent}
    </span>
  </button>
</div>
```
