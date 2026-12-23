// Writes `docs/theme-components.md`, the reference for theme authors, from what the components
// themselves declare, so it can never say something else.

import { COMPOSER_COMPONENTS } from './catalog/composer'
import { PAGES_COMPONENTS } from './catalog/pages'
import { SETTINGS_COMPONENTS } from './catalog/settings'
import { SIDEBAR_COMPONENTS } from './catalog/sidebar'
import { THREAD_COMPONENTS } from './catalog/thread'
import { TRAY_COMPONENTS } from './catalog/tray'
import { UI_COMPONENTS } from './catalog/ui'
import { WINDOW_COMPONENTS } from './catalog/window'
import { TEMPLATE_FORMATS, type TemplateFormat } from './expression'
import { COMMON_FIELDS, type ComponentSpec, type Fields, type FieldType } from './schema'
import { KIT_TAGS, type KitTag } from './template'

const FORMATS: Readonly<Record<TemplateFormat, string>> = {
  percent: '`62` → `62%`; `percent(1)` keeps one decimal',
  round: '`81.6` → `82`; `round(1)` keeps one decimal',
  number: 'A count in full, `84200` → `84,200`',
  tokens: 'A count of tokens, short, in the unit the user chose: `84.2K`',
  money: 'US dollars: `$4.20`',
  bytes: 'A size: `1.2 MB`',
  clock: 'Seconds as a clock: `4:32`, `1:02:03`',
  span: 'Seconds in their two largest units: `5d 19h`',
  short: 'Seconds in the largest unit alone: `5d`',
  time: 'A moment as the time of day: `14:32`',
  date: 'A moment as a day: `Dec 21`',
  ago: 'A moment as how long ago: `12 min ago`',
  upper: 'In capitals',
  lower: 'In small letters',
  min: '`min(100)`: at most 100',
  max: '`max(0)`: at least 0',
  repeat: "`'▮' | repeat(8)`: the text eight times",
  pad: '`pad(3)`: at least three characters, filled at the front',
  cut: '`cut(12)`: at most twelve characters, with `…`',
  join: "`names | join(' · ')`: a list as text",
}

const SHAPES: Readonly<Record<KitTag, string>> = {
  'k-icon': 'An icon by its Hugeicons name, such as `Timer02`; `width` is its stroke',
  'k-ring': 'A ring filled to `value`, 0 to 1; `gap` leaves it open at the bottom',
  'k-bar': 'A bar filled to `value`; without a `width` it takes the room there is',
  'k-steps': '`count` blocks filled to `value`',
  'k-arc': 'A half circle filled to `value`',
  'k-spark': 'A line through a list of numbers',
  'k-space': 'Takes the room left over in a row',
  'k-part': 'Places a part Kettu draws itself, listed with each component',
  'k-each': 'Repeats what is in it for each entry of a list, with `index`, `first` and `last`',
}

const AREAS: readonly (readonly [string, Readonly<Record<string, ComponentSpec>>])[] = [
  ['Composer', COMPOSER_COMPONENTS],
  ['Conversation', THREAD_COMPONENTS],
  ['Sidebar', SIDEBAR_COMPONENTS],
  ['Window', WINDOW_COMPONENTS],
  ['Pages', PAGES_COMPONENTS],
  ['Menu bar panel', TRAY_COMPONENTS],
  ['Settings, dialogs and menus', SETTINGS_COMPONENTS],
  ['Small parts used everywhere', UI_COMPONENTS],
]

const typeName = (type: FieldType): string =>
  typeof type === 'string' ? type : 'group' in type ? 'group' : 'list'
const cell = (value: string): string => value.replaceAll('|', '\\|')
const table = (head: readonly string[], rows: readonly (readonly string[])[]): string =>
  [head, head.map(() => '---'), ...rows].map((row) => `| ${row.map(cell).join(' | ')} |`).join('\n')

export function fieldRows(fields: Fields, prefix = ''): string[][] {
  return Object.entries(fields).flatMap(([name, { type, about, optional }]) => {
    const path = `${prefix}${name}`
    const row = [`\`${path}\``, typeName(type), optional ? `${about} (may be missing)` : about]
    if (typeof type === 'string') return [row]
    return 'group' in type
      ? [row, ...fieldRows(type.group, `${path}.`)]
      : [row, ...fieldRows(type.list, `${path}[].`)]
  })
}

/** What the reference says of one component, with the template to start from. */
export function componentSection(id: string, spec: ComponentSpec, starter: string): string {
  const { about, fields, actions, parts, layout, trust } = spec
  const said = [`### \`${id}\``, about]
  if (trust) {
    said.push(
      'Asks the user to trust something, so its words and what its buttons do always come from Kettu, and the user may have it always look like Kettu.',
    )
  }
  if (Object.keys(fields).length > 0)
    said.push(table(['Field', 'Type', 'What it is'], fieldRows(fields)))
  if (actions) {
    const rows = Object.entries(actions).map(([name, what]) => [`\`${name}\``, what])
    said.push(table(['Action', 'What a press does'], rows))
  }
  if (parts) {
    const rows = Object.entries(parts).map(([name, what]) => [`\`${name}\``, what])
    said.push(table(['Part', 'What Kettu draws'], rows))
  }
  if (layout) {
    const rows: string[][] = []
    if (layout.at) rows.push(['`at`', layout.at.map((at) => `\`${at}\``).join(', ')])
    if (layout.hideable) rows.push(['`show`', '`false` leaves it out'])
    if (layout.items || layout.open) {
      const items = (layout.items ?? []).map((item) => `\`${item}\``).join(', ')
      const more = layout.open ? `${items && ', '}and what plugins and the user add` : ''
      rows.push(['`order`, `hide`, `hover`', `${items}${more}`])
    }
    said.push(table(['Layout', 'Values'], rows))
  }
  said.push('To start from:', `\`\`\`html\n${starter.trim()}\n\`\`\``)
  return said.join('\n\n')
}

