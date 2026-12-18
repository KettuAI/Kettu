// Lightweight 3-stage in-app guidance dialog for updating unpacked offline Kettu browser extensions:
// 1) Release notes preview + verified download (with mirror->GitHub fallback & error recovery)
// 2) SHA-256 verified banner + Finder/Explorer reveal + 2-step replace & reload guide
// 3) Automatic completion state as soon as the reloaded extension reconnects on the new version.

import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  AlertCircleIcon,
  ArrowUpRight01Icon,
  Copy01Icon,
  Download04Icon,
  FolderOpenIcon,
  RefreshIcon,
  Shield01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { browserExtensionDownloadUrl } from '@shared/browser'
import {
  BROWSER_EXTENSION_RELEASES_URL,
  browserExtensionManageUrl,
  deriveBrowserExtensionUpdateOffer,
  parseBrowserExtensionReleaseNotes,
  type BrowserExtensionDownloadTarget,
  type BrowserExtensionReleaseNoteTag,
} from '@shared/browser-extension-updates'
import { Button } from '@renderer/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@renderer/components/ui/dialog'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { Glyph } from '@renderer/features/shell/glyph'
import { isMac, isWindows } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import {
  closeBrowserExtensionUpdateDialog,
  downloadBrowserExtensionUpdate,
  revealBrowserExtensionDownload,
  setBrowserExtensionDialogTarget,
  useBrowserExtensionUpdatesStore,
} from '@renderer/stores/browser-extension-updates'
import { prefersReducedMotion, useSettingsStore } from '@renderer/stores/settings'
import { BrowserExtensionMark } from './update-parts'

