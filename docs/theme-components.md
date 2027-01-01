# Theme Components Reference

<!-- Written from src/shared/theme-components by reference.test.ts. After changing a component, run
     `pnpm vitest run src/shared/theme-components/reference.test.ts -u`. -->

A format 2 theme can draw parts of the interface itself. For each part it holds `components/<part>.html`, a template, and `components/<part>.css`, its style. Kettu fills the template with the part's data, keeps the style to that part, and still does everything a press does. A template to start from stands with each part below, with its style next to it in Kettu's source under `src/shared/theme-components/kettu/`. A part a theme leaves out is drawn by Kettu, and so is one whose template or style has a mistake; Kettu names the file and the line.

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
- **What `|` applies to** is all of the expression before it: `a + b | round` rounds the sum.
  - After `a ? b : c` that is the whole choice, whichever side it takes: `{cache.left ? cache.left : cache.ttl | clock}` shows either one as a clock.
  - Between `?` and `:` it is that side alone: `{cache.left ? cache.left | clock : 'none'}` leaves `none` as it is (from 0.1.99; before, put that side in parentheses).
  - For the last side alone, use parentheses: `{cache.state == 'ending' ? 'soon' : (cache.left | clock)}`.
- **`k-if="…"`** on any element shows it only while the expression holds.
- **`k-each of="…" as="…"`** repeats what is in it. It draws nothing itself and takes only `of`, `as` and `k-if`: put `class`, `k-action` and the like on the element inside (from 0.1.100 the check names what else stands on it; an installed theme is still drawn as before).
- **`k-action="…"`** makes an element do what the part offers under that name. On anything but a `<button>` Kettu adds the role and the keys. A menu's own element also has `data-popup-open` while it is open.
- **`k-fold="1"`** hides an element while there is no room for all of it, `1` first.
- **Elements** are the usual ones of text and layout, `button`, `img` with a `src` in the package's `assets/`, and SVG shapes. There is no script, no link, no form field and no address outside the package. `style` takes no `url()`.
- **Styles** match only inside the part, and `:scope` is the element around it, which has `data-mode="light"` or `"dark"`. Around a row, a button or a tab it is that control itself, with its states, such as `:scope:hover`, `:scope[data-popup-open]` while its menu is open, and one attribute for every flag that holds: `current` is `:scope[data-current]`. Animations keep to the part too: name them with no keyword of `animation`, such as `ease` or `none`, which CSS reads as that keyword. Their steps write no text (from 0.1.99). Use Kettu's tokens, such as `var(--ink)`, so one template suits light and dark, and `var(--ui-scale)` to follow the user's interface size.
- **`@property`** holds for the whole page, so a part may only register names that start with its own prefix: `--kc-`, the part with `-` for each `.`, and `-`, such as `--kc-composer-foot-turn` in `composer.foot.css`. Any other name counts as a mistake in the style, and Kettu draws the part (from 0.1.99). A property that is only set needs no such name.
- **The check** runs when a theme is installed, before it is published and again before a part is drawn. It names the file and the line, and leaves out only the part with the mistake.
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

The row under the composer: place, branch, speed, cache, limits and context. On the New session page, where the project is chosen in it, it has what is known by then and stays even when a theme hides it.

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
| `plugins` | What plugins say about the session; left out, it does not show |
| `mode` | Chat or workflow, on the New session page. Without a place of its own it follows the branch |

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
  <k-part class="mode" name="mode" />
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
    <span class="limit" k-if="tightest" data-level="{tightest.level}" k-fold="4">
      {tightest.label}
      <k-bar value="{tightest.used / 100}" width="28" level="{tightest.level}" k-fold="3" />
      {tightest.used | percent}
    </span>
    <span class="context" k-if="context" data-level="{context.level}">
      <k-ring value="{context.percent / 100}" size="14" level="{context.level}" />
      {context.percent | percent}
    </span>
  </button>
</div>
```

### `composer.tools`

The row of controls under the message: what to add, the permission mode, model and Send.

| Field | Type | What it is |
| --- | --- | --- |
| `permission` | group | Permission mode, for agents that have some (may be missing) |
| `permission.id` | text | Its id, as the agent names it |
| `permission.name` | text | Its name in the language of the interface |
| `permission.full` | flag | Whether the agent acts without asking |
| `permission.open` | flag | Whether its menu is open |
| `adding` | flag | Whether the menu of things to add is open |
| `canAdd` | flag | Whether something can be added now |
| `running` | flag | Whether the agent is working |

| Action | What a press does |
| --- | --- |
| `add` | Opens the menu of files, artifacts and other things to add |
| `permission` | Opens the permission modes |

| Part | What Kettu draws |
| --- | --- |
| `permission` | Icon of the permission mode |
| `options` | Menus for further options of the agent |
| `more` | Stash, and the options that stand by the model |
| `model` | The model button, which `composer.model` draws |
| `send` | Send, Stop or Continue, which `composer.send` draws |

To start from:

```html
<button class="add" k-action="add"><k-icon name="PlusSign" size="16" /></button>
<button
  class="mode"
  k-if="permission"
  k-action="permission"
  title="{permission.name}"
  data-full="{permission.full}"
>
  <k-part name="permission" />
  <span k-fold="2">{permission.name}</span>
</button>
<k-part name="options" />
<k-space />
<k-part name="more" />
<k-part name="model" class="model" />
<k-part name="send" />
```

### `composer.model`

The button that names the agent, model and effort, and opens the menu to change them.

| Field | Type | What it is |
| --- | --- | --- |
| `agent` | text | Agent, such as `claude-code`; missing until one is chosen (may be missing) |
| `agentName` | text | Name of the agent (may be missing) |
| `model` | text | Name of the model, or a call to choose an agent |
| `provider` | text | Who serves the model or the provider it comes from, when that is not the agent’s own (may be missing) |
| `role` | text | Role the agent has taken (may be missing) |
| `effort` | text | Reasoning effort, when it is not the usual one (may be missing) |
| `fast` | flag | Whether the faster mode is on |
| `badges` | list | Other choices that are not the usual ones, such as a larger context |
| `badges[].id` | text | Its id |
| `badges[].label` | text | Its name |
| `badges[].strong` | flag | Whether it stands out, such as the fastest speed |
| `extras` | texts | Names of the switches that are on |
| `warning` | flag | Whether the model is out of credit |
| `label` | text | What the button is called for screen readers |

| Part | What Kettu draws |
| --- | --- |
| `agent` | Mark of the agent, with the color of its account |

To start from:

```html
<k-part name="agent" size="14" class="agent" data-warning="{warning}" />
<span class="role" k-if="role">{role}</span>
<span class="name">{model}</span>
<k-icon class="on" name="Flash" size="12" k-if="fast" />
<k-each of="badges" as="badge">
  <span class="on">{badge.label}</span>
</k-each>
<span class="more" k-if="effort">{effort}</span>
<k-each of="extras" as="extra">
  <span class="more">· {extra}</span>
</k-each>
<k-icon class="arrow" name="ArrowDown01" size="12" />
```

### `composer.effort`

The control for the reasoning effort in the model menu. It can be dragged across, and the arrow keys move it.

| Field | Type | What it is |
| --- | --- | --- |
| `label` | text | What it is called |
| `level` | text | Name of the chosen level |
| `index` | number | Place of the chosen level, from 0 |
| `count` | number | Number of levels |
| `levels` | list | The levels, weakest first. `k-action="{level.id}"` on an element chooses one |
| `levels[].id` | text | Its id |
| `levels[].name` | text | Its name |
| `levels[].chosen` | flag | Whether it is the chosen one |
| `levels[].passed` | flag | Whether it is the chosen one or a weaker one |
| `disabled` | flag | Whether it can not be changed now |

| Action | What a press does |
| --- | --- |
| `up` | Chooses the next stronger level |
| `down` | Chooses the next weaker level |

To start from:

```html
<div class="label">{label}</div>
<div class="track" style="--count: {count}; --index: {index}">
  <span class="thumb"></span>
  <k-each of="levels" as="level">
    <button class="level" k-action="{level.id}" data-chosen="{level.chosen}">{level.name}</button>
  </k-each>
</div>
```

### `composer.notice`

A line at the composer that says what is going on or needs you, such as an expired cache, a switch of agent that waits for the next message, or a session that stopped.

| Field | Type | What it is |
| --- | --- | --- |
| `kind` | text | What it is about: `cache-expired`, `cache-drop`, `failed`, `program-gone`, `account-moved`, `sign-in`, `agent-removed`, `agent-off`, `action-error`, `interrupted`, `worktree-preparing`, `worktree-failed`, `worktree-missing`, `worktree-gone`, `folder-in-use`, `switch-agent`, `switch-mode`, `switch-provider`, `provider-down`, `shared-account`, `folder-trust`, `out-of-credit`, `held`, `workflow-edit`, `bot-handoff`, `rewound` or `history` |
| `place` | text | `above` over the composer, `tray` in the rows on top of it, or `box` over the message |
| `tone` | text | `neutral`, `warning` or `danger` |
| `title` | text | What it says |
| `note` | text | More about it (may be missing) |
| `error` | text | What went wrong with the last thing done here (may be missing) |
| `busy` | flag | Whether something started here is under way |
| `buttons` | list | What it offers. `k-action="{button.id}"` on an element does it |
| `buttons[].id` | text | Its id |
| `buttons[].label` | text | Its name |
| `buttons[].main` | flag | Whether it is the one to do first |
| `buttons[].disabled` | flag | Whether it can not be pressed now |
| `closable` | flag | Whether it can be closed |
| `more` | group | Details it can open (may be missing) |
| `more.label` | text | What Kettu calls opening or hiding them |
| `more.open` | flag | Whether they are open |

| Action | What a press does |
| --- | --- |
| `close` | Closes it |
| `more` | Opens or closes the details |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its icon |
| `control` | A switch or another control it comes with |
| `details` | The details, while they are open |

To start from:

```html
<div class="line" data-place="{place}" data-tone="{tone}">
  <k-part class="icon" name="icon" size="15" />
  <div class="words">
    <b>{title}</b>
    <span class="error" k-if="error">{error}</span>
    <span class="note" k-if="note && !error">{note}</span>
  </div>
  <k-part name="control" />
  <div class="buttons" k-if="buttons">
    <k-each of="buttons" as="button">
      <button k-action="{button.id}" data-main="{button.main}">{button.label}</button>
    </k-each>
    <button k-if="more" k-action="more">
      {more.label} <k-icon name="{more.open ? 'ArrowDown01' : 'ArrowUp01'}" size="12" />
    </button>
  </div>
  <button class="close" k-if="closable" k-action="close">
    <k-icon name="Cancel01" size="13" />
  </button>
</div>
<k-part class="details" name="details" />
```

### `composer.queue`

A message that waits for the agent to finish, in the stack over the composer. Kettu places it in the stack.

| Field | Type | What it is |
| --- | --- | --- |
| `number` | number | Its place in the queue, from 1 |
| `count` | number | Messages in the queue |
| `text` | text | Its text on one line; empty when it is only files or a report of another session |
| `from` | text | Where it comes from, when not from this window (may be missing) |
| `paused` | flag | Whether the queue is paused, said on its first message |
| `front` | flag | Whether it is the one in front |
| `shown` | number | How much of what it says shows, 0 to 1, as those behind fade |
| `open` | flag | Whether the stack is fanned out |
| `canSend` | flag | Whether it can go to the agent right away |
| `canEdit` | flag | Whether it can be taken back to edit |
| `words` | group | What Kettu calls these things |
| `words.attachments` | text | The files with it, such as `2 attachments`; empty for none |
| `words.count` | text | How many wait, such as `3 queued` |
| `words.paused` | text | That the queue is paused |
| `words.resume` | text | The name of going on |

| Action | What a press does |
| --- | --- |
| `send` | Sends it now |
| `edit` | Takes it back into the composer |
| `remove` | Takes it out of the queue |
| `resume` | Lets a paused queue go on |

| Part | What Kettu draws |
| --- | --- |
| `report` | The line of a report from another session, in place of the text |

To start from:

```html
<div class="line" style="opacity: {shown}">
  <span class="number">{number}</span>
  <k-part class="text" name="report" />
  <span class="text" k-if="text">{text}</span>
  <span class="dim" k-if="words.attachments">{words.attachments}</span>
  <span class="dim" k-if="from">{from}</span>
  <span k-if="paused"
    >{words.paused} <button class="resume" k-action="resume">{words.resume}</button></span
  >
  <span class="count" k-if="front && count > 1">
    {words.count} <k-icon name="{open ? 'ArrowDown01' : 'ArrowUp01'}" size="12" />
  </span>
  <span class="actions" data-single="{count == 1}">
    <button k-if="canSend" k-action="send"><k-icon name="ArrowTurnBackward" size="14" /></button>
    <button k-if="canEdit" k-action="edit"><k-icon name="Edit02" size="14" /></button>
    <button k-action="remove"><k-icon name="Cancel01" size="14" /></button>
  </span>
</div>
```

### `composer.send`

The button that sends the message, stops the agent or lets a stopped one go on.

| Field | Type | What it is |
| --- | --- | --- |
| `state` | text | `send`, `sending`, `queue`, `stop`, `stopping`, `continue` or `continuing` |
| `enabled` | flag | Whether it can be pressed |
| `label` | text | What a press does, for screen readers |

To start from:

```html
<span class="face" data-state="{state}" data-enabled="{enabled}">
  <span class="dots" k-if="state == 'sending' || state == 'stopping' || state == 'continuing'"
    ><i></i><i></i><i></i
  ></span>
  <svg viewBox="0 0 16 16" k-if="state == 'stop'">
    <rect x="4" y="4" width="8" height="8" rx="1.6" />
  </svg>
  <svg viewBox="0 0 16 16" k-if="state == 'continue'">
    <path d="M5.5 4.2v7.6l7-4.4z" />
  </svg>
  <k-icon name="ArrowUp02" size="16" width="1.8" k-if="state == 'send' || state == 'queue'" />
</span>
```

## Conversation

### `thread.user`

A message sent to the agent, with what came with it and what can be done with it.

| Field | Type | What it is |
| --- | --- | --- |
| `words` | flag | Whether it has words, not attachments alone |
| `card` | flag | Whether the words come in a card that names their sender, such as another session |
| `device` | text | Paired device it was sent from (may be missing) |
| `steered` | text | That it went into a turn already running (may be missing) |
| `at` | number | When it was sent, in milliseconds (may be missing) |
| `ended` | text | How the turn ended, when it got no reply (may be missing) |
| `canEdit` | flag | Whether the conversation can go back to it to edit it |
| `copied` | flag | Whether it was just copied |

| Action | What a press does |
| --- | --- |
| `copy` | Copies it |
| `edit` | Goes back to it to edit it, asking first when something would be lost |

| Part | What Kettu draws |
| --- | --- |
| `message` | Its words |
| `attachments` | Files and pictures sent with it |
| `notes` | What stands under it, such as the command or the routine it came from |
| `channel` | Chat channel it came from |
| `actions` | The time, Edit and Copy as Kettu draws them |

To start from:

```html
<k-part name="channel" />
<k-part class="files" name="attachments" />
<div class="bubble" k-if="words" data-card="{card}">
  <k-part name="message" />
</div>
<k-part name="notes" />
<div class="row">
  <span class="meta">
    <span class="at" k-if="at">{at | ago}</span>
    <span k-if="device">· {device}</span>
    <span k-if="steered">· {steered}</span>
    <button k-if="canEdit" k-action="edit"><k-icon name="PencilEdit02" size="14" /></button>
    <button k-action="copy"><k-icon name="{copied ? 'Tick02' : 'Copy01'}" size="14" /></button>
  </span>
  <span class="ended" k-if="ended">{ended}</span>
</div>
```

### `thread.reply`

A message of the agent.

| Field | Type | What it is |
| --- | --- | --- |
| `agent` | text | Agent, such as `claude-code` |
| `agentName` | text | Name of the agent |
| `model` | text | Id of the model the session uses now (may be missing) |
| `writing` | flag | Whether it is still being written |
| `at` | number | When it came, in milliseconds (may be missing) |

| Part | What Kettu draws |
| --- | --- |
| `message` | What it says, with its code and pictures |
| `agent` | Mark of the agent |

To start from:

```html
<k-part name="message" />
```

### `thread.footer`

The row under a reply: when it came, how long it took, what it cost, Copy and Fork.

| Field | Type | What it is |
| --- | --- | --- |
| `shown` | flag | Whether the pointer is on the reply or something here is open |
| `at` | number | When the reply came, in milliseconds (may be missing) |
| `took` | text | How long the turn took (may be missing) |
| `ended` | text | How the turn ended, when it did not end on its own (may be missing) |
| `cost` | text | What the turn cost, or its tokens where no price is known (may be missing) |
| `error` | text | What went wrong with the fork (may be missing) |
| `copied` | flag | Whether the reply was just copied |
| `canFork` | flag | Whether the session can be forked from here |
| `forking` | flag | Whether it is being forked |

| Action | What a press does |
| --- | --- |
| `copy` | Copies the reply |
| `fork` | Forks the session from here |
| `cost` | Opens the tokens and the cost by model |

| Part | What Kettu draws |
| --- | --- |
| `plugins` | The buttons plugins add to a reply; left out, they do not show |

To start from:

```html
<div class="ended" k-if="ended">{ended}</div>
<div class="row" data-shown="{shown}">
  <button k-action="copy"><k-icon name="{copied ? 'Tick02' : 'Copy01'}" size="15" /></button>
  <button k-if="canFork" k-action="fork"><k-icon name="GitFork" size="15" /></button>
  <k-part name="plugins" />
  <span class="meta">
    <span class="at" k-if="at">{at | ago}</span>
    <span k-if="took">· {took}</span>
    <span k-if="cost">·</span>
    <button class="cost" k-if="cost" k-action="cost">{cost}</button>
  </span>
  <span class="error" k-if="error" title="{error}">{error}</span>
