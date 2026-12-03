// The `/` menu: typed at the start of a line or after a space, it lists the blocks to turn the line
// into or to insert, narrowed by the words typed after it.

import { Extension, type Editor, type Range } from '@tiptap/core'
import { PluginKey } from '@tiptap/pm/state'
import { Suggestion, type SuggestionKeyDownProps, type SuggestionProps } from '@tiptap/suggestion'
import {
  CheckListIcon,
  FlowchartIcon,
  FunctionIcon,
  Heading01Icon,
  Heading02Icon,
  Heading03Icon,
  InformationCircleIcon,
  LeftToRightListBulletIcon,
  LeftToRightListNumberIcon,
  MinusSignIcon,
  QuoteDownIcon,
  SourceCodeIcon,
  TableIcon,
  TextIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { DocCommand } from '@shared/artifact-runtime/document-sheet'
import { runCommand, type CommandUi } from './commands'
import { touchesHeld } from './doc-plugins'

/** The commands that make or insert a block, which the menu lists. */
export type BlockCommand = Exclude<DocCommand, 'bold' | 'italic' | 'strike' | 'code' | 'link'>

export interface Item {
  command: BlockCommand
  group: 'basic' | 'insert'
  icon: IconSvgElement
  /** What typing it in Markdown looks like, as a hint. */
  hint?: string
  /** Words besides its label that find it. */
  also: string
}

const ITEMS: readonly Item[] = [
  { command: 'paragraph', group: 'basic', icon: TextIcon, also: 'paragraph plain' },
  { command: 'heading1', group: 'basic', icon: Heading01Icon, hint: '#', also: 'title h1' },
  { command: 'heading2', group: 'basic', icon: Heading02Icon, hint: '##', also: 'h2' },
  { command: 'heading3', group: 'basic', icon: Heading03Icon, hint: '###', also: 'h3' },
  { command: 'bulletList', group: 'basic', icon: LeftToRightListBulletIcon, hint: '-', also: 'ul' },
  {
    command: 'orderedList',
    group: 'basic',
    icon: LeftToRightListNumberIcon,
    hint: '1.',
    also: 'ol',
  },
  { command: 'taskList', group: 'basic', icon: CheckListIcon, hint: '[ ]', also: 'todo check' },
  { command: 'quote', group: 'basic', icon: QuoteDownIcon, hint: '>', also: 'blockquote' },
  { command: 'table', group: 'insert', icon: TableIcon, also: 'grid' },
  { command: 'codeBlock', group: 'insert', icon: SourceCodeIcon, hint: '```', also: 'pre' },
  { command: 'callout', group: 'insert', icon: InformationCircleIcon, also: 'note tip warning' },
  { command: 'rule', group: 'insert', icon: MinusSignIcon, hint: '---', also: 'divider hr' },
  { command: 'math', group: 'insert', icon: FunctionIcon, hint: '$$', also: 'latex katex' },
  { command: 'diagram', group: 'insert', icon: FlowchartIcon, also: 'mermaid chart flow' },
]

export interface Open {
  items: Item[]
  rect: DOMRect | null
  active: number
  pick: (item: Item) => void
}

// The menu's state lives outside React, where the suggestion plugin's callbacks write it.
let open: Open | null = null
const listeners = new Set<() => void>()
export function setSlash(next: Open | null): void {
  open = next
  for (const listen of listeners) listen()
}
/** Whether the menu is open, while what is typed after `/` is not text yet. */
export const slashOpen = (): boolean => open !== null

/** The open menu, for the menu to draw. */
export const slashState = (): Open | null => open
export const subscribeSlash = (listen: () => void) => {
  listeners.add(listen)
  return () => listeners.delete(listen)
}

/** The `/` menu's plugin; `label` gives each command's words to match what is typed. */
export function slashMenu(ui: CommandUi, label: (command: BlockCommand) => string): Extension {
  return Extension.create({
    name: 'kdSlash',
    addProseMirrorPlugins() {
      return [
        Suggestion<Item, Item>({
          pluginKey: new PluginKey('kdSlash'),
          editor: this.editor,
          char: '/',
          allowSpaces: false,
          allow: ({ state, range }) => {
            const $from = state.doc.resolve(range.from)
            if ($from.parent.type.name !== 'paragraph') return false
            return !touchesHeld(state, range.from, range.to)
          },
          items: ({ query }) => {
            const words = query.trim().toLowerCase()
            return ITEMS.filter(
              (item) =>
                !words ||
                label(item.command).toLowerCase().includes(words) ||
                item.also.includes(words),
            )
          },
          command: ({ editor, range, props }) => pick(editor, range, props, ui),
          render: () => {
            const show = (props: SuggestionProps<Item, Item>) =>
              setSlash({
                items: props.items,
                rect: props.clientRect?.() ?? null,
                active: Math.min(open?.active ?? 0, Math.max(0, props.items.length - 1)),
                pick: (item) => props.command(item),
              })
            return {
              onStart: (props) => {
                open = null
                show(props)
              },
              onUpdate: show,
              onExit: () => setSlash(null),
              onKeyDown: ({ event }: SuggestionKeyDownProps) => {
                if (!open) return false
                const count = open.items.length
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  if (!count) return true
                  const step = event.key === 'ArrowDown' ? 1 : -1
                  setSlash({ ...open, active: (open.active + step + count) % count })
                  return true
                }
                if (event.key === 'Enter' || event.key === 'Tab') {
                  const item = open.items[open.active]
                  if (!item) return false
                  open.pick(item)
                  return true
                }
                if (event.key === 'Escape') {
                  setSlash(null)
                  return true
                }
                return false
              },
            }
          },
        }),
      ]
    },
  })
}

function pick(editor: Editor, range: Range, item: Item, ui: CommandUi): void {
  editor.chain().focus().deleteRange(range).run()
  runCommand(editor, item.command, ui)
}
