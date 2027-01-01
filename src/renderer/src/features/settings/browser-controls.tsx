// The controls of what the browser remembers.

import { useEffect, useState, type ReactNode } from 'react'
import { Globe02Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { originLabel } from '@shared/browser'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { Icon } from '@renderer/components/affect/app-shell'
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
import { toast } from '@renderer/components/ui/toast'
import { forgetSite } from '@renderer/features/session/link-open'
import { errorMessage } from '@renderer/lib/host'
import { basename } from '@renderer/lib/format'
import { useHostScope } from '@renderer/stores/host-scope'
import { findProjectForPath, useProjectsStore } from '@renderer/stores/projects'
import {
  archivedHostKey,
  refreshArchivedStats,
  refreshHostSessions,
  useArchivedStatsStore,
} from '@renderer/stores/archived-sessions'
import { hostOfSession, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { loadSiteIcons, useDefaultBrowser } from '@renderer/stores/site-icons'
import { loadBrought } from '@renderer/stores/sign-ins'
import { ControlError, DangerButton, SetButton } from './controls'
import type { AllowedSite } from './allowed-sites'
import { BlockLine, ItemLine, Notice, PendingItemRow, Thing } from './rows'
import { useSettings } from './use-settings'

export function ClearBrowsingData() {
  const { t } = useTranslation(['settings', 'common'])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const clear = async () => {
    setBusy(true)
    setError(null)
    try {
      await window.kettu.browser.clearData()
      // The brought sites went with the cookies.
      loadBrought()
      toast(t('browser.clearData.cleared'))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <ControlError error={error} />
      <SetButton loading={busy} onClick={() => setOpen(true)}>
        {t('browser.clearData.button')}
      </SetButton>
      <AlertDialog protected surface="confirm" open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('browser.clearData.dialogTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('browser.clearData.dialogDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                void clear()
                setOpen(false)
              }}
            >
              {t('browser.clearData.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** A site in Always allowed: its address, the projects that allow it, and Remove. */
export function AllowedSiteRow({ site, onRemove }: { site: AllowedSite; onRemove: () => void }) {
  const { t } = useTranslation('settings')
  const projects = useProjectsStore((s) => s.projects)
  const names = site.projects.map(
    (path) => findProjectForPath(projects, path)?.name ?? basename(path),
  )
  const removing = site.removing
  return (
    <div className="ui-sg-row">
      <Thing mark={<Icon icon={Globe02Icon} size={20} />} name={originLabel(site.origin)}>
        <ItemLine>{t('browser.allowedSites.in', { projects: names.join(', ') })}</ItemLine>
      </Thing>
      <SetButton loading={removing} onClick={onRemove}>
        {t('browser.allowedSites.remove')}
      </SetButton>
    </div>
  )
}

/** In place of the sites while they are read, when reading them failed, or when there are none. */
export function AllowedSitesState({
  loading,
  error,
  onRetry,
}: {
  loading: boolean
  error?: string | null
  onRetry?: () => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  if (error) {
    return (
      <Notice
        variant="error"
        className="k-notice--row"
        title={t('browser.allowedSites.readFailed')}
        action={
          onRetry && (
            <SetButton icon={<Icon icon={RefreshIcon} size={14} />} onClick={onRetry}>
              {t('common:actions.retry')}
            </SetButton>
          )
        }
      >
        <span className="k-mono" data-selectable="">
          {error}
        </span>
      </Notice>
    )
  }
  if (loading) {
    return <PendingItemRow nameWidth={160} detailWidth={128} />
  }
  return <p className="ui-ss-empty">{t('browser.allowedSites.empty')}</p>
}

/** The sites the "Open link?" dialog was told to always open in one place, and where. */
export function RememberedSitesList({ label }: { label: ReactNode }) {
  const { t } = useTranslation('settings')
  const { useSettingsStore } = useHostScope()
  const sites = useSettings().thread.alwaysOpenIn
  const browser = useDefaultBrowser()
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(loadSiteIcons, [])

  const remove = async (site: string) => {
    setBusy(site)
    setError(null)
    try {
      const { settings, update } = useSettingsStore.getState()
      await update({ thread: { alwaysOpenIn: forgetSite(settings.thread.alwaysOpenIn, site) } })
      toast(t('browser.rememberedSites.removed', { site }))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(null)
    }
  }

  const entries = Object.entries(sites)
  return (
    <>
      <BlockLine text={label}>
        <ControlError error={error} />
      </BlockLine>
      {entries.length === 0 && <p className="k-muted">{t('browser.rememberedSites.empty')}</p>}
      {entries.length > 0 && (
        <div className="k-inset k-list">
          {entries.map(([site, destination]) => (
            <div key={site} className="k-list__row">
              <span className="k-list__name">{site}</span>
              <span className="k-muted">
                {destination === 'session'
                  ? t('browser.openLinksIn.session')
                  : (browser.name ?? t('browser.openLinksIn.defaultBrowser'))}
              </span>
              <SetButton
                variant="ghost"
                loading={busy === site}
                disabled={busy !== null && busy !== site}
                onClick={() => void remove(site)}
              >
                {t('browser.rememberedSites.remove')}
              </SetButton>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

/** The websites whose pictures in replies load by themselves. */
export function ImageSitesList({ label }: { label: ReactNode }) {
  const { t } = useTranslation('settings')
  const { useSettingsStore } = useHostScope()
  const { thread } = useSettings()
  const sites = thread.autoLoadImagesFrom ?? DEFAULT_SETTINGS.thread.autoLoadImagesFrom
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const remove = async (site: string) => {
    setBusy(site)
    setError(null)
    try {
      const { settings, update } = useSettingsStore.getState()
      const left = settings.thread.autoLoadImagesFrom.filter((known) => known !== site)
      await update({ thread: { autoLoadImagesFrom: left } })
      toast(t('browser.rememberedSites.removed', { site }))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <BlockLine text={label}>
        <ControlError error={error} />
      </BlockLine>
      {sites.length === 0 && <p className="k-muted">{t('browser.imageSites.empty')}</p>}
      {sites.length > 0 && (
        <div className="k-inset k-list">
          {sites.map((site) => (
            <div key={site} className="k-list__row">
              <span className="k-list__name">{site}</span>
              <SetButton
                variant="ghost"
                loading={busy === site}
                disabled={busy !== null && busy !== site}
                onClick={() => void remove(site)}
              >
                {t('browser.rememberedSites.remove')}
              </SetButton>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

export function RemoveAll() {
  const { t } = useTranslation(['settings', 'common'])
  const { hostId, request } = useHostScope()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastOpenCount, setLastOpenCount] = useState(0)
  const archivedStats = useArchivedStatsStore((s) => s.byHost[archivedHostKey(hostId)] ?? null)
  const archivedTotal = archivedStats?.total ?? 0
  const hasAny = useSessionsStore((s) => {
    if (archivedTotal > 0) return true
    for (const summary of Object.values(s.byId)) {
      if (hostOfSession(summary) !== hostId || summary.side) continue
      if (archivedStats !== null && sessionArchived(s.byId, summary.id)) continue
      return true
    }
    return false
  })
  const liveOpenCount = useSessionsStore((s) => {
    if (!open) return null
    let total = 0
    for (const summary of Object.values(s.byId)) {
      if (hostOfSession(summary) !== hostId || summary.side) continue
      if (archivedStats !== null && sessionArchived(s.byId, summary.id)) continue
      total += 1
    }
    return total + archivedTotal
  })
  if (open && liveOpenCount !== null && liveOpenCount !== lastOpenCount) {
    setLastOpenCount(liveOpenCount)
  }
  const dialogCount = liveOpenCount ?? lastOpenCount
  useEffect(() => {
    void refreshArchivedStats(hostId)
  }, [hostId, open])
  const remove = async () => {
    setBusy(true)
    setError(null)
    try {
      await request('sessions.removeAll', undefined)
      await refreshHostSessions(hostId, { clearHydrated: true })
      toast(t('advanced.removeSessions.removed'))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <ControlError error={error} />
      <DangerButton busy={busy} disabled={!hasAny} onClick={() => setOpen(true)}>
        {t('advanced.removeSessions.button')}
      </DangerButton>
      <AlertDialog protected surface="confirm" open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('advanced.removeSessions.dialogTitle', { count: dialogCount })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('advanced.removeSessions.dialogDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                void remove()
                setOpen(false)
              }}
            >
              {t('advanced.removeSessions.confirm', { count: dialogCount })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