</div>
```

### `thread.working`

The last line of the conversation while the agent works: for how long, and on what.

| Field | Type | What it is |
| --- | --- | --- |
| `phase` | text | What the turn is at, such as `thinking`, `writing`, `tool`, `approval`, `question` or `waiting_model` |
| `label` | text | The same in the language of the interface |
| `waiting` | flag | Whether it waits for you |
| `since` | number | Seconds the turn has run (may be missing) |
| `tokens` | number | Tokens the turn added (may be missing) |
| `thinkingTokens` | number | An estimate of the tokens in the thought it is in, to be shown as an estimate (may be missing) |
| `silent` | group | A model that has not answered for a while (may be missing) |
| `silent.seconds` | number | Seconds waited |
| `silent.error` | text | The last error, in words (may be missing) |

| Part | What Kettu draws |
| --- | --- |
| `dots` | The moving dots, unless it waits for you |

To start from:

```html
<div class="line">
  <i class="attention" k-if="waiting"></i>
  <k-part k-if="!waiting" name="dots" />
  <span class="words">{label}</span>
  <span class="count" k-if="since != null">{since | span}</span>
  <span class="count" k-if="tokens">↓ {tokens | tokens}</span>
  <span class="count" k-if="silent" title="{silent.error}">{silent.seconds | clock}</span>
</div>
```

### `thread.latest`

The button that jumps to the end of the conversation, there while the end is out of view. Kettu places it over the composer.

| Field | Type | What it is |
| --- | --- | --- |
| `mark` | text | `idle`, `running`, `waiting`, `ended` or `failed` |
| `state` | text | What the agent does or how the turn ended (may be missing) |
| `label` | text | What a press does, for screen readers |

| Part | What Kettu draws |
| --- | --- |
| `dots` | The moving dots, while the agent works |

To start from:

```html
<span class="face" data-mark="{mark}">
  <k-part k-if="mark == 'running'" name="dots" />
  <i class="attention" k-if="mark == 'waiting'"></i>
  <k-icon k-if="mark != 'running' && mark != 'waiting'" name="ArrowDown02" size="16" />
</span>
```

### `thread.tool`

A step of the work: a tool call, or something written to memory. Kettu gathers the steps between two replies under a line of its own.

| Field | Type | What it is |
| --- | --- | --- |
| `kind` | text | What it does: `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `switch_mode`, `memory` or `other` |
| `name` | text | What it did or does, such as `Read`, or the name of the tool |
| `target` | text | What it works on, such as a file or a command (may be missing) |
| `note` | text | What is said beside it, such as who allowed it (may be missing) |
| `status` | text | `running`, `success`, `error` or `cancelled` |
| `said` | text | That it failed or was cancelled (may be missing) |
| `seconds` | number | Seconds it has run or took (may be missing) |
| `rail` | flag | Whether it stands with other steps under their line, not on its own |
| `more` | flag | Whether a press on it opens something |
| `open` | flag | Whether its details are open |

| Action | What a press does |
| --- | --- |
| `more` | Opens or closes its details, or goes to what it wrote |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Icon of what it does |
| `summary` | What it works on, with the lines added and removed and the note |
| `body` | Its details, while they are open |
| `pictures` | Pictures it made or read, or Undo for what it wrote to memory |

To start from:

```html
<div class="step" data-rail="{rail}" data-open="{open}" data-status="{status}">
  <i class="dot" k-if="rail"></i>
  <div class="head" k-if="more" k-action="more">
    <k-icon k-if="!rail" class="chevron" name="{open ? 'ArrowDown01' : 'ArrowRight01'}" size="12" />
    <k-part class="icon" name="icon" size="14" />
    <span class="name">{name}</span>
    <k-part class="summary" name="summary" />
    <span class="said" k-if="said">{said}</span>
    <span class="time" k-if="seconds">{seconds | round(1)}s</span>
    <k-icon k-if="rail" class="chevron" name="{open ? 'ArrowUp01' : 'ArrowDown01'}" size="12" />
  </div>
  <div class="head" k-if="!more">
    <k-part class="icon" name="icon" size="14" />
    <span class="name">{name}</span>
    <k-part class="summary" name="summary" />
    <span class="said" k-if="said">{said}</span>
    <span class="time" k-if="seconds">{seconds | round(1)}s</span>
  </div>
  <k-part k-if="!open" class="pictures" name="pictures" />
</div>
<k-part class="body" name="body" />
```

### `thread.thought`

A thought of the agent among its steps.

| Field | Type | What it is |
| --- | --- | --- |
| `label` | text | What Kettu calls it |
| `title` | text | Its first words (may be missing) |
| `thinking` | flag | Whether it is still thinking |
| `seconds` | number | Seconds it has thought or took (may be missing) |
| `rail` | flag | Whether it stands with other steps under their line, not on its own |
| `more` | flag | Whether it has words to open |
| `open` | flag | Whether they are open |

| Action | What a press does |
| --- | --- |
| `more` | Opens or closes the thought |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Icon of a thought |
| `body` | The thought, while it is open |
| `translate` | Translate, while it is open and can be translated |

To start from:

```html
<div class="step" data-rail="{rail}" data-thinking="{thinking}">
  <i class="dot" k-if="rail"></i>
  <div class="head" k-if="more" k-action="more">
    <k-icon k-if="!rail" class="chevron" name="{open ? 'ArrowDown01' : 'ArrowRight01'}" size="12" />
    <k-part class="icon" name="icon" size="14" />
    <span class="name">{label}</span>
    <span class="title" k-if="title">{title}</span>
    <span class="time" k-if="seconds">{seconds | round(1)}s</span>
    <k-icon k-if="rail" class="chevron" name="{open ? 'ArrowUp01' : 'ArrowDown01'}" size="12" />
  </div>
  <div class="head" k-if="!more">
    <k-part class="icon" name="icon" size="14" />
    <span class="name">{label}</span>
    <span class="time" k-if="seconds">{seconds | round(1)}s</span>
  </div>
  <k-part name="translate" />
</div>
<k-part class="body" name="body" />
```

### `thread.subagent`

A sub-agent at work for this session, which opens as a session of its own.

| Field | Type | What it is |
| --- | --- | --- |
| `state` | text | `waiting`, `failed`, `running`, `stopped`, `done` or `pending` |
| `said` | text | The same in the language of the interface (may be missing) |
| `name` | text | Its title |
| `about` | text | What it was asked to do (may be missing) |
| `model` | text | Its model (may be missing) |
| `effort` | text | How hard its model thinks, such as `High` (may be missing) |
| `tools` | number | Number of tool calls (may be missing) |
| `seconds` | number | Seconds it has worked (may be missing) |
| `meta` | text | The model with its effort, then the tools and the time, or that it waits for you, in one line |

| Action | What a press does |
| --- | --- |
| `open` | Opens it |

| Part | What Kettu draws |
| --- | --- |
| `agent` | Its mark, with the color of its agent |

To start from:

```html
<button class="row" k-action="open" data-state="{state}">
  <k-part class="agent" name="agent" size="16" />
  <span class="name">{name}</span>
  <span class="about">{about}</span>
  <span class="meta" k-if="meta">{meta}</span>
  <i class="waiting" k-if="state == 'waiting'"></i>
  <k-icon class="failed" k-if="state == 'failed'" name="AlertCircle" size="14" />
  <i class="running" k-if="state == 'running'"></i>
  <k-icon class="done" k-if="state == 'done'" name="Tick02" size="12" />
  <k-icon class="chevron" name="ArrowRight01" size="16" />
</button>
```

### `thread.changes`

The files a turn changed, under its reply.

| Field | Type | What it is |
| --- | --- | --- |
| `files` | number | Number of files |
| `label` | text | The same in words |
| `repositories` | text | In how many repositories, when there are several, in words (may be missing) |
| `added` | number | Lines added, once counted (may be missing) |
| `removed` | number | Lines removed, once counted (may be missing) |
| `open` | flag | Whether the list is open |
| `undone` | flag | Whether the changes were undone |
| `undo` | text | Name of Undo, or that it was done; missing where nothing can be undone (may be missing) |
| `review` | text | Name of the button that shows the changes or opens the files (may be missing) |
| `commit` | text | Name of Commit (may be missing) |

| Action | What a press does |
| --- | --- |
| `more` | Opens or closes the list |
| `undo` | Undoes the changes, asking first |
| `review` | Shows the changes, or opens the files |
| `commit` | Opens the changes to commit them |

| Part | What Kettu draws |
| --- | --- |
| `list` | The files with their lines and menus, while the list is open |

To start from:

```html
<div class="card">
  <div class="head">
    <button class="toggle" k-action="more">
      <k-icon class="chevron" name="{open ? 'ArrowDown01' : 'ArrowRight01'}" size="14" />
      <b>{label}</b>
      <span class="muted" k-if="repositories">· {repositories}</span>
      <span class="added" k-if="added != null">+{added}</span>
      <span class="removed" k-if="removed != null">−{removed}</span>
    </button>
    <k-space />
    <button class="button" k-if="undo" k-action="undo" aria-label="{undo}" title="{undo}">
      <k-icon name="Undo02" size="14" /><span>{undo}</span>
    </button>
    <button class="button" k-if="review" k-action="review" aria-label="{review}" title="{review}">
      <k-icon name="View" size="14" /><span>{review}</span>
    </button>
    <button
      class="button"
      k-if="commit"
      k-action="commit"
      data-main="true"
      aria-label="{commit}"
      title="{commit}"
    >
      <k-icon name="GitPullRequest" size="14" /><span>{commit}</span>
    </button>
  </div>
  <k-part name="list" />
</div>
```

### `thread.compaction`

The line where the agent shortened what it remembers of the conversation.

| Field | Type | What it is |
| --- | --- | --- |
| `state` | text | `in_progress`, `completed`, `failed` or `cancelled` |
| `label` | text | The same in the language of the interface |
| `more` | flag | Whether it has a summary to open |
| `open` | flag | Whether the summary is open |
| `heading` | text | What Kettu calls the summary |

| Action | What a press does |
| --- | --- |
| `more` | Opens or closes the summary |

| Part | What Kettu draws |
| --- | --- |
| `summary` | The summary, while it is open |

To start from:

```html
<div class="line">
  <hr />
  <button k-if="more" k-action="more" class="words">
    <k-icon name="Layers01" size="14" /> {label}
    <k-icon name="{open ? 'ArrowUp01' : 'ArrowDown01'}" size="12" />
  </button>
  <span class="words" k-if="!more" data-state="{state}">
    <k-icon name="{state == 'failed' ? 'Alert02' : 'Layers01'}" size="14" /> {label}
  </span>
  <hr />
</div>
<div class="summary" k-if="open">
  <b>{heading}</b>
  <k-part name="summary" />
</div>
```

### `thread.code`

The row over a block of code. Blocks of up to three lines have none.

| Field | Type | What it is |
| --- | --- | --- |
| `language` | text | Language, such as `ts` (may be missing) |
| `file` | group | File the code is of (may be missing) |
| `file.folder` | text | Its folder, with the last slash |
| `file.name` | text | Its name |
| `lines` | number | Number of lines |
| `wrap` | flag | Whether long lines wrap |
| `copied` | flag | Whether the code was just copied |

| Action | What a press does |
| --- | --- |
| `wrap` | Wraps long lines, or stops wrapping them |
| `copy` | Copies the code |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Icon of the file |
| `title` | What stands for the file, such as a command |

To start from:

```html
<div class="row">
  <k-part name="title" />
  <k-part name="icon" />
  <span class="file" k-if="file" title="{file.folder}{file.name}">
    <span class="folder">{file.folder}</span>{file.name}
  </span>
  <span class="language" k-if="language">{language}</span>
  <k-space />
  <button k-action="wrap"><k-icon name="TextWrap" size="13" /></button>
  <button k-action="copy"><k-icon name="{copied ? 'Tick02' : 'Copy01'}" size="13" /></button>
</div>
```

### `thread.empty`

The heading of the New session page.

| Field | Type | What it is |
| --- | --- | --- |
| `line` | text | The line to show |
| `period` | text | `morning`, `afternoon`, `evening` or `late` |
| `moment` | text | The period, or `first`, `back`, `monday`, `friday` or `weekend` |
| `name` | text | Name on the account, once signed in (may be missing) |

To start from:

```html
<span>{line}</span>
```

## Sidebar

### `sidebar.session`

A session in the sidebar: in a project, among the pinned ones, in Activity, and those under another session. A press opens it; its hover card, its menu and dragging stay as they are. `var(--indent)` is how far in it starts. While it is renamed, Kettu draws it.

| Field | Type | What it is |
| --- | --- | --- |
| `id` | text | Its id |
| `title` | text | Its title |
| `agent` | text | Its agent, such as `claude-code` |
| `agentName` | text | Name of the agent |
| `model` | text | Id of the model of its last turn (may be missing) |
| `branch` | text | Branch of its last turn (may be missing) |
| `status` | text | What it asks for or does: `waiting`, `failed`, `running`, `interrupted`, `background`, `starting`, `expiring` (its prompt cache), `unread`, or empty |
| `statusLabel` | text | The same in words; empty for `expiring`, which the part `status` names |
| `waiting` | number | Requests that wait for an answer |
| `current` | flag | Whether the page shows it |
| `away` | flag | Whether its computer is offline |
| `host` | text | Its computer, where rows of several computers stand together (may be missing) |
| `selected` | flag | Whether it is picked together with others |
| `selecting` | flag | Whether rows are being picked, when none has a menu or an archive button |
| `split` | flag | Whether another pane shows it |
| `unread` | flag | Whether something in it was not read yet |
| `pinned` | flag | Whether it is pinned |
| `draft` | flag | Whether a message was begun and not sent |
| `archiving` | flag | Whether it is being archived |
| `canArchive` | flag | Whether `archive` does something now |
| `depth` | number | 0 for a session of its own, 1 for one under it, and so on |
| `children` | number | Sessions under it |
| `expanded` | flag | Whether they show |
| `gutter` | flag | Whether there is room before its mark, inside `var(--indent)`, for what folds it |
| `worktree` | flag | Whether it works in a worktree |
| `context` | text | Its project or where it comes from, in lists across projects (may be missing) |
| `folder` | text | Folder it works in, when that is not the project (may be missing) |
| `updatedAt` | number | When it last changed, for `ago` |
| `showsTime` | flag | Whether the user wants the time shown and nothing else takes its place |
| `labels` | group | What its buttons are called, in the interface's language |
| `labels.more` | text | Of `more` |
| `labels.archive` | text | Of `archive` |
| `labels.toggle` | text | Of `toggle` |
| `labels.draft` | text | Of a draft |

| Action | What a press does |
| --- | --- |
| `more` | Opens its menu |
| `archive` | Archives it |
| `toggle` | Shows or hides the sessions under it |
| `draft` | Goes on with the session begun under it |

| Part | What Kettu draws |
| --- | --- |
| `agent` | Mark of the agent, or the avatar of the Bot |
| `title` | Its title, with the step it does marked in it |
| `status` | Kettu's own mark for its state |
| `time` | How long ago it last changed, kept up to date: `5m` |
| `worktree` | Mark of its worktree, with a card |
| `pulls` | Its pull requests, with a card |
| `subagents` | Its sub-agents, with a card |

To start from:

```html
<button class="fold lead" k-if="children && gutter" k-action="toggle" aria-label="{labels.toggle}">
  <k-icon k-if="expanded" name="ArrowDown01" size="12" />
  <k-icon k-if="!expanded" name="ArrowRight01" size="12" />
</button>
<k-part name="agent" class="agent" />
<span class="text">
  <span class="first">
    <k-part name="title" class="title" />
    <k-part name="worktree" class="badge" />
    <k-part name="pulls" class="badge" />
    <button class="fold" k-if="children && !gutter" k-action="toggle" aria-label="{labels.toggle}">
      {children}
      <k-icon k-if="expanded" name="ArrowDown01" size="11" />
      <k-icon k-if="!expanded" name="ArrowRight01" size="11" />
    </button>
    <span class="count" k-if="children && gutter && !expanded">{children}</span>
    <k-part name="subagents" class="badge" />
  </span>
  <small k-if="context">{context}</small>
</span>
<span class="end">
  <em k-if="folder">{folder}</em>
  <em class="draft" k-if="draft" k-action="draft">{labels.draft}</em>
  <em k-if="host">{host}</em>
  <k-part name="status" />
  <k-part k-if="showsTime" name="time" class="time" />
</span>
<span class="tools" k-if="!selecting">
  <button k-action="more" title="{labels.more}" aria-label="{labels.more}">
    <k-icon name="MoreHorizontal" size="15" />
  </button>
  <button
    k-if="canArchive"
    k-action="archive"
    title="{labels.archive}"
    aria-label="{labels.archive}"
  >
    <k-icon name="Archive01" size="14" />
  </button>
</span>
```

### `sidebar.task`

A workflow's task in the sidebar. A press opens it; its hover card, its menu and dragging stay as they are. `var(--indent)` is how far in it starts. The rows of its steps are drawn by Kettu.

