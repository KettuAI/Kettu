import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  PluginFormValues,
  PluginViewAction,
  PluginViewContent,
  PluginViewError,
  PluginViewParams,
  PluginViewResult,
} from '@shared/plugin-views'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, type HostRequest } from '@renderer/lib/host'

export interface ViewEntry {
  view: string
  params: PluginViewParams
}

export type ViewState =
  | { status: 'loading' }
  // A new `revision` is a new read, which a form starts over from.
  | { status: 'ready'; view: PluginViewContent; revision: number }
  | { status: 'error'; error: PluginViewError }

export interface ActionExtra {
  /** The row whose action it is. */
  row?: string
  /** A form's values. */
  values?: PluginFormValues
}

/** What a view's parts take to run an action. */
export interface ActionHandle {
  run(action: PluginViewAction, extra?: ActionExtra): void
  /** The action that is running, as `busyKey` names it. */
  busy: string | null
}

export function busyKey(action: PluginViewAction, extra: ActionExtra = {}): string {
  return `${action.id}:${extra.row ?? ''}`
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

/**
 * A view of a plugin as its host gives it: the data of the view on top of a stack that an action
 * that opens another view pushes onto, a refresh, and the actions that run the plugin's script.
 * A failure of the plugin, or of the request, is a state of the view and never a throw.
 */
export function usePluginView(
  request: HostRequest,
  pluginId: string,
  first: ViewEntry,
  revision?: string,
) {
  const { t } = useTranslation('plugin-views')
  const requestRef = useRef(request)
  useEffect(() => {
    requestRef.current = request
  })
  const [nav, setNav] = useState<ViewStack>(() => ({ entries: [first], version: 0 }))
  const stack = nav.entries
  const entry = stack[stack.length - 1]!
  const navVersion = nav.version
  const [shown, setShown] = useState<Shown | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null)
  // Only the newest read counts, so an answer that comes late never replaces a newer one.
  const newest = useRef(0)
  const mounted = useRef(true)
  const lastRevision = useRef(revision)
  const depthRef = useRef(1)
  const versionRef = useRef(0)
  const actionSeq = useRef(0)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const read = useCallback(
    async (target: ViewEntry, targetVersion: number) => {
      const mine = ++newest.current
      let result: PluginViewResult
      try {
        result = await requestRef.current('plugins.viewData', {
          pluginId,
          viewId: target.view,
          params: target.params,
        })
      } catch (error) {
        result = { ok: false, error: { code: 'request_failed', detail: errorMessage(error) } }
      }
      if (!mounted.current || mine !== newest.current || versionRef.current !== targetVersion) {
        return
      }
      setRefreshing(false)
      setShown({
        entry: target,
        state: result.ok
          ? { status: 'ready', view: result.view, revision: mine }
          : { status: 'error', error: result.error },
      })
    },
    [pluginId],
  )

  useEffect(() => {
    if (lastRevision.current !== revision) {
      lastRevision.current = revision
      setRefreshing(true)
    }
    void read(entry, navVersion)
  }, [read, entry, navVersion, revision])

  const state: ViewState = shown?.entry === entry ? shown.state : { status: 'loading' }
  const busy = busyAction !== null && busyAction.version === navVersion ? busyAction.key : null

  const open = useCallback((target: ViewEntry) => {
    depthRef.current += 1
    const nextVersion = ++versionRef.current
    setRefreshing(false)
    setNav((current) => ({ entries: [...current.entries, target], version: nextVersion }))
  }, [])

  const back = useCallback(() => {
    if (depthRef.current <= 1) return
    depthRef.current -= 1
    const nextVersion = ++versionRef.current
    setRefreshing(false)
    setNav((current) =>
      current.entries.length > 1
        ? { entries: current.entries.slice(0, -1), version: nextVersion }
        : current,
    )
  }, [])

  const reload = useCallback(() => {
    if (versionRef.current !== navVersion) return
    setRefreshing(true)
    void read(entry, navVersion)
  }, [read, entry, navVersion])

  const execute = useCallback(
    async (action: PluginViewAction, extra: ActionExtra) => {
      if (versionRef.current !== navVersion) return
      const myAction = ++actionSeq.current
      setBusyAction({ key: busyKey(action, extra), token: myAction, version: navVersion })
      const failed = (text: string) => toast(text, undefined, { tone: 'warning' })
      try {
        const result = await requestRef.current('plugins.viewAction', {
          pluginId,
          viewId: entry.view,
          params: entry.params,
          action: action.id,
          ...extra,
        })
        if (!result.ok) {
          const { code, detail } = result.error
          const text = t(`actionError.${code}`, { label: action.label })
          failed(detail ? `${text}: ${detail}` : text)
        } else {
          if (result.notice) toast(result.notice, undefined, { tone: 'success' })
          if (mounted.current && versionRef.current === navVersion) {
            if (result.open) open({ view: result.open.view, params: result.open.params ?? {} })
            else reload()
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

  return { entry, depth: stack.length, state, refreshing, busy, open, back, reload, execute }
}