const INLINE_CODE_RE = /(`[^`]+`)/g

/** Safely renders plain text with inline backtick code spans without raw HTML injection. */
function renderInlineCodeText(text: string): ReactNode {
  const parts = text.split(INLINE_CODE_RE)
  if (parts.length === 1) return text
  return parts.map((part, index) => {
    if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
      return (
        <code
          key={index}
          className="rounded-xs bg-(--bg-subtle) px-1 py-px font-mono text-[11.5px] text-(--text-primary)"
        >
          {part.slice(1, -1)}
        </code>
      )
    }
    return <Fragment key={index}>{part}</Fragment>
  })
}

function formatPublishedDate(timestamp: number | null, language: string): string | null {
  if (!timestamp) return null
  try {
    return new Intl.DateTimeFormat(language, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(new Date(timestamp))
  } catch {
    return null
  }
}

const NOTE_TAG_TONE: Record<BrowserExtensionReleaseNoteTag, string> = {
  added: 'bg-(--primary-from) text-(--primary-foreground)',
  improved: 'bg-(--bg-subtle) text-(--text-secondary)',
  fixed: 'bg-(--success-tint) text-(--success)',
}

export function BrowserExtensionUpdateDialog() {
  const { t, i18n } = useTranslation('updates')
  const open = useBrowserExtensionUpdatesStore((s) => s.dialogOpen)
  const status = useBrowserExtensionUpdatesStore((s) => s.status)
  const dialogTarget = useBrowserExtensionUpdatesStore((s) => s.dialogTarget)
  const initialVersion = useBrowserExtensionUpdatesStore((s) => s.dialogInitialVersion)
  const initialInstances = useBrowserExtensionUpdatesStore((s) => s.dialogInitialInstances)
  const completed = useBrowserExtensionUpdatesStore((s) => s.dialogCompleted)

  const cloudEnabled = useSettingsStore((s) => s.settings.cloud.enabled)
  const updateSource = useSettingsStore((s) => s.settings.updates.source)
  const reduceMotionSetting = useSettingsStore((s) => s.settings.appearance.reduceMotion)

  const [copiedUrl, setCopiedUrl] = useState(false)

  useEffect(() => {
    if (!copiedUrl) return
    const timer = setTimeout(() => setCopiedUrl(false), 1600)
    return () => clearTimeout(timer)
  }, [copiedUrl])

  const handleClose = (): void => {
    setCopiedUrl(false)
    closeBrowserExtensionUpdateDialog()
  }

  const offer = deriveBrowserExtensionUpdateOffer(status)
  const release = status?.latest ?? null
  const displayVersion = release?.version ?? offer?.version ?? initialVersion ?? ''
  const activeInstances = offer && offer.instances.length > 0 ? offer.instances : initialInstances

  const availableTargets = useMemo<BrowserExtensionDownloadTarget[]>(() => {
    const set: BrowserExtensionDownloadTarget[] = []
    for (const inst of activeInstances) {
      if (!set.includes(inst.target)) set.push(inst.target)
    }
    return set
  }, [activeInstances])

  const activeTarget: BrowserExtensionDownloadTarget =
    dialogTarget ?? offer?.primaryTarget ?? availableTargets[0] ?? 'chrome'

  const matchingInstance =
    activeInstances.find((inst) => inst.target === activeTarget) ?? activeInstances[0] ?? null
  const fromVersion = matchingInstance?.extensionVersion ?? offer?.fromVersion ?? null
  const versionsTransition =
    fromVersion && displayVersion && fromVersion !== displayVersion
      ? `${fromVersion} → ${displayVersion}`
      : displayVersion
        ? `v${displayVersion}`
        : ''

  const browserSummary = useMemo(() => {
    if (activeInstances.length === 0) return null
    if (activeInstances.length === 1) {
      const only = activeInstances[0]!
      return `${only.browserName} · ${only.profileName}`
    }
    const names = [...new Set(activeInstances.map((inst) => inst.browserName))]
    return names.join(t('fleet.hostSeparator'))
  }, [activeInstances, t])

  const parsedNotes = useMemo(
    () => parseBrowserExtensionReleaseNotes(release?.notes, i18n.language),
    [release?.notes, i18n.language],
  )
  const publishedDate = useMemo(
    () => formatPublishedDate(release?.publishedAt ?? null, i18n.language),
    [release?.publishedAt, i18n.language],
  )

  const download = status?.download
  const isDownloading = download?.state === 'downloading'
  const isDownloaded =
    !completed &&
    download?.state === 'downloaded' &&
    Boolean(download.filePath || download.fileName) &&
    (!displayVersion || download.version === displayVersion) &&
    (!download.target || download.target === activeTarget)
  const activeAsset = release?.assets[activeTarget] ?? null
  const missingTargetAsset = !completed && release !== null && activeAsset === null
  const activeTargetLabel =
    activeTarget === 'edge'
      ? t('browserExtension.dialog.targetEdge')
      : t('browserExtension.dialog.targetChrome')
  const downloadError = !completed
    ? missingTargetAsset
      ? t('browserExtension.dialog.missingPackageError', { target: activeTargetLabel })
      : download?.state === 'error' &&
          (!displayVersion || !download.version || download.version === displayVersion) &&
          (!download.target || download.target === activeTarget)
        ? download.error
        : null
    : null
  const useMirror = cloudEnabled && updateSource === 'auto'
  const sourceMetaText = activeAsset?.sha256
    ? useMirror
      ? t('browserExtension.dialog.sourceMetaMirror')
      : t('browserExtension.dialog.sourceMetaGithub')
    : t('browserExtension.dialog.sourceMetaNoHash')

  const manageUrl = browserExtensionManageUrl(activeTarget)
  const releaseUrl = release?.releaseUrl ?? BROWSER_EXTENSION_RELEASES_URL
  const websiteUrl = browserExtensionDownloadUrl(i18n.language)
  const revealLabel = isMac
    ? t('browserExtension.dialog.revealMac')
    : isWindows
      ? t('browserExtension.dialog.revealWin')
      : t('browserExtension.dialog.revealLinux')
  const reduceMotion = reduceMotionSetting === 'always' || prefersReducedMotion()

  const handleCopyManageUrl = (): void => {
    void navigator.clipboard?.writeText(manageUrl)
    setCopiedUrl(true)
  }

  const handleDownload = (): void => {
    if (!activeAsset) return
    void downloadBrowserExtensionUpdate(activeTarget)
  }

  return (
    <Dialog
      protected
      surface="update"
      open={open}
      onOpenChange={(next) => {
        if (!next) handleClose()
      }}
    >
      <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-125">
        {/* Header */}
        <div className="flex items-start gap-3 px-4.5 pt-4 pb-3.5 pr-11 shadow-[inset_0_-1px_0_var(--border-subtle)]">
          <BrowserExtensionMark size={34} />
          <div className="min-w-0 flex-1">
            <DialogTitle className="text-[15px] leading-snug font-semibold text-(--shell-ink)">
              {completed
                ? t('browserExtension.dialog.completedTitle')
                : t('browserExtension.dialog.title')}
            </DialogTitle>
            {(versionsTransition || browserSummary) && (
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-small text-(--shell-muted)">
                {versionsTransition && (
                  <span className="font-mono tabular">
                    {completed && displayVersion ? `v${displayVersion}` : versionsTransition}
                  </span>
                )}
                {versionsTransition && browserSummary && <span aria-hidden>·</span>}
                {browserSummary && <span className="truncate">{browserSummary}</span>}
              </div>
            )}
          </div>
        </div>

        {/* Body */}
        <div className="flex flex-col gap-3.5 px-4.5 py-4">
          {completed ? (
            <div className="flex flex-col items-center gap-2.5 px-3 py-5 text-center">
              <span className="grid size-10 place-items-center rounded-full bg-(--success-tint) text-(--success)">
                <Glyph icon={Tick02Icon} size={20} />
              </span>
              <p className="text-[14px] font-semibold text-(--shell-ink)">
                {t('browserExtension.dialog.completedHeadline', { version: displayVersion })}
              </p>
              <p className="max-w-95 text-small leading-relaxed text-(--shell-muted)">
                {t('browserExtension.dialog.completedBody')}
              </p>
            </div>
          ) : isDownloaded ? (
            <>
              {availableTargets.length > 1 && (
                <div className="flex items-center justify-between gap-2 rounded-lg bg-(--bg-sidebar) px-3 py-2 shadow-[inset_0_0_0_1px_var(--border-subtle)]">
                  <span className="text-small text-(--text-secondary)">
                    {t('browserExtension.dialog.targetLabel')}
                  </span>
                  <div className="flex items-center gap-1">
                    {availableTargets.map((target) => {
                      const selected = activeTarget === target
                      return (
                        <Button
                          key={target}
                          size="xs"
                          variant={selected ? 'default' : 'secondary'}
                          onClick={() => setBrowserExtensionDialogTarget(target)}
                        >
                          {target === 'edge'
                            ? t('browserExtension.dialog.targetEdge')
                            : t('browserExtension.dialog.targetChrome')}
                        </Button>
                      )
                    })}
                  </div>
                </div>
              )}

              {/* Verified download banner */}
              <div className="flex items-center justify-between gap-3 rounded-lg bg-(--success-tint) px-3 py-2.5 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--success)_24%,transparent)]">
                <div className="flex min-w-0 items-start gap-2.5">
                  <Glyph icon={Tick02Icon} size={16} className="mt-0.5 shrink-0 text-(--success)" />
                  <div className="min-w-0">
                    <div className="text-control font-semibold text-(--success)">
                      {download.sha256Verified
                        ? t('browserExtension.dialog.verifiedTitle')
                        : t('browserExtension.dialog.downloadedTitle')}
                    </div>
                    <div
                      title={download.filePath ?? download.fileName ?? undefined}
                      className="mt-0.5 truncate font-mono text-caption text-(--text-secondary)"
                    >
                      {download.filePath ?? download.fileName}
                    </div>
                  </div>
                </div>
                <Button
                  size="xs"
                  variant="secondary"
                  className="shrink-0 gap-1.5"
                  onClick={() => void revealBrowserExtensionDownload()}
                >
                  <Glyph icon={FolderOpenIcon} size={13} />
                  <span>{revealLabel}</span>
                </Button>
              </div>

              {/* 2-step manual overwrite & reload instructions */}
              <div className="flex flex-col gap-3">
                <div className="flex items-start gap-2.5">
                  <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-(--primary-from) text-caption font-semibold text-(--primary-foreground) tabular">
                    1
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-control font-medium text-(--shell-ink)">
                      {t('browserExtension.dialog.step1Title')}
                    </div>
                    <p className="mt-0.5 text-small leading-relaxed text-(--shell-muted)">
                      {t('browserExtension.dialog.step1Body')}
                    </p>
                  </div>
                </div>

                <div className="flex items-start gap-2.5">
                  <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-(--primary-from) text-caption font-semibold text-(--primary-foreground) tabular">
                    2
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-control font-medium text-(--shell-ink)">
                      {t('browserExtension.dialog.step2Title')}
                    </div>
                    <p className="mt-0.5 text-small leading-relaxed text-(--shell-muted)">
                      {t('browserExtension.dialog.step2Body')}
                    </p>
                    <div className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-(--bg-sidebar) px-2.5 py-1.5 shadow-[inset_0_0_0_1px_var(--border-default)]">
                      <code className="truncate font-mono text-small text-(--text-primary)">
                        {manageUrl}
                      </code>
                      <Button
                        size="xs"
                        variant="secondary"
                        className="shrink-0 gap-1"
                        onClick={handleCopyManageUrl}
                      >
                        <Glyph icon={copiedUrl ? Tick02Icon : Copy01Icon} size={12} />
                        <span>
                          {copiedUrl
                            ? t('browserExtension.dialog.copied')
                            : t('browserExtension.dialog.copyUrl')}
                        </span>
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            </>
          ) : (
            <>
              {/* Target selector when both Chrome and Edge offline extensions are outdated */}
              {availableTargets.length > 1 && (
                <div className="flex items-center justify-between gap-2 rounded-lg bg-(--bg-sidebar) px-3 py-2 shadow-[inset_0_0_0_1px_var(--border-subtle)]">
                  <span className="text-small text-(--text-secondary)">
                    {t('browserExtension.dialog.targetLabel')}
                  </span>
                  <div className="flex items-center gap-1">
                    {availableTargets.map((target) => {
                      const selected = activeTarget === target
                      return (
                        <Button
                          key={target}
                          size="xs"
                          variant={selected ? 'default' : 'secondary'}
                          disabled={isDownloading}
                          onClick={() => setBrowserExtensionDialogTarget(target)}
                        >
                          {target === 'edge'
                            ? t('browserExtension.dialog.targetEdge')
                            : t('browserExtension.dialog.targetChrome')}
                        </Button>
                      )
                    })}
                  </div>
                </div>
              )}

              {/* Bilingual release notes box */}
              <div className="flex flex-col gap-2 rounded-lg bg-(--bg-sidebar) px-3.5 py-3 shadow-[inset_0_0_0_1px_var(--border-subtle)]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-caption font-semibold text-(--text-secondary)">
                    {t('browserExtension.dialog.notesHeading')}
                  </span>
                  {publishedDate && (
                    <span className="text-caption text-(--text-tertiary)">
                      {t('browserExtension.dialog.publishedOn', { date: publishedDate })}
                    </span>
                  )}
                </div>

                {parsedNotes.length > 0 ? (
                  <ul className="flex max-h-52 flex-col gap-2 overflow-y-auto text-control leading-relaxed text-(--text-primary)">
                    {parsedNotes.map((item, idx) => (
                      <li key={idx} className="flex items-start gap-2">
                        {item.tag && (
                          <span
                            className={cn(
                              'mt-0.5 shrink-0 rounded-xs px-1.5 py-0.5 text-[10.5px] leading-none font-medium',
                              NOTE_TAG_TONE[item.tag],
                            )}
                          >
                            {t(`browserExtension.dialog.tags.${item.tag}`)}
                          </span>
                        )}
                        <span className="min-w-0 flex-1 break-words">
                          {item.title && (
                            <strong className="font-medium text-(--shell-ink)">
                              {item.title}
                              {' — '}
                            </strong>
                          )}
                          {renderInlineCodeText(item.text)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-small leading-relaxed text-(--text-secondary)">
                    {t('browserExtension.dialog.emptyNotes')}
                  </p>
                )}
              </div>

              {/* Error banner with direct fallback link */}
              {downloadError && (
                <div className="flex flex-col gap-2 rounded-lg bg-(--danger-tint) px-3 py-2.5 shadow-[inset_0_0_0_1px_var(--danger-border)]">
                  <div className="flex items-start gap-2">
                    <Glyph
                      icon={AlertCircleIcon}
                      size={15}
                      className="mt-0.5 shrink-0 text-(--danger)"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-control font-medium text-(--danger)">
                        {t('browserExtension.dialog.downloadFailedTitle')}
                      </div>
                      <p className="mt-0.5 text-caption break-words text-(--text-secondary)">
                        {downloadError}
                      </p>
                    </div>
                  </div>
                  <div className="flex justify-end">
                    <a
                      href={websiteUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-caption font-medium text-(--control-on) hover:underline"
                    >
                      <span>{t('browserExtension.dialog.openWebsite')}</span>
                      <Glyph icon={ArrowUpRight01Icon} size={12} />
                    </a>
                  </div>
                </div>
              )}

              {/* Source & SHA-256 note */}
              <div className="flex items-start gap-2 text-caption leading-relaxed text-(--text-tertiary)">
                <Glyph icon={Shield01Icon} size={14} className="mt-0.5 shrink-0" />
                <span>{sourceMetaText}</span>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 bg-(--bg-sidebar) px-4.5 py-3 shadow-[inset_0_1px_0_var(--border-subtle)]">
          {completed ? (
            <>
              <span />
              <Button size="sm" onClick={handleClose}>
                {t('browserExtension.dialog.done')}
              </Button>
            </>
          ) : isDownloaded ? (
            <>
              <span className="inline-flex min-w-0 items-center gap-2 text-small text-(--text-secondary)">
                <span
                  aria-hidden
                  className={cn(
                    'size-1.75 shrink-0 rounded-full bg-(--control-on)',
                    !reduceMotion && 'motion-safe:animate-pulse',
                  )}
                />
                <span className="truncate">
                  {t('browserExtension.dialog.waitingReconnect', { version: displayVersion })}
                </span>
              </span>
              <Button size="sm" variant="secondary" onClick={handleClose}>
                {t('browserExtension.dialog.later')}
              </Button>
            </>
          ) : (
            <>
              <a
                href={releaseUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-small text-(--text-secondary) transition-colors hover:bg-(--bg-hover) hover:text-(--shell-ink) focus-visible:focus-ring"
              >
                <span>{t('browserExtension.dialog.githubRelease')}</span>
                <Glyph icon={ArrowUpRight01Icon} size={13} />
              </a>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="ghost" disabled={isDownloading} onClick={handleClose}>
                  {t('browserExtension.dialog.later')}
                </Button>
                <Button
                  size="sm"
                  disabled={isDownloading || !release || !activeAsset}
                  onClick={handleDownload}
                  className="gap-1.5"
                >
                  {isDownloading ? (
                    <>
                      <RingSpinner aria-hidden />
                      <span>{t('browserExtension.dialog.downloading')}</span>
                    </>
                  ) : downloadError && !missingTargetAsset ? (
                    <>
                      <Glyph icon={RefreshIcon} size={14} />
                      <span>{t('browserExtension.dialog.retry')}</span>
                    </>
                  ) : (
                    <>
                      <Glyph icon={Download04Icon} size={14} />
                      <span>{t('browserExtension.dialog.downloadPackage')}</span>
                    </>
                  )}
                </Button>
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