| Field | Type | What it is |
| --- | --- | --- |
| `id` | text | Its id |
| `title` | text | Its title |
| `workflow` | text | Name of its workflow |
| `state` | text | `running`, `done`, `dropped` or `cancelled` |
| `status` | text | What it asks for or does: `waiting`, `failed`, `running`, `interrupted`, `background`, `starting`, `expiring` (its prompt cache), `unread`, or empty |
| `statusLabel` | text | The same in words; empty for `expiring`, which the part `status` names |
| `waiting` | number | Requests that wait for an answer |
| `current` | flag | Whether the page shows it |
| `away` | flag | Whether its computer is offline |
| `host` | text | Its computer, where rows of several computers stand together (may be missing) |
| `selected` | flag | Whether it is picked together with others |
| `selecting` | flag | Whether rows are being picked, when none has a menu or an archive button |
| `unread` | flag | Whether something in it was not read yet |
| `draft` | flag | Whether a message was begun in it and not sent |
| `canArchive` | flag | Whether `archive` does something now |
| `steps` | number | Rows under it: the steps that started and where it came from |
| `expanded` | flag | Whether they show |
| `gutter` | flag | Whether there is room before its mark, inside `var(--indent)`, for what folds it |
| `step` | group | Where it is, while it runs and its steps are folded (may be missing) |
| `step.at` | number | Step it is on |
| `step.total` | number | Steps in all |
| `branch` | text | Its branch (may be missing) |
| `context` | text | Its project, in lists across projects (may be missing) |
| `labels` | group | What its buttons are called, in the interface's language |
| `labels.more` | text | Of `more` |
| `labels.archive` | text | Of `archive` |
| `labels.toggle` | text | Of `toggle` |
| `labels.draft` | text | Of a draft |

| Action | What a press does |
| --- | --- |
| `more` | Opens its menu |
| `archive` | Archives it |
| `toggle` | Shows or hides its steps |

| Part | What Kettu draws |
| --- | --- |
| `ring` | Its steps as a ring, one segment each |
| `status` | Kettu's own mark for its state |
| `pulls` | Its pull requests, with a card |

To start from:

```html
<button class="fold lead" k-if="steps && gutter" k-action="toggle" aria-label="{labels.toggle}">
  <k-icon k-if="expanded" name="ArrowDown01" size="12" />
  <k-icon k-if="!expanded" name="ArrowRight01" size="12" />
</button>
<k-part name="ring" class="steps" />
<span class="text">
  <span class="first">
    <span class="title">{title}</span>
    <k-part name="pulls" class="badge" />
    <button class="fold" k-if="steps && !gutter" k-action="toggle" aria-label="{labels.toggle}">
      {step ? step.at + '/' + step.total : steps}
      <k-icon k-if="expanded" name="ArrowDown01" size="11" />
      <k-icon k-if="!expanded" name="ArrowRight01" size="11" />
    </button>
    <span class="count" k-if="gutter && step">{step.at}/{step.total}</span>
  </span>
  <small k-if="context">{context}</small>
</span>
<span class="end">
  <em k-if="draft">{labels.draft}</em>
  <em k-if="host">{host}</em>
  <k-part name="status" />
</span>
<span class="tools" k-if="!selecting">
  <button k-action="more" title="{labels.more}" aria-label="{labels.more}">
    <k-icon name="MoreHorizontal" size="15" />
  </button>
  <button
    k-if="canArchive"
    k-action="archive"
    title="{labels.archive}"
    aria-label="{labels.archive}"
  >
    <k-icon name="Archive01" size="14" />
  </button>
</span>
```

### `sidebar.bot`

A Bot in the sidebar. A press opens it; its hover card, its menu and dragging stay as they are. The rows of its conversations are drawn by Kettu.

| Field | Type | What it is |
| --- | --- | --- |
| `id` | text | Its id |
| `name` | text | Its name |
| `agent` | text | Its agent, such as `claude-code` |
| `model` | text | Its model, short |
| `status` | text | What it asks for or does: `waiting`, `failed`, `running`, `interrupted`, `background`, `starting`, `expiring` (its prompt cache), `unread`, or empty |
| `statusLabel` | text | The same in words; empty for `expiring`, which the part `status` names |
| `waiting` | number | Requests that wait for an answer |
| `current` | flag | Whether the page shows it |
| `away` | flag | Whether its computer is offline |
| `host` | text | Its computer, where rows of several computers stand together (may be missing) |
| `paused` | flag | Whether it is paused |
| `private` | flag | Whether only its owner sees what it does |
| `unread` | flag | Whether something in it was not read yet |
| `chats` | number | Its conversations |
| `expanded` | flag | Whether they show |
| `running` | number | Sessions it runs now |
| `showsTime` | flag | Whether the time shows, which a running Bot leaves out |
| `labels` | group | What its buttons are called, in the interface's language |
| `labels.more` | text | Of `more` |
| `labels.new` | text | Of `new` |
| `labels.toggle` | text | Of `toggle` |
| `labels.needs` | text | Of `needs` |
| `labels.chats` | text | How many conversations, in words |

| Action | What a press does |
| --- | --- |
| `more` | Opens its menu |
| `new` | Starts a conversation with it |
| `toggle` | Shows or hides its conversations |
| `needs` | Opens what waits for the user |

| Part | What Kettu draws |
| --- | --- |
| `avatar` | Its avatar, with its state |
| `agent` | Mark of its agent |
| `line` | What it does now, its latest message or what it is for |
| `status` | Kettu's own mark for its state |
| `time` | How long ago it last did something, kept up to date |

To start from:

```html
<k-part name="avatar" class="avatar" />
<span class="text">
  <span class="first">
    <span class="name">{name}</span>
    <span class="agent" title="{model}"><k-part name="agent" size="12" /></span>
    <k-icon k-if="private" name="SquareLock01" size="12" />
    <button class="fold" k-if="chats > 1" k-action="toggle" aria-label="{labels.toggle}">
      {labels.chats}
      <k-icon k-if="expanded" name="ArrowDown01" size="11" />
      <k-icon k-if="!expanded" name="ArrowRight01" size="11" />
    </button>
  </span>
  <k-part name="line" class="line" />
</span>
<span class="end">
  <span k-if="host">{host}</span>
  <k-part k-if="showsTime" name="time" />
  <button
    class="needs"
    k-if="waiting"
    k-action="needs"
    title="{labels.needs}"
    aria-label="{labels.needs}"
  >
    <k-part name="status" />
  </button>
  <k-part k-if="!waiting" name="status" />
</span>
<span class="tools">
  <button k-action="more" title="{labels.more}" aria-label="{labels.more}">
    <k-icon name="MoreHorizontal" size="15" />
  </button>
  <button k-if="!away" k-action="new" title="{labels.new}" aria-label="{labels.new}">
    <k-icon name="Add01" size="14" />
  </button>
</span>
```

### `sidebar.project`

A project's folder in the sidebar, over its sessions. A press folds or unfolds it; its menu and dragging stay as they are.

| Field | Type | What it is |
| --- | --- | --- |
| `name` | text | Its name; the group of sessions without a project has one too |
| `path` | text | Its folder; missing for the sessions without a project (may be missing) |
| `hint` | text | What tells it from another project of the same name (may be missing) |
| `missing` | text | That its folder is gone, in words (may be missing) |
| `status` | text | What it asks for or does: `waiting`, `failed`, `running`, `interrupted`, `background`, `starting`, `expiring` (its prompt cache), `unread`, or empty |
| `statusLabel` | text | The same in words; empty for `expiring`, which the part `status` names |
| `waiting` | number | Requests that wait for an answer |
| `away` | flag | Whether its computer is offline |
| `host` | text | Its computer, where rows of several computers stand together (may be missing) |
| `open` | flag | Whether its sessions show |
| `sessions` | number | Sessions and tasks in it |
| `draft` | flag | Whether a session was begun in it and not sent |
| `canStart` | flag | Whether `new` does something now |
| `labels` | group | What its buttons are called, in the interface's language |
| `labels.more` | text | Of `more` |
| `labels.new` | text | Of `new` |
| `labels.draft` | text | Of a draft |

| Action | What a press does |
| --- | --- |
| `more` | Opens its menu |
| `new` | Starts a session in it, or goes on with the one begun |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its icon, or Kettu's folder |
| `status` | Kettu's own mark for what goes on in it while it is folded |

To start from:

```html
<k-part name="icon" class="icon" />
<span class="name">{name}<small k-if="hint">{hint}</small></span>
<small k-if="missing">{missing}</small>
<k-icon class="arrow" name="ArrowRight01" size="13" />
<span class="end">
  <em k-if="draft">{labels.draft}</em>
  <em k-if="host">{host}</em>
  <k-part name="status" />
</span>
<span class="tools">
  <button k-action="more" title="{labels.more}" aria-label="{labels.more}">
    <k-icon name="MoreHorizontal" size="15" />
  </button>
  <button k-if="canStart" k-action="new" title="{labels.new}" aria-label="{labels.new}">
    <k-icon name="Add01" size="14" />
  </button>
</span>
```

### `sidebar.host`

A computer's heading, where the sidebar shows several. A press folds or unfolds it; its menu and dragging stay as they are.

| Field | Type | What it is |
| --- | --- | --- |
| `name` | text | Its name |
| `platform` | text | `darwin`, `win32` or `linux` |
| `local` | flag | Whether it is this computer |
| `connection` | text | `local`, `online`, `connecting`, `offline` or `stopped` |
| `open` | flag | Whether what is on it shows |
| `canStart` | flag | Whether `new` does something now |
| `labels` | group | What its buttons are called, in the interface's language |
| `labels.more` | text | Of `more` |
| `labels.new` | text | Of `new` |
| `labels.network` | text | Of `network` |

| Action | What a press does |
| --- | --- |
| `more` | Opens its menu |
| `new` | Opens what can be started on it |
| `network` | Shows how it is reached |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Mark of its system |
| `state` | How it is reached, or since when it is not |
| `status` | What goes on on it while it is folded |
| `bots` | Its Bots while it is folded |

To start from:

```html
<k-part name="icon" class="icon" />
<span class="name">{name}</span>
<k-icon class="arrow" name="ArrowRight01" size="13" />
<span class="end">
  <k-part name="bots" />
  <k-part name="status" />
  <span k-if="!local" k-action="network" title="{labels.network}"><k-part name="state" /></span>
</span>
<span class="tools">
  <button k-action="more" title="{labels.more}" aria-label="{labels.more}">
    <k-icon name="MoreHorizontal" size="15" />
  </button>
  <button k-if="canStart" k-action="new" title="{labels.new}" aria-label="{labels.new}">
    <k-icon name="Add01" size="14" />
  </button>
</span>
```

### `sidebar.account`

The account at the sidebar's foot. A press opens its menu. The buttons beside it, such as Settings, are drawn by Kettu.

| Field | Type | What it is |
| --- | --- | --- |
| `name` | text | Name of the account, or what stands in its place, such as that nobody signed in |
| `state` | text | `signed-in`, `signing-in`, `signed-out`, `self-hosted` without an account, or `host` where the web client shows a computer |
| `hidden` | flag | Whether the user hides who they are, when `name` is masked |
| `open` | flag | Whether its menu is open |

| Part | What Kettu draws |
| --- | --- |
| `picture` | Picture of the account, its initials or a mark |

To start from:

```html
<k-part name="picture" class="picture" />
<span class="name">{name}</span>
```

### `sidebar.pages`

One row of the page list: New session, the pages, then More with the hidden ones. A press opens it, and its menu stays as it is. The activity bar has the same entries, drawn by `window.activity`, in the order `layout` gives here.

| Field | Type | What it is |
| --- | --- | --- |
| `id` | text | `newSession`, a page such as `overview`, or `more` |
| `label` | text | Its name |
| `current` | flag | Whether the page shows it |
| `detail` | text | What its mark says, in words (may be missing) |
| `draft` | flag | Whether a message was begun and not sent, for `newSession` |
| `shortcut` | text | Its shortcut (may be missing) |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its icon |
| `end` | What Kettu puts at the row's end: a count, a mark, the shortcut or today's usage |

| Layout | Values |
| --- | --- |
| `order`, `hide`, `hover` | `overview`, `artifacts`, `routines`, `marketplace`, `usage`, `remoteDesktop` |

To start from:

```html
<k-part name="icon" class="icon" size="16" />
<span class="name">{label}</span>
<k-part name="end" class="end" />
```

## Window

### `window.activity`

One button of the activity bar: New session, the sessions, the pages, More, the account and Settings. Dragging, its tooltip and its menu stay as they are. `layout` of `sidebar.pages` arranges the pages here too.

| Field | Type | What it is |
| --- | --- | --- |
| `id` | text | `newSession`, `sessions`, a page such as `overview`, `more`, `account` or `settings` |
| `label` | text | Its name |
| `detail` | text | What its mark says, in words (may be missing) |
| `current` | flag | Whether the page shows it |
| `open` | flag | Whether its menu is open |
| `count` | text | What waits for the user in it, short: `3` or `9+` (may be missing) |
| `tone` | text | Its mark without a count: `blue`, `fox`, `green`, `danger`, `quiet` or `ring` (may be missing) |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its icon, or the picture of the account |

To start from:

```html
<k-part name="icon" size="20" />
<span class="count" k-if="count" aria-hidden="true">{count}</span>
<i class="dot" k-if="tone && !count" data-tone="{tone}"></i>
```

### `window.actions`

One icon button of the title row: the sidebar's, Back and Forward, the user's own buttons, and the page's at its right end. Its tooltip and its menu stay as they are. `order` in `layout` also brings in buttons that are hidden at first.

| Field | Type | What it is |
| --- | --- | --- |
| `id` | text | `sidebar`, `back`, `forward`, `more`, one of the entries of `layout`, or on the page `session`, `swarm`, `board`, `files`, `close` or `panel` |
| `place` | text | `left` by the window corner, `right` at the sidebar’s right edge, or `page` |
| `label` | text | Its name |
| `pressed` | flag | Whether what it switches is on |
| `disabled` | flag | Whether it does nothing now |
| `mark` | text | What it points at: `needs` something, has `news`, or `running` (may be missing) |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its icon |

| Layout | Values |
| --- | --- |
| `order`, `hide`, `hover` | `history`, `pin`, `search`, `activity`, `new-session`, `overview`, `all-history`, `terminal`, `settings` |

To start from:

```html
<k-part name="icon" />
<i class="mark" k-if="mark" data-mark="{mark}"></i>
```

### `window.chip`

One chip of a session's top bar: its plan, sub-agents, pull request, branches, who else has it open, its folders, its team of agents, and `+2` for those without room. What opens from it, its tooltip and its card stay as they are. Which ones fit is decided by Kettu from the size its own have.

| Field | Type | What it is |
| --- | --- | --- |
| `id` | text | `plan`, `family`, `pr`, `branches`, `viewers`, `workspace`, `swarm`, or `more` for the rest |
| `label` | text | What it says in full |
| `text` | text | What Kettu writes out, such as the step of the plan (may be missing) |
| `count` | text | Its count, short: `3`, `2/5`, `#120` or `+2` (may be missing) |
| `tone` | text | `running`, `waiting`, `error`, `background`, `needs`, `done`, `warning` or `locked`; the state of a pull request, such as `open`; or how the plan stands (may be missing) |
| `pressed` | flag | Whether what it opens shows |
| `room` | text | How much room the bar has: `wide`, `mid`, `narrow` or `xs` |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its icon, with the dot of what sub-agents do; the ring of its steps for `plan`; none for `more` |

To start from:

```html
<k-part name="icon" class="icon" data-id="{id}" data-tone="{tone}" />
<span
  class="words"
  data-id="{id}"
  data-tone="{tone}"
  data-room="{room}"
  k-if="text && (id != 'plan' || (room != 'narrow' && room != 'xs'))"
  >{text}</span
>
<span class="count" data-id="{id}" k-if="count && (id != 'plan' || room != 'xs')" aria-hidden="true"
  >{count}</span
>
```

### `board.card`

One card of a session's board: Git, its agents, its commands, its status, its artifacts or the Routines bound to it. The rows in it are Kettu's and come as `body`, which folds and scrolls by itself; without `body` the card shows none. The card with the project above them stays Kettu's. The order in `layout` holds until the user moves a card.

| Field | Type | What it is |
| --- | --- | --- |
| `id` | text | `git`, `agents`, `terminals`, `status`, `artifacts` or `routines` |
| `title` | text | Its name |
| `open` | flag | Whether its rows show |
| `first` | flag | Whether it is the first one |
| `place` | text | `thread` beside the thread, `over` when the window is so narrow that it lies over the thread, or `panel` for the side panel, where Kettu draws no cards but sections with a line between them |
| `tone` | text | What a folded card points at: `live`, `green` or `danger`; `summary` says it in words (may be missing) |

| Action | What a press does |
| --- | --- |
| `toggle` | Folds or unfolds it |

| Part | What Kettu draws |
| --- | --- |
| `body` | Its rows |
| `summary` | What is in it, in a few words, for while it is folded |
| `grip` | The handle to move it by; none when it is the only one |
| `buttons` | Its own buttons, such as Fetch for Git |

| Layout | Values |
| --- | --- |
| `order`, `hide`, `hover` | `git`, `agents`, `terminals`, `status`, `artifacts`, `routines` |

To start from:

```html
<div class="top" data-place="{place}">
  <k-part name="grip" class="grip" />
  <button class="head" k-action="toggle">
    <span class="title">{title}</span>
    <k-icon name="ArrowRight01" size="12" class="caret" />
    <span class="summary" aria-hidden="{open}">
      <i class="dot" k-if="tone" data-tone="{tone}"></i>
      <k-part name="summary" class="words" />
    </span>
  </button>
  <k-part name="buttons" />
</div>
<k-part name="body" class="body" />
```

### `panel.launcher`

One row of the side panel's list of what it can show: the kinds of tab, the session's artifacts and the panes of plugins. The keys that pick a row stay as they are.

| Field | Type | What it is |
| --- | --- | --- |
| `id` | text | Its kind, such as `terminal`, or the id of the artifact or the pane |
| `group` | text | `kind`, `artifact` or `plugin` |
| `label` | text | Its name |
| `key` | text | The key that picks it (may be missing) |
| `off` | text | Why it cannot be picked now (may be missing) |
| `open` | text | That a tab already shows it, in words (may be missing) |
| `live` | text | That an agent uses it now, in words (may be missing) |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its icon |

