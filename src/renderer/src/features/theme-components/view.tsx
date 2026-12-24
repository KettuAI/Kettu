// Draws a component's template as React elements. Nothing of a theme becomes markup or code: the
// tree was checked when it was read, and what an attribute may hold is checked again here.

import {
  cloneElement,
  createElement,
  Fragment,
  useCallback,
  useId,
  useRef,
  type ElementType,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react'
import { useTranslation } from 'react-i18next'
import { paintOf, styleOf } from '@shared/theme-components/attributes'
import {
  evaluate,
  text,
  type Expression,
  type TemplateScope,
} from '@shared/theme-components/expression'
import { trustedText } from '@shared/theme-components/trust'
import type { Mixed, TemplateElement, TemplateNode } from '@shared/theme-components/template'
import { ErrorBoundary } from '@renderer/components/ui/error-boundary'
import { useTrustSurface } from '@renderer/components/ui/protected-surface-context'
import { useDark } from '@renderer/hooks/use-dark'
import { useFold } from './fold'
import { FORMATS } from './formats'
import { KIT } from './kit'
import type { ActiveComponent, ThemedAction, ThemedViewProps } from './active'

interface Drawing {
  of: ActiveComponent
  id: string
  actions: NonNullable<ThemedViewProps['actions']>
  actionOf: ThemedViewProps['actionOf']
  parts: NonNullable<ThemedViewProps['parts']>
  partOf: ThemedViewProps['partOf']
  /** In an approval or a sign-in, where every word is Kettu's: the template's own are left out. */
  trust: boolean
  roving: boolean
}

const NO_ACTIONS = {}
const NO_PARTS = {}
/** Attributes that name an element of the same template by its id. */
const REFERENCE = /^aria-(?:labelledby|describedby|controls|owns|activedescendant|details)$/
/** Attributes whose text is shown or read out. */
const READ_OUT = /^(?:title|alt|aria-(?:label|description|roledescription|valuetext|placeholder))$/
/** SVG attributes that may point at a shape of the same template, and at nothing else. */
const PAINT = new Set(['fill', 'stroke', 'clip-path', 'mask'])

const valueOf = (value: Mixed, scope: TemplateScope): unknown => {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return evaluate(value as Expression, scope, FORMATS)
  return (value as readonly (string | Expression)[])
    .map((part) => (typeof part === 'string' ? part : text(evaluate(part, scope, FORMATS))))
    .join('')
}

function propsOf(
  node: TemplateElement,
  scope: TemplateScope,
  drawing: Drawing,
): Record<string, unknown> {
  const props: Record<string, unknown> = {}
  for (const [name, given] of Object.entries(node.attributes)) {
    const raw = drawing.trust && READ_OUT.test(name) ? trustedText(given) : given
    if (raw === null) continue
    const value = valueOf(raw, scope)
    // A missing value leaves the attribute off, and a flag reads as it does in the template.
    if (value === undefined || value === null) continue
    const said = typeof value === 'boolean' ? String(value) : text(value)
    if (name === 'class') props['className'] = said
    else if (name === 'style') props['style'] = styleOf(said)
    else if (name === 'id') props['id'] = `${drawing.id}${said}`
    else if (REFERENCE.test(name)) {
      props[name] = said.replace(/\S+/g, (id) => `${drawing.id}${id}`)
    } else if (name.startsWith('data-') || name.startsWith('aria-')) props[name] = said
    else if (PAINT.has(name)) {
      const paint = paintOf(said, drawing.id)
      if (paint !== null) props[camel(name)] = paint
    } else props[RENAMED[name] ?? camel(name)] = said
  }
  return props
}

const RENAMED: Readonly<Record<string, string>> = { colspan: 'colSpan', rowspan: 'rowSpan' }
const camel = (name: string): string =>
  name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())

/** A press meant for something inside, such as a button on a row, is not one on the row too. */
const isOwn = (event: MouseEvent | KeyboardEvent): boolean =>
  event.target instanceof Element &&
  event.target.closest('[data-kc-action]') === event.currentTarget

function withAction(
  element: ReactElement,
  name: string,
  action: ThemedAction,
  roving: boolean,
): ReactNode {
  const native = element.type === 'button'
  const marked = cloneElement(element as ReactElement<Record<string, unknown>>, {
    'data-kc-action': name,
    ...(native ? { type: 'button' } : {}),
    ...(roving ? { tabIndex: -1 } : {}),
  })
  if (typeof action !== 'function') {
    return <Fragment key={element.key}>{action.trigger({ element: marked, native })}</Fragment>
  }
  return cloneElement(marked, {
    onClick: (event: MouseEvent) => {
      if (isOwn(event)) action()
    },
    ...(native
      ? {}
      : {
          role: (element.props as { role?: string }).role ?? 'button',
          tabIndex: roving ? -1 : 0,
          onKeyDown: (event: KeyboardEvent) => {
            if ((event.key !== 'Enter' && event.key !== ' ') || !isOwn(event)) return
            event.preventDefault()
            action()
          },
        }),
  })
}

