// The "Sign in with" part of the SSH dialogs: password, key or SSH agent typed for this server,
// or a login another server already uses. Each method keeps what was typed while switching; only
// the selected one is submitted.

import { useEffect, useMemo, useState, type Ref } from 'react'
import {
  ArrowDown01Icon,
  Cancel01Icon,
  Key01Icon,
  LockPasswordIcon,
  SquareLockPasswordIcon,
  ViewIcon,
  ViewOffSlashIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  ManagedSshServer,
  SshAgentKeyInfo,
  SshCredentialMeta,
  SshLocalKeyFile,
} from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { useHostScope } from '@renderer/stores/host-scope'
import { Segmented } from '../controls'
import {
  loginUsersText,
  pastedKeyEncrypted,
  SSH_INPUT_CLASS,
  type SshLoginDraft,
  type SshLoginMethod,
} from './ssh-login-draft'
import { formatCredentialOriginSummary } from './ssh-format'
import { SshSelect } from './ssh-select'

/** A password field with show / hide. */
export function SecretInput({
  value,
  onChange,
  placeholder,
  disabled,
  invalid,
  inputRef,
  autoFocus,
  label,
}: {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  disabled?: boolean
  invalid?: boolean
  inputRef?: Ref<HTMLInputElement>
  autoFocus?: boolean
  label: string
}) {
  const { t } = useTranslation('settings')
  const [shown, setShown] = useState(false)
  return (
    <span className="ss-secret">
      <input
        ref={inputRef}
        type={shown ? 'text' : 'password'}
        value={value}
        aria-label={label}
        aria-invalid={invalid || undefined}
        autoFocus={autoFocus}
        autoComplete="new-password"
        spellCheck={false}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className={`${SSH_INPUT_CLASS} font-mono pr-9`}
      />
      <button
        type="button"
        className="ss-secret__eye"
        aria-label={shown ? t('sshServers.login.hide') : t('sshServers.login.show')}
        aria-pressed={shown}
        disabled={disabled}
        onClick={() => setShown((v) => !v)}
      >
        <Icon icon={shown ? ViewOffSlashIcon : ViewIcon} size={15} />
      </button>
    </span>
  )
}

export interface SavedLoginOption {
  cred: SshCredentialMeta
  users: ManagedSshServer[]
}

