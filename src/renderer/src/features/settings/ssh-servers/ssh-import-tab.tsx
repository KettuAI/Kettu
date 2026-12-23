// Import from ~/.ssh/config: hosts as cards with a selected state (no checkboxes), a group and a
// production switch for the batch. Imported servers sign in the way `ssh` does in a terminal.

import { useMemo, useState, type KeyboardEvent } from 'react'
import { Alert02Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { formatSshDialogError, type SshImportCandidate } from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import { DialogFooter } from '@renderer/components/ui/dialog'
import { Spinner } from '@renderer/components/ui/spinner'
import { useHostScope } from '@renderer/stores/host-scope'
import { SettingSwitch } from '../controls'
import { formatServerAddress } from './ssh-format'
import { SSH_INPUT_CLASS } from './ssh-login-draft'
import { SshSelect } from './ssh-select'

export type SshConfigDiscovery =
  | { state: 'loading' }
  | { state: 'ok'; candidates: SshImportCandidate[]; nonAsciiHosts: string[] }
  | { state: 'failed' }

const NEW_GROUP = '\u0000new'

function selectable(c: SshImportCandidate): boolean {
  return !c.alreadyAdded && !c.gitOnly
}

export function SshImportTab({
  candidates,
  nonAsciiHosts,
  allGroups,
  onCancel,
  onImported,
}: {
  candidates: SshImportCandidate[]
  /** Hosts of the config that cannot be offered, as their name is not ASCII. */
  nonAsciiHosts: string[]
  allGroups: string[]
  onCancel: () => void
  onImported: (ids: string[]) => void
}) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(candidates.filter(selectable).map((c) => c.alias)),
  )
  const [group, setGroup] = useState('')
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [production, setProduction] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const ordered = useMemo(
    () => [...candidates].sort((a, b) => Number(!selectable(a)) - Number(!selectable(b))),
    [candidates],
  )
  const addable = candidates.filter(selectable)
  const allOn = addable.length > 0 && addable.every((c) => selected.has(c.alias))

  const toggle = (alias: string): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(alias)) next.delete(alias)
      else next.add(alias)
      return next
    })
  }

  const submit = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const picked = candidates.filter((c) => selectable(c) && selected.has(c.alias))
      const { imported } = await scope.api.sshVault.importServers(picked, {
        ...(group.trim() ? { group: group.trim() } : {}),
        tier: production ? 'production' : 'standard',
        signIn: 'ssh_config',
      })
      onImported(imported.map((s) => s.id))
    } catch (err) {
      setError(formatSshDialogError(err))
      setBusy(false)
    }
  }

  return (
    <>
      <div className="ss-import-head">
        <span>
          {t('sshServers.importTab.found', { total: candidates.length, selected: selected.size })}
        </span>
        <button
          type="button"
          className="ss-link"
          disabled={busy || addable.length === 0}
          onClick={() => setSelected(allOn ? new Set() : new Set(addable.map((c) => c.alias)))}
        >
          {allOn ? t('sshServers.importTab.selectNone') : t('sshServers.importTab.selectAll')}
        </button>
      </div>
      <div className="ss-cards" role="listbox" aria-multiselectable="true">
        {ordered.map((c) => {
          const can = selectable(c)
          const on = can && selected.has(c.alias)
          const reason = c.alreadyAdded
            ? t('sshServers.importTab.added')
            : c.gitOnly
              ? t('sshServers.importTab.gitOnly')
              : null
          return (
            <div
              key={c.alias}
              role="option"
              aria-selected={on}
              aria-disabled={!can || undefined}
              tabIndex={can ? 0 : -1}
              className="ss-card"
              data-on={on || undefined}
              data-off={!can || undefined}
              onClick={() => can && !busy && toggle(c.alias)}
              onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
                if (!can || busy) return
                if (e.key === ' ' || e.key === 'Enter') {
                  e.preventDefault()
                  toggle(c.alias)
                }
              }}
            >
              <span className="ss-card__text">
                <b>{c.alias}</b>
                <small className="ss-addr">
                  {formatServerAddress(c)}
                  {c.jumpAlias ? ` · ${t('sshServers.row.via', { jump: c.jumpAlias })}` : ''}
                </small>
              </span>
              {reason ? (
                <span className="ss-card__reason">{reason}</span>
              ) : (
                on && (
                  <span className="ss-card__check" aria-hidden>
                    <Icon icon={Tick02Icon} size={11} />
                  </span>
                )
              )}
            </div>
          )
        })}
      </div>
      {nonAsciiHosts.length > 0 && (
        <small className="ss-field__hint">
          {t('sshServers.importTab.nonAscii', {
            count: nonAsciiHosts.length,
            names:
              nonAsciiHosts.slice(0, 3).join(t('sshServers.importTab.nameSeparator')) +
              (nonAsciiHosts.length > 3 ? '\u2026' : ''),
          })}
        </small>
      )}
      <div className="ss-import-opts">
        <div className="ss-field">
          <span>{t('sshServers.importTab.group')}</span>
          {creatingGroup ? (
            <input
              type="text"
              autoFocus
              value={group}
              maxLength={48}
              disabled={busy}
              aria-label={t('sshServers.importTab.group')}
              placeholder={t('sshServers.more.newGroupPlaceholder')}
              onChange={(e) => setGroup(e.target.value.replace(/[^A-Za-z0-9._\-\p{L}\p{N}]/gu, ''))}
              onBlur={() => {
                if (!group.trim()) setCreatingGroup(false)
              }}
              className={SSH_INPUT_CLASS}
            />
          ) : (
            <SshSelect
              value={group}
              ariaLabel={t('sshServers.importTab.group')}
              disabled={busy}
              triggerClassName="w-full"
              options={[
                { value: '', label: t('sshServers.more.noGroup') },
                ...allGroups.map((g) => ({ value: g, label: g })),
                { value: NEW_GROUP, label: t('sshServers.more.newGroup') },
              ]}
              onValueChange={(v) => {
                if (v === NEW_GROUP) {
                  setGroup('')
                  setCreatingGroup(true)
                } else setGroup(v)
              }}
            />
          )}
        </div>
        <div className="ss-switchline">
          <span>
            <b>{t('sshServers.importTab.production')}</b>
            <small>{t('sshServers.more.productionHint')}</small>
          </span>
          <SettingSwitch
            label={t('sshServers.importTab.production')}
            checked={production}
            disabled={busy}
            onChange={setProduction}
          />
        </div>
      </div>
      {error && (
        <div className="k-alert ss-form-error" data-tone="red" role="alert">
          <Icon icon={Alert02Icon} size={16} />
          <span className="k-alert__body">
            <small>{error}</small>
          </span>
        </div>
      )}
      <DialogFooter className="ss-dialog-footer">
        <span className="ss-foot-note">{t('sshServers.importTab.foot')}</span>
        <span className="ss-dialog-btns">
          <Button type="button" variant="outline" size="md" disabled={busy} onClick={onCancel}>
            {t('sshServers.actions.cancel')}
          </Button>
          <Button
            type="button"
            size="md"
            disabled={busy || selected.size === 0}
            onClick={() => void submit()}
          >
            {busy && <Spinner data-icon="inline-start" />}
            {t('sshServers.importTab.submit', { count: selected.size })}
          </Button>
        </span>
      </DialogFooter>
    </>
  )
}