function draw(nodes: readonly TemplateNode[], scope: TemplateScope, drawing: Drawing): ReactNode[] {
  return nodes.map((node, index) => {
    if (node.type === 'text') {
      const value = drawing.trust ? trustedText(node.value) : node.value
      return value === null ? null : <Fragment key={index}>{text(valueOf(value, scope))}</Fragment>
    }
    if (node.when && !evaluate(node.when, scope, FORMATS)) return null
    if (node.tag === 'k-each') {
      const list = valueOf(node.attributes['of']!, scope)
      if (!Array.isArray(list)) return null
      const name = (node.attributes['as'] as string | undefined) ?? 'item'
      return (
        <Fragment key={index}>
          {list.map((item: unknown, at) => (
            <Fragment key={keyOf(item, at)}>
              {draw(
                node.children,
                {
                  ...scope,
                  [name]: item,
                  index: at,
                  first: at === 0,
                  last: at === list.length - 1,
                },
                drawing,
              )}
            </Fragment>
          ))}
        </Fragment>
      )
    }
    const drawn = elementOf(node, index, scope, drawing)
    // A button without an action is a stop too, such as one whose action does nothing now.
    const element =
      drawn && node.tag === 'button' && drawing.roving
        ? cloneElement(drawn as ReactElement<Record<string, unknown>>, { tabIndex: -1 })
        : drawn
    if (!element || node.action === undefined) return element
    const name = text(valueOf(node.action, scope))
    const action = Object.hasOwn(drawing.actions, name)
      ? drawing.actions[name]
      : drawing.actionOf?.(name)
    return action ? withAction(element, name, action, drawing.roving) : element
  })
}

function keyOf(item: unknown, at: number): string | number {
  const id = typeof item === 'object' && item !== null && 'id' in item ? item.id : null
  return typeof id === 'string' || typeof id === 'number' ? id : at
}

function elementOf(
  node: TemplateElement,
  key: number,
  scope: TemplateScope,
  drawing: Drawing,
): ReactElement | null {
  const fold = node.fold === undefined ? {} : { 'data-kc-fold': node.fold }
  if (node.tag === 'k-part') {
    const name = text(valueOf(node.attributes['name'] ?? '', scope))
    const part = Object.hasOwn(drawing.parts, name) ? drawing.parts[name] : drawing.partOf?.(name)
    const size = Number(valueOf(node.attributes['size'] ?? '', scope)) || undefined
    const drawn = typeof part === 'function' ? part(size) : part
    if (drawn === undefined || drawn === null || drawn === false) return null
    const { className, ...rest } = propsOf(
      { ...node, attributes: omit(node.attributes, ['name', 'size']) },
      scope,
      drawing,
    )
    return (
      <span key={key} className={`k-part ${text(className)}`.trim()} {...rest} {...fold}>
        <span data-kc-part="" className="contents">
          {drawn}
        </span>
      </span>
    )
  }
  if (Object.hasOwn(KIT, node.tag)) {
    const Shape = KIT[node.tag as keyof typeof KIT]
    const values: Record<string, unknown> = {}
    const rest: Record<string, Mixed> = {}
    for (const [name, value] of Object.entries(node.attributes)) {
      if (/^(?:class|style|title)$|-/.test(name)) rest[name] = value
      else values[name] = valueOf(value, scope)
    }
    return (
      <Shape
        key={key}
        values={values}
        rest={{ ...propsOf({ ...node, attributes: rest }, scope, drawing), ...fold }}
      />
    )
  }
  const props = propsOf(node, scope, drawing)
  if (node.tag === 'img') {
    const src = drawing.of.images.get(node.attributes['src'] as string)
    if (!src) return null
    return <img key={key} alt="" draggable={false} {...props} {...fold} src={src} />
  }
  const children = node.children.length > 0 ? draw(node.children, scope, drawing) : undefined
  return createElement(node.tag, { key, ...props, ...fold }, children)
}

const omit = (attributes: Readonly<Record<string, Mixed>>, names: readonly string[]) =>
  Object.fromEntries(Object.entries(attributes).filter(([name]) => !names.includes(name)))

function setRef(ref: Ref<HTMLElement> | undefined, element: HTMLElement | null): void {
  if (typeof ref === 'function') ref(element)
  else if (ref) ref.current = element
}

function Tree({
  of,
  data,
  actions = NO_ACTIONS,
  actionOf,
  parts = NO_PARTS,
  partOf,
  roving = false,
}: ThemedViewProps) {
  const { i18n } = useTranslation()
  const mode = useDark() ? 'dark' : 'light'
  const trust = useTrustSurface() !== null
  const id = `${useId().replace(/[^\w-]/g, '')}-`
  return draw(
    of.template.children,
    { ...data, lang: i18n.language, mode },
    { of, id, actions, actionOf, parts, partOf, trust, roving },
  )
}

/** The element around a template, which its style sheet is kept to, and what it draws. */
export function ComponentView(props: ThemedViewProps) {
  const { of, root, fallback } = props
  const { ref, className, render, around, ...rest } = root ?? {}
  const Root = (render?.type ?? 'div') as ElementType
  const given = (render?.props ?? {}) as { ref?: Ref<HTMLElement>; className?: string }
  const givenRef = given.ref
  const own = useRef<HTMLElement>(null)
  const mode = useDark() ? 'dark' : 'light'
  useFold(own, of.template.folds)
  const setOwn = useCallback(
    (element: HTMLElement | null) => {
      own.current = element
      setRef(ref, element)
      setRef(givenRef, element)
    },
    [ref, givenRef],
  )
  return (
    <ErrorBoundary
      label={`${of.by}:${of.id}`}
      // Each reading of the theme's files makes a new one, so a mended template is tried again.
      resetKey={of.template}
      fallback={() => fallback}
    >
      <Root
        {...given}
        {...rest}
        ref={setOwn}
        className={`${given.className ?? ''} ${text(className)}`.trim() || undefined}
        data-kc={of.id}
        data-kc-by={of.by}
        data-mode={mode}
      >
        {around ? around(<Tree {...props} />) : <Tree {...props} />}
      </Root>
    </ErrorBoundary>
  )
}