/** The "Use a saved one" link and its menu. */
export function SavedLoginMenu({
  options,
  onPick,
  onDelete,
  disabled,
  label,
}: {
  options: SavedLoginOption[]
  onPick: (id: string) => void
  onDelete: (id: string) => void
  disabled?: boolean
  label?: string
}) {
  const { t } = useTranslation('settings')
  if (options.length === 0) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button type="button" className="ss-link ss-link--menu" disabled={disabled}>
            {label ?? t('sshServers.login.useSaved')}
            <Icon icon={ArrowDown01Icon} size={13} />
          </button>
        }
      />
      <DropdownMenuContent align="end" className="w-[calc(300px*var(--ui-scale))]">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('sshServers.login.savedMenuTitle')}</DropdownMenuLabel>
          {options.map(({ cred, users }) => (
            <DropdownMenuItem key={cred.id} onClick={() => onPick(cred.id)}>
              <Icon
                icon={cred.authType === 'managed_password' ? SquareLockPasswordIcon : Key01Icon}
                size={15}
              />
              <span className="ss-mi-text">
                <b>{cred.name}</b>
                <small>
                  {formatCredentialOriginSummary(cred, t)} · {loginUsersText(users, t)}
                </small>
              </span>
              {users.length === 0 && (
                <button
                  type="button"
                  className="ss-mi-x"
                  aria-label={t('sshServers.login.deleteSaved', { name: cred.name })}
                  onClick={(event) => {
                    event.stopPropagation()
                    event.preventDefault()
                    onDelete(cred.id)
                  }}
                >
                  <Icon icon={Cancel01Icon} size={12} />
                </button>
              )}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <p className="ss-menu-foot">{t('sshServers.login.savedMenuFoot')}</p>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A box saying this server shares a login, with the actions the dialog offers. */
export function SharedLoginBox({
  title,
  sub,
  children,
}: {
  title: string
  sub?: string
  children?: React.ReactNode
}) {
  return (
    <div className="ss-shared">
      <Icon icon={LockPasswordIcon} size={16} />
      <span className="ss-shared__text">
        <b>{title}</b>
        {sub && <small>{sub}</small>}
      </span>
      {children && <span className="ss-shared__acts">{children}</span>}
    </div>
  )
}

/**
 * The method control and the selected method's inputs. A saved login is shown by the caller, which
 * then renders no fields.
 */
export function SshLoginFields({
  draft,
  onChange,
  username,
  methods = ['password', 'key', 'agent'],
  disabled,
  passwordError,
  passwordRef,
  keyError,
  autoFocusSecret,
  hideHint,
}: {
  draft: SshLoginDraft
  onChange: (next: SshLoginDraft) => void
  username: string
  methods?: SshLoginMethod[]
  disabled?: boolean
  passwordError?: string | null
  passwordRef?: Ref<HTMLInputElement>
  keyError?: string | null
  autoFocusSecret?: boolean
  hideHint?: boolean
}) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const set = (patch: Partial<SshLoginDraft>) => onChange({ ...draft, ...patch })
  const methodLabel: Record<SshLoginMethod, string> = {
    ssh_config: t('sshServers.login.methodConfig'),
    password: t('sshServers.login.methodPassword'),
    key: t('sshServers.login.methodKey'),
    agent: t('sshServers.login.methodAgent'),
  }

  return (
    <>
      {methods.length > 1 && (
        <Segmented
          label={t('sshServers.login.method')}
          value={draft.method}
          disabled={disabled}
          size="md"
          options={methods.map((m) => ({ value: m, label: methodLabel[m] }))}
          onChange={(method) => set({ method })}
        />
      )}
      {draft.method === 'password' && (
        <>
          <SecretInput
            label={t('sshServers.login.methodPassword')}
            value={draft.password}
            onChange={(password) => set({ password })}
            placeholder={
              username.trim()
                ? t('sshServers.login.passwordPlaceholder', { user: username.trim() })
                : t('sshServers.login.passwordPlaceholderAny')
            }
            disabled={disabled}
            invalid={Boolean(passwordError)}
            inputRef={passwordRef}
            autoFocus={autoFocusSecret}
          />
          {passwordError ? (
            <small className="ss-field__error" role="alert">
              {passwordError}
            </small>
          ) : (
            !hideHint && (
              <small className="ss-field__hint ss-field__hint--lock">
                <Icon icon={LockPasswordIcon} size={13} />
                {scope.hostId
                  ? t('sshServers.login.passwordHintRemote')
                  : t('sshServers.login.passwordHint')}
              </small>
            )
          )}
        </>
      )}
      {draft.method === 'key' && (
        <KeyFields
          draft={draft}
          set={set}
          disabled={disabled}
          error={keyError ?? passwordError}
          passphraseRef={passwordRef}
        />
      )}
      {draft.method === 'agent' && <AgentFields draft={draft} set={set} disabled={disabled} />}
      {draft.method === 'ssh_config' && (
        <small className="ss-field__hint">{t('sshServers.login.configHint')}</small>
      )}
    </>
  )
}

const CHOOSE_FILE = '\u0000choose'
const PASTE_KEY = '\u0000paste'

function KeyFields({
  draft,
  set,
  disabled,
  error,
  passphraseRef,
}: {
  draft: SshLoginDraft
  set: (patch: Partial<SshLoginDraft>) => void
  disabled?: boolean
  error?: string | null
  passphraseRef?: Ref<HTMLInputElement>
}) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const [files, setFiles] = useState<SshLocalKeyFile[] | null>(null)

  useEffect(() => {
    let cancelled = false
    scope
      .request('ssh.listKeyFiles', undefined)
      .then((list) => {
        if (!cancelled) setFiles(list)
      })
      .catch(() => {
        if (!cancelled) setFiles([])
      })
    return () => {
      cancelled = true
    }
  }, [scope])

  // Pick the first key found once, so the common case needs no click.
  useEffect(() => {
    if (!files || draft.keyPath || draft.keySource !== 'file' || files.length === 0) return
    set({ keyPath: files[0]!.path, keyEncrypted: files[0]!.encrypted })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files])

  const options = useMemo(() => {
    const list = (files ?? []).map((f) => ({
      value: f.path,
      label: f.algorithm ? `${f.displayPath} · ${f.algorithm}` : f.displayPath,
    }))
    if (draft.keyPath && !list.some((o) => o.value === draft.keyPath)) {
      list.push({ value: draft.keyPath, label: draft.keyPath })
    }
    const canChoose = !scope.hostId
    return [
      ...list,
      ...(canChoose ? [{ value: CHOOSE_FILE, label: t('sshServers.login.chooseFile') }] : []),
      { value: PASTE_KEY, label: t('sshServers.login.pasteKey') },
    ]
  }, [files, draft.keyPath, scope.hostId, t])

  const current = draft.keySource === 'text' ? PASTE_KEY : draft.keyPath

  const pick = async (value: string): Promise<void> => {
    if (value === PASTE_KEY) {
      set({ keySource: 'text', keyEncrypted: pastedKeyEncrypted(draft.keyText) })
      return
    }
    if (value === CHOOSE_FILE) {
      const chosen = await scope.api.sshVault.chooseKeyFile(draft.keyPath || undefined)
      if (!chosen) return
      const encrypted = await scope.api.sshVault.inspectKeyFile(chosen).then(
        (inspected) => (inspected.status === 'valid' ? Boolean(inspected.encrypted) : null),
        () => null,
      )
      set({ keySource: 'file', keyPath: chosen, keyEncrypted: encrypted })
      return
    }
    const file = files?.find((f) => f.path === value)
    set({ keySource: 'file', keyPath: value, keyEncrypted: file ? file.encrypted : null })
  }

  const needsPassphrase = draft.keyEncrypted === true

  return (
    <>
      <SshSelect
        value={current}
        options={options}
        ariaLabel={t('sshServers.login.methodKey')}
        placeholder={
          files === null ? t('sshServers.login.lookingForKeys') : t('sshServers.login.noKeysFound')
        }
        disabled={disabled}
        triggerClassName="w-full font-mono"
        onValueChange={(v) => void pick(v)}
      />
      {draft.keySource === 'text' && (
        <textarea
          value={draft.keyText}
          disabled={disabled}
          spellCheck={false}
          aria-label={t('sshServers.login.pasteKey')}
          placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
          onChange={(e) =>
            set({ keyText: e.target.value, keyEncrypted: pastedKeyEncrypted(e.target.value) })
          }
          className="ss-textarea font-mono"
          rows={4}
        />
      )}
      {needsPassphrase && (
        <SecretInput
          label={t('sshServers.login.passphrase')}
          value={draft.passphrase}
          onChange={(passphrase) => set({ passphrase })}
          placeholder={t('sshServers.login.passphrase')}
          disabled={disabled}
          invalid={Boolean(error)}
          inputRef={passphraseRef}
        />
      )}
      {error ? (
        <small className="ss-field__error" role="alert">
          {error}
        </small>
      ) : (
        <small className="ss-field__hint">
          {needsPassphrase
            ? t('sshServers.login.passphraseHint')
            : files && files.length === 0 && draft.keySource === 'file' && !draft.keyPath
              ? t('sshServers.login.noKeysHint')
              : t('sshServers.login.keyHint')}
        </small>
      )}
    </>
  )
}

function AgentFields({
  draft,
  set,
  disabled,
}: {
  draft: SshLoginDraft
  set: (patch: Partial<SshLoginDraft>) => void
  disabled?: boolean
}) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const [keys, setKeys] = useState<
    { state: 'loading' } | { state: 'ok'; keys: SshAgentKeyInfo[] } | { state: 'unavailable' }
  >({ state: 'loading' })
  const socket = draft.agentProvider === 'custom' ? draft.agentSocket.trim() : ''

  useEffect(() => {
    if (draft.agentProvider === 'custom' && !socket) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      setKeys({ state: 'loading' })
      scope
        .request('ssh.listAgentKeys', {
          agentProvider: draft.agentProvider,
          ...(socket ? { agentSocketPath: socket } : {}),
        })
        .then((result) => {
          if (cancelled) return
          setKeys(result.state === 'ok' ? result : { state: 'unavailable' })
        })
        .catch(() => {
          if (!cancelled) setKeys({ state: 'unavailable' })
        })
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [scope, draft.agentProvider, socket])

  const hint =
    draft.agentProvider === 'custom' && !socket
      ? t('sshServers.login.agentCustomHint')
      : keys.state === 'loading'
        ? t('sshServers.login.agentLooking')
        : keys.state === 'unavailable'
          ? t('sshServers.login.agentUnavailable')
          : keys.keys.length === 0
            ? t('sshServers.login.agentEmpty')
            : t('sshServers.login.agentKeys', {
                count: keys.keys.length,
                names: keys.keys
                  .slice(0, 3)
                  .map((k) => k.comment || k.algorithm)
                  .join('、'),
              })

  return (
    <>
      <SshSelect
        value={draft.agentProvider}
        ariaLabel={t('sshServers.login.methodAgent')}
        disabled={disabled}
        triggerClassName="w-full"
        options={[
          { value: 'system', label: t('sshServers.login.agentSystem') },
          { value: '1password', label: '1Password' },
          { value: 'custom', label: t('sshServers.login.agentCustom') },
        ]}
        onValueChange={(agentProvider) => set({ agentProvider })}
      />
      {draft.agentProvider === 'custom' && (
        <input
          type="text"
          value={draft.agentSocket}
          disabled={disabled}
          spellCheck={false}
          aria-label={t('sshServers.login.agentSocket')}
          placeholder="~/.ssh/agent.sock"
          onChange={(e) => set({ agentSocket: e.target.value })}
          className={`${SSH_INPUT_CLASS} font-mono`}
        />
      )}
      <small className="ss-field__hint">{hint}</small>
    </>
  )
}
