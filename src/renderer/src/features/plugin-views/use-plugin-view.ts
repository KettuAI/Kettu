import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import type { PluginTableAsk, PluginTableAsks } from '@shared/plugin-page'
import type {
  PluginFormValues,
  PluginViewAction,
  PluginViewContent,
  PluginViewError,
  PluginViewParams,
  PluginViewPlace,
  PluginViewResult,
} from '@shared/plugin-views'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, type HostRequest } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { keepSame } from './keep-same'
import { PagePictures } from './page-pictures'
import { isChanged, onPluginViewChanged } from './view-changes'

export interface ViewEntry {
  view: string
  params: PluginViewParams
}

export type ViewState =
  | { status: 'loading' }
  // A new `revision` is a read the user asked for, which a form starts over from. A view that
  // reads itself again keeps it, so what the user typed stays. `stale` once such a read failed.
  | { status: 'ready'; view: PluginViewContent; revision: number; stale?: true }
  | { status: 'error'; error: PluginViewError }

export interface ActionExtra {
  /** The block of a page the action is in. */
  block?: string
  /** The row whose action it is. */
  row?: string
  /** A form's values. */
  values?: PluginFormValues
}

/** What a view's parts take to run an action. */
export interface ActionHandle {
  /** `done` is called once what the script did has been read back into the view. */
  run(action: PluginViewAction, extra?: ActionExtra, done?: () => void): void
  /** The action that is running, as `busyKey` names it. */
  busy: string | null
  /** What the user picked in the tables that ask the script for their rows. */
  asks: PluginTableAsks
  /** Asks for another page or order of such a table. */
  ask(table: string, ask: PluginTableAsk): void
  /** The table whose rows are on their way. */
  asking: string | null
}

export function busyKey(action: PluginViewAction, extra: ActionExtra = {}): string {
  return `${action.id}:${extra.block ?? ''}:${extra.row ?? ''}`
}

interface Shown {
  entry: ViewEntry
  state: Exclude<ViewState, { status: 'loading' }>
}

interface ViewStack {
  entries: ViewEntry[]
  /** Increments on every push or pop so late async results from an older stack state are ignored. */
  version: number
}

interface BusyAction {
  key: string
  token: number
  version: number
}

/** What came of a read: `late` when a newer one or another view took its place. */
type Read = 'shown' | 'failed' | 'late'

const NO_ASKS: PluginTableAsks = {}
/** The least between two reads a view does by itself. */
const QUIET_READ_EVERY_MS = 1_000

/**
 * A view of a plugin as its host gives it: the data of the view on top of a stack that an action
 * that opens another view pushes onto, a refresh, and the actions that run the plugin's script.
 * While it is on screen it reads itself again when the script says so, or as often as the view
 * asks. A failure of the plugin, or of the request, is a state of the view and never a throw.
 */