| Layout | Values |
| --- | --- |
| `order`, `hide`, `hover` | `terminal`, `browser`, `side`, `devices`, `files`, `git`, `board`, `swarm`, `artifacts`, `requests`, `computer`, and what plugins and the user add |

To start from:

```html
<k-part name="icon" class="icon" size="16" />
<span class="name">{label}</span>
<span class="why" k-if="off">{off}</span>
<span class="live" k-if="live && !off">{live}</span>
<span class="open" k-if="open && !off">{open}</span>
<kbd k-if="key && !open && !off">{key}</kbd>
```

### `panel.tab`

One tab of the side panel. A press selects it and the middle button closes it; dragging, renaming a terminal and its menu stay as they are.

| Field | Type | What it is |
| --- | --- | --- |
| `kind` | text | `terminal`, `browser`, `devices`, `files`, `git`, `board`, `file` and so on |
| `name` | text | Its name |
| `note` | text | What tells it from another tab of the same name (may be missing) |
| `selected` | flag | Whether it shows |
| `preview` | flag | Whether the next file opened in passing replaces it |
| `dim` | flag | Whether its page was put to sleep |
| `dragging` | flag | Whether it is being dragged |
| `control` | text | `agent` while the agent uses it, `asks` while it waits for the user (may be missing) |
| `code` | text | Exit code of a terminal that ended (may be missing) |
| `failed` | flag | Whether that code is a failure |
| `needs` | text | How many sub-agents wait for the user (may be missing) |
| `tone` | text | Its mark: `fox`, `live`, `info`, `warning`, `neutral` or `danger` (may be missing) |
| `mark` | text | What the mark says, in words (may be missing) |
| `canClose` | flag | Whether `close` does something now |
| `closeLabel` | text | What `close` is called |

| Action | What a press does |
| --- | --- |
| `close` | Closes it |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its icon, or moving dots while an agent uses it |

To start from:

```html
<k-part name="icon" class="icon" size="14" />
<span class="name">{name}<small k-if="note"> {note}</small></span>
<span class="code" k-if="code" data-failed="{failed}">{code}</span>
<span class="needs" k-if="needs">{needs}</span>
<i class="mark" k-if="tone" data-tone="{tone}" role="img" aria-label="{mark}"></i>
<button
  class="close"
  k-if="canClose"
  k-action="close"
  title="{closeLabel}"
  aria-label="{closeLabel}"
>
  <k-icon name="Cancel01" size="11" />
</button>
```

### `search.result`

One row of the search over everything. A press or Enter opens it, and the arrow keys move from row to row. The field, the scopes and the names of the groups are drawn by Kettu.

| Field | Type | What it is |
| --- | --- | --- |
| `kind` | text | `session`, `conversation` found by what was said, `bot`, `task`, `workflow`, `project`, `artifact`, `routine`, `section` of Settings, `action`, `pluginAction`, or `more` for the row that shows all |
| `title` | text | Its name |
| `about` | text | More about it, such as its project (may be missing) |
| `snippet` | text | The passage what was typed was found in (may be missing) |
| `when` | text | When it last changed, or what it is set to (may be missing) |
| `keys` | texts | The keys of its shortcut |
| `selected` | flag | Whether Enter opens it |
| `disabled` | flag | Whether it is still being searched again, and does nothing |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its mark |
| `title` | Its name, with what was typed marked in it |
| `about` | The same of `about` |
| `snippet` | The same of `snippet` |

To start from:

```html
<k-part name="icon" class="icon" />
<span class="text">
  <span class="line">
    <k-part name="title" class="name" />
    <k-part name="about" class="about" />
  </span>
  <k-part name="snippet" class="snippet" />
</span>
<span class="when" k-if="when">{when}</span>
<span class="keys" k-if="keys.length" aria-hidden="true">
  <k-each of="keys" as="key"><kbd>{key}</kbd></k-each>
</span>
```

### `window.toast`

A message that shows for a moment, such as what was archived. How several stand behind each other, swiping one away, its keys and its time stay as they are. Its buttons do what they do when `k-action` names their `id`. Over an approval or a sign-in Kettu draws it.

| Field | Type | What it is |
| --- | --- | --- |
| `tone` | text | `success`, `warning`, `error`, `info`, `loading` or `plain` |
| `title` | text | What it says |
| `description` | text | More about it (may be missing) |
| `buttons` | list | What it offers, such as Undo |
| `buttons[].id` | text | For `k-action`, and for the `name` of a `k-part` that places its icon |
| `buttons[].label` | text | Its name |
| `behind` | flag | Whether it stands behind the newest one, when only its edge shows |
| `seconds` | number | How long it stays; missing while it stays until it is closed (may be missing) |
| `closeLabel` | text | What `close` is called |

| Action | What a press does |
| --- | --- |
| `close` | Closes it |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its mark, such as a check, an archive box or a spinner |
| `timer` | A thin line that runs down with its time and stops with it |

| Layout | Values |
| --- | --- |
| `at` | `top`, `top-left`, `top-right`, `bottom`, `bottom-left`, `bottom-right` |

To start from:

```html
<k-part name="icon" class="icon" data-tone="{tone}" />
<div class="text">
  <div class="title">{title}</div>
  <div class="more" k-if="description">{description}</div>
</div>
<k-each of="buttons" as="button">
  <button class="do" k-action="{button.id}">
    <k-part name="{button.id}" class="mark" />
    <span>{button.label}</span>
  </button>
</k-each>
<button class="close" k-action="close" aria-label="{closeLabel}">
  <k-icon name="Cancel01" size="12" width="2" />
</button>
<k-part name="timer" class="timer" />
```

## Pages

### `usage.limits`

The plan limits of one account. The usage page, the account card and its details, the usage popover under the composer, and the menu bar panel (from 0.1.99) all draw them with this.

| Field | Type | What it is |
| --- | --- | --- |
| `place` | text | `usage`, `account`, `details` or `composer`; `account` in the menu bar panel too |
| `panel` | text | Only in the menu bar panel: `4x2`, two in a row and 42 pixels high; `4x2-bars`, one under the other; or `4x1`, up to four in a row and 40 pixels high (may be missing) |
| `summary` | text | Only there: how the account stands, such as `28% left` or when it resets (may be missing) |
| `name` | text | Name of the account or its agent |
| `agent` | text | Agent, such as `claude-code` (may be missing) |
| `plan` | text | Plan, such as `Max` (may be missing) |
| `host` | text | Computers it is on, when there are several (may be missing) |
| `title` | text | The heading “Plan limits” in the language of the interface |
| `view` | text | `left` or `used`: what the user wants the percents to say |
| `state` | text | `ready`, `reading`, `notYet` or `failed` |
| `status` | text | What to say while there is nothing to show, or that reading failed (may be missing) |
| `error` | text | Why reading failed (may be missing) |
| `age` | text | How old the reading is, once it is old (may be missing) |
| `tags` | texts | What else to know of the account, such as that it is in use |
| `windows` | list | Its limits, the longest first |
| `windows[].id` | text | Window, such as `five_hour`; as an action it opens the usage in that window |
| `windows[].label` | text | Its name in full, in the language of the interface |
| `windows[].short` | text | Its name in short, such as `5h` |
| `windows[].used` | number | Percent used, 0 to 100 |
| `windows[].left` | number | Percent left, 0 to 100 |
| `windows[].shown` | number | Percent in the view the user chose, used or left |
| `windows[].level` | text | `ok`, `mid`, `high` or `full` |
| `windows[].reached` | flag | Whether nothing is left |
| `windows[].resetsIn` | number | Seconds until it resets (may be missing) |
| `windows[].resetsAt` | number | When it resets, in milliseconds (may be missing) |
| `windows[].status` | text | How it stands in words, such as when it resets (may be missing) |
| `windows[].amount` | text | The amount behind the percent, such as `120 / 500 credits` (may be missing) |
| `windows[].passed` | number | Percent of the window that is over (may be missing) |
| `windows[].forecast` | text | How it goes on at this pace, such as when it runs out (may be missing) |
| `groups` | list | The same limits by the models they hold for |
| `groups[].id` | text | Its name for Kettu |
| `groups[].name` | text | What they hold for; missing when it is every model (may be missing) |
| `groups[].current` | flag | Whether the session’s model is one of them |
| `groups[].windows` | list | Its limits |
| `groups[].windows[].id` | text | Window, such as `five_hour`; as an action it opens the usage in that window |
| `groups[].windows[].label` | text | Its name in full, in the language of the interface |
| `groups[].windows[].short` | text | Its name in short, such as `5h` |
| `groups[].windows[].used` | number | Percent used, 0 to 100 |
| `groups[].windows[].left` | number | Percent left, 0 to 100 |
| `groups[].windows[].shown` | number | Percent in the view the user chose, used or left |
| `groups[].windows[].level` | text | `ok`, `mid`, `high` or `full` |
| `groups[].windows[].reached` | flag | Whether nothing is left |
| `groups[].windows[].resetsIn` | number | Seconds until it resets (may be missing) |
| `groups[].windows[].resetsAt` | number | When it resets, in milliseconds (may be missing) |
| `groups[].windows[].status` | text | How it stands in words, such as when it resets (may be missing) |
| `groups[].windows[].amount` | text | The amount behind the percent, such as `120 / 500 credits` (may be missing) |
| `groups[].windows[].passed` | number | Percent of the window that is over (may be missing) |
| `groups[].windows[].forecast` | text | How it goes on at this pace, such as when it runs out (may be missing) |
| `tightest` | group | The limit with the least left (may be missing) |
| `tightest.id` | text | Window, such as `five_hour`; as an action it opens the usage in that window |
| `tightest.label` | text | Its name in full, in the language of the interface |
| `tightest.short` | text | Its name in short, such as `5h` |
| `tightest.used` | number | Percent used, 0 to 100 |
| `tightest.left` | number | Percent left, 0 to 100 |
| `tightest.shown` | number | Percent in the view the user chose, used or left |
| `tightest.level` | text | `ok`, `mid`, `high` or `full` |
| `tightest.reached` | flag | Whether nothing is left |
| `tightest.resetsIn` | number | Seconds until it resets (may be missing) |
| `tightest.resetsAt` | number | When it resets, in milliseconds (may be missing) |
| `tightest.status` | text | How it stands in words, such as when it resets (may be missing) |
| `tightest.amount` | text | The amount behind the percent, such as `120 / 500 credits` (may be missing) |
| `tightest.passed` | number | Percent of the window that is over (may be missing) |
| `tightest.forecast` | text | How it goes on at this pace, such as when it runs out (may be missing) |
| `balances` | list | Credits and money left |
| `balances[].label` | text | What it is |
| `balances[].value` | text | How much, with its unit |
| `balances[].note` | text | Until when, or what it is used for (may be missing) |
| `balances[].empty` | flag | Whether nothing is left |
| `resets` | group | Resets saved up, for accounts that have some (may be missing) |
| `resets.count` | number | How many |
| `resets.label` | text | How many, in words |
| `resets.until` | texts | Until when each can be used |
| `buttons` | list | What it offers, in order; the `id` is the action of its button |
| `buttons[].id` | text | Its action |
| `buttons[].label` | text | Its words |
| `buttons[].main` | flag | Whether it is the one to press first |
| `buttons[].danger` | flag | Whether it stops, cancels or removes something |
| `buttons[].off` | flag | Whether it cannot be pressed now |

| Action | What a press does |
| --- | --- |
| `open` | Opens the usage page, at this account where it can |
| `retry` | Reads the limits again |
| `reset` | Asks whether to use a saved reset now |
| `view` | Switches between percent used and percent left |

| Part | What Kettu draws |
| --- | --- |
| `mark` | Mark of the agent or the provider |
| `view` | Switch between percent used and percent left |
| `help` | What to do about a failed reading, with its links |
| `rings` | Only in the menu bar panel: a ring for each limit around the mark of the agent |

To start from:

```html
<div class="cell" k-if="panel == '4x2'">
  <k-part name="rings" />
  <div class="stand">
    <span class="who">{name}</span>
    <b data-level="{tightest.level}">{summary}</b>
    <span class="quiet" k-if="tightest && !tightest.reached">{tightest.label}</span>
  </div>
</div>
<div class="row" k-if="panel == '4x2-bars'">
  <div class="top">
    <k-part name="mark" size="11" />
    <span class="who">{name}</span>
    <k-space />
    <span class="quiet" k-if="tightest && !tightest.reached">{tightest.label}</span>
    <b class="{tightest && !tightest.reached ? 'mono' : ''}" data-level="{tightest.level}"
      >{summary}</b
    >
  </div>
  <k-bar value="{tightest.shown / 100}" height="3" level="{tightest.level}" />
</div>
<div class="mini" k-if="panel == '4x1'">
  <k-part name="rings" />
  <b data-level="{tightest.level}">{summary}</b>
</div>
<div class="{place}" k-if="!panel" data-state="{state}">
  <div class="head">
    <k-part k-if="place != 'composer'" name="mark" size="16" />
    <b class="name">{place == 'composer' ? title : name}</b>
    <k-part name="view" />
    <span class="plan" k-if="plan">{plan}</span>
    <k-each of="tags" as="tag"><span class="plan">{tag}</span></k-each>
    <k-space k-if="place != 'account'" />
    <span class="quiet" k-if="host">{host}</span>
    <span class="quiet" k-if="age">{age}</span>
  </div>
  <p k-if="status && windows.length == 0">{status}</p>
  <div class="small" k-if="place == 'account'">
    <k-ring
      k-if="tightest"
      value="{tightest.shown / 100}"
      size="30"
      width="3.5"
      level="{tightest.level}"
    />
    <div class="figures">
      <k-each of="windows" as="window">
        <span>{window.short}<b data-level="{window.level}">{window.shown | percent}</b></span>
      </k-each>
    </div>
  </div>
  <k-each of="groups" as="group">
    <div class="group" k-if="place != 'account'" data-current="{group.current}">
      <span class="quiet" k-if="group.name">{group.name}</span>
      <k-each of="group.windows" as="window">
        <div class="limit" k-if="place == 'usage'" k-action="{window.id}" title="{window.forecast}">
          <span>{window.label}</span>
          <span class="bar">
            <k-bar value="{window.shown / 100}" height="6" level="{window.level}" />
            <i
              class="gone"
              k-if="window.passed"
              style="left: {view == 'left' ? 100 - window.passed : window.passed}%"
            ></i>
          </span>
          <b data-level="{window.level}">{window.shown | percent}</b>
          <span class="when">{window.status}</span>
        </div>
        <div class="limit" k-if="place != 'usage'">
          <span>{window.label}</span>
          <k-bar value="{window.shown / 100}" height="6" level="{window.level}" />
          <b data-level="{window.level}">{window.shown | percent}</b>
          <span class="when">{window.amount ? window.amount : window.status}</span>
        </div>
      </k-each>
    </div>
  </k-each>
  <div class="foot" k-if="balances.length > 0 || resets">
    <k-each of="balances" as="balance">
      <span title="{balance.note}"
        >{balance.label}<b data-empty="{balance.empty}">{balance.value}</b></span
      >
    </k-each>
    <span k-if="resets" title="{resets.until | join(' · ')}">{resets.label}</span>
  </div>
  <div class="foot" k-if="error">
    <span class="error">{error}</span>
    <k-part name="help" />
  </div>
  <div class="buttons" k-if="place == 'usage' && buttons.length > 0">
    <k-each of="buttons" as="button">
      <button k-action="{button.id}">{button.label}</button>
    </k-each>
  </div>
</div>
```

### `usage.totals`

The four figures of the usage page: tokens, requests, cost and what came from the prompt cache.

| Field | Type | What it is |
| --- | --- | --- |
| `metric` | text | What the page counts by: `tokens`, `requests` or `cost` |
| `figures` | list | The figures |
| `figures[].id` | text | `tokens`, `requests`, `cost` or `cache`; as an action it counts the page by it |
| `figures[].label` | text | Its name |
| `figures[].value` | text | Its amount; missing when there is none (may be missing) |
| `figures[].change` | text | Change from the period before, such as `+12%` (may be missing) |
| `figures[].against` | text | The same as a sentence (may be missing) |
| `figures[].detail` | text | A line about it, such as the average of a day |
| `figures[].selected` | flag | Whether the page counts by it |
| `figures[].choice` | flag | Whether the page can count by it |
| `figures[].series` | numbers | Its amount in each period, oldest first |
| `figures[].bars` | numbers | The same against the highest of them, 0 to 1 |
| `kinds` | list | What the tokens are made of |
| `kinds[].id` | text | `cacheRead`, `cacheWrite`, `input` or `output` |
| `kinds[].label` | text | Its name |
| `kinds[].value` | text | How many, in words |
| `kinds[].percent` | number | Percent of all, 0 to 100 |
| `kinds[].color` | text | Its color in Kettu’s charts |

| Action | What a press does |
| --- | --- |
| `tokens` | Counts the page by tokens |
| `requests` | Counts the page by requests |
| `cost` | Counts the page by cost |

To start from:

