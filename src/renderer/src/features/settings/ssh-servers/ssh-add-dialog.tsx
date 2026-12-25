// Add server dialog. Typing an address and a password is enough: "Connect and add" connects
// first, shows the host key on first contact, sends the password only once the key is trusted,
// and saves the server only after it signed in (or when the user adds it anyway). The second tab
// imports hosts from ~/.ssh/config; "Add several" takes a pasted list.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  Alert02Icon,
  AlertCircleIcon,
  CheckmarkCircle02Icon,
  FingerPrintIcon,
  ServerStack02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { randomId } from '@shared/random-id'
import {
  applySshLoginChange,
  findDuplicateSshServer,
  findSshServerNameConflict,
  formatSshDialogError,
  hasSshAddressScheme,
  isValidSshHost,
  isValidSshPort,
  isValidSshUsername,
  normalizeSshServerName,
  parseSshAddressInput,
  rollbackCreatedSshLogin,
  sshServerDisplayName,
  type ManagedSshServer,
  type SshCredentialMeta,
  type SshDraftLogin,
  type SshDraftProbeResult,
  type SshLoginChange,
} from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Spinner } from '@renderer/components/ui/spinner'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { CopyAction, Segmented } from '../controls'
import { clearAddDraft, readAddDraft, writeAddDraft, type SshAddFormDraft } from './ssh-add-draft'
import { formatProbeErrorSummary, shortHostKeyAlgo, shortProbeErrorLabel } from './ssh-format'
import { SshImportTab, type SshConfigDiscovery } from './ssh-import-tab'
import {
  defaultLoginName,
  loginDraftInput,
  loginDraftReady,
  loginUsersText,
  SSH_INPUT_CLASS,
  type SshLoginDraft,
} from './ssh-login-draft'
import {
  SavedLoginMenu,
  SharedLoginBox,
  SshLoginFields,
  type SavedLoginOption,
} from './ssh-login-fields'
import { SshMoreOptions } from './ssh-more-options'
import { SshPasteForm } from './ssh-paste-form'
import './ssh-servers.css'

type Phase =
  | { kind: 'form' }
  | { kind: 'connecting'; requestId: string }
  | { kind: 'hostkey'; algorithm: string; fingerprint: string }
  | { kind: 'mismatch'; expected?: string; received?: string; algorithm?: string }
  | { kind: 'saving' }

type Problem =
  | { kind: 'auth'; message: string }
  | { kind: 'unreachable'; host: string; port: number; cause: string; detail: string }
  | { kind: 'error'; message: string }

export interface SshAddedServer {
  id: string
  name: string
  /** The connection did not sign in; the user added it anyway. */
  unreachable?: boolean
}

export function SshAddDialog({
  open,
  initialTab = 'manual',
  onOpenChange,
  servers,
  credentials,
  usage,
  allGroups,
  discovery,
  onAdded,
  onShowServer,
  onImported,
  onDeleteSavedLogin,
}: {
  open: boolean
  initialTab?: 'manual' | 'import'
  onOpenChange: (open: boolean) => void
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
  usage: Map<string, ManagedSshServer[]>
  allGroups: string[]
  discovery: SshConfigDiscovery
  onAdded: (servers: SshAddedServer[]) => void
  onShowServer: (id: string) => void
  onImported: (ids: string[]) => void
  onDeleteSavedLogin: (id: string) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <SshAddDialogBody
          initialTab={initialTab}
          onClose={() => onOpenChange(false)}
          servers={servers}
          credentials={credentials}
          usage={usage}
          allGroups={allGroups}
          discovery={discovery}
          onAdded={onAdded}
          onShowServer={onShowServer}
          onImported={onImported}
          onDeleteSavedLogin={onDeleteSavedLogin}
        />
      )}
    </Dialog>
  )
}

