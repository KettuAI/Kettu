// In-app Google OAuth sign-in and credential import dialog for Google Antigravity (`agy`).
// Follows the finalized B-series dual-card layout with progressive bottom drawers for
// read-only keyring snapshot import, token file import, and manual terminal fallback.

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  Alert02Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  ComputerTerminal01Icon,
  Copy01Icon,
  FolderOpenIcon,
  Key01Icon,
  RefreshIcon,
  SquareLock02Icon,
  Tick02Icon,
  Upload01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus, AgyKeychainProbe } from '@shared/agent-host'
import { parseImportedAgyTokenFile, type ParsedAgyTokenFile } from '@shared/antigravity-token-parse'
import type { Platform } from '@shared/platform'
import { agentColor } from '@shared/settings'
import { AgentTile } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose, DialogDescription, DialogTitle } from '@renderer/components/ui/dialog'
import { signInTerminal } from '@renderer/features/agents/sign-in-terminal'
import { errorMessage } from '@renderer/lib/host'
import { useHostPlatform } from '@renderer/lib/host-platform'
import { openSignInPage } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { openHarnessSettings } from '@renderer/stores/view'
import { CommandLine, LoadingDots, Segmented, SetButton, Skel } from './controls'
import { AntigravityTokenErrorSlot, AntigravityTokenPicker } from './antigravity-token-picker'
import { SettingsDialogContent } from './settings-dialog'

type AuxDrawer = 'keychain' | 'file' | 'terminal' | null
type FallbackShell = 'posix' | 'powershell' | 'cmd'

function defaultFallbackShell(targetPlatform: Platform): FallbackShell {
  return targetPlatform === 'win32' ? 'powershell' : 'posix'
}

/** Splits an OAuth URL into a highlighted origin host and truncated path for safe display. */
function splitDisplayUrl(raw: string): { host: string; rest: string } {
  try {
    const parsed = new URL(raw)
    return {
      host: parsed.host,
      rest: `${parsed.pathname}${parsed.search}`,
    }
  } catch {
    return { host: '', rest: raw }
  }
}

/** Light heuristic check to show positive visual validation when the user pastes a code or URL. */
function looksLikeAuthInput(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length < 8) return false
  if (/^https?:\/\/localhost(?::\d+)?\//i.test(trimmed)) return trimmed.includes('code=')
  return !/\s/.test(trimmed)
}

export function AntigravityLoginDialog({
  status,
  open,
  onOpenChange,
}: {
  status: AgentStatus
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <AntigravityLoginDialogBody
          key={status.id}
          status={status}
          onClose={() => onOpenChange(false)}
        />
      )}
    </Dialog>
  )
}