```html
<k-each of="figures" as="figure">
  <div class="figure" k-if="figure.choice" k-action="{figure.id}" aria-pressed="{figure.selected}">
    <div class="top">
      <span class="name"
        ><k-icon
          name="{figure.id == 'tokens' ? 'Activity01' : figure.id == 'requests' ? 'ArrowUpRight01' : figure.id == 'cost' ? 'Coins01' : 'Database'}"
          size="13"
        />{figure.label}</span
      >
      <span class="against" k-if="figure.against" title="{figure.against}"
        ><span>{figure.against}</span></span
      >
    </div>
    <strong data-none="{!figure.value}">{figure.value ? figure.value : '—'}</strong>
    <div class="bars">
      <k-each of="figure.bars" as="bar"><i style="height: {bar * 100}%"></i></k-each>
    </div>
    <span class="detail">{figure.detail}</span>
  </div>
  <div class="figure" k-if="!figure.choice">
    <div class="top">
      <span class="name"
        ><k-icon
          name="{figure.id == 'tokens' ? 'Activity01' : figure.id == 'requests' ? 'ArrowUpRight01' : figure.id == 'cost' ? 'Coins01' : 'Database'}"
          size="13"
        />{figure.label}</span
      >
      <span class="against" k-if="figure.against" title="{figure.against}"
        ><span>{figure.against}</span></span
      >
    </div>
    <strong data-none="{!figure.value}">{figure.value ? figure.value : '—'}</strong>
    <div class="made">
      <div class="key">
        <k-each of="kinds" as="kind">
          <span title="{kind.value}"><i style="background: {kind.color}"></i>{kind.label}</span>
        </k-each>
      </div>
      <div class="mix">
        <k-each of="kinds" as="kind">
          <i style="flex-grow: {kind.percent}; background: {kind.color}"></i>
        </k-each>
      </div>
    </div>
    <span class="detail">{figure.detail}</span>
  </div>
</k-each>
```

### `usage.chart`

The chart over time on the usage page. The numbers come as they are, so a template can draw bars, lines or anything else.

| Field | Type | What it is |
| --- | --- | --- |
| `title` | text | What it shows, such as “Tokens a day” |
| `unit` | text | `hour`, `day`, `week` or `month`: how long a period is |
| `metric` | text | `tokens`, `requests`, `turns` or `cost` |
| `empty` | flag | Whether nothing was used |
| `note` | text | What to say then (may be missing) |
| `top` | number | The highest total, to measure the others by |
| `topText` | text | The same in words |
| `average` | number | Average of the periods with any; missing when each bar has its `usual` (may be missing) |
| `averageText` | text | The same in words (may be missing) |
| `averageLabel` | text | What the average is, for the legend (may be missing) |
| `ceiling` | number | The end of Kettu’s scale, a round number no bar and no average is above |
| `scale` | list | The lines of that scale, from 0 up |
| `scale[].text` | text | What it says |
| `scale[].at` | number | How high it is, 0 to 1 |
| `nowAt` | number | Where now is across the chart, 0 to 1, while hours are to come (may be missing) |
| `nowText` | text | The word for it (may be missing) |
| `facts` | texts | What to say under it, such as the busiest hour and how many hours were used |
| `weekends` | text | The word for the shaded days (may be missing) |
| `totals` | numbers | Total of each period up to now, for a line |
| `bars` | list | The periods, oldest first |
| `bars[].label` | text | Its date in full |
| `bars[].short` | text | Its date in short |
| `bars[].axis` | text | What the axis says under it, where there is room (may be missing) |
| `bars[].total` | number | Its total |
| `bars[].value` | text | Its total in words |
| `bars[].share` | number | Its total against the highest, 0 to 1 |
| `bars[].later` | flag | Whether it is still to come |
| `bars[].now` | flag | Whether it is under way |
| `bars[].usual` | number | For an hour of today, its daily average over the last 30 days (may be missing) |
| `bars[].peak` | flag | Whether it is the highest |
| `bars[].weekend` | flag | Whether it is a day of the weekend |
| `bars[].agents` | list | What each agent shown adds to it |
| `bars[].agents[].id` | text | Agent |
| `bars[].agents[].name` | text | Its name |
| `bars[].agents[].value` | text | Its part in words |
| `bars[].agents[].share` | number | Its part against the highest total, 0 to 1 |
| `bars[].agents[].color` | text | Its color |
| `agents` | list | The agents, for a legend |
| `agents[].id` | text | Agent; as an action it shows or hides it |
| `agents[].name` | text | Its name |
| `agents[].value` | text | Its total in words |
| `agents[].color` | text | Its color |
| `agents[].hidden` | flag | Whether the user hid it |

To start from:

```html
<div class="head">
  <h3>{title}</h3>
  <div class="legend">
    <k-each of="agents" as="agent">
      <span k-if="agents.length > 1" k-action="{agent.id}" aria-pressed="{!agent.hidden}"
        ><i style="background: {agent.color}"></i>{agent.name} <b>{agent.value}</b></span
      >
      <span k-if="agents.length == 1"
        ><i style="background: {agent.color}"></i>{agent.name} <b>{agent.value}</b></span
      >
    </k-each>
    <span class="mean" k-if="averageLabel" data-dashed="{average > 0}"><i></i>{averageLabel}</span>
  </div>
</div>
<p k-if="empty">{note}</p>
<div class="plot" k-if="!empty">
  <div class="scale">
    <k-each of="scale" as="line"><span>{line.text}</span></k-each>
  </div>
  <div class="field">
    <k-each of="scale" as="line"><div class="line" style="bottom: {line.at * 100}%"></div></k-each>
    <k-each of="bars" as="bar">
      <div
        class="slot"
        data-weekend="{bar.weekend}"
        data-now="{bar.now}"
        title="{bar.label}: {bar.value}"
      >
        <div
          class="stack"
          data-hour="{unit == 'hour'}"
          style="height: {(bar.total / ceiling) * 100}%"
        >
          <k-each of="bar.agents" as="agent">
            <i style="flex-grow: {agent.share}; background: {agent.color}"></i>
          </k-each>
        </div>
        <i class="usual" k-if="!average" style="bottom: {(bar.usual / ceiling) * 100}%"></i>
        <b
          class="peak"
          k-if="bar.peak"
          data-beside="{bar.now && nowText && nowAt < 0.9}"
          style="bottom: {(bar.total / ceiling) * 100}%"
          >{bar.value}</b
        >
        <span class="axis" k-if="bar.axis">{bar.axis}</span>
      </div>
    </k-each>
    <div class="average" k-if="average" style="bottom: {(average / ceiling) * 100}%"></div>
    <div class="now" k-if="nowText" data-start="{nowAt < 0.1}" style="left: {nowAt * 100}%">
      <span>{nowText}</span>
    </div>
  </div>
</div>
<div class="facts" k-if="facts.length > 0">
  <k-each of="facts" as="fact"><span>{fact}</span></k-each>
  <span class="weekends" k-if="weekends"><i></i>{weekends}</span>
</div>
```

### `overview.card`

Retired: Overview was replaced by Inbox, so this component is no longer drawn. Kept in the catalog for theme compatibility.

| Field | Type | What it is |
| --- | --- | --- |
| `id` | text | `review`, `live`, `computers` or `limits` |
| `title` | text | Its name |
| `value` | text | Its number, such as `3` or `62%` |
| `unit` | text | What the number counts (may be missing) |
| `detail` | text | The line under it |
| `tone` | text | `ok`, `running`, `waiting`, `danger`, `new` or `muted` |
| `percent` | number | The number as a percent, 0 to 100, where it is one (may be missing) |
| `meters` | list | Load of the busiest computer, on the card of the computers |
| `meters[].id` | text | `cpu` or `memory` |
| `meters[].label` | text | Its name and percent |
| `meters[].percent` | number | 0 to 100 |

To start from:

```html
<div class="top">
  <span>{title}</span>
  <k-ring
    k-if="id == 'limits' && percent"
    value="{percent / 100}"
    size="16"
    width="2.5"
    level="{tone == 'danger' ? 'full' : tone == 'waiting' ? 'high' : 'ok'}"
  />
  <i class="dot" k-if="id != 'limits'" data-tone="{tone}"></i>
</div>
<div class="value"><b>{value}</b> <span k-if="unit">{unit}</span></div>
<div class="meters" k-if="meters.length > 0">
  <k-each of="meters" as="meter">
    <span>{meter.label}</span>
    <k-bar value="{meter.percent / 100}" height="3" />
  </k-each>
</div>
<div class="detail" k-if="meters.length == 0">{detail}</div>
```

### `overview.row`

Retired: Overview was replaced by Inbox, so this component is no longer drawn. Kept in the catalog for theme compatibility.

| Field | Type | What it is |
| --- | --- | --- |
| `place` | text | `queue`, `live`, `delivery`, `bots`, `routines` or `done` |
| `kind` | text | `approval`, `question`, `delivery`, `message`, `workflow`, `bot`, `session`, `routine` or `pr` |
| `title` | text | What it is about |
| `code` | flag | Whether the title is a command or a path |
| `status` | text | How it stands (may be missing) |
| `tone` | text | `ok`, `running`, `waiting`, `danger`, `new` or `muted` |
| `project` | text | Name of the project (may be missing) |
| `host` | text | Name of the computer, when there are several (may be missing) |
| `who` | text | The agent or Bot it is from (may be missing) |
| `time` | text | When, or for how long (may be missing) |
| `detail` | text | More about it, such as what changed or a note (may be missing) |
| `badge` | text | A short mark, such as the step of a workflow or the number of a pull request (may be missing) |
| `selected` | flag | Whether it is the one shown beside the list |
| `choice` | flag | Whether several can be chosen together |
| `chosen` | flag | Whether it is chosen |
| `busy` | flag | Whether an answer is on its way |
| `buttons` | list | What it offers, in order; the `id` is the action of its button |
| `buttons[].id` | text | Its action |
| `buttons[].label` | text | Its words |
| `buttons[].main` | flag | Whether it is the one to press first |
| `buttons[].danger` | flag | Whether it stops, cancels or removes something |
| `buttons[].off` | flag | Whether it cannot be pressed now |

| Action | What a press does |
| --- | --- |
| `check` | Chooses it together with others |

| Part | What Kettu draws |
| --- | --- |
| `mark` | Mark of the agent, the Bot’s picture or the ring of a workflow |
| `activity` | What it is doing now, as it changes; only for what runs |

To start from:

```html
<span class="mark" data-size="{place == 'bots' ? 'large' : 'small'}">
  <k-part name="mark" />
  <span
    class="check"
    k-if="choice"
    k-action="check"
    role="checkbox"
    aria-checked="{chosen}"
    aria-label="{title}"
  >
    <k-icon k-if="chosen" name="Tick02" size="11" width="2.6" />
  </span>
</span>
<div class="text">
  <div class="line">
    <span class="title" dir="auto" title="{title}" data-code="{code}">{title}</span>
    <span class="badge" k-if="badge">{badge}</span>
  </div>
  <div class="facts">
    <span class="status" k-if="status" data-tone="{tone}"><i class="dot"></i>{status}</span>
    <span k-if="place == 'live'"><k-part name="activity" /></span>
    <span k-if="detail">{detail}</span>
    <span k-if="who">{who}</span>
    <span k-if="project">{project}</span>
    <span k-if="host">{host}</span>
  </div>
</div>
<span class="time" k-if="time" data-place="{place}">{time}</span>
<div class="buttons" k-if="buttons.length > 0">
  <k-each of="buttons" as="button">
    <button
      k-action="{button.id}"
      data-danger="{button.danger}"
      data-main="{button.main}"
      aria-disabled="{button.off}"
    >
      {button.label}
    </button>
  </k-each>
</div>
```

### `artifacts.card`

An artifact: on the Artifacts page, in a conversation, in the side panel and in the card of a session. A press on it opens it.

| Field | Type | What it is |
| --- | --- | --- |
| `place` | text | `page`, `thread`, `overview`, `panel` or `sidebar` |
| `title` | text | Its title |
| `kind` | text | `web`, `document`, `slides`, `sheet` or `canvas` (may be missing) |
| `kindName` | text | The same in the language of the interface (may be missing) |
| `version` | number | Its latest version (may be missing) |
| `versionText` | text | The version or versions in words, such as `v3` or `v3 → v5` (may be missing) |
| `did` | text | What the turn did, in a conversation: `created`, `updated` or `deleted`; else empty |
| `facts` | texts | What to say of it, in order: its kind, what was done, its version |
| `count` | text | Its slides or pages in words (may be missing) |
| `time` | text | When it changed, or how long it can be restored (may be missing) |
| `project` | text | Name of the project (may be missing) |
| `host` | text | Name of the computer when it is another one (may be missing) |
| `agent` | text | Agent that wrote it (may be missing) |
| `note` | text | What the agent said about this version (may be missing) |
| `state` | text | `live`, `deleted` or `erased` |
| `shared` | text | `public` or `code` when it is published (may be missing) |
| `sharedText` | text | The same in words (may be missing) |
| `replies` | number | Comments that wait for you |
| `unseen` | flag | Whether it changed since you last opened it |
| `writing` | flag | Whether an agent writes it now |
| `writingText` | text | That, and where it writes (may be missing) |
| `open` | flag | Whether it is open beside the conversation |
| `choosing` | flag | Whether the user is choosing several |
| `chosen` | flag | Whether it is chosen |
| `off` | flag | Whether it cannot be opened now |
| `buttons` | list | What it offers, in order; the `id` is the action of its button |
| `buttons[].id` | text | Its action |
| `buttons[].label` | text | Its words |
| `buttons[].main` | flag | Whether it is the one to press first |
| `buttons[].danger` | flag | Whether it stops, cancels or removes something |
| `buttons[].off` | flag | Whether it cannot be pressed now |

| Part | What Kettu draws |
| --- | --- |
| `check` | Its checkbox, while the user is choosing several |
| `picture` | Its page, small, on the Artifacts page, in a conversation and in the sidebar |
| `icon` | Mark of its kind |
| `agent` | Mark of the agent that wrote it |
| `changes` | What an update changed, in a conversation |
| `dots` | The dots of an agent at work |
| `menu` | The button of its menu, which also holds Share |

To start from:

```html
<div class="{place}" data-did="{did}" data-state="{state}">
  <span class="picture"><k-part name="picture" /></span>
  <span class="sheet" k-if="place == 'overview'">
    <span class="kind">{kindName}</span>
    <span>{versionText}</span>
  </span>
  <div class="text">
    <div class="head">
      <k-part name="check" />
      <k-part k-if="place == 'panel' || place == 'sidebar'" name="icon" size="12" />
      <b><i class="new" k-if="unseen"></i>{title}</b>
      <span class="end"><k-part name="menu" /></span>
    </div>
    <div class="meta" k-if="writing">
      <k-part name="dots" />
      <span class="writing">{writingText}</span>
    </div>
    <div class="meta" k-if="!writing">
      <k-part k-if="place == 'page'" name="agent" size="12" />
      <k-part k-if="place == 'thread'" name="icon" size="12" />
      <span class="fact" k-if="project">{project}</span>
      <span class="fact" k-if="place != 'overview' && facts.length > 0">{facts | join(' · ')}</span>
      <span class="fact time" k-if="time">{time}</span>
      <span class="fact" k-if="host">{host}</span>
      <k-icon
        k-if="shared"
        name="{shared == 'public' ? 'Globe02' : 'LockPassword'}"
        size="12"
        title="{sharedText}"
      />
      <span class="replies" k-if="replies > 0"><k-icon name="Comment01" size="12" />{replies}</span>
    </div>
    <p k-if="note">{note}</p>
    <k-part name="changes" />
  </div>
  <div class="buttons" k-if="buttons.length > 0">
    <k-each of="buttons" as="button">
      <button k-action="{button.id}">{button.label}</button>
    </k-each>
  </div>
</div>
```

### `artifacts.bar`

The bar over an open artifact, in the main area and in the side panel.

| Field | Type | What it is |
| --- | --- | --- |
| `place` | text | `main` or `panel` |
| `title` | text | Its title |
| `kind` | text | `web`, `document`, `slides`, `sheet` or `canvas` (may be missing) |
| `room` | text | `wide`, `medium` or `narrow` |
| `version` | number | The version shown (may be missing) |
| `versionText` | text | The version in words, with its age (may be missing) |
| `versionTone` | text | `earlier` for an older version, `new` when it changed since the user last looked (may be missing) |
| `history` | flag | Whether the list of versions is open |
| `view` | text | `view`, `comment` or `edit`: what the user does with it |
| `comments` | number | Open comments |
| `problems` | number | Errors of a web page |
| `buttons` | list | What it offers, in order; the `id` is the action of its button |
| `buttons[].id` | text | Its action |
| `buttons[].label` | text | Its words |
| `buttons[].main` | flag | Whether it is the one to press first |
| `buttons[].danger` | flag | Whether it stops, cancels or removes something |
| `buttons[].off` | flag | Whether it cannot be pressed now |

| Action | What a press does |
| --- | --- |
| `history` | Shows or hides the versions |

| Part | What Kettu draws |
| --- | --- |
| `name` | Its mark and title, which switches artifacts, in the main area; the button of its contents, and where in it you are |
| `files` | Always empty: the files of a web page are in `name` and in its contents |
| `mode` | Switch between looking, commenting and editing, with the open comments |
| `people` | Who is here |
| `page` | Always empty: the width and errors of a web page are among the tools at its foot |
| `ask` | Always empty: asking the agent is the last tool at its foot |
| `share` | Share, with its dialog |
| `export` | Export, with its menu |
| `plugins` | The buttons plugins add here |
| `more` | Everything else, in a menu |

To start from:

```html
<div class="{place}" data-room="{room}">
  <div class="lead">
    <k-each of="buttons" as="button">
      <button
        k-if="button.id == 'back'"
        k-action="{button.id}"
        title="{button.label}"
        aria-label="{button.label}"
      >
        <k-icon name="ArrowLeft01" size="15" /><span class="word">{button.label}</span>
      </button>
    </k-each>
    <k-part name="name" />
    <button
      class="version"
      k-if="versionText"
      k-action="history"
      aria-pressed="{history}"
      data-tone="{versionTone}"
    >
      {versionText}
    </button>
    <k-part name="files" />
  </div>
  <div class="tools">
    <k-part name="people" />
    <k-part name="page" />
    <k-each of="buttons" as="button">
      <button
        k-if="button.id == 'reload'"
        k-action="{button.id}"
        title="{button.label}"
        aria-label="{button.label}"
      >
        <k-icon name="ArrowReloadHorizontal" size="15" /><span class="word">{button.label}</span>
      </button>
    </k-each>
    <k-each of="buttons" as="button">
      <button
        k-if="button.id == 'browser'"
        k-action="{button.id}"
        title="{button.label}"
        aria-label="{button.label}"
      >
        <k-icon name="LinkSquare02" size="15" /><span class="word">{button.label}</span>
      </button>
    </k-each>
    <k-part name="mode" />
    <k-each of="buttons" as="button">
      <button
        k-if="button.id == 'present'"
        k-action="{button.id}"
        title="{button.label}"
        aria-label="{button.label}"
      >
        <k-icon name="Play" size="15" /><span class="word">{button.label}</span>
      </button>
    </k-each>
    <k-part name="share" />
    <k-part name="export" />
    <k-part name="plugins" />
    <k-part name="ask" />
    <k-part name="more" />
    <k-each of="buttons" as="button">
      <button
        k-if="button.id == 'chat'"
        k-action="{button.id}"
        title="{button.label}"
        aria-label="{button.label}"
      >
        <k-icon name="Message01" size="15" /><span class="word">{button.label}</span>
      </button>
    </k-each>
  </div>
</div>
```

### `market.card`

Something to add, in the Marketplace: a plugin, a skill, an MCP server, a workflow, a theme, an avatar pack or a card for replies. A press on it opens its page, where it has one.

| Field | Type | What it is |
| --- | --- | --- |
| `place` | text | `card`; Kettu before 0.1.109 also has `row` in lists and `featured` over a page |
| `kind` | text | `plugin`, `skill`, `mcp`, `workflow`, `theme`, `avatarPack` or `card` |
| `kindName` | text | The same in the language of the interface, in a mixed list, or what is new about it (may be missing) |
| `name` | text | Its name |
| `publisher` | text | Who publishes it (may be missing) |
| `verified` | flag | Whether Kettu verified the publisher |
| `description` | text | What it does (may be missing) |
| `fact` | text | One more fact, such as how often it was installed (may be missing) |
| `used` | flag | Whether it is the theme in use |
| `also` | text | On how many of the computers it already is, in words (may be missing) |
| `why` | text | What is good about it, for a `featured` one (may be missing) |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its picture |
| `verified` | The mark of a verified publisher |
| `picture` | How a theme, an avatar pack, a workflow or a card for replies looks |
| `action` | Install, Update, Use or that it is installed, with what each asks |

To start from:

```html
<div class="{place}" data-used="{used}">
  <k-part class="picture" name="picture" />
  <div class="head">
    <k-part class="icon" name="icon" />
    <div class="text">
      <b title="{name}">{name}</b>
      <span k-if="kindName">{kindName}</span>
      <span class="also" k-if="also">{also}</span>
    </div>
    <k-part class="action" name="action" />
  </div>
  <p k-if="description" title="{description}">{description}</p>
  <div class="foot">
    <span class="by" k-if="publisher">{publisher}</span>
    <k-part name="verified" />
    <span class="fact" k-if="fact">{fact}</span>
  </div>
</div>
```

### `routines.card`

A routine on the Routines page. A press on it opens it.

| Field | Type | What it is |
| --- | --- | --- |
| `name` | text | Its name |
| `who` | text | The agent or Bot that runs it |
| `project` | text | Name of the project (may be missing) |
| `host` | text | Name of the computer, when it matters (may be missing) |
| `away` | flag | Whether that computer is offline |
| `on` | flag | Whether it is switched on |
| `state` | text | `next`, `running`, `waiting`, `queued`, `paused`, `done`, `on` or `off` |
| `status` | text | What it is doing or when it runs next, in words |
| `detail` | text | Its schedule, or since when it runs (may be missing) |
| `wait` | text | How long until the next run (may be missing) |
| `hint` | text | More about it, such as why it is paused (may be missing) |
| `progress` | number | How far it is to the next run, 0 to 1 (may be missing) |
| `runs` | list | Its latest runs, oldest first |
| `runs[].id` | text | Run; as an action it opens it |
| `runs[].status` | text | `succeeded`, `failed`, `running`, `cancelled` or `skipped` |
| `runs[].label` | text | When it ran and how it went |
| `span` | text | The time those runs cover (may be missing) |
| `verdict` | text | How they went together (may be missing) |
| `verdictTone` | text | `ok`, `bad` or empty |
| `last` | group | The latest run that ended (may be missing) |
| `last.status` | text | How it went |
| `last.bad` | flag | Whether it failed |
| `last.when` | text | When, and how long it took (may be missing) |
| `last.said` | text | What it said |
| `noRuns` | text | That it never ran, until it does (may be missing) |
| `noRunsHint` | text | What will show there then (may be missing) |
| `news` | text | Results you have not seen, in words (may be missing) |
| `newsBad` | flag | Whether one of them failed |
| `buttons` | list | What it offers, in order; the `id` is the action of its button |
| `buttons[].id` | text | Its action |
| `buttons[].label` | text | Its words |
| `buttons[].main` | flag | Whether it is the one to press first |
| `buttons[].danger` | flag | Whether it stops, cancels or removes something |
| `buttons[].off` | flag | Whether it cannot be pressed now |

| Action | What a press does |
| --- | --- |
| `last` | Opens the latest run that ended |
| `toggle` | Switches it on or off |

| Part | What Kettu draws |
| --- | --- |
| `mark` | Mark of the agent or picture of the Bot |
| `switch` | Its switch |
| `strip` | Its latest runs as a strip, each with its details and what it offers |
| `menu` | The button of its menu |

To start from:

```html
<div class="top">
  <k-part name="mark" />
  <span class="who">
    <b>{who}</b>
    <span class="host" k-if="host" data-away="{away}">{host}</span>
    <span k-if="project">{project}</span>
  </span>
  <span class="menu"><k-part name="menu" /></span>
  <k-part name="switch" />
</div>
<h3>{name}</h3>
<div class="next" data-state="{state}">
  <span class="when">
    <b>{status}</b>
    <small k-if="detail">{detail}</small>
  </span>
  <span class="end">
    <span class="wait" k-if="wait">{wait}</span>
    <k-each of="buttons" as="button">
      <button k-action="{button.id}" aria-disabled="{button.off}" data-over="{wait != ''}">
        {button.label}
      </button>
    </k-each>
  </span>
  <p k-if="hint">{hint}</p>
</div>
<div class="runs">
  <div class="strip"><k-part name="strip" /></div>
  <div class="caption">
    <span>{span}</span>
    <span k-if="verdict" data-tone="{verdictTone}">{verdict}</span>
  </div>
</div>
<div class="last">
  <button k-if="last" k-action="last">
    <span class="head">
      <i data-bad="{last.bad}"></i>
      <b data-bad="{last.bad}">{last.status}</b>
      <span k-if="last.when">{last.when}</span>
      <em k-if="news" data-bad="{newsBad}">{news}</em>
    </span>
    <span class="said">{last.said}</span>
  </button>
  <div k-if="noRuns">
    <span class="head"><i data-none="true"></i><b>{noRuns}</b></span>
    <span class="said">{noRunsHint}</span>
  </div>
</div>
```

### `tasks.card`

What shows over a workflow task in the sidebar.

| Field | Type | What it is |
| --- | --- | --- |
| `title` | text | The task |
| `status` | text | `running`, `done`, `dropped` or `cancelled` |
| `progress` | text | How far it is, such as `2/5` (may be missing) |
| `at` | number | The step it is at, from 1 (may be missing) |
| `steps` | list | Its steps, in order |
| `steps[].id` | text | Step |
| `steps[].name` | text | Its name |
| `steps[].state` | text | `done`, `running`, `needs_you`, `error`, `waiting` or `not_reached` |
| `steps[].word` | text | Its state in a word (may be missing) |
| `steps[].current` | flag | Whether the task is at it |
| `facts` | list | Its project, agents, branch and latest activity |
| `facts[].id` | text | `project`, `agents`, `branch` or `activity` |
| `facts[].label` | text | What it is |
| `facts[].value` | text | What it says |

| Part | What Kettu draws |
| --- | --- |
| `ring` | Its steps as a ring |

To start from:

```html
<div class="head">
  <k-part name="ring" size="16" />
  <b>{title}</b>
  <span k-if="progress">{progress}</span>
</div>
<ol>
  <k-each of="steps" as="step">
    <li data-state="{step.state}" data-current="{step.current}">
      <i></i>
      <span class="name">{step.name}</span>
      <span class="word" k-if="step.word">{step.word}</span>
    </li>
  </k-each>
</ol>
<dl>
  <k-each of="facts" as="fact">
    <div>
      <dt>{fact.label}</dt>
      <dd data-code="{fact.id == 'branch'}">{fact.value}</dd>
    </div>
  </k-each>
</dl>
```

### `bots.profile`

The top of a Bot’s own column: who it is, how it is and what it does.

| Field | Type | What it is |
| --- | --- | --- |
| `name` | text | Its name |
| `state` | text | `replying`, `working`, `waiting`, `offline`, `paused` or `idle` |
| `status` | text | The same in words |
| `role` | text | What it does, in a sentence (may be missing) |
| `agent` | text | Its agent |
| `agentName` | text | Name of the agent |
| `model` | text | Its model (may be missing) |
| `host` | text | Name of the computer it lives on |
| `running` | number | Tasks it works on |
| `waiting` | number | What waits for you |
| `today` | number | Tasks of today |

| Action | What a press does |
| --- | --- |
| `settings` | Opens its settings |

| Part | What Kettu draws |
| --- | --- |
| `picture` | Its picture with its state; `size` sets how large |
| `agent` | Mark of its agent |

To start from:

```html
<k-part name="picture" size="64" />
<h2>{name}</h2>
<div class="status">
  <i data-state="{state}"></i>
  <span>{status}</span>
  <span class="host">{host}</span>
</div>
<p k-if="role">{role}</p>
```

### `bots.task`

A task of a Bot, in its own column: one that waits for you, one that runs, waits its turn or is done. A press on it opens it.

| Field | Type | What it is |
| --- | --- | --- |
| `kind` | text | `session`, `workflow` or `handoff`: how it is done |
| `state` | text | `needs_you`, `running`, `queued`, `waiting_host`, `done` or `ended` |
| `title` | text | What it is about |
| `detail` | text | What it waits for, or what came out (may be missing) |
| `status` | text | How it stands, in a word (may be missing) |
| `working` | flag | Whether the Bot works on it now |
| `waiting` | flag | Whether it waits for you |
| `full` | flag | Whether Kettu shows it as a card with everything in view, not as a row |
| `time` | text | When, or for how long (may be missing) |
| `project` | text | Name of the project (may be missing) |
| `branch` | text | Its branch (may be missing) |

| Part | What Kettu draws |
| --- | --- |
| `mark` | Mark of the agent, the ring of a workflow, or how it ended |
| `actions` | What it offers, such as Handle in chat, Stop or Details, with what each asks |

To start from:

```html
<span class="mark" data-state="{state}"><k-part name="mark" /></span>
<div class="text">
  <div class="line">
    <b title="{title}">{title}</b>
    <span class="end" k-if="!full"><i class="dot" k-if="working && time"></i>{time}</span>
  </div>
  <p k-if="full && detail">{detail}</p>
  <div class="slot" data-offers="{kind != 'handoff'}">
    <div class="facts">
      <span class="badge" k-if="status && waiting">{status}</span>
      <span k-if="full && time">{time}</span>
      <span class="lead" k-if="!full && detail && !(kind == 'session' && working && branch)"
        >{detail}</span
      >
      <span k-if="kind == 'handoff' && status">{status}</span>
      <span k-if="project">{project}</span>
      <code k-if="branch && !full && kind == 'session' && (working || !detail)">{branch}</code>
    </div>
    <div class="actions"><k-part name="actions" /></div>
  </div>
</div>
```

### `plugins.item`

Something installed: a row of the Installed lists, and the top of its own page. Plugins, skills, MCP servers and workflows share it. A press on a row opens its page.

| Field | Type | What it is |
| --- | --- | --- |
| `place` | text | `list` or `page` |
| `kind` | text | `plugin`, `skill`, `mcp`, `workflow`, `theme`, `avatarPack` or `card` |
| `kindName` | text | The same in the language of the interface |
| `name` | text | Its name |
| `publisher` | text | Who publishes it (may be missing) |
| `verified` | flag | Whether Kettu verified the publisher |
| `description` | text | What it does (may be missing) |
| `version` | text | Its version (may be missing) |
| `installs` | text | How often it was installed, in words (may be missing) |
| `note` | text | What else to know, such as when it was last used (may be missing) |
| `host` | text | Name of the computer, when there are several (may be missing) |
| `tag` | text | A short mark, such as that it is loaded from a folder (may be missing) |
| `on` | flag | Whether it is switched on |
| `status` | text | How it stands (may be missing) |
| `tone` | text | `ok`, `off`, `update`, `warn` or `info` |

| Action | What a press does |
| --- | --- |
| `publisher` | Opens the page of its publisher, from its own page |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its picture |
| `about` | The middle of a row: what it does, or who can use it |
| `status` | How it stands, with its mark |
| `step` | What to do about it, when there is something |
| `switch` | Its switch, in a row |
| `actions` | Install, update, switch and menu, on its page |
| `verified` | The mark of a verified publisher |

To start from:

```html
<div class="{place}" data-on="{on}">
  <k-part class="icon" name="icon" />
  <div class="who">
    <b>{name}<small k-if="tag">{tag}</small></b>
    <span class="by">
      <button k-if="place == 'page' && publisher" k-action="publisher">{publisher}</button>
      <span k-if="place == 'list' && publisher">{publisher}</span>
      <k-part name="verified" />
      <span k-if="place == 'page'">{kindName}</span>
      <span k-if="place == 'page' && version">{version}</span>
      <span k-if="installs">{installs}</span>
      <span k-if="host">{host}</span>
    </span>
    <p k-if="place == 'page' && description">{description}</p>
    <span class="by" k-if="note">{note}</span>
  </div>
  <div class="about" k-if="place == 'list'"><k-part name="about" /></div>
  <div class="status" k-if="place == 'list'"><k-part name="status" /><k-part name="step" /></div>
  <div class="end"><k-part name="switch" /><k-part class="actions" name="actions" /></div>
</div>
```

### `browser.bar`

The bar over a page in Kettu’s own browser, in the side panel. A new tab and a browser joined from outside keep Kettu’s.

| Field | Type | What it is |
| --- | --- | --- |
| `url` | text | Address of the page (may be missing) |
| `site` | text | The same as the address shows it, such as `example.com/news` (may be missing) |
| `warning` | flag | Whether its certificate has a problem |
| `loading` | flag | Whether it is loading |
| `finding` | flag | Whether the search in the page is open |
| `tools` | flag | Whether the developer tools are open |
| `pointing` | flag | Whether the user is pointing at parts of the page |
| `errors` | number | Errors in the console |
| `readOnly` | flag | Whether the page can only be looked at |
| `can` | group | What is there now |
| `can.back` | flag | Going back |
| `can.forward` | flag | Going forward |
| `can.point` | flag | Pointing at parts of the page |
| `can.open` | flag | Opening it in the user’s browser |
| `labels` | group | Words for the buttons |
| `labels.back` | text | Back |
| `labels.forward` | text | Forward |
| `labels.reload` | text | Reload |
| `labels.stop` | text | Stop |
| `labels.find` | text | Search in the page |
| `labels.tools` | text | Developer tools |
| `labels.point` | text | Point at parts of the page |
| `labels.open` | text | Open in the user’s browser |

| Action | What a press does |
| --- | --- |
| `back` | Goes back |
| `forward` | Goes forward |
| `reload` | Loads the page again |
| `stop` | Stops loading |
| `find` | Shows or hides the search in the page |
| `tools` | Shows or hides the developer tools |
| `point` | Starts or stops pointing at parts of the page |
| `open` | Opens the page in the user’s browser |

| Part | What Kettu draws |
| --- | --- |
| `address` | The address, to read and to type in, with its certificate and sign-in |
| `engine` | Which browser is used, with its menu |
| `size` | The size of the page, with its menu |
| `plugins` | The buttons plugins add here |

To start from:

```html
<k-part name="engine" />
<button
  k-action="back"
  title="{labels.back}"
  aria-label="{labels.back}"
  aria-disabled="{!can.back}"
  k-if="!readOnly"
>
  <k-icon name="ArrowLeft01" size="15" />
</button>
<button
  k-action="forward"
  title="{labels.forward}"
  aria-label="{labels.forward}"
  aria-disabled="{!can.forward}"
  k-if="!readOnly"
>
  <k-icon name="ArrowRight01" size="15" />
</button>
<button
  k-action="reload"
  title="{labels.reload}"
  aria-label="{labels.reload}"
  k-if="!readOnly && !loading"
>
  <k-icon name="Reload" size="15" />
</button>
<button
  k-action="stop"
  title="{labels.stop}"
  aria-label="{labels.stop}"
  k-if="!readOnly && loading"
>
  <k-icon name="Cancel01" size="15" />
</button>
<span class="address"><k-part name="address" /></span>
<button
  k-action="point"
  title="{labels.point}"
  aria-label="{labels.point}"
  aria-disabled="{!can.point}"
  aria-pressed="{pointing}"
  k-if="!readOnly"
>
  <k-icon name="CursorRectangleSelection01" size="15" />
</button>
<k-part name="size" />
<button k-action="find" title="{labels.find}" aria-label="{labels.find}" aria-pressed="{finding}">
  <k-icon name="Search01" size="15" />
</button>
<button k-action="tools" title="{labels.tools}" aria-label="{labels.tools}" aria-pressed="{tools}">
  <k-icon name="CodeSquare" size="15" />
  <i k-if="errors > 0"></i>
</button>
<k-part name="plugins" />
<button
  k-action="open"
  title="{labels.open}"
  aria-label="{labels.open}"
  aria-disabled="{!can.open}"
>
  <k-icon name="LinkSquare02" size="15" />
</button>
<span class="loading" k-if="loading"></span>
```

