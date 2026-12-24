// Looking over the interface: what each part is called, whose drawing it is, what a template of it
// is given, and Kettu's template to start from. It works on the running app, menus included.

import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Cancel01Icon } from '@hugeicons/core-free-icons'
import { componentId, componentSpec, type ComponentId } from '@shared/theme-components/catalog'
import { componentSection, fieldRows } from '@shared/theme-components/reference'
import { BUILTIN_THEME_ID } from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { copyWithToast } from '@renderer/lib/clipboard'
import { errorMessage } from '@renderer/lib/host'
import { isMac } from '@renderer/lib/platform'
import { useThemesStore } from '@renderer/stores/themes'
import { readStarters } from './runtime'
import { setInspecting } from './sync'
import './inspector.css'

const REFERENCE = 'https://github.com/KettuAI/Kettu/blob/main/docs/theme-components.md'
const OWN = '[data-kc-inspector]'
const PART = '[data-kc]'
/** What theme.css can reach by a public name where there is no component. */
const PLACE = '[data-kettu-slot], [data-kettu-region], [data-kettu-pane]'
/** A press is several events; none of them may reach the app. */
const PRESSES = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'contextmenu']

/** The element and, for one without a box of its own, the room its content takes. */
function boxOf(element: Element): DOMRect {
  const own = element.getBoundingClientRect()
  if (own.width > 0 && own.height > 0) return own
  const range = document.createRange()
  range.selectNodeContents(element)
  return range.getBoundingClientRect()
}

const partAt = (target: EventTarget | null): Element | null =>
  target instanceof Element && !target.closest(OWN)
    ? (target.closest(PART) ?? target.closest(PLACE))
    : null

const idOf = (element: Element): ComponentId | null =>
  componentId(element.getAttribute('data-kc') ?? '')

function selectorOf(element: Element): string {
  for (const kind of ['slot', 'region', 'pane']) {
    const name = element.getAttribute(`data-kettu-${kind}`)
    if (name) return `[data-kettu-${kind}="${name}"]`
  }
  return ''
}

function useNames(): (element: Element) => string {
  const { t } = useTranslation('components')
  return (element) => {
    const id = idOf(element)
    if (!id) return selectorOf(element)
    return t(`names.${id.replaceAll('.', '-')}` as 'names.composer-foot')
  }
}

/** A frame that stays on its element while the page scrolls or moves, and goes when that goes. */
function Frame({
  of,
  picked = false,
  setElement,
}: {
  of: Element
  picked?: boolean
  setElement: Dispatch<SetStateAction<Element | null>>
}) {
  const ref = useRef<HTMLDivElement>(null)
  const nameOf = useNames()
  useEffect(() => {
    let frame = 0
    const follow = (): void => {
      if (!of.isConnected) {
        setElement((now) => (now === of ? null : now))
        return
      }
      // Off the app's beat: it has to keep up with the page, and only runs while a part is marked.
      frame = requestAnimationFrame(follow)
      const { left, top, width, height } = boxOf(of)
      const style = ref.current!.style
      style.transform = `translate(${left}px, ${top}px)`
      style.width = `${width}px`
      style.height = `${height}px`
      // Still in the page but not shown, it has no place to be marked.
      style.visibility = width > 0 && height > 0 ? '' : 'hidden'
      ref.current!.toggleAttribute('data-below', top < 24)
    }
    follow()
    return () => cancelAnimationFrame(frame)
  }, [of, setElement])
  return (
    <div ref={ref} className="kc-inspect__frame" data-picked={picked || undefined}>
      {!picked && (
        <span className="kc-inspect__name">
          {nameOf(of)}
          <code>{of.getAttribute('data-kc')}</code>
        </span>
      )}
    </div>
  )
}

const plain = (text: string): string => text.replaceAll('`', '')