export function usePluginView(
  request: HostRequest,
  { hostId, pluginId, place }: { hostId: string | null; pluginId: string; place: PluginViewPlace },
  first: ViewEntry,
  root: RefObject<HTMLElement | null>,
  revision?: string,
) {
  const { t, i18n } = useTranslation('plugin-views')
  const { language } = i18n
  const [nav, setNav] = useState<ViewStack>(() => ({ entries: [first], version: 0 }))
  const viewPlace = useMemo<PluginViewPlace>(() => {
    if (nav.entries.length === 1) return place
    // A slot's subject belongs to its root; opened views keep only the surrounding context.
    const { sessionId, projectPath } = place
    return { sessionId, projectPath }
  }, [place, nav.entries.length])
  const requestRef = useRef(request)
  const placeRef = useRef(viewPlace)
  useEffect(() => {
    requestRef.current = request
    placeRef.current = viewPlace
  })
  const stack = nav.entries
  const entry = stack[stack.length - 1]!
  const navVersion = nav.version
  const [shown, setShown] = useState<Shown | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null)
  const [asked, setAsked] = useState<{ entry: ViewEntry; asks: PluginTableAsks } | null>(null)
  const [asking, setAsking] = useState<string | null>(null)
  // Only the newest read counts, so an answer that comes late never replaces a newer one.
  const newest = useRef(0)
  // The read under way, by its number; a view that reads itself again waits for it to end.
  const reading = useRef<number | null>(null)
  // A read that was asked for and has not begun: one is under way, the view is hidden, or the last
  // one was a moment ago.
  const owed = useRef(false)
  const lastQuiet = useRef(-Infinity)
  const refreshRef = useRef<() => void>(() => {})
  const mounted = useRef(true)
  const lastRevision = useRef(revision)
  const lastLanguage = useRef(language)
  const depthRef = useRef(1)
  const versionRef = useRef(0)
  const actionSeq = useRef(0)
  const pictures = useRef<PagePictures>(null)
  const asksRef = useRef<PluginTableAsks>(NO_ASKS)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const readOnce = useCallback(
    async (target: ViewEntry, targetVersion: number, quiet: boolean): Promise<Read> => {
      const mine = ++newest.current
      reading.current = mine
      owed.current = false
      pictures.current ??= new PagePictures()
      const { current: cache } = pictures
      const { current: asks } = asksRef
      let result: PluginViewResult
      try {
        const known = cache.known()
        result = await requestRef.current('plugins.viewData', {
          pluginId,
          viewId: target.view,
          params: target.params,
          ...placeRef.current,
          ...(Object.keys(asks).length > 0 ? { tables: asks } : {}),
          ...(known.length > 0 ? { known } : {}),
          locale: currentLocale(),
        })
      } catch (error) {
        result = { ok: false, error: { code: 'request_failed', detail: errorMessage(error) } }
      }
      if (reading.current === mine) reading.current = null
      if (!mounted.current || mine !== newest.current || versionRef.current !== targetVersion) {
        return 'late'
      }
      setRefreshing(false)
      const view = result.ok ? cache.fill(result.view) : null
      setShown((was) => {
        const last = was?.entry === target && was.state.status === 'ready' ? was.state : null
        if (view) {
          const kept = last ? keepSame(last.view, view) : view
          if (quiet && last && kept === last.view && !last.stale) return was
          const revision = quiet && last ? last.revision : mine
          return { entry: target, state: { status: 'ready', view: kept, revision } }
        }
        // What the user was looking at stays when only its own refresh failed.
        if (quiet && last) return { entry: target, state: { ...last, stale: true } }
        const error: PluginViewError = result.ok ? { code: 'failed' } : result.error
        return { entry: target, state: { status: 'error', error } }
      })
      return result.ok ? 'shown' : 'failed'
    },
    [pluginId],
  )

  /** Reads the view, then sees to what was said to have changed while the read was under way. */
  const read = useCallback(
    async (target: ViewEntry, targetVersion: number, quiet = false): Promise<Read> => {
      const outcome = await readOnce(target, targetVersion, quiet)
      if (outcome !== 'late' && owed.current && mounted.current) refreshRef.current()
      return outcome
    },
    [readOnce],
  )

  useEffect(() => {
    if (lastRevision.current !== revision) {
      lastRevision.current = revision
      setRefreshing(true)
    }
    asksRef.current = asked?.entry === entry ? asked.asks : NO_ASKS
    void read(entry, navVersion)
    // The tables' own asks are read where they are asked for, below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read, entry, navVersion, revision])

  const state: ViewState = shown?.entry === entry ? shown.state : { status: 'loading' }
  const busy = busyAction !== null && busyAction.version === navVersion ? busyAction.key : null
  const asks = asked?.entry === entry ? asked.asks : NO_ASKS

  // Reads the view again by itself: at once while it is on screen, else when it comes back to it.
  // Reads that follow each other keep a pause, so a script that calls for one while it answers
  // another is asked once a second and no more.
  const seconds = state.status === 'ready' ? state.view.refreshSeconds : undefined
  // The plugin's own page is told what is new by its script, and is not started over for it.
  const own = state.status === 'ready' && state.view.kind === 'custom'
  useEffect(() => {
    const element = root.current
    let onScreen = true
    let waiting: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      clearTimeout(waiting)
      if (own) return
      owed.current = true
      if (reading.current !== null || isPageHidden() || !onScreen) return
      const pause = lastQuiet.current + QUIET_READ_EVERY_MS - performance.now()
      if (pause > 0) {
        waiting = setTimeout(refresh, pause)
        return
      }
      lastQuiet.current = performance.now()
      void read(entry, navVersion, true)
    }
    refreshRef.current = refresh
    const back = () => {
      if (owed.current) refresh()
    }
    // A pane whose tab is behind another stays in the page and takes no room in it.
    const observer =
      element && typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver((entries) => {
            onScreen = entries.at(-1)!.isIntersecting
            if (onScreen) back()
          })
        : null
    if (element) observer?.observe(element)
    const stopChanges = onPluginViewChanged(hostId, pluginId, (views) => {
      if (isChanged(views, entry.view, entry.params)) refresh()
    })
    const stopVisibility = subscribePageVisibility((hidden) => {
      if (!hidden) back()
    })
    const timer =
      seconds === undefined ? undefined : setInterval(refresh, Math.max(5, seconds) * 1000)
    // The words of a view are its script's, which is told the language it answers in.
    if (lastLanguage.current !== language) {
      lastLanguage.current = language
      refresh()
    }
    back()
    return () => {
      clearTimeout(waiting)
      observer?.disconnect()
      stopChanges()
      stopVisibility()
      clearInterval(timer)
    }
  }, [read, entry, navVersion, hostId, pluginId, seconds, own, root, language])

  const go = useCallback((change: (entries: ViewEntry[]) => ViewEntry[]) => {
    const nextVersion = ++versionRef.current
    setRefreshing(false)
    setAsking(null)
    setNav((current) => ({ entries: change(current.entries), version: nextVersion }))
  }, [])

  const open = useCallback(
    (target: ViewEntry) => {
      depthRef.current += 1
      go((entries) => [...entries, target])
    },
    [go],
  )

  const back = useCallback(() => {
    if (depthRef.current <= 1) return
    depthRef.current -= 1
    go((entries) => (entries.length > 1 ? entries.slice(0, -1) : entries))
  }, [go])

  const reload = useCallback(async () => {
    if (versionRef.current !== navVersion) return
    setRefreshing(true)
    await read(entry, navVersion)
  }, [read, entry, navVersion])

  const ask = useCallback(
    (table: string, wanted: PluginTableAsk) => {
      if (versionRef.current !== navVersion) return
      const before = asksRef.current
      const next = { ...before, [table]: wanted }
      asksRef.current = next
      setAsked({ entry, asks: next })
      setAsking(table)
      void read(entry, navVersion, true).then((outcome) => {
        if (!mounted.current || asksRef.current !== next) return
        setAsking(null)
        if (outcome !== 'failed') return
        // The rows on screen are still the ones from before.
        asksRef.current = before
        setAsked({ entry, asks: before })
      })
    },
    [read, entry, navVersion],
  )

  const execute = useCallback(
    async (action: PluginViewAction, extra: ActionExtra, done?: () => void) => {
      if (versionRef.current !== navVersion) return
      const myAction = ++actionSeq.current
      setBusyAction({ key: busyKey(action, extra), token: myAction, version: navVersion })
      const failed = (text: string) => toast(text, undefined, { tone: 'warning' })
      try {
        const result = await requestRef.current('plugins.viewAction', {
          pluginId,
          viewId: entry.view,
          params: entry.params,
          ...placeRef.current,
          action: action.id,
          ...extra,
          locale: currentLocale(),
        })
        if (!result.ok) {
          const { code, detail } = result.error
          const text = t(`actionError.${code}`, { label: action.label })
          failed(detail ? `${text}: ${detail}` : text)
        } else {
          if (result.notice) toast(result.notice, undefined, { tone: 'success' })
          if (mounted.current && versionRef.current === navVersion) {
            if (result.open) open({ view: result.open.view, params: result.open.params ?? {} })
            else void reload().then(done)
          }
        }
      } catch (error) {
        failed(
          `${t('actionError.request_failed', { label: action.label })}: ${errorMessage(error)}`,
        )
      } finally {
        if (mounted.current) {
          setBusyAction((current) => (current?.token === myAction ? null : current))
        }
      }
    },
    [pluginId, entry, navVersion, open, reload, t],
  )

  return {
    entry,
    place: viewPlace,
    depth: stack.length,
    state,
    refreshing,
    busy,
    asks,
    asking,
    open,
    back,
    reload,
    ask,
    execute,
  }
}