## Menu bar panel

### `tray.widget`

A widget of the menu bar panel, in each of its sizes (from 0.1.99). Kettu arranges the widgets, keeps each to its place and draws the handles to move, resize and remove them. A press on one does `open`, except on `pages`, `limits` and the large `usage`, which hold several things to press.

| Field | Type | What it is |
| --- | --- | --- |
| `kind` | text | `new-session`, `open-kettu`, `pages`, `remote`, `island`, `sound`, `prevent-sleep`, `theme`, `usage`, `limits`, `routines` or `plugin` |
| `size` | text | Columns by rows: `1x1`, `2x1` and `4x1` are one row, 50 pixels high, or 40 for a `4x1` of `new-session`, `routines` or a plugin; `2x2` is 108 high; `4x2` and `4x2-bars` are as high as what they show |
| `state` | text | `on`, `off`, `busy`, `warning` or `failed` for a switch; `ready`, `busy`, `empty` or `failed` for `usage`, `limits` and a plugin; `ready`, `busy`, `waiting` or `failed` for `routines`; `ready` for the rest |
| `title` | text | Its name, or the line a plugin gives |
| `short` | text | Its name or its state in a word or two, for the smallest size |
| `note` | text | How it stands, in words (may be missing) |
| `next` | text | When the next routine runs (may be missing) |
| `shortcut` | text | Its keys, such as `⌘N` (may be missing) |
| `settings` | text | What the button to its settings is called; only a switch has one (may be missing) |
| `value` | text | Its figure, such as the cost of the range or the value of a plugin (may be missing) |
| `unit` | text | What the figure of `usage` counts, in words (may be missing) |
| `detail` | text | What stands with the figure, such as the tokens (may be missing) |
| `saved` | text | What came from the prompt cache, or what that saved (may be missing) |
| `age` | text | How old what it shows is, once it is old (may be missing) |
| `refreshing` | flag | Whether newer figures are being read |
| `progress` | number | How far something of a plugin is, 0 to 100 (may be missing) |
| `tone` | text | Tone a plugin gives: `info`, `success`, `warning` or `danger` (may be missing) |
| `message` | text | What to say in place of the figures, when it is empty or failed (may be missing) |
| `hint` | text | A line under that (may be missing) |
| `button` | text | The words of the button under it: `retry` when reading failed, else `open` (may be missing) |
| `pages` | list | The pages of `pages` |
| `pages[].id` | text | Its name, which is its action and the part with its icon |
| `pages[].label` | text | Its words |
| `pages[].mark` | text | What its routines want: `waiting`, `failed` or `unread` (may be missing) |
| `ranges` | list | The ranges the large `usage` can show |
| `ranges[].id` | text | `today` or `7d`, which is the action that shows it |
| `ranges[].label` | text | Its words |
| `ranges[].selected` | flag | Whether it shows |
| `bars` | list | The usage over time, oldest first |
| `bars[].label` | text | Its day or hour |
| `bars[].value` | text | Its cost or its tokens, in words |
| `bars[].detail` | text | The other of the two (may be missing) |
| `bars[].share` | number | Its amount against the highest, 0 to 1 |
| `bars[].peak` | flag | Whether it is the highest |
| `agents` | list | The agents in the usage of the range |
| `agents[].id` | text | Its name for Kettu, which is the part with its mark |
| `agents[].name` | text | Its name |
| `agents[].tokens` | text | Its tokens, in words |
| `agents[].cost` | text | Its cost, or that its price is not known |
| `agents[].share` | number | Its amount against the largest of them, 0 to 1 |
| `agents[].color` | text | Its color in Kettu’s charts |

| Action | What a press does |
| --- | --- |
| `open` | Does what the widget is for: opens the page or the app, or turns the switch |
| `settings` | Opens the settings of the switch |
| `retry` | Reads the usage again |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its icon, or moving dots while it is `busy` |
| `chart` | The bars of the usage, with what each says when pointed at |
| `accounts` | The plan limits of the accounts, as `limits` arranges them in this size; `usage.limits` draws each |

To start from:

```html
<div
  class="tile {size == '4x2-bars' ? 'card' : size == '4x2' ? 'card' : ''}"
  data-kind="{kind}"
  data-size="{size}"
  data-state="{kind == 'usage' || kind == 'plugin' ? '' : state}"
>
  <k-each of="pages" as="page">
    <button class="page" k-action="{page.id}">
      <i class="mark" k-if="page.mark" data-mark="{page.mark}"></i>
      <k-part name="{page.id}" size="15" />
      <span>{page.label}</span>
    </button>
  </k-each>

  <div class="small" k-if="size == '1x1'">
    <i class="dot"></i>
    <k-part class="icon" name="icon" size="16" />
    <span>{short}</span>
  </div>

  <div class="line" k-if="size == '2x1'">
    <k-part class="icon" name="icon" size="16" />
    <div class="words">
      <b>{title}</b>
      <span class="note">
        <span class="keys" k-if="shortcut">{shortcut}</span>
        <i class="dot"></i>
        <span class="value" k-if="value" data-tone="{tone}">{value}</span>
        <span class="said" k-if="note">{note}</span>
        <span class="cut" k-if="next && state != 'busy'">· {next}</span>
      </span>
    </div>
    <button
      class="gear"
      k-if="settings"
      k-action="settings"
      title="{settings}"
      aria-label="{settings}"
    >
      <svg viewBox="0 0 24 24" width="13" height="13" fill="none">
        <path d="M9.00005 6C9.00005 6 15 10.4189 15 12C15 13.5812 9 18 9 18" />
      </svg>
    </button>
  </div>

  <div
    class="line"
    k-if="size == '4x1' && (kind == 'new-session' || kind == 'routines' || kind == 'plugin')"
  >
    <k-part class="icon" name="icon" size="15" />
    <b>{title}</b>
    <span class="cut" k-if="detail || (kind == 'plugin' && note)">{detail ? detail : note}</span>
    <k-space />
    <span class="keys" k-if="shortcut">{shortcut}</span>
    <span class="value" k-if="value" data-tone="{tone}">{value}</span>
    <span class="pill" k-if="kind == 'routines'">{note}</span>
  </div>

  <div class="line" k-if="size == '4x1' && kind == 'usage'">
    <k-part class="icon" k-if="state == 'busy'" name="icon" size="12" />
    <b k-if="state == 'busy'">{message}</b>
    <div class="words" k-if="state == 'ready'">
      <span class="figure"><strong>{value}</strong> {unit} <em k-if="saved">{saved}</em></span>
      <span class="under">{detail}</span>
    </div>
    <div class="words" k-if="state == 'empty' || state == 'failed'">
      <b class="message">{message}</b>
      <span class="under">{state == 'failed' ? button : unit}</span>
    </div>
    <k-part k-if="state == 'ready'" name="chart" />
    <span k-if="state == 'empty' || state == 'failed'">
      <svg class="go" viewBox="0 0 24 24" width="13" height="13" fill="none">
        <path
          d="M9 6.65032C9 6.65032 15.9383 6.10759 16.9154 7.08463C17.8924 8.06167 17.3496 15 17.3496 15M16.5 7.5L6.5 17.5"
        />
      </svg>
    </span>
    <i class="wait" k-if="state == 'busy'" style="width: 64px; height: 18px"></i>
  </div>

  <div class="square" k-if="size == '2x2'">
    <div>
      <div class="head">
        <span>{title}</span>
        <k-part k-if="state == 'busy'" name="icon" size="10" />
        <span k-if="state != 'busy'">
          <svg class="go" viewBox="0 0 24 24" width="12" height="12" fill="none">
            <path
              d="M9 6.65032C9 6.65032 15.9383 6.10759 16.9154 7.08463C17.8924 8.06167 17.3496 15 17.3496 15M16.5 7.5L6.5 17.5"
            />
          </svg>
        </span>
      </div>
      <strong>{value ? value : '—'}</strong>
      <span class="under">
        {state == 'failed' ? message : detail ? detail : unit}
        <em k-if="saved">· {saved}</em>
      </span>
    </div>
    <k-part class="wide" name="chart" />
  </div>

  <div
    class="line press"
    k-if="kind == 'limits' && size == '4x1' && state == 'empty'"
    k-action="open"
  >
    <k-part class="icon" name="icon" size="15" />
    <b>{message}</b>
    <k-space />
    <svg class="go" viewBox="0 0 24 24" width="12" height="12" fill="none">
      <path
        d="M9 6.65032C9 6.65032 15.9383 6.10759 16.9154 7.08463C17.8924 8.06167 17.3496 15 17.3496 15M16.5 7.5L6.5 17.5"
      />
    </svg>
  </div>

  <div class="head" k-if="size == '4x2' || size == '4x2-bars'">
    <span>{title}</span>
    <k-part k-if="state == 'busy' || refreshing" name="icon" size="10" />
    <span class="age" k-if="age && kind == 'limits'">{age}</span>
    <span class="age" k-if="state == 'busy'">{message}</span>
    <k-space />
    <span class="tabs" k-if="state != 'busy' && ranges.length > 0">
      <k-each of="ranges" as="range">
        <button k-action="{range.id}" data-on="{range.selected}">{range.label}</button>
      </k-each>
    </span>
    <button class="link" k-if="state == 'ready' || state == 'busy'" k-action="open">
      <svg class="go" viewBox="0 0 24 24" width="12" height="12" fill="none">
        <path
          d="M9 6.65032C9 6.65032 15.9383 6.10759 16.9154 7.08463C17.8924 8.06167 17.3496 15 17.3496 15M16.5 7.5L6.5 17.5"
        />
      </svg>
    </button>
  </div>

  <div class="hero" k-if="kind == 'usage' && size == '4x2' && state == 'ready'">
    <div>
      <strong>{value}</strong>
      <span class="under">
        {detail} <span k-if="saved">·</span> <em k-if="saved">{saved}</em>
      </span>
    </div>
    <k-part name="chart" />
  </div>
  <div class="hero" k-if="kind == 'usage' && size == '4x2' && state == 'busy'">
    <div>
      <i class="wait" style="width: 74px; height: 22px"></i>
      <i class="wait" style="width: 116px; height: 11px; margin-top: 7px"></i>
    </div>
    <i class="wait" style="width: 60px; height: 26px"></i>
  </div>
  <div class="old" k-if="age && kind == 'usage' && size == '4x2'">
    <span>{age}</span>
    <button class="link" k-action="retry">{button}</button>
  </div>
  <div class="shares" k-if="size == '4x2' && agents.length > 0">
    <k-each of="agents" as="agent">
      <i style="flex-grow: {agent.share}; background: {agent.color}"></i>
    </k-each>
  </div>
  <div class="agents" k-if="size == '4x2' && agents.length > 0">
    <k-each of="agents" as="agent">
      <button k-action="open">
        <k-part name="{agent.id}" size="12" />
        <span class="cut">{agent.name}</span>
        <k-space />
        <span class="tokens">{agent.tokens}</span>
        <b>{agent.cost}</b>
      </button>
    </k-each>
  </div>

  <k-part class="accounts" name="accounts" />

  <div
    class="nothing"
    k-if="(size == '4x2' || size == '4x2-bars') && (state == 'empty' || state == 'failed')"
  >
    <div class="words">
      <b class="message">{message}</b>
      <span class="under">{hint}</span>
    </div>
    <button k-action="{state == 'failed' ? 'retry' : 'open'}">{button}</button>
  </div>

  <span class="progress" k-if="progress >= 0" data-tone="{tone}">
    <i style="width: {progress}%"></i>
  </span>
</div>
```

## Settings, dialogs and menus

### `settings.frame`

The window of Settings: its box, its size and where the sections and the open page stand. The element around it is in the middle of the app and has a size of its own until the style gives it another; on a phone it fills the window and has `data-phone-view`. Kettu adds the sections and the page where the template leaves them out, and closes Settings on Escape or a press beside it.

| Field | Type | What it is |
| --- | --- | --- |
| `phone` | flag | Whether it fills the window, as on a phone, where one of the two shows at a time |
| `view` | text | `list`, `results` or `page`: what a phone shows now |

| Action | What a press does |
| --- | --- |
| `close` | Closes Settings, for a button of the template in place of the part `close`; not on a phone, where the page's own bar has it |

| Part | What Kettu draws |
| --- | --- |
| `nav` | The sections, drawn by `settings.nav` |
| `page` | The open page, or what the search finds. It scrolls by itself |
| `close` | Kettu's button that closes Settings |

To start from:

```html
<k-part class="nav" name="nav" />
<k-part class="page" name="page" />
<button class="close" k-if="!phone" k-action="close"><k-icon name="Cancel01" size="16" /></button>
```

### `settings.nav`

The list of sections at the left of Settings, or its first page on a phone. The entry of the open section has `aria-current="page"`, and `layout` arranges the sections within their group; Appearance always stays. On a phone the element around it has `data-phone-view`, `list` or, while searching, `results`.

| Field | Type | What it is |
| --- | --- | --- |
| `phone` | flag | Whether it fills the window, as on a phone |
| `searching` | flag | Whether something is typed into the search |
| `groups` | list | The sections in their groups |
| `groups[].id` | text | Its place, such as `0` |
| `groups[].scope` | flag | Whether the choice of a computer belongs above it |
| `groups[].sections` | list | Its sections |
| `groups[].sections[].id` | text | Section, such as `appearance`: the name of its icon as a part and of its action |
| `groups[].sections[].title` | text | Its name in the language of the interface |
| `groups[].sections[].current` | flag | Whether it is open |
| `groups[].sections[].dim` | flag | Whether the search finds nothing in it |
| `groups[].sections[].count` | number | How many settings the search finds in it (may be missing) |
| `groups[].sections[].badge` | number | What waits in it (may be missing) |
| `groups[].sections[].mark` | text | Why it has a dot or a badge, in words (may be missing) |
| `groups[].sections[].tone` | text | `info` or `attention`, for the dot or the badge (may be missing) |

| Action | What a press does |
| --- | --- |
| `close` | Closes Settings; only on a phone, elsewhere the page has the button |

| Part | What Kettu draws |
| --- | --- |
| `title` | The word Settings, which names the window for screen readers |
| `search` | The search field |
| `scope` | The choice of the computer the sections after it belong to |

| Layout | Values |
| --- | --- |
| `order`, `hide`, `hover` | `general`, `appearance`, `layout`, `conversation`, `notifications`, `shortcuts`, `browser`, `account`, `hosts`, `agents`, `roles`, `harnesses`, `providers`, `memory`, `workflows`, `devtools`, `artifacts`, `remote`, `ssh-servers`, `permissions`, `storage`, `advanced`, `updates`, `about` |

To start from:

```html
<div class="head">
  <k-part name="title" />
  <button class="close" k-if="phone" k-action="close"><k-icon name="Cancel01" size="18" /></button>
</div>
<k-part class="search" name="search" />
<div class="list" k-if="!phone || !searching">
  <k-each of="groups" as="group">
    <div class="group">
      <k-part class="scope" k-if="group.scope" name="scope" />
      <k-each of="group.sections" as="section">
        <button class="entry" k-action="{section.id}" data-dim="{section.dim}">
          <k-part name="{section.id}" size="15" />
          <span class="title">{section.title}</span>
          <span class="badge" k-if="section.badge" data-tone="{section.tone}" title="{section.mark}"
            >{section.badge}</span
          >
          <span
            class="dot"
            k-if="section.mark && !section.badge"
            data-tone="{section.tone}"
            title="{section.mark}"
          ></span>
          <span class="count" k-if="section.count">{section.count}</span>
        </button>
      </k-each>
    </div>
  </k-each>
</div>
```

### `settings.header`

The head of a page in Settings: of a section, or of one thing, such as an agent.

| Field | Type | What it is |
| --- | --- | --- |
| `thing` | flag | Whether it is about one thing, which has a mark and a way back |
| `described` | flag | Whether there is a line under the title |

| Action | What a press does |
| --- | --- |
| `back` | Goes back to the list; only on the page of one thing |

| Part | What Kettu draws |
| --- | --- |
| `title` | The title |
| `description` | The line under it |
| `back` | The name of the list to go back to |
| `mark` | The mark of the thing |
| `state` | What state the thing is in |
| `actions` | Its buttons |

To start from:

```html
<button class="back" k-if="thing" k-action="back">
  <k-icon name="ArrowLeft01" size="14" /><k-part name="back" />
</button>
<div class="head">
  <k-part class="mark" name="mark" />
  <div class="text" data-thing="{thing}">
    <k-part class="title" name="title" />
    <k-part class="description" name="description" />
    <k-part class="state" name="state" />
  </div>
  <k-part class="actions" name="actions" />
</div>
```

### `settings.group`

A group of settings: its heading, its rows and the note under them.

| Field | Type | What it is |
| --- | --- | --- |
| `titled` | flag | Whether it has a heading |
| `described` | flag | Whether there is a line under the heading |
| `first` | flag | Whether it comes first on its page |
| `card` | flag | Whether its rows want a card; one that lays itself out does not |

| Part | What Kettu draws |
| --- | --- |
| `title` | The heading, with its count |
| `description` | The line under it |
| `actions` | Its buttons |
| `rows` | The rows. The line between two of them is `--line` |
| `note` | The note under them |

To start from:

```html
<div class="head" k-if="titled" data-first="{first}">
  <div class="text">
    <k-part class="title" name="title" />
    <k-part class="description" name="description" />
  </div>
  <k-part name="actions" />
</div>
<div class="{card ? 'card' : 'plain'}" data-first="{first && !titled}">
  <k-part class="rows" name="rows" />
</div>
<k-part class="note" name="note" />
```

### `settings.row`

One setting: its name, what it does, and its control.