function AntigravityLoginDialogBody({
  status,
  onClose,
}: {
  status: AgentStatus
  onClose: () => void
}) {
  const { api, hostId, request, useAgentsStore, useSettingsStore } = useHostScope()
  const targetPlatform = useHostPlatform()
  const { t } = useTranslation(['settings', 'common'])
  const dot = useSettingsStore((s) =>
    status.color ? agentColor(s.settings.addedAgents, status.id) : null,
  )
  const agentsById = useAgentsStore((s) => s.byId)
  const currentEmail = status.account?.kind === 'account' ? status.account.email : null
  const isIsolated = status.isolation?.mode === 'file'
  const unsupported = !status.isDefault && !!status.isolation && !status.isolation.supported
  const [starting, setStarting] = useState(!unsupported)
  const [submitting, setSubmitting] = useState(false)
  const [openedBrowser, setOpenedBrowser] = useState(false)
  const [url, setUrl] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [drawer, setDrawer] = useState<AuxDrawer>(null)
  const [shell, setShell] = useState<FallbackShell>(() => defaultFallbackShell(targetPlatform))
  const [keychain, setKeychain] = useState<AgyKeychainProbe | null>(null)
  const [probingKeychain, setProbingKeychain] = useState(false)
  const [importing, setImporting] = useState(false)
  const [pickedFile, setPickedFile] = useState<{
    name: string
    parsed: ParsedAgyTokenFile
    seq: number
  } | null>(null)
  const [selectedTokenIndex, setSelectedTokenIndex] = useState<number | null>(null)
  const codeInputRef = useRef<HTMLInputElement>(null)
  const seqRef = useRef({ start: 0, keychain: 0, file: 0 })

  const cancelActive = useCallback((): void => {
    void request('agents.cancelAgyLogin', { agentId: status.id }).catch(() => {})
  }, [request, status.id])

  const runStart = useCallback((): void => {
    const seq = ++seqRef.current.start
    void request('agents.startAgyLogin', { agentId: status.id })
      .then((result) => {
        if (seqRef.current.start !== seq) return
        setUrl(result.url)
        setStarting(false)
      })
      .catch((e: unknown) => {
        if (seqRef.current.start !== seq) return
        setError(errorMessage(e))
        setStarting(false)
      })
  }, [request, status.id])

  const restartLogin = (): void => {
    setStarting(true)
    setOpenedBrowser(false)
    setError(null)
    setUrl(null)
    setCode('')
    runStart()
  }

  const probeKeychain = (): void => {
    if (!isIsolated) return
    const seq = ++seqRef.current.keychain
    setProbingKeychain(true)
    setError(null)
    void request('agents.probeAgyKeychain', undefined)
      .then((result) => {
        if (seqRef.current.keychain === seq) setKeychain(result)
      })
      .catch(() => {
        if (seqRef.current.keychain === seq) setKeychain({ available: false, email: null })
      })
      .finally(() => {
        if (seqRef.current.keychain === seq) setProbingKeychain(false)
      })
  }

  useEffect(() => {
    if (unsupported) return
    const seq = seqRef.current
    // Defer by a tick so React StrictMode's instant mount/cleanup cycle does not spawn and kill
    // an extra `agy acp --login` child process before the real mount runs.
    let started = false
    const timer = setTimeout(() => {
      started = true
      runStart()
    }, 0)
    return () => {
      clearTimeout(timer)
      seq.start++
      seq.keychain++
      if (started) cancelActive()
    }
  }, [unsupported, runStart, cancelActive])

  const toggleDrawer = (target: Exclude<AuxDrawer, null>): void => {
    const next = drawer === target ? null : target
    setDrawer(next)
    setError(null)
    if (next !== 'file') {
      setPickedFile(null)
      setSelectedTokenIndex(null)
    }
    if (next === 'keychain' && !keychain && !probingKeychain) {
      probeKeychain()
    }
  }

  const handleOpenBrowser = (): void => {
    if (!url) return
    openSignInPage(url)
    setOpenedBrowser(true)
    window.setTimeout(() => codeInputRef.current?.focus(), 60)
  }

  const submitCode = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!url || !code.trim() || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      await request('agents.finishAgyLogin', { agentId: status.id, code: code.trim() })
      onClose()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSubmitting(false)
    }
  }

  const importKeychain = async (): Promise<void> => {
    if (importing) return
    setImporting(true)
    setError(null)
    try {
      cancelActive()
      await request('agents.importAgyToken', {
        agentId: status.id,
        source: { kind: 'keychain' },
      })
      onClose()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setImporting(false)
    }
  }

  const importNormalizedToken = async (normalizedJson: string): Promise<void> => {
    setImporting(true)
    setError(null)
    try {
      cancelActive()
      await request('agents.importAgyToken', {
        agentId: status.id,
        source: { kind: 'file', content: normalizedJson },
      })
      onClose()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setImporting(false)
    }
  }

  const importFile = async (): Promise<void> => {
    if (importing) return
    setError(null)
    try {
      const picked = await api.dialogs.chooseTokenFile()
      if (!picked) return
      const parsed = parseImportedAgyTokenFile(picked.content)
      if (parsed.ok && parsed.accounts.length === 1 && parsed.accounts[0]?.normalizedJson) {
        setPickedFile(null)
        setSelectedTokenIndex(null)
        await importNormalizedToken(parsed.accounts[0].normalizedJson)
        return
      }
      setPickedFile({ name: picked.name, parsed, seq: ++seqRef.current.file })
      setSelectedTokenIndex(null)
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const selectedTokenCandidate =
    pickedFile?.parsed.ok && selectedTokenIndex !== null
      ? (pickedFile.parsed.accounts[selectedTokenIndex] ?? null)
      : null

  const importSelectedAccount = async (): Promise<void> => {
    if (importing || !selectedTokenCandidate?.usable || !selectedTokenCandidate.normalizedJson)
      return
    await importNormalizedToken(selectedTokenCandidate.normalizedJson)
  }

  const copyLink = (): void => {
    if (!url) return
    void navigator.clipboard.writeText(url).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }

  const commands = status.isolation?.loginCommands
  const activeFallbackCommand = commands ? commands[shell] : null
  const displayUrl = url ? splitDisplayUrl(url) : null
  const codeReady = looksLikeAuthInput(code)
  const canSubmit = !!url && code.trim().length > 0 && !submitting
  const footPath = status.configDir?.runs

  return (
    <SettingsDialogContent className="top-18 flex max-h-[calc(100%-108px)] flex-col overflow-hidden sm:max-w-138">
      <form className="contents" onSubmit={(event) => void submitCode(event)}>
        <div className="k-agy-head">
          <div className="k-agy-head__row">
            <div className="k-agy-head__lead">
              <AgentTile agent={status.id} size={36} dot={dot} />
              <div className="k-agy-head__text">
                <div className="k-agy-head__title-line">
                  <DialogTitle className="kettu-sd__title">
                    {t('agents.antigravity.loginDialog.title', { name: status.name })}
                  </DialogTitle>
                  {isIsolated && (
                    <span className="k-agy-tag" data-tone="ok">
                      <Icon icon={SquareLock02Icon} size={11} />
                      {t('agents.antigravity.isolationBadgeShort')}
                    </span>
                  )}
                </div>
                <DialogDescription className="k-agy-head__desc">
                  {t(
                    isIsolated
                      ? 'agents.antigravity.loginDialog.descriptionIsolated'
                      : 'agents.antigravity.loginDialog.descriptionDefault',
                  )}
                </DialogDescription>
              </div>
            </div>
            <DialogClose
              render={
                <button
                  type="button"
                  className="ui-as-icon-btn"
                  aria-label={t('common:actions.close')}
                />
              }
            >
              <Icon icon={Cancel01Icon} size={16} />
            </DialogClose>
          </div>
        </div>

        <div className="k-agy-body min-h-0 flex-1 overflow-y-auto">
          {unsupported && status.isolation ? (
            <div className="k-agy-slot flex-col items-stretch gap-3" data-tone="warn">
              <div className="k-agy-slot__lead items-start">
                <span className="mt-0.5 text-warning">
                  <Icon icon={Alert02Icon} size={15} />
                </span>
                <div className="k-agy-slot__text">
                  <span className="k-agy-slot__title">
                    {t('agents.antigravity.versionTooOldTitle', {
                      version: status.version ?? '',
                    })}
                  </span>
                  <span className="k-agy-slot__sub">
                    {t('agents.antigravity.versionTooOld', {
                      version: status.version ?? '',
                      minVersion: status.isolation.minVersion,
                    })}
                  </span>
                </div>
              </div>
              <div className="flex items-center justify-end">
                <SetButton
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    onClose()
                    openHarnessSettings(status.harnessId)
                  }}
                >
                  {t('agents.antigravity.updateHarnessButton')}
                </SetButton>
              </div>
            </div>
          ) : (
            <>
              {starting && (
                <div className="k-agy-skel-box">
                  <div className="k-agy-slot">
                    <div className="k-agy-slot__lead">
                      <LoadingDots decorative className="size-3.5" />
                      <div className="k-agy-slot__text">
                        <span className="k-agy-slot__title">
                          {t('agents.antigravity.loginDialog.starting')}
                        </span>
                        <span className="k-agy-slot__sub">
                          {t('agents.antigravity.loginDialog.startingHint')}
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className="k-agy-guide">
                    <Skel width="34%" className="bg-hover" />
                    <Skel width="100%" className="h-9 rounded-lg bg-hover" />
                  </div>
                  <div className="k-agy-guide">
                    <Skel width="38%" className="bg-hover" />
                    <Skel width="100%" className="h-9 rounded-lg bg-hover" />
                  </div>
                </div>
              )}

              {url && displayUrl && (
                <>
                  <div className="k-agy-guide" data-done={openedBrowser || undefined}>
                    <div className="k-agy-guide__head">
                      <div>
                        <div className="k-agy-guide__kicker">
                          {t(
                            openedBrowser
                              ? 'agents.antigravity.loginDialog.step1KickerDone'
                              : 'agents.antigravity.loginDialog.step1Kicker',
                          )}
                        </div>
                        <div className="k-agy-guide__title">
                          {t('agents.antigravity.loginDialog.step1Title')}
                        </div>
                      </div>
                      <SetButton
                        variant={openedBrowser || canSubmit ? 'secondary' : 'primary'}
                        icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
                        onClick={handleOpenBrowser}
                      >
                        {t('agents.antigravity.loginDialog.openBrowser')}
                      </SetButton>
                    </div>
                    <div className="k-agy-url">
                      <span className="k-agy-url__lock" aria-hidden="true">
                        <Icon icon={SquareLock02Icon} size={13} />
                      </span>
                      <span className="k-agy-url__text" title={url}>
                        {displayUrl.host && (
                          <span className="k-agy-url__host">{displayUrl.host}</span>
                        )}
                        {displayUrl.rest}
                      </span>
                      <SetButton
                        size="sm"
                        variant="ghost"
                        icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={13} />}
                        onClick={copyLink}
                      >
                        {t(
                          copied
                            ? 'agents.antigravity.loginDialog.copied'
                            : 'agents.antigravity.loginDialog.copyLink',
                        )}
                      </SetButton>
                      <SetButton
                        size="sm"
                        variant="ghost"
                        disabled={starting || submitting}
                        aria-label={t('agents.antigravity.loginDialog.restartLink')}
                        title={t('agents.antigravity.loginDialog.restartLink')}
                        icon={<Icon icon={RefreshIcon} size={13} />}
                        onClick={restartLogin}
                      />
                    </div>
                  </div>

                  <div className="k-agy-guide">
                    <div className="k-agy-guide__head">
                      <div>
                        <div className="k-agy-guide__kicker">
                          {t('agents.antigravity.loginDialog.step2Kicker')}
                        </div>
                        <label htmlFor="agy-oauth-code" className="k-agy-guide__title block">
                          {t('agents.antigravity.loginDialog.step2Title')}
                        </label>
                      </div>
                      <span className="k-agy-tag" data-tone={codeReady ? 'ok' : undefined}>
                        {t(
                          codeReady
                            ? 'agents.antigravity.loginDialog.codeRecognized'
                            : 'agents.antigravity.loginDialog.stdinBadge',
                        )}
                      </span>
                    </div>
                    <div className="k-agy-input-wrap">
                      <span className="k-agy-input-wrap__icon" aria-hidden="true">
                        <Icon icon={Key01Icon} size={14} />
                      </span>
                      <input
                        ref={codeInputRef}
                        id="agy-oauth-code"
                        value={code}
                        autoComplete="off"
                        spellCheck={false}
                        data-state={codeReady ? 'ok' : undefined}
                        placeholder={t('agents.antigravity.loginDialog.step2Placeholder')}
                        className="ui-sg-input"
                        onChange={(event) => {
                          setCode(event.target.value)
                          setError(null)
                        }}
                        onKeyDown={(event) => {
                          if (
                            event.key === 'Enter' &&
                            (event.nativeEvent.isComposing || event.keyCode === 229)
                          ) {
                            event.preventDefault()
                          }
                        }}
                      />
                      {codeReady && (
                        <span className="k-agy-input-wrap__end" aria-hidden="true">
                          <Icon icon={Tick02Icon} size={14} />
                        </span>
                      )}
                    </div>
                    <span className="kettu-sd__hint">
                      {t('agents.antigravity.loginDialog.step2Hint')}
                    </span>
                  </div>
                </>
              )}

              {!starting && !url && (
                <div className="k-agy-slot" data-tone="danger">
                  <div className="k-agy-slot__lead">
                    <span className="text-danger">
                      <Icon icon={Alert02Icon} size={15} />
                    </span>
                    <div className="k-agy-slot__text">
                      <span className="k-agy-slot__title">
                        {t('agents.antigravity.loginDialog.startFailedTitle')}
                      </span>
                      {error && <span className="k-agy-slot__sub">{error}</span>}
                    </div>
                  </div>
                  <SetButton
                    size="sm"
                    icon={<Icon icon={RefreshIcon} size={13} />}
                    onClick={restartLogin}
                  >
                    {t('agents.antigravity.loginDialog.restartLink')}
                  </SetButton>
                </div>
              )}

              {(isIsolated || commands) && (
                <div className="k-agy-aux-bar">
                  <div className="k-agy-aux-group">
                    {isIsolated && (
                      <>
                        <SetButton
                          size="sm"
                          variant="ghost"
                          className="k-agy-aux-btn"
                          data-open={drawer === 'keychain' || undefined}
                          icon={<Icon icon={Key01Icon} size={14} />}
                          onClick={() => toggleDrawer('keychain')}
                        >
                          {t('agents.antigravity.loginDialog.auxKeychain')}
                        </SetButton>
                        <SetButton
                          size="sm"
                          variant="ghost"
                          className="k-agy-aux-btn"
                          data-open={drawer === 'file' || undefined}
                          icon={<Icon icon={Upload01Icon} size={14} />}
                          onClick={() => toggleDrawer('file')}
                        >
                          {t('agents.antigravity.loginDialog.auxFile')}
                        </SetButton>
                      </>
                    )}
                  </div>
                  {commands && (
                    <SetButton
                      size="sm"
                      variant="ghost"
                      className="k-agy-aux-btn"
                      data-open={drawer === 'terminal' || undefined}
                      icon={<Icon icon={ComputerTerminal01Icon} size={14} />}
                      onClick={() => toggleDrawer('terminal')}
                    >
                      {t('agents.antigravity.loginDialog.fallbackToggle')}
                    </SetButton>
                  )}
                </div>
              )}

              {drawer === 'keychain' && isIsolated && (
                <div className="k-agy-aux-panel">
                  <div className="flex items-center justify-between gap-3">
                    <div className="k-agy-slot__lead">
                      {probingKeychain ? (
                        <LoadingDots decorative className="size-3.5" />
                      ) : (
                        <Icon icon={Key01Icon} size={15} />
                      )}
                      <div className="k-agy-slot__text">
                        <span className="k-agy-slot__title">
                          {probingKeychain
                            ? t('agents.antigravity.sourceKeychainProbing')
                            : keychain?.available
                              ? (keychain.email ?? status.harnessName)
                              : t('agents.antigravity.sourceKeychainMissing')}
                        </span>
                        <span className="k-agy-slot__sub">
                          {t('agents.antigravity.loginDialog.importHint')}
                        </span>
                      </div>
                    </div>
                    <SetButton
                      size="sm"
                      variant="secondary"
                      loading={importing}
                      disabled={probingKeychain || !keychain?.available}
                      onClick={() => void importKeychain()}
                    >
                      {t('agents.antigravity.loginDialog.importKeychainButton')}
                    </SetButton>
                  </div>
                </div>
              )}

              {drawer === 'file' && isIsolated && (
                <div
                  className="k-agy-aux-panel"
                  data-tone={pickedFile && !pickedFile.parsed.ok ? 'danger' : undefined}
                >
                  {!pickedFile ? (
                    <div className="flex items-center justify-between gap-3">
                      <div className="k-agy-slot__lead">
                        <Icon icon={FolderOpenIcon} size={15} />
                        <div className="k-agy-slot__text">
                          <span className="k-agy-slot__title">
                            {t('agents.antigravity.sourceFileTitle')}
                          </span>
                          <span className="k-agy-slot__sub">
                            {t('agents.antigravity.sourceFileHint')}
                          </span>
                        </div>
                      </div>
                      <SetButton
                        size="sm"
                        variant="secondary"
                        loading={importing}
                        icon={<Icon icon={FolderOpenIcon} size={13} />}
                        onClick={() => void importFile()}
                      >
                        {t('agents.antigravity.loginDialog.importFileButton')}
                      </SetButton>
                    </div>
                  ) : !pickedFile.parsed.ok ? (
                    <AntigravityTokenErrorSlot
                      embedded
                      parsed={pickedFile.parsed}
                      disabled={importing}
                      onReplaceFile={() => void importFile()}
                    />
                  ) : (
                    <AntigravityTokenPicker
                      key={pickedFile.seq}
                      filename={pickedFile.name}
                      parsed={pickedFile.parsed}
                      selectedIndex={selectedTokenIndex}
                      currentEmail={currentEmail}
                      agentsById={agentsById}
                      excludeAgentId={status.id}
                      disabled={importing}
                      onSelect={(index) => {
                        setSelectedTokenIndex(index)
                        setError(null)
                      }}
                      onReplaceFile={() => void importFile()}
                      statusNote={
                        importing ? (
                          <span className="k-agy-picker__note-importing">
                            {t('agents.antigravity.tokenPicker.importingNote')}
                          </span>
                        ) : (
                          <>
                            <Icon icon={SquareLock02Icon} size={12} />
                            <span>{t('agents.antigravity.tokenPicker.overwriteNote')}</span>
                          </>
                        )
                      }
                      actions={
                        <>
                          <SetButton
                            size="sm"
                            variant="ghost"
                            disabled={importing}
                            onClick={() => {
                              setPickedFile(null)
                              setSelectedTokenIndex(null)
                              setError(null)
                            }}
                          >
                            {t('common:actions.cancel')}
                          </SetButton>
                          <SetButton
                            size="sm"
                            variant="primary"
                            loading={importing}
                            disabled={!selectedTokenCandidate?.usable}
                            onClick={() => void importSelectedAccount()}
                          >
                            {t('agents.antigravity.tokenPicker.importSelectedButton')}
                          </SetButton>
                        </>
                      }
                    />
                  )}
                </div>
              )}

              {drawer === 'terminal' && commands && (
                <div className="k-agy-aux-panel">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Segmented<FallbackShell>
                      size="sm"
                      label={t('agents.antigravity.loginDialog.fallbackToggle')}
                      value={shell}
                      onChange={setShell}
                      options={[
                        {
                          value: 'posix',
                          label: t('agents.antigravity.loginDialog.shellPosix'),
                        },
                        {
                          value: 'powershell',
                          label: t('agents.antigravity.loginDialog.shellPowerShell'),
                        },
                        { value: 'cmd', label: t('agents.antigravity.loginDialog.shellCmd') },
                      ]}
                    />
                    {hostId === null && activeFallbackCommand && (
                      <SetButton
                        size="sm"
                        variant="secondary"
                        icon={<Icon icon={ComputerTerminal01Icon} size={13} />}
                        onClick={() => {
                          cancelActive()
                          onClose()
                          signInTerminal(status, activeFallbackCommand)
                        }}
                      >
                        {t('agents.antigravity.loginDialog.openInTerminal')}
                      </SetButton>
                    )}
                  </div>
                  {activeFallbackCommand && <CommandLine command={activeFallbackCommand} />}
                </div>
              )}

              {error && url && (
                <div className="k-agy-slot" data-tone="danger">
                  <div className="k-agy-slot__lead">
                    <span className="text-danger">
                      <Icon icon={Alert02Icon} size={15} />
                    </span>
                    <span className="k-agy-slot__sub text-danger">{error}</span>
                  </div>
                  <SetButton
                    size="sm"
                    variant="secondary"
                    icon={<Icon icon={RefreshIcon} size={13} />}
                    onClick={restartLogin}
                  >
                    {t('agents.antigravity.loginDialog.restartLink')}
                  </SetButton>
                </div>
              )}
            </>
          )}
        </div>

        <div className="k-agy-foot">
          <div className="k-agy-foot__meta" title={footPath}>
            <Icon icon={SquareLock02Icon} size={13} />
            <span className={footPath ? 'k-mono' : undefined}>
              {footPath ?? t('agents.antigravity.loginDialog.footerDefault')}
            </span>
          </div>
          <div className="k-agy-foot__actions">
            <DialogClose render={<SetButton size="md" variant="secondary" />}>
              {t('common:actions.cancel')}
            </DialogClose>
            {!unsupported && (
              <SetButton
                size="md"
                variant="primary"
                type="submit"
                loading={submitting}
                disabled={!canSubmit && !submitting}
              >
                {t('agents.antigravity.loginDialog.submit')}
              </SetButton>
            )}
          </div>
        </div>
      </form>
    </SettingsDialogContent>
  )
}