function Rows({ title, rows }: { title: string; rows: readonly (readonly ReactNode[])[] }) {
  if (rows.length === 0) return null
  return (
    <section>
      <h4>{title}</h4>
      <dl>
        {rows.map(([name, about], at) => (
          <div key={at}>
            <dt>{name}</dt>
            <dd>{about}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

function Details({ of, onPick }: { of: Element; onPick: (element: Element) => void }) {
  const { t } = useTranslation('components')
  const nameOf = useNames()
  const installed = useThemesStore((s) => s.state.installed)
  const id = idOf(of)
  const around: Element[] = []
  for (let up = of.parentElement?.closest(PART); up; up = up.parentElement?.closest(PART)) {
    around.unshift(up)
  }
  if (!id) {
    const selector = selectorOf(of)
    return (
      <>
        <p>{t('inspect.onlyStyle')}</p>
        <div className="kc-inspect__acts">
          <code>{selector}</code>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => copyWithToast(selector, t('inspect.copied'))}
          >
            {t('inspect.copyName')}
          </Button>
        </div>
      </>
    )
  }
  const spec = componentSpec(id)
  const by = of.getAttribute('data-kc-by') ?? BUILTIN_THEME_ID
  const copy = (make: (starter: { html: string; css: string }) => string): void => {
    readStarters([id]).then(
      ([starter]) => copyWithToast(make(starter!), t('inspect.copied')),
      (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }),
    )
  }
  return (
    <>
      <p className="kc-inspect__by">
        <code>{id}</code>
        {t('inspect.drawnBy', {
          name: installed.find((item) => item.id === by)?.theme.name ?? 'Kettu',
        })}
      </p>
      {around.length > 0 && (
        <p className="kc-inspect__around">
          {t('inspect.inside')}
          {around.map((element, at) => (
            <button key={at} type="button" onClick={() => onPick(element)}>
              {nameOf(element)}
            </button>
          ))}
        </p>
      )}
      <div className="kc-inspect__acts">
        <Button size="sm" onClick={() => copy(({ html }) => html)}>
          {t('inspect.copyTemplate')}
        </Button>
        <Button size="sm" variant="secondary" onClick={() => copy(({ css }) => css)}>
          {t('inspect.copyStyle')}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={() =>
            copy(({ html, css }) =>
              [
                `A part of Kettu's interface, for a theme. How templates work: ${REFERENCE}`,
                componentSection(id, spec, html),
                `Its style, \`components/${id}.css\`:`,
                `\`\`\`css\n${css.trim()}\n\`\`\``,
              ].join('\n\n'),
            )
          }
        >
          {t('inspect.copyAll')}
        </Button>
      </div>
      <div className="kc-inspect__scroll">
        <p>{plain(spec.about)}</p>
        <Rows
          title={t('inspect.fields')}
          rows={fieldRows(spec.fields).map(([name, type, about]) => [
            <>
              <code key="name">{plain(name!)}</code> <i key="type">{type}</i>
            </>,
            plain(about!),
          ])}
        />
        <Rows
          title={t('inspect.actions')}
          rows={Object.entries(spec.actions ?? {}).map(([name, what]) => [
            <code key="name">{name}</code>,
            plain(what),
          ])}
        />
        <Rows
          title={t('inspect.parts')}
          rows={Object.entries(spec.parts ?? {}).map(([name, what]) => [
            <code key="name">{name}</code>,
            plain(what),
          ])}
        />
      </div>
    </>
  )
}

export default function ComponentInspector() {
  const { t } = useTranslation('components')
  const nameOf = useNames()
  const [over, setOver] = useState<Element | null>(null)
  const [picked, setPicked] = useState<Element | null>(null)
  const [atLeft, setAtLeft] = useState(false)

  const pick = (element: Element): void => {
    setPicked(element)
    const { left, width } = boxOf(element)
    setAtLeft(left + width / 2 > window.innerWidth / 2)
  }
  const pickRef = useRef(pick)
  useEffect(() => {
    pickRef.current = pick
  })

  useEffect(() => {
    // Held, the app takes the mouse as usual, so a menu can be opened and then looked over.
    const passes = (event: MouseEvent): boolean =>
      event.altKey || (event.target instanceof Element && event.target.closest(OWN) !== null)
    const stop = (event: Event): void => {
      if (passes(event as MouseEvent)) return
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    const move = (event: PointerEvent): void => setOver(event.altKey ? null : partAt(event.target))
    const press = (event: MouseEvent): void => {
      if (passes(event)) return
      stop(event)
      const part = partAt(event.target)
      if (part) pickRef.current(part)
    }
    const key = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // From the panel too: what is open under it stays open.
      event.preventDefault()
      event.stopImmediatePropagation()
      setInspecting(false)
    }
    const away = new AbortController()
    const options = { capture: true, signal: away.signal }
    for (const name of PRESSES) window.addEventListener(name, stop, options)
    window.addEventListener('pointermove', move, options)
    window.addEventListener('click', press, options)
    window.addEventListener('keydown', key, options)
    return () => away.abort()
  }, [])

  // What was looked at may leave the page: a menu closes, a list moves on.
  const shownOver = over?.isConnected && over !== picked ? over : null
  const shown = picked?.isConnected ? picked : null
  return createPortal(
    <div data-kc-inspector="" className="kc-inspect">
      {shownOver && <Frame of={shownOver} setElement={setOver} />}
      {shown && <Frame of={shown} picked setElement={setPicked} />}
      <div
        className="kc-inspect__panel"
        data-left={atLeft || undefined}
        role="region"
        aria-label={t('inspect.title')}
      >
        <header>
          <h3>{shown ? nameOf(shown) : t('inspect.title')}</h3>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('inspect.leave')}
            onClick={() => setInspecting(false)}
          >
            <Icon icon={Cancel01Icon} size={16} />
          </Button>
        </header>
        {shown && <Details of={shown} onPick={pick} />}
        <p className="kc-inspect__hint">{t('inspect.hint', { key: isMac ? '⌥' : 'Alt' })}</p>
      </div>
    </div>,
    document.body,
  )
}
