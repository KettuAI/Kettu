// Marketplace › Published's dialogs: a folder checked and confirmed as a session's card does, the
// publisher name, a listing's details, unlisting, deleting, withdrawing a version and its files.

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import {
  Alert02Icon,
  ArrowUpRight01Icon,
  Copy01Icon,
  File02Icon,
  Folder01Icon,
  GithubIcon,
  Message01Icon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { LocalThemePublishCandidate, PublishPlan } from '@shared/agent-host'
import type { PublishThemeCheckSummary } from '@shared/market-inspect'
import {
  HANDLE,
  LISTING_ABOUT_CHARS,
  LISTING_DESCRIPTION_CHARS,
  LISTING_NAME_CHARS,
  type ListingChange,
  type ListingVisibility,
  type MarketProblem,
  type MarketVersionFiles,
  type MineListing,
  type PublishResult,
  type PublishVisibility,
} from '@shared/market-publish'
import { displayTitle } from '@shared/marketplace'
import { THEME_PACKAGE_MAX_BYTES } from '@shared/themes'
import { isAgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { toast } from '@renderer/components/ui/toast'
import { PublishForm } from '@renderer/features/session/entries/market-publish-entry'
import { Segmented, SetButton } from '@renderer/features/settings/controls'
import {
  DIALOG_FIELD,
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '@renderer/features/settings/settings-dialog'
import { bytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { publishedStore } from '@renderer/stores/market-published'
import { openMarketplace } from '@renderer/stores/view'
import { ConfirmDialog } from './dialogs'
import { useAgentName } from './hooks'
import { homeShort, parentPath } from './model'
import { useInstalledPlugins } from './plugin-hooks'
import { pluginTitle } from './plugin-model'
import { usePickFolder, type FolderChoice } from './published-hooks'
import { publishedItem } from './published-keys'
import { FindingsList } from './published-findings'
import { askAgent } from './published-model'
import { kettuPluginSubject, skillSubject, workflowSubject } from './tile-art'
import { ItemTile } from './tiles'
import { useWorkflows } from './workflow-actions'
import { workflowGroup, workflowName } from './workflow-model'

const DOCS_PUBLISH_URL = 'https://kettu.sh/docs/marketplace/publishing'

/** Source handed into Publish Step 2: a local path/draft, a GitHub repo, or an uploaded `.zip`. */
export type PublishSource =
  | { kind: 'folder'; path: string; draftId: string | null }
  | { kind: 'github'; url: string; subpath?: string }
  | { kind: 'zip'; fileName: string; dataBase64: string }

export interface ZipPublishChoice {
  fileName: string
  dataBase64: string
}

function bytesToBase64(data: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < data.length; i += chunk) {
    binary += String.fromCharCode(...data.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function pickWebZipFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.zip,application/zip'
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null), { once: true })
    input.addEventListener('cancel', () => resolve(null), { once: true })
    input.click()
  })
}

/** What a failed request's problems were, as the host passed them on. */
function problemsOf(error: unknown): MarketProblem[] {
  const data = (error as { data?: { problems?: unknown } } | null)?.data
  return Array.isArray(data?.problems) ? (data.problems as MarketProblem[]) : []
}

function useStore() {
  const { hostId, request } = useHostScope()
  return publishedStore(hostId, request)
}

function Problems({ problems }: { problems: MarketProblem[] }) {
  if (problems.length === 0) return null
  return (
    <ul className="k-pub-problems" data-selectable="">
      {problems.map((problem, i) => (
        <li key={i}>
          {problem.path && <span className="k-mkt-mono">{problem.path}</span>}
          <span>{problem.text ?? problem.message}</span>
        </li>
      ))}
    </ul>
  )
}

function PublishSteps({ step }: { step: 1 | 2 | 3 }) {
  const { t } = useTranslation('marketplace')
  const items: { n: 1 | 2 | 3; label: string }[] = [
    { n: 1, label: t('redesign.publish.stepChoose') },
    { n: 2, label: t('redesign.publish.stepCheck') },
    { n: 3, label: t('redesign.publish.stepDone') },
  ]
  return (
    <div className="mx-steps" aria-label={t('published.publish')}>
      {items.map((item, idx) => (
        <span key={item.n} className="mx-steps__item">
          {idx > 0 && <span aria-hidden="true">›</span>}
          {step === item.n ? (
            <b>{`${item.n} ${item.label}`}</b>
          ) : (
            <span>{`${item.n} ${item.label}`}</span>
          )}
        </span>
      ))}
    </div>
  )
}

function initialSourceOf(
  initialChoice?: FolderChoice | null,
  initialGithubUrl?: string | null,
  initialZip?: ZipPublishChoice | null,
): PublishSource | null {
  if (initialChoice) {
    return { kind: 'folder', path: initialChoice.path, draftId: initialChoice.draftId }
  }
  if (initialZip) {
    return { kind: 'zip', fileName: initialZip.fileName, dataBase64: initialZip.dataBase64 }
  }
  if (initialGithubUrl && initialGithubUrl.trim()) {
    return { kind: 'github', url: initialGithubUrl.trim() }
  }
  return null
}

function sourceKey(source: PublishSource): string {
  if (source.kind === 'folder') return `folder:${source.path}|${source.draftId ?? ''}`
  if (source.kind === 'github') return `github:${source.url}|${source.subpath ?? ''}`
  return `zip:${source.fileName}|${source.dataBase64.length}`
}

/** Unified 3-step publish wizard opened by "Publish": 1 Choose > 2 Check > 3 Done. */
export function PublishWizardDialog({
  open,
  onOpenChange,
  initialChoice,
  initialGithubUrl,
  initialZip,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialChoice?: FolderChoice | null
  initialGithubUrl?: string | null
  initialZip?: ZipPublishChoice | null
}) {
  const initialSource = initialSourceOf(initialChoice, initialGithubUrl, initialZip)
  const initialGithubExpanded = initialGithubUrl !== undefined && initialGithubUrl !== null
  const sessionKey = initialSource
    ? sourceKey(initialSource)
    : initialGithubExpanded
      ? 'choose:github'
      : 'choose'

  return (
    <Dialog protected surface="publish" open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="k-pub-dialog mx-pub-wizard">
        {open && (
          <PublishWizardBody
            key={sessionKey}
            initialSource={initialSource}
            initialGithubExpanded={initialGithubExpanded}
            onClose={() => onOpenChange(false)}
          />
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}

function PublishWizardBody({
  initialSource,
  initialGithubExpanded,
  onClose,
}: {
  initialSource: PublishSource | null
  initialGithubExpanded: boolean
  onClose: () => void
}) {
  const [source, setSource] = useState<PublishSource | null>(initialSource)
  const hasDirectInitial = initialSource !== null

  if (source) {
    return (
      <PublishFolderForm
        key={sourceKey(source)}
        source={source}
        onSelectSource={setSource}
        onBack={hasDirectInitial ? undefined : () => setSource(null)}
        onDone={onClose}
      />
    )
  }

  return (
    <PublishChooseStep
      initialGithubExpanded={initialGithubExpanded}
      onPick={setSource}
      onClose={onClose}
    />
  )
}

function PublishChooseStep({
  initialGithubExpanded = false,
  onPick,
  onClose,
}: {
  initialGithubExpanded?: boolean
  onPick: (source: PublishSource) => void
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const pick = usePickFolder()
  const locale = currentLocale()
  const keptSkills = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const installedPlugins = useInstalledPlugins()
  const { entries: workflows } = useWorkflows()
  const [localThemes, setLocalThemes] = useState<LocalThemePublishCandidate[]>([])
  const [githubExpanded, setGithubExpanded] = useState(initialGithubExpanded)
  const [githubUrl, setGithubUrl] = useState('')
  const [zipError, setZipError] = useState<string | null>(null)
  const [readingZip, setReadingZip] = useState(false)

  useEffect(() => {
    let active = true
    void scope
      .request('market.localThemes', undefined)
      .then((res) => {
        if (active) setLocalThemes(res.themes)
      })
      .catch(() => {
        if (active) setLocalThemes([])
      })
    return () => {
      active = false
    }
  }, [scope])

  const candidates = useMemo(() => {
    const list: {
      key: string
      title: string
      badge: string
      subtitle: string
      path: string
      tile: ReactNode
    }[] = []
    for (const theme of localThemes) {
      const facts = [
        homeShort(theme.path),
        `Format ${theme.format}`,
        ...(theme.optionsCount > 0
          ? [t('marketplace:redesign.smartAdd.summaryOptions', { count: theme.optionsCount })]
          : []),
      ]
      list.push({
        key: `theme:${theme.id}`,
        title: theme.name,
        badge: t('marketplace:redesign.publish.badgeLocalTheme'),
        subtitle: facts.join(' · '),
        path: theme.path,
        tile: (
          <span
            className="mx-inspect-swatch"
            style={
              theme.swatch ? { background: theme.swatch.bg, color: theme.swatch.fg } : undefined
            }
            aria-hidden="true"
          >
            Aa
          </span>
        ),
      })
    }
    for (const plugin of installedPlugins ?? []) {
      if (plugin.source.kind !== 'local') continue
      const facts = [
        homeShort(plugin.source.path),
        ...(plugin.contents.version ? [`v${plugin.contents.version}`] : []),
      ]
      list.push({
        key: `plugin:${plugin.id}`,
        title: pluginTitle(plugin.contents, locale),
        badge: t('marketplace:redesign.publish.badgeLocalPlugin'),
        subtitle: facts.join(' · '),
        path: plugin.source.path,
        tile: (
          <ItemTile
            subject={kettuPluginSubject({
              name: plugin.contents.name,
              icon: plugin.contents.icon,
            })}
            size="compact"
          />
        ),
      })
    }
    for (const skill of keptSkills) {
      if (skill.source !== 'local' || !skill.origin) continue
      list.push({
        key: `skill:${skill.id}`,
        title: displayTitle(skill.name),
        badge: t('marketplace:redesign.publish.badgeLocalSkill'),
        subtitle: `${homeShort(skill.origin)} · SKILL.md`,
        path: skill.origin,
        tile: <ItemTile subject={skillSubject(skill.name)} size="compact" />,
      })
    }
    for (const entry of workflows) {
      if (!entry.file) continue
      if (workflowGroup(entry) === 'community' || entry.source === 'github') continue
      const folder = parentPath(entry.file)
      if (!folder) continue
      list.push({
        key: `wf:${entry.id}`,
        title: workflowName(entry, locale),
        badge: t('marketplace:redesign.publish.badgeLocalWorkflow'),
        subtitle: homeShort(entry.file),
        path: folder,
        tile: <ItemTile subject={workflowSubject(entry)} size="compact" />,
      })
    }
    return list
  }, [localThemes, installedPlugins, keptSkills, workflows, locale, t])

  const handlePickDesktopZip = async () => {
    setZipError(null)
    const picked = await scope.api.dialogs.choosePublishZip()
    if (picked) onPick({ kind: 'folder', path: picked, draftId: null })
  }

  const handlePickWebZip = async () => {
    setZipError(null)
    const file = await pickWebZipFile()
    if (!file) return
    if (file.size > THEME_PACKAGE_MAX_BYTES) {
      setZipError(
        t('marketplace:redesign.publish.zipTooLarge', {
          mb: Math.round(THEME_PACKAGE_MAX_BYTES / (1024 * 1024)),
        }),
      )
      return
    }
    setReadingZip(true)
    try {
      const buf = new Uint8Array(await file.arrayBuffer())
      onPick({ kind: 'zip', fileName: file.name, dataBase64: bytesToBase64(buf) })
    } catch (error) {
      setZipError(errorMessage(error))
    } finally {
      setReadingZip(false)
    }
  }

  const submitGithub = (event: FormEvent) => {
    event.preventDefault()
    const trimmed = githubUrl.trim()
    if (!trimmed) return
    onPick({ kind: 'github', url: trimmed })
  }

  const formatChips = [
    { label: t('marketplace:kind.plugin'), file: 'plugin.json' },
    { label: t('marketplace:kind.theme'), file: 'theme.json' },
    { label: t('marketplace:kind.skill'), file: 'SKILL.md' },
    { label: t('marketplace:kind.workflow'), file: 'workflow.yaml' },
    { label: t('marketplace:kind.mcp'), file: 'server.json' },
  ]

  const localDesktop = !isWeb && scope.hostId === null

  return (
    <>
      <SettingsDialogHeader title={t('marketplace:redesign.publish.title')}>
        <PublishSteps step={1} />
      </SettingsDialogHeader>
      <SettingsDialogBody className="k-pub-body">
        <div className="mx-format-guide">
          <div className="mx-format-guide__head">
            <span>{t('marketplace:redesign.publish.formatGuideTitle')}</span>
            <button
              type="button"
              className="mx-text-link"
              onClick={() => window.open(DOCS_PUBLISH_URL, '_blank', 'noopener,noreferrer')}
            >
              <span>{t('marketplace:redesign.publish.formatGuideDocs')}</span>
              <Icon icon={ArrowUpRight01Icon} size={12} />
            </button>
          </div>
          <div className="mx-format-pills">
            {formatChips.map((chip) => (
              <span key={chip.file} className="mx-fmt-chip">
                {chip.label} <code>{chip.file}</code>
              </span>
            ))}
          </div>
        </div>

        {candidates.length > 0 && (
          <div className="mx-field">
            <span className="mx-field__label">{t('marketplace:redesign.publish.alreadyHere')}</span>
            <div className="mx-chooser-list">
              {candidates.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className="mx-chooser-item"
                  onClick={() => onPick({ kind: 'folder', path: item.path, draftId: null })}
                >
                  {item.tile}
                  <span className="mx-chooser-item__text">
                    <span className="mx-chooser-item__head">
                      <b>{item.title}</b>
                      <span className="mx-tag">{item.badge}</span>
                    </span>
                    <small>{item.subtitle}</small>
                  </span>
                  <span className="mx-chooser-item__go">
                    {t('marketplace:redesign.publish.goPublish')}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="mx-field">
          <span className="mx-field__label">{t('marketplace:redesign.publish.otherWays')}</span>
          <div className="mx-chooser-list">
            {!isWeb ? (
              <div className="mx-chooser-group">
                <button
                  type="button"
                  className="mx-chooser-item"
                  onClick={() =>
                    void pick().then(
                      (picked) => picked && onPick({ kind: 'folder', path: picked, draftId: null }),
                    )
                  }
                >
                  <span className="mx-chooser-item__icon">
                    <Icon icon={Folder01Icon} size={17} />
                  </span>
                  <span className="mx-chooser-item__text">
                    <b>{t('marketplace:redesign.publish.folderOrZip')}</b>
                    <small>{t('marketplace:redesign.publish.folderOrZipLine')}</small>
                  </span>
                  {localDesktop && (
                    <SetButton
                      size="sm"
                      variant="secondary"
                      onClick={(event) => {
                        event.stopPropagation()
                        void handlePickDesktopZip()
                      }}
                    >
                      {t('marketplace:redesign.publish.pickZip')}
                    </SetButton>
                  )}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="mx-chooser-item"
                disabled={readingZip}
                onClick={() => void handlePickWebZip()}
              >
                <span className="mx-chooser-item__icon">
                  <Icon icon={File02Icon} size={17} />
                </span>
                <span className="mx-chooser-item__text">
                  <b>{t('marketplace:redesign.publish.uploadZip')}</b>
                  <small>{t('marketplace:redesign.publish.uploadZipLine')}</small>
                </span>
              </button>
            )}

            <div className="mx-chooser-group">
              <button
                type="button"
                className="mx-chooser-item"
                aria-expanded={githubExpanded}
                onClick={() => setGithubExpanded((prev) => !prev)}
              >
                <span className="mx-chooser-item__icon">
                  <Icon icon={GithubIcon} size={17} />
                </span>
                <span className="mx-chooser-item__text">
                  <b>{t('marketplace:redesign.publish.fromGithub')}</b>
                  <small>{t('marketplace:redesign.publish.fromGithubLine')}</small>
                </span>
              </button>
              {githubExpanded && (
                <form className="mx-gh-inline" onSubmit={submitGithub}>
                  <Input
                    autoFocus
                    spellCheck={false}
                    className="font-mono"
                    placeholder={t('marketplace:redesign.publish.githubPlaceholder')}
                    value={githubUrl}
                    onChange={(event) => setGithubUrl(event.target.value)}
                  />
                  <SetButton size="md" variant="primary" type="submit" disabled={!githubUrl.trim()}>
                    {t('marketplace:redesign.publish.fetchAndCheck')}
                  </SetButton>
                </form>
              )}
            </div>

            <button
              type="button"
              className="mx-chooser-item"
              onClick={() => {
                onClose()
                askAgent(t('marketplace:published.askPrompt'), null)
              }}
            >
              <span className="mx-chooser-item__icon">
                <Icon icon={Message01Icon} size={17} />
              </span>
              <span className="mx-chooser-item__text">
                <b>{t('marketplace:published.ask')}</b>
                <small>{t('marketplace:published.askLine')}</small>
              </span>
            </button>
          </div>
          {zipError && (
            <p role="alert" className="k-mkt-error" style={{ marginTop: 8 }}>
              {zipError}
            </p>
          )}
        </div>
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          <span className="mx-smart-foot-hint">
            {t('marketplace:redesign.publish.noUploadUntilPublish')}
          </span>
        }
      >
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
      </SettingsDialogFooter>
    </>
  )
}

function ThemeCheckGrid({ theme }: { theme: PublishThemeCheckSummary }) {
  const { t } = useTranslation('marketplace')
  const modeText =
    theme.modes.length === 2
      ? t('themes.modesBoth')
      : theme.modes[0]
        ? t(`themes.modeOnly.${theme.modes[0]}`)
        : ''
  const assetsBits = [
    t('redesign.publish.themeCheck.fontsCount', { count: theme.fontCount }),
    t('redesign.publish.themeCheck.imagesCount', { count: theme.imageCount }),
    theme.contrastIssues === 0
      ? t('redesign.publish.themeCheck.contrastOk')
      : t('redesign.publish.themeCheck.contrastWarn', { count: theme.contrastIssues }),
  ]
  return (
    <div className="mx-check-grid">
      <div className="mx-check-cell">
        <b>{t('redesign.publish.themeCheck.manifestTitle')}</b>
        <small>
          {theme.hasCss
            ? t('redesign.publish.themeCheck.manifestWithCss')
            : t('redesign.publish.themeCheck.manifestSafe')}
        </small>
      </div>
      <div className="mx-check-cell">
        <b>{t('redesign.publish.themeCheck.assetsTitle')}</b>
        <small>{[modeText, ...assetsBits].filter(Boolean).join(' · ')}</small>
      </div>
      <div className="mx-check-cell">
        <b>{t('redesign.publish.themeCheck.optionsTitle')}</b>
        <small>
          {theme.optionsCount > 0
            ? t('redesign.publish.themeCheck.optionsCount', { count: theme.optionsCount })
            : t('redesign.publish.themeCheck.optionsNone')}
        </small>
      </div>
      <div className="mx-check-cell">
        <b>{t('redesign.publish.themeCheck.channelTitle')}</b>
        <small>{t('redesign.publish.themeCheck.channelDirect')}</small>
      </div>
    </div>
  )
}

/** From a folder: Kettu checks it, then the user confirms what a session's card would show. */
export function PublishFolderDialog({
  choice,
  onClose,
}: {
  choice: FolderChoice | null
  onClose: () => void
}) {
  return (
    <Dialog
      protected
      surface="publish"
      open={choice !== null}
      onOpenChange={(open) => !open && onClose()}
    >
      <SettingsDialogContent className="k-pub-dialog mx-pub-wizard">
        {choice && (
          <PublishFolderBody
            key={`${choice.path}|${choice.draftId ?? ''}`}
            choice={choice}
            onClose={onClose}
          />
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}

function PublishFolderBody({ choice, onClose }: { choice: FolderChoice; onClose: () => void }) {
  const [source, setSource] = useState<PublishSource>({
    kind: 'folder',
    path: choice.path,
    draftId: choice.draftId,
  })

  return (
    <PublishFolderForm
      key={sourceKey(source)}
      source={source}
      onSelectSource={setSource}
      onDone={onClose}
    />
  )
}

function PublishFolderForm({
  source,
  onSelectSource,
  onBack,
  onDone,
}: {
  source: PublishSource
  onSelectSource?: (next: PublishSource) => void
  onBack?: () => void
  onDone: () => void
}) {
  const { t } = useTranslation(['marketplace', 'session', 'common'])
  const scope = useHostScope()
  const store = useStore()
  const account = useAccountStore((s) => s.status)
  const publishedAccount = store((s) => s.account)
  const agentName = useAgentName()
  const fieldId = useId()
  // 当服务端未提供 suggested handle 时，自动从当前登录账号生成合规默认发布者标识。
  const derivedHandle = (() => {
    const raw =
      publishedAccount?.name?.trim() ||
      (account?.state === 'signed-in' ? account.account.name?.trim() : '') ||
      publishedAccount?.email?.split('@')[0] ||
      (account?.state === 'signed-in' ? account.account.email?.split('@')[0] : '') ||
      ''
    const clean = raw
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
    return HANDLE.test(clean) ? clean : ''
  })()
  const [plan, setPlan] = useState<PublishPlan | null>(null)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [checking, setChecking] = useState(true)
  const [visibility, setVisibility] = useState<PublishVisibility>('public')
  const [notes, setNotes] = useState('')
  const [handle, setHandle] = useState('')
  const [handleInvalid, setHandleInvalid] = useState(false)
  const [busy, setBusy] = useState(false)
  const [converting, setConverting] = useState(false)
  const [failure, setFailure] = useState<{ message: string; problems: MarketProblem[] } | null>(
    null,
  )
  const [publishedResult, setPublishedResult] = useState<PublishResult | null>(null)
  // Track staged temp dir so stepping back or closing cleans it up automatically.
  const stagedPathRef = useRef<string | null>(null)
  const publishedRef = useRef(false)
  // A harness plugin's conversion is a folder of its own, which the rest of the dialog follows.
  const [localTarget, setLocalTarget] = useState<string | null>(
    source.kind === 'folder' ? source.path : null,
  )
  const draftId = source.kind === 'folder' ? source.draftId : null
  const draft = store.getState().published?.drafts.find((d) => d.id === draftId) ?? null
  const displaySource =
    plan?.sourceLabel ??
    (localTarget
      ? homeShort(localTarget)
      : source.kind === 'github'
        ? source.url
        : source.kind === 'zip'
          ? source.fileName
          : homeShort(source.path))

  const discardStaged = useCallback(() => {
    const staged = stagedPathRef.current
    if (!staged || publishedRef.current) return
    stagedPathRef.current = null
    void scope.request('market.discardPublishStaging', { path: staged }).catch(() => {})
  }, [scope])

  useEffect(() => {
    return () => {
      discardStaged()
    }
  }, [discardStaged])

  // Each check answers only while it is the latest; Check again starts another.
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    const runCheck = (): Promise<PublishPlan> => {
      if (localTarget) {
        return scope.request('market.checkFolder', {
          path: localTarget,
          ...(draftId ? { draftId } : {}),
        })
      }
      if (source.kind === 'github') {
        return scope.request('market.checkGithubPublish', {
          url: source.url,
          ...(source.subpath !== undefined ? { subpath: source.subpath } : {}),
        })
      }
      if (source.kind === 'zip') {
        return scope.request('market.checkZipPublish', {
          fileName: source.fileName,
          dataBase64: source.dataBase64,
        })
      }
      return scope.request('market.checkFolder', { path: source.path })
    }

    runCheck()
      .then(
        (next) => {
          if (!live) {
            if (next.stagedPath) {
              void scope
                .request('market.discardPublishStaging', { path: next.stagedPath })
                .catch(() => {})
            }
            return
          }
          if (stagedPathRef.current && stagedPathRef.current !== next.stagedPath) {
            void scope
              .request('market.discardPublishStaging', { path: stagedPathRef.current })
              .catch(() => {})
          }
          stagedPathRef.current = next.stagedPath ?? null
          setPlan(next)
          if (next.ask) {
            setVisibility(next.ask.visibility === 'private' ? 'private' : 'public')
            setNotes(next.ask.notes ?? '')
            setHandle((h) => h || next.ask?.publisher?.suggested || derivedHandle)
          }
        },
        (error: unknown) => live && setCheckError(errorMessage(error)),
      )
      .finally(() => live && setChecking(false))
    return () => {
      live = false
    }
  }, [scope, source, localTarget, draftId, attempt, derivedHandle])

  const checkAgain = () => {
    setChecking(true)
    setCheckError(null)
    setFailure(null)
    setAttempt((n) => n + 1)
  }

  const convert = async () => {
    const convertTarget = plan?.stagedPath ?? localTarget
    if (!convertTarget) return
    setConverting(true)
    setFailure(null)
    try {
      const converted = await scope.request('market.convertFolder', { path: convertTarget })
      setPlan(null)
      setChecking(true)
      setLocalTarget(converted.path)
    } catch (error) {
      setFailure({ message: errorMessage(error), problems: [] })
    } finally {
      setConverting(false)
    }
  }

  const ask = plan?.ask ?? null
  const fresh = ask !== null && ask.listingId === null
  const newVersion = ask !== null && ask.listingId !== null
  const publishTargetPath = plan?.stagedPath ?? localTarget
  const ready =
    ask !== null && plan!.problems.length === 0 && !checking && Boolean(publishTargetPath)

  const handleAskAgentToFix = () => {
    const problemList = (plan?.problems ?? [])
      .map((item) => `- ${item.path ? `${item.path}: ` : ''}${item.text ?? item.message}`)
      .join('\n')
    const prompt = t('marketplace:redesign.publish.fixWithAgentPrompt', {
      source: displaySource,
      problems: problemList || checkError || '',
    })
    discardStaged()
    onDone()
    askAgent(prompt, localTarget && !plan?.stagedPath ? localTarget : null)
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!ready || busy || !publishTargetPath) return
    if (ask.publisher && !HANDLE.test(handle.trim())) {
      setHandleInvalid(true)
      setFailure({ message: t('session:marketPublish.handleInvalid'), problems: [] })
      return
    }
    setBusy(true)
    setFailure(null)
    try {
      const result = await scope.request('market.publishFolder', {
        path: publishTargetPath,
        ...(draftId ? { draftId } : {}),
        ...(fresh ? { visibility } : {}),
        ...(newVersion ? { notes } : {}),
        ...(ask.publisher ? { handle: handle.trim() } : {}),
      })
      publishedRef.current = true
      stagedPathRef.current = null
      if (result.held !== undefined) {
        toast(t('published.toast.held', { name: ask.item.name, version: result.held }))
      } else {
        toast(
          t('published.toast.published', { name: ask.item.name, version: ask.version }),
          undefined,
          {
            tone: 'success',
          },
        )
      }
      void store.getState().load()
      setPublishedResult(result)
    } catch (error) {
      setFailure({ message: errorMessage(error), problems: problemsOf(error) })
    } finally {
      setBusy(false)
    }
  }

  const title = newVersion
    ? t('session:marketPublish.title.version', { name: ask.item.name, version: ask.version })
    : t('session:marketPublish.title.new')

  if (publishedResult) {
    const held = publishedResult.held !== undefined
    const heldFindings = held
      ? (publishedResult.versions.find((v) => v.version === publishedResult.held)?.findings ?? [])
      : []
    const shareRef = `https://kettu.sh/marketplace/@${publishedResult.handle}/${publishedResult.slug}`
    return (
      <>
        <SettingsDialogHeader title={title}>
          <PublishSteps step={3} />
        </SettingsDialogHeader>
        <SettingsDialogBody className="k-pub-body">
          <div className="mx-ready">
            <span className="mx-big-ok" aria-hidden="true">
              <Icon icon={Tick02Icon} size={22} />
            </span>
            <h2>
              {held
                ? t('marketplace:redesign.publish.doneHeldTitle', {
                    name: publishedResult.name,
                  })
                : t('marketplace:redesign.publish.doneLiveTitle', {
                    name: publishedResult.name,
                  })}
            </h2>
            <p>
              {held
                ? t('marketplace:redesign.publish.doneHeldBody', {
                    version: publishedResult.held,
                  })
                : t('marketplace:redesign.publish.doneLiveBody', {
                    version: publishedResult.current ?? ask?.version ?? '',
                  })}
            </p>
            {held && heldFindings.length > 0 && <FindingsList findings={heldFindings} />}
          </div>
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <SetButton
            size="md"
            variant="ghost"
            icon={<Icon icon={Copy01Icon} size={14} />}
            onClick={() => {
              void navigator.clipboard?.writeText(shareRef).then(() => {
                toast(t('marketplace:redesign.publish.linkCopied'), undefined, { tone: 'success' })
              })
            }}
          >
            {t('marketplace:redesign.publish.copyLink')}
          </SetButton>
          <SetButton
            size="md"
            variant="secondary"
            onClick={() => {
              onDone()
              openMarketplace({ item: publishedItem(publishedResult.id), tab: 'published' })
            }}
          >
            {t('marketplace:redesign.publish.viewListing')}
          </SetButton>
          <SetButton size="md" variant="primary" onClick={onDone}>
            {t('marketplace:redesign.common.done')}
          </SetButton>
        </SettingsDialogFooter>
      </>
    )
  }

  const hasCandidates = ask === null && Boolean(plan?.candidates && plan.candidates.length > 0)
  const hasProblems = Boolean(checkError || (plan && plan.problems.length > 0))

  return (
    <form onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={title}>
        <PublishSteps step={2} />
      </SettingsDialogHeader>
      <SettingsDialogBody className="k-pub-body">
        {checking && !plan ? (
          <p className="k-pub-checking" role="status">
            <TurnDots phase="working" />
            {t('published.dialogs.folder.checking', { folder: displaySource })}
          </p>
        ) : checkError ? (
          <p role="alert" className="k-mkt-error" data-selectable="">
            {checkError}
          </p>
        ) : hasCandidates ? (
          <div className="mx-field">
            <span className="mx-field__label">
              {t('marketplace:redesign.publish.pickSubpackage', {
                count: plan!.candidates!.length,
                source: displaySource,
              })}
            </span>
            <div className="mx-chooser-list">
              {plan!.candidates!.map((cand) => (
                <button
                  key={`${cand.kind}:${cand.subpath}`}
                  type="button"
                  className="mx-chooser-item"
                  onClick={() => {
                    if (source.kind === 'github' && onSelectSource) {
                      onSelectSource({ kind: 'github', url: source.url, subpath: cand.subpath })
                    } else if (cand.path) {
                      setPlan(null)
                      setChecking(true)
                      setLocalTarget(cand.path)
                    }
                  }}
                >
                  <span className="mx-chooser-item__text">
                    <span className="mx-chooser-item__head">
                      <b>{cand.name}</b>
                      <span className="mx-tag">
                        {t(
                          `marketplace:kind.${cand.kind === 'agent-plugin' ? 'plugin' : cand.kind === 'mcp-server' ? 'mcp' : cand.kind}`,
                        )}
                      </span>
                      {cand.version && <span className="mx-tag mx-mono">v{cand.version}</span>}
                    </span>
                    <small>{[cand.subpath, cand.description].filter(Boolean).join(' · ')}</small>
                  </span>
                  <span className="mx-chooser-item__go">
                    {t('marketplace:redesign.publish.goPublish')}
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : ask === null && plan?.convertible ? (
          <div className="k-pub-nothing">
            <b>
              {t('published.dialogs.folder.convertTitle', {
                harness: t(`session:marketPublish.harness.${plan.convertible}`),
              })}
            </b>
            <span>{t('published.dialogs.folder.convertText')}</span>
            <span className="k-mkt-mono">{displaySource}</span>
            <SetButton
              size="md"
              variant="secondary"
              loading={converting}
              onClick={() => void convert()}
            >
              {t('published.dialogs.folder.convert')}
            </SetButton>
          </div>
        ) : ask === null ? (
          <div className="k-pub-nothing">
            <b>{t('published.dialogs.folder.nothing')}</b>
            <span>{t('published.dialogs.folder.nothingText')}</span>
            <span className="k-mkt-mono">{displaySource}</span>
            <Problems problems={plan?.problems ?? []} />
          </div>
        ) : (
          <>
            <PublishForm
              ask={ask}
              fieldId={fieldId}
              agentName={
                draft?.agentId && isAgentId(draft.agentId) ? agentName(draft.agentId) : null
              }
              visibility={visibility}
              onVisibility={setVisibility}
              notes={notes}
              onNotes={setNotes}
              handle={handle}
              onHandle={(next) => {
                setHandle(next)
                setHandleInvalid(false)
              }}
              handleInvalid={handleInvalid}
            />
            {ask.theme && <ThemeCheckGrid theme={ask.theme} />}
          </>
        )}
        {ask && plan!.problems.length > 0 && (
          <div className="k-pub-alert" role="alert">
            <Icon icon={Alert02Icon} size={15} />
            <span>
              <b>{t('published.dialogs.folder.problems')}</b>
              <Problems problems={plan!.problems} />
            </span>
          </div>
        )}
        {hasProblems && !hasCandidates && !plan?.convertible && (
          <div className="mx-quiet-banner">
            <span>{t('marketplace:redesign.publish.fixWithAgentHint')}</span>
            <SetButton size="sm" variant="secondary" onClick={handleAskAgentToFix}>
              {t('marketplace:redesign.publish.fixWithAgent')}
            </SetButton>
          </div>
        )}
        {failure && (
          <div className="k-pub-alert" role="alert">
            <Icon icon={Alert02Icon} size={15} />
            <span>
              <b>{t('published.dialogs.folder.failed', { error: failure.message })}</b>
              <Problems problems={failure.problems} />
            </span>
          </div>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          plan && (plan.problems.length > 0 || checkError) ? (
            <SetButton
              size="md"
              variant="ghost"
              loading={checking}
              icon={<Icon icon={RefreshIcon} size={14} />}
              onClick={checkAgain}
            >
              {t('published.dialogs.folder.checkAgain')}
            </SetButton>
          ) : ready && visibility === 'public' ? (
            <span className="mx-sub">{t('marketplace:redesign.publish.reviewHint')}</span>
          ) : null
        }
      >
        {onBack ? (
          <SetButton
            size="md"
            variant="ghost"
            onClick={() => {
              discardStaged()
              onBack()
            }}
          >
            {t('marketplace:redesign.publish.back')}
          </SetButton>
        ) : (
          <DialogClose render={<SetButton size="md" variant="ghost" />}>
            {t('common:actions.cancel')}
          </DialogClose>
        )}
        {!hasCandidates && (
          <SetButton size="md" variant="primary" type="submit" loading={busy} disabled={!ready}>
            {newVersion && ask?.version
              ? t('session:marketPublish.publishVersion', { version: ask.version })
              : ask?.version
                ? t('session:marketPublish.publishVersion', { version: ask.version })
                : t('session:marketPublish.publish')}
          </SetButton>
        )}
      </SettingsDialogFooter>
    </form>
  )
}

/** A dialog of a listing, or of the publisher, that a page or a row opened. */
export type ListingDialog =
  | { kind: 'profile'; handle: string }
  | { kind: 'details'; listing: MineListing }
  | { kind: 'unlist'; listing: MineListing }
  | { kind: 'delete'; listing: MineListing; onDeleted?: () => void }
  | { kind: 'withdraw'; listing: MineListing; version: string }
  | { kind: 'files'; listing: MineListing; version: string }

export function ListingDialogs({
  dialog,
  onClose,
}: {
  dialog: ListingDialog | null
  onClose: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const store = useStore()
  const close = (open: boolean) => {
    if (!open) onClose()
  }
  const reload = () => void store.getState().load()
  const listing = dialog && 'listing' in dialog ? dialog.listing : null
  return (
    <>
      <Dialog protected surface="publish" open={dialog?.kind === 'profile'} onOpenChange={close}>
        <SettingsDialogContent>
          {dialog?.kind === 'profile' && <ProfileForm handle={dialog.handle} onDone={onClose} />}
        </SettingsDialogContent>
      </Dialog>
      <Dialog protected surface="publish" open={dialog?.kind === 'details'} onOpenChange={close}>
        <SettingsDialogContent>
          {dialog?.kind === 'details' && <DetailsForm listing={dialog.listing} onDone={onClose} />}
        </SettingsDialogContent>
      </Dialog>
      <Dialog protected surface="publish" open={dialog?.kind === 'files'} onOpenChange={close}>
        <SettingsDialogContent>
          {dialog?.kind === 'files' && (
            <FilesView listing={dialog.listing} version={dialog.version} />
          )}
        </SettingsDialogContent>
      </Dialog>
      <ConfirmDialog
        open={dialog?.kind === 'unlist'}
        onOpenChange={close}
        title={t('published.dialogs.unlist.title', { name: listing?.name ?? '' })}
        body={t('published.dialogs.unlist.body', { count: listing?.installs.total ?? 0 })}
        confirm={t('published.dialogs.unlist.confirm')}
        action={async () => {
          if (!listing) return
          await scope.request('market.updateListing', {
            id: listing.id,
            change: { visibility: 'unlisted' },
          })
          toast(t('published.toast.unlisted', { name: listing.name }), undefined, {
            tone: 'success',
          })
          reload()
        }}
      />
      <ConfirmDialog
        open={dialog?.kind === 'delete'}
        onOpenChange={close}
        title={t('published.dialogs.delete.title', { name: listing?.name ?? '' })}
        body={t('published.dialogs.delete.body')}
        confirm={t('published.dialogs.delete.confirm')}
        action={async () => {
          if (dialog?.kind !== 'delete') return
          await scope.request('market.deleteListing', { id: dialog.listing.id })
          toast(t('published.toast.deleted', { name: dialog.listing.name }), undefined, {
            tone: 'success',
          })
          dialog.onDeleted?.()
          reload()
        }}
      />
      <ConfirmDialog
        open={dialog?.kind === 'withdraw'}
        onOpenChange={close}
        title={t('published.dialogs.withdraw.title', {
          version: dialog?.kind === 'withdraw' ? dialog.version : '',
        })}
        body={t('published.dialogs.withdraw.body', { current: listing?.current ?? '' })}
        confirm={t('published.dialogs.withdraw.confirm')}
        action={async () => {
          if (dialog?.kind !== 'withdraw') return
          await scope.request('market.withdrawVersion', {
            id: dialog.listing.id,
            version: dialog.version,
          })
          toast(
            t('published.toast.withdrawn', { name: dialog.listing.name, version: dialog.version }),
            undefined,
            { tone: 'success' },
          )
          reload()
        }}
      />
    </>
  )
}

/** The publisher name, which every listing of the account shows. */
function ProfileForm({ handle: was, onDone }: { handle: string; onDone: () => void }) {
  const { t } = useTranslation(['marketplace', 'session', 'common'])
  const scope = useHostScope()
  const store = useStore()
  const id = useId()
  const [handle, setHandle] = useState(was)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const valid = HANDLE.test(handle.trim())
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!valid) return setError(t('session:marketPublish.handleInvalid'))
    if (handle.trim() === was) return onDone()
    setBusy(true)
    setError(null)
    try {
      const publisher = await scope.request('market.setPublisher', { handle: handle.trim() })
      toast(t('published.toast.profile', { handle: publisher.handle }), undefined, {
        tone: 'success',
      })
      void store.getState().load()
      onDone()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={t('published.dialogs.profile.title')}>
        {t('published.dialogs.profile.description')}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        <SettingsField
          label={t('published.dialogs.profile.name')}
          htmlFor={`${id}-handle`}
          hint={error ?? t('session:marketPublish.handleInvalid')}
        >
          <span className="k-pub-handle-field">
            <span aria-hidden>@</span>
            <input
              id={`${id}-handle`}
              className={DIALOG_MONO_FIELD}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              maxLength={32}
              aria-invalid={error ? true : undefined}
              value={handle}
              onChange={(event) => {
                setHandle(event.target.value.toLowerCase())
                setError(null)
              }}
            />
          </span>
        </SettingsField>
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <SetButton size="md" variant="primary" type="submit" loading={busy} disabled={!valid}>
          {t('published.dialogs.profile.save')}
        </SetButton>
      </SettingsDialogFooter>
    </form>
  )
}

const oneLine = (text: string, max: number) =>
  text.trim() !== '' && text.length <= max && !/[\r\n]/.test(text)

/** A listing's name, one line, about and who can see it; its files change only with a version. */
function DetailsForm({ listing, onDone }: { listing: MineListing; onDone: () => void }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const store = useStore()
  const id = useId()
  const [name, setName] = useState(listing.name)
  const [line, setLine] = useState(listing.description)
  const [about, setAbout] = useState(listing.about ?? '')
  const [visibility, setVisibility] = useState<ListingVisibility>(listing.visibility)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const nameOk = oneLine(name, LISTING_NAME_CHARS)
  const lineOk = oneLine(line, LISTING_DESCRIPTION_CHARS)
  const change: ListingChange = {
    ...(name.trim() !== listing.name ? { name: name.trim() } : {}),
    ...(line.trim() !== listing.description ? { description: line.trim() } : {}),
    ...(about !== (listing.about ?? '') ? { about } : {}),
    ...(visibility !== listing.visibility ? { visibility } : {}),
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!nameOk || !lineOk) return
    if (Object.keys(change).length === 0) return onDone()
    setBusy(true)
    setError(null)
    try {
      const saved = await scope.request('market.updateListing', { id: listing.id, change })
      const submittedForReview =
        listing.visibility === 'private' &&
        saved.visibility === 'public' &&
        saved.versions.some((version) => version.status === 'held')
      toast(
        submittedForReview
          ? t('published.toast.submittedForReview', { name: saved.name })
          : t('published.toast.saved', { name: saved.name }),
        undefined,
        { tone: submittedForReview ? undefined : 'success' },
      )
      void store.getState().load()
      onDone()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  const options: { value: ListingVisibility; label: string }[] = [
    { value: 'public', label: t('published.visibility.public') },
    { value: 'private', label: t('published.visibility.private') },
    ...(listing.visibility === 'unlisted'
      ? [{ value: 'unlisted' as const, label: t('published.visibility.unlisted') }]
      : []),
  ]
  return (
    <form onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={t('published.dialogs.details.title', { name: listing.name })}>
        {t('published.dialogs.details.description')}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        <SettingsField
          label={t('published.dialogs.details.name')}
          htmlFor={`${id}-name`}
          hint={
            nameOk
              ? undefined
              : t('published.dialogs.details.lineInvalid', { count: LISTING_NAME_CHARS })
          }
        >
          <input
            id={`${id}-name`}
            className={DIALOG_FIELD}
            autoComplete="off"
            maxLength={LISTING_NAME_CHARS}
            aria-invalid={nameOk ? undefined : true}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </SettingsField>
        <SettingsField
          label={t('published.dialogs.details.line')}
          htmlFor={`${id}-line`}
          hint={
            lineOk
              ? undefined
              : t('published.dialogs.details.lineInvalid', { count: LISTING_DESCRIPTION_CHARS })
          }
        >
          <input
            id={`${id}-line`}
            className={DIALOG_FIELD}
            autoComplete="off"
            maxLength={LISTING_DESCRIPTION_CHARS}
            aria-invalid={lineOk ? undefined : true}
            value={line}
            onChange={(event) => setLine(event.target.value)}
          />
        </SettingsField>
        <SettingsField
          label={t('published.dialogs.details.about')}
          htmlFor={`${id}-about`}
          hint={t('published.dialogs.details.aboutHint')}
        >
          <textarea
            id={`${id}-about`}
            className={DIALOG_FIELD}
            rows={4}
            maxLength={LISTING_ABOUT_CHARS}
            value={about}
            onChange={(event) => setAbout(event.target.value)}
          />
        </SettingsField>
        <div className="kettu-sd__field">
          <span className="k-mkt-values__label">{t('published.dialogs.details.visibleTo')}</span>
          <Segmented
            label={t('published.dialogs.details.visibleTo')}
            value={visibility}
            options={options}
            onChange={setVisibility}
          />
          <span className="kettu-sd__hint">
            {listing.visibility === 'private' && visibility === 'public'
              ? t('published.dialogs.details.hint.privateToPublic')
              : t(`published.dialogs.details.hint.${visibility}`)}
          </span>
        </div>
        {error && (
          <p role="alert" className="k-mkt-error" data-selectable="">
            {error}
          </p>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <SetButton
          size="md"
          variant="primary"
          type="submit"
          loading={busy}
          disabled={!nameOk || !lineOk}
        >
          {t('published.dialogs.details.save')}
        </SetButton>
      </SettingsDialogFooter>
    </form>
  )
}

/** The files a version uploaded, or the server it points to. */
function FilesView({ listing, version }: { listing: MineListing; version: string }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const [files, setFiles] = useState<MarketVersionFiles | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    scope.request('market.versionFiles', { id: listing.id, version }).then(
      (next) => live && setFiles(next),
      (e: unknown) => live && setError(errorMessage(e)),
    )
    return () => {
      live = false
    }
  }, [scope, listing.id, version])
  return (
    <>
      <SettingsDialogHeader
        title={t('published.dialogs.files.title', { name: listing.name, version })}
      >
        {t('published.dialogs.files.description')}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        {error ? (
          <p role="alert" className="k-mkt-error" data-selectable="">
            {error}
          </p>
        ) : !files ? (
          <Skeleton className="k-pub-skeleton__files" />
        ) : (
          <>
            {files.files.length === 0 ? (
              <p className="k-mkt-section-note">{t('published.dialogs.files.none')}</p>
            ) : (
              <ul className="k-pub-files" data-selectable="">
                {files.files.map((file) => (
                  <li key={file.path}>
                    <span className="k-mkt-mono">{file.path}</span>
                    <span className="k-pub-faint">{bytes(file.size)}</span>
                  </li>
                ))}
              </ul>
            )}
            {files.server && (
              <pre className="k-pub-server" data-selectable="">
                {JSON.stringify(files.server, null, 2)}
              </pre>
            )}
          </>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="secondary" />}>
          {t('common:actions.close')}
        </DialogClose>
      </SettingsDialogFooter>
    </>
  )
}