function SshAddDialogBody({
  initialTab,
  onClose,
  servers,
  credentials,
  usage,
  allGroups,
  discovery,
  onAdded,
  onShowServer,
  onImported,
  onDeleteSavedLogin,
}: {
  initialTab: 'manual' | 'import'
  onClose: () => void
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
  usage: Map<string, ManagedSshServer[]>
  allGroups: string[]
  discovery: SshConfigDiscovery
  onAdded: (servers: SshAddedServer[]) => void
  onShowServer: (id: string) => void
  onImported: (ids: string[]) => void
  onDeleteSavedLogin: (id: string) => void
}) {
  const { t } = useTranslation('settings')
  const { t: tSsh } = useTranslation('ssh')
  const scope = useHostScope()
  const [draft, setDraftState] = useState<SshAddFormDraft>(() => readAddDraft(scope.hostId))
  const [tab, setTab] = useState<'manual' | 'import'>(initialTab)
  const [phase, setPhase] = useState<Phase>({ kind: 'form' })
  const [problem, setProblem] = useState<Problem | null>(null)
  const [splitNote, setSplitNote] = useState<string | null>(null)
  const [duplicate, setDuplicate] = useState<ManagedSshServer | null>(null)
  const [addressTouched, setAddressTouched] = useState(false)
  const requestRef = useRef<string | null>(null)
  const addressRef = useRef<HTMLInputElement>(null)
  const secretRef = useRef<HTMLInputElement>(null)
  const trustedRef = useRef<{
    target: string
    key: { algorithm: string; fingerprint: string }
  } | null>(null)
  // The form mounts again after a failed sign-in, so focus waits for that render.
  useEffect(() => {
    if (phase.kind !== 'form' || problem?.kind !== 'auth') return
    secretRef.current?.focus()
    secretRef.current?.select()
  }, [phase.kind, problem])

  const setDraft = (patch: Partial<SshAddFormDraft>): void => {
    setDraftState((prev) => {
      const next = { ...prev, ...patch }
      writeAddDraft(scope.hostId, next)
      return next
    })
  }

  // Abort an in-flight probe when the dialog closes.
  useEffect(
    () => () => {
      const id = requestRef.current
      if (id) void scope.request('ssh.cancelDraftProbe', { requestId: id }).catch(() => {})
    },
    [scope],
  )

  const importable =
    discovery.state === 'ok'
      ? discovery.candidates.filter((c) => !c.alreadyAdded && !c.gitOnly).length
      : 0
  const canImport =
    importable > 0 || (discovery.state === 'ok' && discovery.nonAsciiHosts.length > 0)

  const port = Number(draft.port.trim() || '22')
  const portValid = /^\d+$/.test(draft.port.trim() || '22') && isValidSshPort(port)
  const host = draft.address.trim()
  const addressScheme = hasSshAddressScheme(host)
  const addressValid = host !== '' && isValidSshHost(host)
  const username = draft.username.trim()
  const userValid = username.length > 0 && isValidSshUsername(username)
  const name = normalizeSshServerName(draft.name)
  const nameTaken = name ? findSshServerNameConflict(servers, name) : undefined
  const displayName = name || host

  const savedOptions: SavedLoginOption[] = useMemo(
    () => credentials.map((cred) => ({ cred, users: usage.get(cred.id) ?? [] })),
    [credentials, usage],
  )
  const savedCred = draft.login.savedId
    ? credentials.find((c) => c.id === draft.login.savedId)
    : undefined
  // A saved login that disappeared falls back to typing.
  const login: SshLoginDraft =
    draft.login.savedId && !savedCred ? { ...draft.login, savedId: null } : draft.login

  const busy = phase.kind === 'connecting' || phase.kind === 'saving'
  const canConnect =
    !busy &&
    addressValid &&
    portValid &&
    userValid &&
    !nameTaken &&
    !duplicate &&
    loginDraftReady(login)

  const checkDuplicate = (h = host, p = port, u = username): void => {
    if (!h || !isValidSshPort(p)) {
      setDuplicate(null)
      return
    }
    setDuplicate(findDuplicateSshServer(servers, { host: h, port: p, username: u }) ?? null)
  }

  // Splits `user@host:port`, `[::1]:22`, or `[::1]` typed or pasted into the address field.
  const splitAddress = (raw: string): boolean => {
    const parts = parseSshAddressInput(raw)
    if (!parts) return false
    const trimmed = raw.trim()
    const hasSplitParts = parts.username !== undefined || parts.port !== undefined
    if (!hasSplitParts && parts.host === trimmed) return false
    const next = {
      address: parts.host,
      ...(parts.username !== undefined ? { username: parts.username } : {}),
      ...(parts.port !== undefined ? { port: String(parts.port) } : {}),
    }
    setDraft(next)
    setSplitNote(hasSplitParts ? trimmed : null)
    checkDuplicate(parts.host, parts.port ?? port, parts.username ?? username)
    return true
  }

  const setLogin = (next: SshLoginDraft): void => {
    setDraft({ login: next })
    if (problem?.kind === 'auth') setProblem(null)
  }

  const draftLogin = (): SshDraftLogin | null => {
    if (login.savedId) return { kind: 'saved', credentialId: login.savedId }
    const input = loginDraftInput(login)
    return input ? { kind: 'typed', ...input } : null
  }

  const connect = async (confirmedKey?: { algorithm: string; fingerprint: string }) => {
    const probeLogin = draftLogin()
    if (!probeLogin) return
    // A key trusted in this dialog stays trusted for the same target, so fixing a wrong password
    // does not ask about the fingerprint again; a different key still comes back as a mismatch.
    const target = `${host}:${port}:${draft.jumpServerId ?? ''}`
    if (confirmedKey) trustedRef.current = { target, key: confirmedKey }
    const trustedKey =
      confirmedKey ?? (trustedRef.current?.target === target ? trustedRef.current.key : undefined)
    const requestId = randomId()
    requestRef.current = requestId
    setProblem(null)
    setPhase({ kind: 'connecting', requestId })
    let result: SshDraftProbeResult
    try {
      result = await scope.request('ssh.probeDraft', {
        requestId,
        host,
        port,
        username,
        ...(draft.jumpServerId ? { jumpServerId: draft.jumpServerId } : {}),
        login: probeLogin,
        ...(trustedKey ? { trustedKey } : {}),
        ...(isWeb ? {} : { signIn: true }),
      })
    } catch (error) {
      if (requestRef.current !== requestId) return
      requestRef.current = null
      setPhase({ kind: 'form' })
      setProblem({ kind: 'error', message: formatSshDialogError(error) })
      return
    }
    if (requestRef.current !== requestId) return
    requestRef.current = null
    handleResult(result)
  }

  const handleResult = (result: SshDraftProbeResult): void => {
    switch (result.status) {
      case 'verified':
        void save(result)
        return
      case 'new_fingerprint':
        if (result.algorithm && result.fingerprint) {
          setPhase({
            kind: 'hostkey',
            algorithm: result.algorithm,
            fingerprint: result.fingerprint,
          })
        } else {
          setPhase({ kind: 'form' })
          setProblem({
            kind: 'error',
            message: tSsh('probeError.detail.unknown', { alias: displayName }),
          })
        }
        return
      case 'mismatch':
        setPhase({
          kind: 'mismatch',
          expected: result.expectedFingerprint,
          received: result.fingerprint,
          algorithm: result.algorithm,
        })
        return
      case 'auth_failed': {
        setPhase({ kind: 'form' })
        const code = result.errorCode ?? 'auth_failed'
        const isPasswordWrong =
          login.method === 'password' &&
          !login.savedId &&
          (code === 'auth_failed' || code === 'password_required' || code === 'too_many_failures')
        const message = isPasswordWrong
          ? t('sshServers.addDialog.wrongPassword', { user: username })
          : formatProbeErrorSummary(fakeServer(result), t, tSsh)
        setProblem({ kind: 'auth', message })
        return
      }
      case 'git_only':
        setPhase({ kind: 'form' })
        setProblem({ kind: 'error', message: t('sshServers.addDialog.gitOnly') })
        return
      case 'unreachable':
      case 'error': {
        setPhase({ kind: 'form' })
        const code = result.errorCode ?? 'unknown'
        setProblem({
          kind: 'unreachable',
          host,
          port,
          cause: shortProbeErrorLabel(code, tSsh) ?? '',
          detail: formatProbeErrorSummary(fakeServer(result), t, tSsh),
        })
        return
      }
    }
  }

  const fakeServer = (result: SshDraftProbeResult): ManagedSshServer => ({
    id: 'draft',
    alias: displayName,
    host,
    port,
    username,
    groups: [],
    tier: 'standard',
    note: '',
    signIn: 'credential',
    credentialId: 'draft',
    updatedAt: 0,
    lastCheck: {
      status: result.status === 'auth_failed' ? 'signin_failed' : 'unreachable',
      checkedAt: 0,
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      ...(result.authReason ? { authReason: result.authReason } : {}),
      ...(result.unreachableCause ? { unreachableCause: result.unreachableCause } : {}),
      ...(result.error ? { error: result.error } : {}),
    },
  })

  const save = async (result: SshDraftProbeResult | null): Promise<void> => {
    setPhase({ kind: 'saving' })
    const api = scope.api.sshVault
    const input = loginDraftInput(login)
    const change: SshLoginChange = login.savedId
      ? { kind: 'saved', credentialId: login.savedId }
      : input
        ? { kind: 'own', input, name: defaultLoginName(displayName, login.method, t) }
        : { kind: 'keep' }
    let created: string | undefined
    try {
      const applied = await applySshLoginChange(api, change)
      created = applied.created
      const saved = await api.upsertServer({
        ...(name ? { name } : {}),
        host,
        port,
        username,
        groups: draft.group ? [draft.group] : [],
        tier: draft.production ? 'production' : 'standard',
        jumpServerId: draft.jumpServerId || null,
        source: 'manual',
        signIn: 'credential',
        credentialId: applied.credentialId ?? null,
      })
      if (result?.status === 'verified' && result.algorithm && result.fingerprint) {
        await api.trustHostKeys([
          { serverId: saved.id, algorithm: result.algorithm, fingerprint: result.fingerprint },
        ])
      }
      clearAddDraft(scope.hostId)
      onClose()
      onAdded([
        {
          id: saved.id,
          name: name || host,
          ...(result ? {} : { unreachable: true }),
        },
      ])
    } catch (error) {
      await rollbackCreatedSshLogin(api, created)
      setPhase({ kind: 'form' })
      setProblem({ kind: 'error', message: formatSshDialogError(error) })
    }
  }

  const cancelConnect = (): void => {
    const id = requestRef.current
    requestRef.current = null
    if (id) void scope.request('ssh.cancelDraftProbe', { requestId: id }).catch(() => {})
    setPhase({ kind: 'form' })
  }

  const onFormKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
    if ((event.target as HTMLElement).tagName === 'TEXTAREA') return
    if ((event.target as HTMLElement).tagName === 'BUTTON') return
    event.preventDefault()
    if (!addressValid && splitAddress(draft.address)) return
    if (canConnect) void connect()
  }

  const methodText = login.savedId
    ? t('sshServers.addDialog.sameAs', {
        name: (usage.get(login.savedId) ?? []).map(sshServerDisplayName)[0] ?? savedCred?.name,
      })
    : {
        password: t('sshServers.login.methodPassword'),
        key: t('sshServers.login.methodKey'),
        agent: t('sshServers.login.methodAgent'),
        ssh_config: t('sshServers.login.methodConfig'),
      }[login.method]

  const summaryCard = (
    <div className="ss-summary-card">
      <Icon icon={ServerStack02Icon} size={18} />
      <span className="ss-summary-card__text">
        <b>{displayName}</b>
        <small className="ss-addr">
          {username}@{host}:{port} · {methodText}
        </small>
      </span>
      <button
        type="button"
        className="ss-link"
        onClick={() => {
          setPhase({ kind: 'form' })
          window.setTimeout(() => addressRef.current?.focus(), 0)
        }}
      >
        {t('sshServers.addDialog.back')}
      </button>
    </div>
  )

  const title = <DialogTitle>{t('sshServers.addDialog.title')}</DialogTitle>

  if (phase.kind === 'hostkey' || phase.kind === 'mismatch') {
    return (
      <DialogContent data-ssh-add-dialog="" showCloseButton>
        <DialogHeader>{title}</DialogHeader>
        {summaryCard}
        {phase.kind === 'hostkey' ? (
          <div className="ss-firstkey">
            <Icon icon={FingerPrintIcon} size={18} />
            <span className="ss-firstkey__body">
              <b>{t('sshServers.addDialog.firstTitle')}</b>
              <small>{t('sshServers.addDialog.firstBody')}</small>
              <span className="ss-fp ss-fp--form">
                <span className="ss-fp__algo">{shortHostKeyAlgo(phase.algorithm)}</span>
                <code data-selectable="" title={phase.fingerprint}>
                  {phase.fingerprint}
                </code>
                <CopyAction text={phase.fingerprint} label={t('sshServers.actions.copy')} />
              </span>
            </span>
          </div>
        ) : (
          <div className="k-alert ss-alert-stack" data-tone="red" role="alert">
            <Icon icon={AlertCircleIcon} size={18} />
            <span className="k-alert__body">
              <b>{t('sshServers.addDialog.mismatchTitle')}</b>
              <small>
                {t('sshServers.addDialog.mismatchBody', {
                  expected: phase.expected ?? '?',
                  received: phase.received ?? '?',
                })}
              </small>
            </span>
          </div>
        )}
        <DialogFooter className="ss-dialog-footer">
          <span className="ss-foot-note">
            {phase.kind === 'hostkey' ? t('sshServers.addDialog.firstFoot') : null}
          </span>
          <span className="ss-dialog-btns">
            <Button type="button" variant="outline" size="md" onClick={onClose}>
              {t('sshServers.actions.cancel')}
            </Button>
            {phase.kind === 'hostkey' && (
              <Button
                type="button"
                size="md"
                autoFocus
                onClick={() =>
                  void connect({ algorithm: phase.algorithm, fingerprint: phase.fingerprint })
                }
              >
                {t('sshServers.addDialog.trust')}
              </Button>
            )}
          </span>
        </DialogFooter>
      </DialogContent>
    )
  }

  const tabs = canImport ? (
    <Segmented
      label={t('sshServers.addDialog.title')}
      value={tab}
      size="md"
      disabled={busy}
      options={[
        { value: 'manual', label: t('sshServers.addDialog.tabManual') },
        { value: 'import', label: t('sshServers.addDialog.tabImport', { count: importable }) },
      ]}
      onChange={setTab}
    />
  ) : null

  if (tab === 'import' && canImport && discovery.state === 'ok') {
    return (
      <DialogContent data-ssh-add-dialog="" showCloseButton size="wide">
        <DialogHeader>{title}</DialogHeader>
        {tabs}
        <SshImportTab
          candidates={discovery.candidates}
          nonAsciiHosts={discovery.nonAsciiHosts}
          allGroups={allGroups}
          onCancel={onClose}
          onImported={(ids) => {
            onClose()
            onImported(ids)
          }}
        />
      </DialogContent>
    )
  }

  if (draft.pasteMode) {
    return (
      <DialogContent data-ssh-add-dialog="" showCloseButton>
        <DialogHeader>{title}</DialogHeader>
        <SshPasteForm
          text={draft.pasteText}
          onTextChange={(pasteText) => setDraft({ pasteText })}
          login={draft.pasteLogin}
          onLoginChange={(pasteLogin) => setDraft({ pasteLogin })}
          servers={servers}
          savedOptions={savedOptions}
          onDeleteSavedLogin={onDeleteSavedLogin}
          onBack={() => setDraft({ pasteMode: false })}
          onCancel={onClose}
          onAdded={(added, remaining) => {
            if (remaining) {
              setDraft({ pasteText: remaining })
            } else {
              clearAddDraft(scope.hostId)
              onClose()
            }
            onAdded(added)
          }}
        />
      </DialogContent>
    )
  }

  const connecting = phase.kind === 'connecting' || phase.kind === 'saving'
  const passwordError = problem?.kind === 'auth' ? problem.message : null

  return (
    <DialogContent data-ssh-add-dialog="" showCloseButton>
      <DialogHeader>{title}</DialogHeader>
      {tabs}
      <div className="ss-fields" onKeyDown={onFormKey} aria-busy={connecting || undefined}>
        <div className="ss-addr-row">
          <label className="ss-field">
            <span>{t('sshServers.addDialog.address')}</span>
            <input
              ref={addressRef}
              type="text"
              autoFocus
              value={draft.address}
              disabled={connecting}
              spellCheck={false}
              autoComplete="off"
              placeholder={t('sshServers.addDialog.addressPlaceholder')}
              aria-invalid={
                addressScheme || (addressTouched && host !== '' && !addressValid) || undefined
              }
              onPaste={(event) => {
                const text = event.clipboardData.getData('text')
                if (splitAddress(text)) event.preventDefault()
              }}
              onChange={(e) => {
                setDraft({ address: e.target.value })
                setSplitNote(null)
                setDuplicate(null)
                if (problem?.kind === 'unreachable') setProblem(null)
              }}
              onBlur={() => {
                setAddressTouched(true)
                if (!splitAddress(draft.address)) checkDuplicate()
              }}
              className={`${SSH_INPUT_CLASS} font-mono`}
            />
          </label>
          <label className="ss-field ss-field--port">
            <span>{t('sshServers.addDialog.port')}</span>
            <input
              type="text"
              inputMode="numeric"
              value={draft.port}
              disabled={connecting}
              aria-invalid={!portValid || undefined}
              onChange={(e) => {
                setDraft({ port: e.target.value.replace(/[^\d]/g, '').slice(0, 5) })
                setDuplicate(null)
              }}
              onBlur={() => checkDuplicate()}
              className={`${SSH_INPUT_CLASS} font-mono tabular-nums`}
            />
          </label>
        </div>
        {duplicate ? (
          <small className="ss-field__error" role="alert">
            {t('sshServers.addDialog.duplicate', { name: sshServerDisplayName(duplicate) })}{' '}
            <button
              type="button"
              className="ss-link"
              onClick={() => {
                onClose()
                onShowServer(duplicate.id)
              }}
            >
              {t('sshServers.addDialog.showIt')}
            </button>
          </small>
        ) : !portValid ? (
          <small className="ss-field__error" role="alert">
            {t('sshServers.addDialog.portError')}
          </small>
        ) : splitNote ? (
          <small className="ss-field__ok">
            <Icon icon={CheckmarkCircle02Icon} size={13} />
            {t('sshServers.addDialog.split', { source: splitNote })}
          </small>
        ) : addressScheme ? (
          <small className="ss-field__error" role="alert">
            {t('sshServers.addDialog.schemeAddress')}
          </small>
        ) : addressTouched && host !== '' && !addressValid ? (
          <small className="ss-field__error" role="alert">
            {t('sshServers.addDialog.invalidAddress')}
          </small>
        ) : (
          <small className="ss-field__hint">{t('sshServers.addDialog.addressHint')}</small>
        )}

        <label className="ss-field">
          <span>{t('sshServers.addDialog.username')}</span>
          <input
            type="text"
            value={draft.username}
            disabled={connecting}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={(draft.username !== '' && !userValid) || undefined}
            onChange={(e) => {
              setDraft({ username: e.target.value })
              setDuplicate(null)
            }}
            onBlur={() => checkDuplicate()}
            className={`${SSH_INPUT_CLASS} font-mono`}
          />
        </label>

        <div className="ss-field">
          <span className="ss-field__head">
            <span>{t('sshServers.addDialog.signIn')}</span>
            {!login.savedId && (
              <SavedLoginMenu
                options={savedOptions}
                disabled={connecting}
                onPick={(savedId) => setLogin({ ...login, savedId })}
                onDelete={onDeleteSavedLogin}
              />
            )}
          </span>
          {login.savedId && savedCred ? (
            <SharedLoginBox
              title={t('sshServers.addDialog.sameAs', {
                name:
                  (usage.get(savedCred.id) ?? []).map(sshServerDisplayName)[0] ?? savedCred.name,
              })}
              sub={
                (usage.get(savedCred.id) ?? []).length > 0
                  ? t('sshServers.addDialog.sameAsSub', {
                      name: (usage.get(savedCred.id) ?? []).map(sshServerDisplayName).join('、'),
                    })
                  : loginUsersText([], t)
              }
            >
              <SavedLoginMenu
                options={savedOptions}
                label={t('sshServers.addDialog.change')}
                disabled={connecting}
                onPick={(savedId) => setLogin({ ...login, savedId })}
                onDelete={onDeleteSavedLogin}
              />
              <button
                type="button"
                className="ss-link"
                disabled={connecting}
                aria-label={t('sshServers.addDialog.typeOwn')}
                title={t('sshServers.addDialog.typeOwn')}
                onClick={() => setLogin({ ...login, savedId: null })}
              >
                ×
              </button>
            </SharedLoginBox>
          ) : (
            <SshLoginFields
              draft={login}
              onChange={setLogin}
              username={username}
              disabled={connecting}
              passwordError={passwordError}
              passwordRef={secretRef}
            />
          )}
          {login.savedId && passwordError && (
            <small className="ss-field__error" role="alert">
              {passwordError}
            </small>
          )}
        </div>

        <label className="ss-field">
          <span>
            {t('sshServers.addDialog.name')}{' '}
            <small className="ss-optional">{t('sshServers.addDialog.optional')}</small>
          </span>
          <input
            type="text"
            value={draft.name}
            disabled={connecting}
            maxLength={80}
            placeholder={t('sshServers.addDialog.namePlaceholder')}
            aria-invalid={Boolean(nameTaken) || undefined}
            onChange={(e) => setDraft({ name: e.target.value })}
            className={SSH_INPUT_CLASS}
          />
          {nameTaken ? (
            <small className="ss-field__error" role="alert">
              {t('sshServers.addDialog.nameTaken', { name })}
            </small>
          ) : (
            <small className="ss-field__hint">{t('sshServers.addDialog.nameHint')}</small>
          )}
        </label>

        <SshMoreOptions
          open={draft.moreOpen}
          onOpenChange={(moreOpen) => setDraft({ moreOpen })}
          servers={servers}
          allGroups={allGroups}
          jumpServerId={draft.jumpServerId}
          onJumpChange={(jumpServerId) => setDraft({ jumpServerId })}
          group={draft.group}
          onGroupChange={(group) => setDraft({ group })}
          production={draft.production}
          onProductionChange={(production) => setDraft({ production })}
          disabled={connecting}
        />
      </div>

      {problem?.kind === 'unreachable' && (
        <div className="k-alert ss-form-error" data-tone="red" role="alert">
          <Icon icon={AlertCircleIcon} size={16} />
          <span className="k-alert__body">
            <b>
              {t('sshServers.addDialog.unreachableTitle', {
                host: problem.host,
                port: problem.port,
              })}
              {problem.cause ? ` · ${problem.cause}` : ''}
            </b>
            <small>{problem.detail}</small>
          </span>
        </div>
      )}
      {problem?.kind === 'error' && (
        <div className="k-alert ss-form-error" data-tone="red" role="alert">
          <Icon icon={Alert02Icon} size={16} />
          <span className="k-alert__body">
            <small>{problem.message}</small>
          </span>
        </div>
      )}

      <DialogFooter className="ss-dialog-footer">
        {connecting ? (
          <span className="ss-foot-note">
            {phase.kind === 'saving'
              ? t('sshServers.addDialog.saving')
              : t('sshServers.addDialog.connectingFoot', { host, port })}
          </span>
        ) : (
          <button type="button" className="ss-link" onClick={() => setDraft({ pasteMode: true })}>
            {t('sshServers.addDialog.pasteLink')}
          </button>
        )}
        <span className="ss-dialog-btns">
          <Button
            type="button"
            variant="outline"
            size="md"
            disabled={phase.kind === 'saving'}
            onClick={() => (connecting ? cancelConnect() : onClose())}
          >
            {t('sshServers.actions.cancel')}
          </Button>
          {problem?.kind === 'unreachable' && !connecting && (
            <Button type="button" variant="outline" size="md" onClick={() => void save(null)}>
              {t('sshServers.addDialog.addAnyway')}
            </Button>
          )}
          <Button
            type="button"
            size="md"
            disabled={!canConnect && !connecting}
            aria-disabled={connecting || undefined}
            onClick={() => {
              if (!connecting) void connect()
            }}
          >
            {connecting && <Spinner data-icon="inline-start" />}
            {connecting
              ? t('sshServers.addDialog.connecting')
              : problem?.kind === 'unreachable'
                ? t('sshServers.addDialog.tryAgain')
                : t('sshServers.addDialog.connect')}
          </Button>
        </span>
      </DialogFooter>
    </DialogContent>
  )
}