/** `starterOf` gives the template a theme author starts from. */
export function componentReference(starterOf: (id: string) => string): string {
  const shapes = (Object.keys(KIT_TAGS) as KitTag[]).map((tag) => [
    `\`<${tag}>\``,
    KIT_TAGS[tag].map((name) => `\`${name}\``).join(', ') || '–',
    SHAPES[tag],
  ])
  return `# Theme Components Reference

<!-- Written from src/shared/theme-components by reference.test.ts. After changing a component, run
     \`pnpm vitest run src/shared/theme-components/reference.test.ts -u\`. -->

A format 2 theme can draw parts of the interface itself. For each part it holds \`components/<part>.html\`, a template, and \`components/<part>.css\`, its style. Kettu fills the template with the part's data, keeps the style to that part, and still does everything a press does. A template to start from stands with each part below, with its style next to it in Kettu's source under \`src/shared/theme-components/kettu/\`. A part a theme leaves out is drawn by Kettu, and so is one whose template or style has a mistake; Kettu names the file and the line.

\`\`\`html
<div class="deck">
  <k-each of="limits" as="limit">
    <div class="dial" k-action="usage" data-level="{limit.level}">
      <k-ring value="{limit.used / 100}" size="38" width="4" level="{limit.level}" />
      {limit.label} {limit.used | percent}
    </div>
  </k-each>
  <span k-if="cache.state == 'ending'">{cache.left | clock}</span>
</div>
\`\`\`

## Templates

- **\`{…}\`** in text and attributes shows a value. Paths (\`cache.left\`, \`limits[0].used\`), numbers, \`'text'\`, \`+ - * / %\`, \`== != < > <= >=\`, \`&& || !\`, \`a ? b : c\`, and formats after \`|\`. A missing value shows nothing.
- **What \`|\` applies to** is all of the expression before it: \`a + b | round\` rounds the sum.
  - After \`a ? b : c\` that is the whole choice, whichever side it takes: \`{cache.left ? cache.left : cache.ttl | clock}\` shows either one as a clock.
  - Between \`?\` and \`:\` it is that side alone: \`{cache.left ? cache.left | clock : 'none'}\` leaves \`none\` as it is (from 0.1.99; before, put that side in parentheses).
  - For the last side alone, use parentheses: \`{cache.state == 'ending' ? 'soon' : (cache.left | clock)}\`.
- **\`k-if="…"\`** on any element shows it only while the expression holds.
- **\`k-each of="…" as="…"\`** repeats what is in it. It draws nothing itself and takes only \`of\`, \`as\` and \`k-if\`: put \`class\`, \`k-action\` and the like on the element inside (from 0.1.100 the check names what else stands on it; an installed theme is still drawn as before).
- **\`k-action="…"\`** makes an element do what the part offers under that name. On anything but a \`<button>\` Kettu adds the role and the keys. A menu's own element also has \`data-popup-open\` while it is open.
- **\`k-fold="1"\`** hides an element while there is no room for all of it, \`1\` first.
- **Elements** are the usual ones of text and layout, \`button\`, \`img\` with a \`src\` in the package's \`assets/\`, and SVG shapes. There is no script, no link, no form field and no address outside the package. \`style\` takes no \`url()\`.
- **Styles** match only inside the part, and \`:scope\` is the element around it, which has \`data-mode="light"\` or \`"dark"\`. Around a row, a button or a tab it is that control itself, with its states, such as \`:scope:hover\`, \`:scope[data-popup-open]\` while its menu is open, and one attribute for every flag that holds: \`current\` is \`:scope[data-current]\`. Animations keep to the part too: name them with no keyword of \`animation\`, such as \`ease\` or \`none\`, which CSS reads as that keyword. Their steps write no text (from 0.1.99). Use Kettu's tokens, such as \`var(--ink)\`, so one template suits light and dark, and \`var(--ui-scale)\` to follow the user's interface size.
- **\`@property\`** holds for the whole page, so a part may only register names that start with its own prefix: \`--kc-\`, the part with \`-\` for each \`.\`, and \`-\`, such as \`--kc-composer-foot-turn\` in \`composer.foot.css\`. Any other name counts as a mistake in the style, and Kettu draws the part (from 0.1.99). A property that is only set needs no such name.
- **The check** runs when a theme is installed, before it is published and again before a part is drawn. It names the file and the line, and leaves out only the part with the mistake.
- Every part also has ${Object.entries(COMMON_FIELDS)
    .map(
      ([name, field]) =>
        `\`${name}\` (${field.about.charAt(0).toLowerCase()}${field.about.slice(1)})`,
    )
    .join(' and ')}.

### Formats

${table(
  ['Format', 'What it makes'],
  TEMPLATE_FORMATS.map((name) => [`\`${name}\``, FORMATS[name]]),
)}

### Ready-made shapes

${table(['Element', 'Attributes', 'What it is'], shapes)}

\`level\` is \`ok\`, \`mid\`, \`high\` or \`full\`. Colors are \`--k-ok\`, \`--k-mid\`, \`--k-high\`, \`--k-full\` and \`--k-track\`, which a theme sets on any element around them.

${AREAS.filter(([, parts]) => Object.keys(parts).length > 0)
  .map(([area, parts]) =>
    [
      `## ${area}`,
      ...Object.entries(parts).map(([id, spec]) => componentSection(id, spec, starterOf(id))),
    ].join('\n\n'),
  )
  .join('\n\n')}
`
}
