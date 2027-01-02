// A plugin's view drawn with Kettu's own parts, in the desktop app and in the web client alike.
// The plugin's script only gives data, which the host checks. A page of the plugin's own runs in a
// frame that reaches nothing of the window (`plugin-frame.tsx`), under a bar that says whose it is.
// A view that fails shows its own error without touching the window around it.

import { useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowLeft01Icon,
  ArrowReloadHorizontalIcon,
  InformationCircleIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type {
  PluginViewAction,
  PluginViewContent,
  PluginViewParams,
  PluginViewPlace,
} from '@shared/plugin-views'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@renderer/components/ui/empty'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { FILL, Turning } from '@renderer/components/ui/turning'
import { Glyph } from '@renderer/features/shell/glyph'
import type { HostRequest } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { ActionsBody } from './actions-body'
import { DetailBody } from './detail-body'
import { FormBody } from './form-body'
import { ListBody } from './list-body'
import { PageBody } from './page-body'
import { PageMaker, PluginFrame } from './plugin-frame'
import {
  usePluginView,
  type ActionExtra,
  type ActionHandle,
  type ViewState,
} from './use-plugin-view'
import './plugin-views.css'

export interface PluginViewProps {
  /** Asks the host the plugin is installed on. */
  request: HostRequest
  /** That host, null being this computer. */
  hostId: string | null
  pluginId: string
  /** The view to open first; an action that opens another goes forward from it, and Back returns. */
  viewId: string
  params?: PluginViewParams
  /** The session or project the view stands beside, which the script is told if it may know. */
  place?: PluginViewPlace
  /** Changes when the plugin's package or settings change, refreshing the view in place. */
  revision?: string
  /** Draws the context bar of a pane: what the view shows, Back and Refresh. On by default. */
  bar?: boolean
  /** A page of the plugin's own is as high as its content, as a view Kettu draws always is. */
  fit?: boolean
  /** More tools at the end of the context bar, after Refresh. */
  tools?: ReactNode
  className?: string
}

const NOWHERE: PluginViewPlace = {}

/**
 * Opens one view of a plugin; another plugin, view, parameters or session in front start it over,
 * since what it showed may be about the one before.
 */
export function PluginView(props: PluginViewProps) {
  const params = props.params ?? {}
  const place = props.place ?? NOWHERE
  const key = JSON.stringify([props.hostId, props.pluginId, props.viewId, params, place])
  return <OpenView key={key} {...props} params={params} place={place} />
}

function OpenView({
  request,
  hostId,
  pluginId,
  viewId,
  params,
  place,
  revision,
  bar = true,
  fit = false,
  tools,
  className,
}: PluginViewProps & { params: PluginViewParams; place: PluginViewPlace }) {
  const { t } = useTranslation(['plugin-views', 'common'])
  const root = useRef<HTMLDivElement>(null)
  const view = usePluginView(
    request,
    { hostId, pluginId, place },
    { view: viewId, params },
    root,
    revision,
  )
  const [confirming, setConfirming] = useState<{
    action: PluginViewAction
    extra: ActionExtra
    done?: () => void
  }>()
  const [asksFirst, setAsksFirst] = useState(false)
  const { state, busy, asks, asking, ask, open, execute } = view
  const own = state.status === 'ready' && state.view.kind === 'custom' ? state.view : null
  const handle = useMemo<ActionHandle>(
    () => ({
      busy,
      asks,
      asking,
      ask,
      run: (action, extra = {}, done) => {
        if (action.open) {
          open({ view: action.open.view, params: action.open.params ?? {} })
        } else if (action.destructive) {
          setConfirming({ action, extra, ...(done ? { done } : {}) })
          setAsksFirst(true)
        } else {
          void execute(action, extra, done)
        }
      },
    }),
    [busy, asks, asking, ask, open, execute],
  )
  return (
    <div ref={root} className={cn('kpv', className)} data-state={state.status}>
      {/* A page of the plugin's own never stands without the name of who made it. */}
      {(bar || own) && (
        <div className="kpv-bar" data-back={view.depth > 1 || undefined}>
          {view.depth > 1 && (
            <Button
              variant="quiet"
              size="icon-sm"
              aria-label={t('back')}
              title={t('back')}
              onClick={view.back}
            >
              <Glyph icon={ArrowLeft01Icon} size={15} />
            </Button>
          )}
          <div className="kpv-scope">
            {own ? (
              <PageMaker hostId={hostId} pluginId={pluginId} />
            ) : (
              state.status === 'ready' &&
              state.view.scope?.map((part, i) => <span key={i}>{part}</span>)
            )}
          </div>
          <Button
            variant="quiet"
            size="icon-sm"
            className="kpv-refresh"
            data-busy={view.refreshing || undefined}
            aria-label={t('refresh')}
            title={t('refresh')}
            disabled={view.refreshing || state.status === 'loading'}
            onClick={() => void view.reload()}
          >
            {view.refreshing ? (
              <svg width={15} height={15} viewBox="0 0 24 24" fill="none" aria-hidden>
                <Turning>
                  <HugeiconsIcon
                    icon={ArrowReloadHorizontalIcon}
                    strokeWidth={1.9}
                    color="currentColor"
                    style={FILL}
                  />
                </Turning>
              </svg>
            ) : (
              <Glyph icon={ArrowReloadHorizontalIcon} size={15} />
            )}
          </Button>
          {tools}
        </div>
      )}
      {state.status === 'ready' && state.stale && (
        <p className="kpv-stale" role="status">
          <Glyph icon={Alert02Icon} size={14} />
          <span>{t('stale')}</span>
          <button type="button" className="focus-ring" onClick={() => void view.reload()}>
            {t('retry')}
          </button>
        </p>
      )}
      {state.status === 'ready' && state.view.standsIn && (
        <p className="kpv-stale">
          <Glyph icon={InformationCircleIcon} size={14} />
          <span>{t('custom.standsIn')}</span>
        </p>
      )}
      {own ? (
        <PluginFrame
          key={state.status === 'ready' ? state.revision : 0}
          html={own.html}
          request={request}
          hostId={hostId}
          pluginId={pluginId}
          entry={view.entry}
          place={view.place}
          fit={fit}
        />
      ) : (
        <div className="kpv-scroll">
          <Content
            state={state}
            handle={handle}
            reload={() => void view.reload()}
            back={view.depth > 1 ? view.back : undefined}
          />
        </div>
      )}
      <AlertDialog protected surface="confirm" open={asksFirst} onOpenChange={setAsksFirst}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('confirm.title', { label: confirming?.action.label ?? '' })}
            </AlertDialogTitle>
            {confirming?.action.confirm && (
              <AlertDialogDescription>{confirming.action.confirm}</AlertDialogDescription>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!asksFirst) return
                setAsksFirst(false)
                if (confirming) {
                  void execute(confirming.action, confirming.extra, confirming.done)
                }
              }}
            >
              {confirming?.action.label}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function Content({
  state,
  handle,
  reload,
  back,
}: {
  state: ViewState
  handle: ActionHandle
  reload: () => void
  back: (() => void) | undefined
}) {
  const { t } = useTranslation('plugin-views')
  if (state.status === 'loading') return <Loading />
  if (state.status === 'error') {
    const { code, detail } = state.error
    return (
      <Empty className="kpv-state" role="alert">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Glyph icon={Alert02Icon} size={20} />
          </EmptyMedia>
          <EmptyTitle>{t(`error.${code}`)}</EmptyTitle>
          {detail && (
            <EmptyDescription className="font-mono text-xs break-words" data-selectable="">
              {detail}
            </EmptyDescription>
          )}
        </EmptyHeader>
        <EmptyContent className="flex-row justify-center">
          {back && (
            <Button variant="outline" size="sm" onClick={back}>
              {t('back')}
            </Button>
          )}
          {code !== 'not_found' && (
            <Button variant="outline" size="sm" onClick={reload}>
              {t('retry')}
            </Button>
          )}
        </EmptyContent>
      </Empty>
    )
  }
  return <Body view={state.view} revision={state.revision} handle={handle} />
}

function Body({
  view,
  revision,
  handle,
}: {
  view: PluginViewContent
  revision: number
  handle: ActionHandle
}) {
  const { t } = useTranslation('plugin-views')
  switch (view.kind) {
    case 'list':
      return <ListBody view={view} handle={handle} />
    case 'detail':
      return <DetailBody view={view} handle={handle} />
    case 'form':
      return <FormBody key={revision} view={view} handle={handle} />
    case 'actions':
      return <ActionsBody view={view} handle={handle} />
    case 'page':
      return <PageBody view={view} handle={handle} />
    default:
      // A host newer than this window may have a kind it does not draw.
      return (
        <Empty className="kpv-state">
          <EmptyHeader>
            <EmptyDescription>{t('newerKettu')}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )
  }
}

function Loading() {
  const { t } = useTranslation('common')
  return (
    <div className="kpv-skel" role="status" aria-label={t('loading')}>
      {[0, 1, 2].map((row) => (
        <div key={row}>
          <Skeleton className="h-4 w-2/5" />
          <Skeleton className="h-3.5 w-3/4" />
        </div>
      ))}
    </div>
  )
}