| Field | Type | What it is |
| --- | --- | --- |
| `described` | flag | Whether there is a line under the name |
| `block` | flag | Whether it is the first line of a larger block, which has a margin already |

| Part | What Kettu draws |
| --- | --- |
| `name` | The name |
| `description` | The line under it |
| `control` | The switch, the menu or the buttons |

To start from:

```html
<div class="row" data-block="{block}">
  <div class="text">
    <k-part class="name" name="name" />
    <k-part class="description" name="description" />
  </div>
  <k-part class="control" name="control" />
</div>
```

### `settings.item`

A row that stands for a thing, such as an agent, a computer or a model provider.

| Field | Type | What it is |
| --- | --- | --- |
| `opens` | flag | Whether it opens a page of its own, which a press anywhere on it does |

| Part | What Kettu draws |
| --- | --- |
| `lead` | What stands before the mark, such as a handle to move the row |
| `mark` | Its mark |
| `name` | Its name, with what belongs to it |
| `lines` | The lines under the name |
| `end` | Its state, or its control |

To start from:

```html
<div class="item">
  <k-part name="lead" />
  <k-part class="mark" name="mark" />
  <div class="text">
    <k-part class="name" name="name" />
    <k-part name="lines" />
  </div>
  <k-part class="end" name="end" />
  <k-icon class="more" k-if="opens" name="ArrowRight01" size="14" />
</div>
```

### `dialog.frame`

The frame of every dialog. A dialog with a layout of its own (`own`) comes whole in `body`, its title and buttons too. What the template leaves out, Kettu adds.

Asks the user to trust something, so its words and what its buttons do always come from Kettu, and the user may have it always look like Kettu.

| Field | Type | What it is |
| --- | --- | --- |
| `kind` | text | `dialog`, or `alert` for a question that has to be answered |
| `size` | text | `confirm`, `form`, `wide` or `viewer`, narrowest first |
| `danger` | flag | Whether its main button deletes or ends something |
| `own` | flag | Whether it lays itself out, with its own margin |
| `empty` | flag | Whether there is nothing between its words and its buttons |
| `titled` | flag | Whether it has a title |
| `described` | flag | Whether it has a line under the title |
| `closable` | flag | Whether it has a button that closes it |
| `actions` | flag | Whether it has buttons at its end |
| `trust` | text | What it asks to be trusted with, such as `permission`, `install`, `sign-in` or `confirm`; missing in any other dialog. Words of the template do not show in one that has it (may be missing) |

| Action | What a press does |
| --- | --- |
| `close` | Closes the dialog, for a button of the template in place of the part `close` |

| Part | What Kettu draws |
| --- | --- |
| `title` | The title, which names the dialog for screen readers |
| `description` | The line under it |
| `tools` | Small buttons beside the title |
| `body` | What is in it |
| `footer` | Its buttons |
| `close` | Kettu's button that closes it |

To start from:

```html
<div class="head" k-if="titled || described || closable">
  <div class="text">
    <k-part class="title" name="title" />
    <k-part class="description" name="description" />
  </div>
  <k-part name="tools" />
  <k-part name="close" />
</div>
<div class="body" data-own="{own}" data-empty="{empty}" data-actions="{actions}">
  <k-part class="content" name="body" />
</div>
<k-part class="foot" k-if="actions" name="footer" />
```

### `menu.frame`

A menu: from a button, on right click, a submenu, a choice of values or a list to search. Set `--k-highlight` for the color of the highlight that moves between its entries, `transparent` for none.

| Field | Type | What it is |
| --- | --- | --- |
| `kind` | text | `menu`, `context`, `submenu`, `select` or `search` |

| Part | What Kettu draws |
| --- | --- |
| `items` | The entries, each a `menu.item`, with their headings and separators |

To start from:

```html
<k-part name="items" />
```

### `menu.item`

An entry of a menu. The element around it has `data-highlighted` under the pointer or the keyboard, `data-checked` or `data-selected` when it is chosen, `data-disabled`, and `data-popup-open` while its submenu is open.

| Field | Type | What it is |
| --- | --- | --- |
| `kind` | text | `action`, `check`, `radio`, `submenu` or `option` |
| `danger` | flag | Whether it deletes or ends something |
| `disabled` | flag | Whether it cannot be chosen now |
| `inset` | flag | Whether it lines up with entries that have an icon |
| `choice` | flag | Whether it can be chosen and stay so, as `check`, `radio` and `option` |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its icon |
| `label` | What it says |
| `shortcut` | Its keys, or a short word at its end |
| `check` | A check mark, there while it is chosen |

To start from:

```html
<div class="item" data-danger="{danger}" data-inset="{inset}">
  <k-part class="icon" name="icon" />
  <k-part class="label" name="label" />
  <k-part class="shortcut" name="shortcut" />
  <k-icon class="more" k-if="kind == 'submenu'" name="ArrowRight01" size="14" />
  <k-part class="check" k-if="choice" name="check" />
</div>
```

### `menu.account`

The menu of the account at the sidebar's foot: who is signed in, what the account uses of its plan, help, and signing in or out.

| Field | Type | What it is |
| --- | --- | --- |
| `name` | text | Name of the account, or what stands in its place |
| `line` | text | Its email address, or what is going on |
| `state` | text | `signed-in`, `signing-in`, `signed-out`, `self-hosted` without an account, or `host` where the web client shows a computer |
| `plan` | text | No longer given: Kettu does not name the plan of an account (may be missing) |
| `paid` | flag | No longer used, always off |
| `groups` | list | Its entries in their groups |
| `groups[].id` | text | Its place, such as `0` |
| `groups[].note` | text | A line over its entries (may be missing) |
| `groups[].entries` | list | Its entries |
| `groups[].entries[].id` | text | Entry, such as `devices`, `storage`, `points` or `sign-out`: the name of its icon as a part and of its action |
| `groups[].entries[].label` | text | What it says |
| `groups[].entries[].look` | text | `primary` for the one thing to do, `soft` for a calm button (may be missing) |
| `groups[].entries[].detail` | text | A word at its end, such as the version (may be missing) |
| `groups[].entries[].shortcut` | text | Its shortcut (may be missing) |
| `groups[].entries[].used` | text | How much of it is used, or how many there are (may be missing) |
| `groups[].entries[].limit` | text | How much of it the plan gives (may be missing) |
| `groups[].entries[].level` | text | `high` or `full` when little or nothing is left (may be missing) |
| `groups[].entries[].unread` | flag | Whether it shows a number that is not known yet |

| Action | What a press does |
| --- | --- |
| `profile` | Opens the account on the web; only when signed in |

| Part | What Kettu draws |
| --- | --- |
| `picture` | Picture of the account, its initials or a mark |

To start from:

```html
<div class="card">
  <div class="who" k-action="profile">
    <k-part class="picture" name="picture" />
    <span class="text">
      <span class="name"><b>{name}</b></span>
      <span class="line">{line}</span>
    </span>
    <k-icon class="go" name="ArrowUpRight01" size="14" />
  </div>
  <k-each of="groups" as="group">
    <div class="group" data-note="{group.note}">
      <p k-if="group.note">{group.note}</p>
      <k-each of="group.entries" as="entry">
        <button class="entry" k-action="{entry.id}" data-look="{entry.look}">
          <k-part class="icon" name="{entry.id}" size="16" />
          <span class="label">{entry.label}</span>
          <span class="value" k-if="entry.used" data-level="{entry.level}"
            >{entry.used}<small k-if="entry.limit"> / {entry.limit}</small></span
          >
          <span class="faint" k-if="entry.unread">—</span>
          <span class="faint" k-if="entry.detail || entry.shortcut"
            >{entry.detail || entry.shortcut}</span
          >
        </button>
      </k-each>
    </div>
  </k-each>
</div>
```

### `popover.frame`

The frame of what opens over the page: a popover from a button, or a card on hover. The element around it has `data-side`.

| Field | Type | What it is |
| --- | --- | --- |
| `kind` | text | `popover` or `card` |

| Part | What Kettu draws |
| --- | --- |
| `content` | What is in it, with its own margin |

To start from:

```html
<k-part name="content" />
```

### `tooltip.frame`

A tooltip. The element around it has `data-side`.

| Part | What Kettu draws |
| --- | --- |
| `content` | What it says, with its own margin |
| `arrow` | Its arrow, colored by `--k-arrow` and `--k-arrow-line` |

To start from:

```html
<k-part name="content" />
<k-part name="arrow" />
```

## Small parts used everywhere

### `ui.button`

Every button. The element around it is the button itself: it keeps its keys, its focus ring and its size, and has `data-variant`, `data-size`, `data-icon-only` and `data-danger`, so most of the look is a rule on `:scope`.

| Field | Type | What it is |
| --- | --- | --- |
| `variant` | text | `primary`, `outline`, `secondary`, `ghost`, `quiet`, `link`, `danger`, `danger-outline` or `danger-tint` |
| `size` | text | `xs`, `sm`, `md` or `lg`: 24, 28, 32 or 36 pixels high |
| `label` | text | Its words, when it shows nothing else (may be missing) |
| `iconOnly` | flag | Whether it is an icon alone |
| `danger` | flag | Whether it deletes, stops or gives up something |
| `disabled` | flag | Whether it cannot be pressed |
| `busy` | flag | Whether what it started still runs, with no spinner among its content |
| `on` | flag | Whether it is pressed in, for a button that stays so (may be missing) |
| `open` | flag | Whether what it opens is open, for a button that opens something (may be missing) |

| Part | What Kettu draws |
| --- | --- |
| `content` | Its icon and words. With `display: contents` they lie in the button's own row, as Kettu lays them out |

To start from:

```html
<span class="busy" k-if="busy"></span>
<k-part class="content" name="content" />
```

### `ui.switch`

Every switch. The element around it is the switch itself, with its keys and its size.

| Field | Type | What it is |
| --- | --- | --- |
| `checked` | flag | Whether it is on |
| `disabled` | flag | Whether it cannot be changed |
| `size` | text | `sm` in menus, `md` everywhere else |

To start from:

```html
<span class="track" data-on="{checked}" data-off="{disabled}">
  <span class="thumb"></span>
</span>
```

### `ui.checkbox`

Every checkbox. The element around it is the checkbox itself, 16 pixels wide.

| Field | Type | What it is |
| --- | --- | --- |
| `state` | text | `on`, `off` or `mixed` |
| `disabled` | flag | Whether it cannot be changed |
| `invalid` | flag | Whether what is chosen is not allowed |

To start from:

```html
<span class="box" data-state="{state}" data-off="{disabled}" data-invalid="{invalid}">
  <k-icon k-if="state == 'on'" name="Tick02" size="11" width="2.4" />
  <span class="dash" k-if="state == 'mixed'"></span>
</span>
```

### `ui.segmented`

A few choices side by side, one of them chosen. Kettu gives the choices their role and their arrow keys.

| Field | Type | What it is |
| --- | --- | --- |
| `look` | text | `tray`, `buttons` or `underline`, as Kettu draws it here |
| `size` | text | `sm`, `md` or `lg`: 24, 28 or 32 pixels high |
| `full` | flag | Whether it takes the whole width, in equal pieces |
| `pages` | flag | Whether it switches pages, not a setting |
| `disabled` | flag | Whether nothing can be chosen |
| `options` | list | The choices, in order |
| `options[].id` | text | Its name, and the action that chooses it: `k-action="{option.id}"` |
| `options[].label` | text | Its words, when it has nothing but words (may be missing) |
| `options[].content` | text | The part with its words, or with what it shows in place of them |
| `options[].icon` | text | The part with its icon (may be missing) |
| `options[].count` | text | A small number after its words (may be missing) |
| `options[].chosen` | flag | Whether it is the one chosen |
| `options[].disabled` | flag | Whether it cannot be chosen |

To start from:

```html
<div class="track" data-look="{look}" data-size="{size}" data-full="{full}">
  <k-each of="options" as="option">
    <button
      class="choice"
      k-action="{option.id}"
      data-chosen="{option.chosen}"
      data-off="{option.disabled}"
    >
      <k-part k-if="option.icon" name="{option.icon}" />
      <k-part class="label" name="{option.content}" />
      <span class="count" k-if="option.count">{option.count}</span>
    </button>
  </k-each>
</div>
```

### `ui.input`

The frame around a text field, of one line or more. The field itself, with what is typed in it, stays with Kettu; `:scope:focus-within` is the frame while someone types, and it has `data-invalid` and `data-disabled`.

| Field | Type | What it is |
| --- | --- | --- |
| `lines` | flag | Whether it takes more than one line |
| `disabled` | flag | Whether it cannot be used |
| `invalid` | flag | Whether what is typed is not allowed |
| `readOnly` | flag | Whether its text can only be copied |

| Part | What Kettu draws |
| --- | --- |
| `field` | The text field, with the icons and buttons it has inside |

To start from:

```html
<k-part class="field" data-lines="{lines}" name="field" />
```

### `ui.badge`

A short state or count on a tint, such as Recommended or Beta. The element around it has `data-tone`.

| Field | Type | What it is |
| --- | --- | --- |
| `tone` | text | `neutral`, `primary`, `info`, `success`, `warning`, `error`, `attention`, `recommended`, `outline`, `ghost` or `link` |
| `label` | text | Its words, when it shows nothing else (may be missing) |

| Part | What Kettu draws |
| --- | --- |
| `content` | Its icon and words |

To start from:

```html
<k-part class="content" name="content" />
```

### `ui.avatar`

The frame around the picture of a person or a Bot.

| Field | Type | What it is |
| --- | --- | --- |
| `size` | number | Its width in pixels |
| `kind` | text | `person` or `bot` |
| `name` | text | Whose it is, when that is known (may be missing) |
| `state` | text | What a Bot does: `idle`, `running`, `needs_you` or `paused` (may be missing) |

| Part | What Kettu draws |
| --- | --- |
| `picture` | The picture, the letter or the animal, as large as the frame |
| `mark` | The small mark of what a Bot does, on the frame's corner |

To start from:

```html
<k-part class="picture" data-kind="{kind}" name="picture" />
<k-part name="mark" />
```

### `ui.empty`

What a page or a pane shows while it has nothing, or could not load. The element around it has `data-card` where it stands in place of a list.

| Field | Type | What it is |
| --- | --- | --- |
| `title` | text | Its title, when it is words alone (may be missing) |
| `text` | text | What it says under the title, when it is words alone (may be missing) |
| `icon` | flag | Whether it has an icon |
| `actions` | flag | Whether something can be pressed under it |
| `card` | flag | Whether it stands where a list would, on a card of its own |

| Part | What Kettu draws |
| --- | --- |
| `icon` | Its icon |
| `title` | Its title |
| `text` | What it says under the title |
| `actions` | Its buttons |

To start from:

```html
<k-part class="icon" name="icon" />
<k-part class="title" name="title" />
<k-part class="text" name="text" />
<k-part class="actions" name="actions" />
```

### `ui.ring`

How much of a whole is used or done, as a ring: a plan limit, the context window, the prompt cache. Its color is that of the text, or `--ring-fill` and `--ring-track` where Kettu sets them.

| Field | Type | What it is |
| --- | --- | --- |
| `value` | number | How much is filled, 0 to 1 |
| `size` | number | Its width in pixels |
| `width` | number | The width of its line in pixels |
| `gap` | number | The share of the turn left open at the bottom, as on a gauge |
| `look` | text | `ring`, `pie` or `arc`, half a circle, as Kettu draws it here |

To start from:

```html
<k-ring k-if="look == 'ring'" value="{value}" size="{size}" width="{width}" gap="{gap}" />
<k-arc k-if="look == 'arc'" value="{value}" size="{size}" width="{width}" />
<svg k-if="look == 'pie'" viewBox="0 0 16 16" width="{size}" height="{size}">
  <circle class="disc" cx="8" cy="8" r="7.5" />
  <circle
    class="wedge"
    cx="8"
    cy="8"
    r="3.75"
    pathLength="100"
    stroke-dasharray="{value * 100} 100"
    transform="rotate(-90 8 8)"
  />
</svg>
```

### `ui.steps`

The steps of a plan or a task as a small ring, a piece for each.

| Field | Type | What it is |
| --- | --- | --- |
| `size` | number | Its width in pixels |
| `count` | number | How many steps there are |
| `done` | number | How many are done |
| `steps` | list | Each step, in order |
| `steps[].state` | text | `done`, `running`, `needs_you`, `error`, `waiting` or `off` |

To start from:

```html
<svg viewBox="0 0 16 16" width="{size}" height="{size}">
  <k-each of="steps" as="step">
    <circle
      class="step"
      cx="8"
      cy="8"
      r="6"
      pathLength="{count}"
      stroke-dasharray="{count > 12 || count == 1 ? 1 : 0.8} {count}"
      transform="rotate({((index + (count > 12 || count == 1 ? 0 : 0.1)) / count) * 360 - 90} 8 8)"
      data-state="{step.state}"
    />
  </k-each>
</svg>
```

### `ui.bar`

How much of a whole is used or done, as a bar. It takes the width it is given; Kettu sets `--bar-height`, `--bar-fill` and `--bar-track` where a bar has a height or colors of its own.

| Field | Type | What it is |
| --- | --- | --- |
| `value` | number | How much is filled, 0 to 1; missing while work runs that does not say (may be missing) |
| `level` | text | `ok`, `high` or `full`, for how much of a plan limit is left (may be missing) |
| `label` | text | What it measures (may be missing) |

To start from:

```html
<k-bar k-if="value >= 0" value="{value}" />
<span class="busy" k-if="!(value >= 0)"></span>
```

### `ui.spinner`

The mark of something that runs. It takes the size it is given.

| Field | Type | What it is |
| --- | --- | --- |
| `label` | text | What a screen reader says, such as `Loading` |
| `look` | text | `work` for an agent at work, `wait` for something that loads |

To start from:

```html
<span class="ring" data-look="{look}"></span>
```
