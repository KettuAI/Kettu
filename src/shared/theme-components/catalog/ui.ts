// The small parts used everywhere: buttons, fields, switches, rings and bars. Each stands inside
// other parts too, so one template restyles them all at once.

import { flag, list, number, optional, text, type ComponentSpec } from '../schema'

export const UI_COMPONENTS = {
  'ui.button': {
    about:
      'Every button. The element around it is the button itself: it keeps its keys, its focus ring and its size, and has `data-variant`, `data-size`, `data-icon-only` and `data-danger`, so most of the look is a rule on `:scope`.',
    fields: {
      variant: text(
        '`primary`, `outline`, `secondary`, `ghost`, `quiet`, `link`, `danger`, `danger-outline` or `danger-tint`',
      ),
      size: text('`xs`, `sm`, `md` or `lg`: 24, 28, 32 or 36 pixels high'),
      label: optional(text('Its words, when it shows nothing else')),
      iconOnly: flag('Whether it is an icon alone'),
      danger: flag('Whether it deletes, stops or gives up something'),
      disabled: flag('Whether it cannot be pressed'),
      busy: flag('Whether what it started still runs, with no spinner among its content'),
      on: optional(flag('Whether it is pressed in, for a button that stays so')),
      open: optional(flag('Whether what it opens is open, for a button that opens something')),
    },
    parts: {
      content:
        "Its icon and words. With `display: contents` they lie in the button's own row, as Kettu lays them out",
    },
  },
  'ui.switch': {
    about: 'Every switch. The element around it is the switch itself, with its keys and its size.',
    fields: {
      checked: flag('Whether it is on'),
      disabled: flag('Whether it cannot be changed'),
      size: text('`sm` in menus, `md` everywhere else'),
    },
  },
  'ui.checkbox': {
    about: 'Every checkbox. The element around it is the checkbox itself, 16 pixels wide.',
    fields: {
      state: text('`on`, `off` or `mixed`'),
      disabled: flag('Whether it cannot be changed'),
      invalid: flag('Whether what is chosen is not allowed'),
    },
  },
  'ui.segmented': {
    about:
      'A few choices side by side, one of them chosen. Kettu gives the choices their role and their arrow keys.',
    fields: {
      look: text('`tray`, `buttons` or `underline`, as Kettu draws it here'),
      size: text('`sm`, `md` or `lg`: 24, 28 or 32 pixels high'),
      full: flag('Whether it takes the whole width, in equal pieces'),
      pages: flag('Whether it switches pages, not a setting'),
      disabled: flag('Whether nothing can be chosen'),
      options: list('The choices, in order', {
        id: text('Its name, and the action that chooses it: `k-action="{option.id}"`'),
        label: optional(text('Its words, when it has nothing but words')),
        content: text('The part with its words, or with what it shows in place of them'),
        icon: optional(text('The part with its icon')),
        count: optional(text('A small number after its words')),
        chosen: flag('Whether it is the one chosen'),
        disabled: flag('Whether it cannot be chosen'),
      }),
    },
  },
  'ui.input': {
    about:
      'The frame around a text field, of one line or more. The field itself, with what is typed in it, stays with Kettu; `:scope:focus-within` is the frame while someone types, and it has `data-invalid` and `data-disabled`.',
    fields: {
      lines: flag('Whether it takes more than one line'),
      disabled: flag('Whether it cannot be used'),
      invalid: flag('Whether what is typed is not allowed'),
      readOnly: flag('Whether its text can only be copied'),
    },
    parts: { field: 'The text field, with the icons and buttons it has inside' },
  },
  'ui.badge': {
    about:
      'A short state or count on a tint, such as Recommended or Beta. The element around it has `data-tone`.',
    fields: {
      tone: text(
        '`neutral`, `primary`, `info`, `success`, `warning`, `error`, `attention`, `recommended`, `outline`, `ghost` or `link`',
      ),
      label: optional(text('Its words, when it shows nothing else')),
    },
    parts: { content: 'Its icon and words' },
  },
  'ui.avatar': {
    about: 'The frame around the picture of a person or a Bot.',
    fields: {
      size: number('Its width in pixels'),
      kind: text('`person` or `bot`'),
      name: optional(text('Whose it is, when that is known')),
      state: optional(text('What a Bot does: `idle`, `running`, `needs_you` or `paused`')),
    },
    parts: {
      picture: 'The picture, the letter or the animal, as large as the frame',
      mark: "The small mark of what a Bot does, on the frame's corner",
    },
  },
  'ui.empty': {
    about:
      'What a page or a pane shows while it has nothing, or could not load. The element around it has `data-card` where it stands in place of a list.',
    fields: {
      title: optional(text('Its title, when it is words alone')),
      text: optional(text('What it says under the title, when it is words alone')),
      icon: flag('Whether it has an icon'),
      actions: flag('Whether something can be pressed under it'),
      card: flag('Whether it stands where a list would, on a card of its own'),
    },
    parts: {
      icon: 'Its icon',
      title: 'Its title',
      text: 'What it says under the title',
      actions: 'Its buttons',
    },
  },
  'ui.ring': {
    about:
      'How much of a whole is used or done, as a ring: a plan limit, the context window, the prompt cache. Its color is that of the text, or `--ring-fill` and `--ring-track` where Kettu sets them.',
    fields: {
      value: number('How much is filled, 0 to 1'),
      size: number('Its width in pixels'),
      width: number('The width of its line in pixels'),
      gap: number('The share of the turn left open at the bottom, as on a gauge'),
      look: text('`ring`, `pie` or `arc`, half a circle, as Kettu draws it here'),
    },
  },
  'ui.steps': {
    about: 'The steps of a plan or a task as a small ring, a piece for each.',
    fields: {
      size: number('Its width in pixels'),
      count: number('How many steps there are'),
      done: number('How many are done'),
      steps: list('Each step, in order', {
        state: text('`done`, `running`, `needs_you`, `error`, `waiting` or `off`'),
      }),
    },
  },
  'ui.bar': {
    about:
      'How much of a whole is used or done, as a bar. It takes the width it is given; Kettu sets `--bar-height`, `--bar-fill` and `--bar-track` where a bar has a height or colors of its own.',
    fields: {
      value: optional(
        number('How much is filled, 0 to 1; missing while work runs that does not say'),
      ),
      level: optional(text('`ok`, `high` or `full`, for how much of a plan limit is left')),
      label: optional(text('What it measures')),
    },
  },
  'ui.spinner': {
    about: 'The mark of something that runs. It takes the size it is given.',
    fields: {
      label: text('What a screen reader says, such as `Loading`'),
      look: text('`work` for an agent at work, `wait` for something that loads'),
    },
  },
} as const satisfies Record<string, ComponentSpec>
