// "More options" of the Add and Edit dialogs: jump host, group and production, collapsed by
// default, with a summary of what is inside.

import { useState } from 'react'
import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  MAX_SSH_JUMP_HOPS,
  sshServerDisplayName,
  validateJumpChain,
  type ManagedSshServer,
} from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import { SettingSwitch } from '../controls'
import { SSH_INPUT_CLASS } from './ssh-login-draft'
import { SshSelect } from './ssh-select'

const NEW_GROUP = '\u0000new'

export function SshMoreOptions({
  open,
  onOpenChange,
  servers,
  editingId,
  allGroups,
  jumpServerId,
  onJumpChange,
  group,
  onGroupChange,
  production,
  onProductionChange,
  disabled,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  servers: ManagedSshServer[]
  editingId?: string
  allGroups: string[]
  jumpServerId: string
  onJumpChange: (id: string) => void
  group: string
  onGroupChange: (group: string) => void
  production: boolean
  onProductionChange: (production: boolean) => void
  disabled?: boolean
  /** Rows only the Edit dialog has, such as the host key. */
  children?: React.ReactNode
}) {
  const { t } = useTranslation('settings')
  const [creating, setCreating] = useState(false)
  const jumpOptions = servers.filter(
    (s) => s.id !== editingId && !validateJumpChain(servers, editingId, s.id),
  )
  const groupOptions = [...new Set([...allGroups, ...(group ? [group] : [])])]

  return (
    <div className="ss-more" data-open={open || undefined}>
      <button
        type="button"
        className="ss-more__toggle"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        <Icon icon={ArrowRight01Icon} size={13} />
        <span>{t('sshServers.more.title')}</span>
        {!open && <small>· {t('sshServers.more.summary')}</small>}
      </button>
      {open && (
        <div className="ss-more__body">
          <div className="ss-field">
            <span>{t('sshServers.more.jump')}</span>
            <SshSelect
              value={jumpServerId}
              ariaLabel={t('sshServers.more.jump')}
              disabled={disabled}
              triggerClassName="w-full"
              options={[
                { value: '', label: t('sshServers.more.direct') },
                ...jumpOptions.map((s) => ({ value: s.id, label: sshServerDisplayName(s) })),
              ]}
              onValueChange={onJumpChange}
            />
            <small className="ss-field__hint">
              {t('sshServers.more.jumpHint', { count: MAX_SSH_JUMP_HOPS })}
            </small>
          </div>
          <div className="ss-field">
            <span>{t('sshServers.more.group')}</span>
            {creating ? (
              <input
                type="text"
                autoFocus
                value={group}
                maxLength={48}
                disabled={disabled}
                aria-label={t('sshServers.more.group')}
                placeholder={t('sshServers.more.newGroupPlaceholder')}
                onChange={(e) =>
                  onGroupChange(e.target.value.replace(/[^A-Za-z0-9._\-\p{L}\p{N}]/gu, ''))
                }
                onBlur={() => {
                  if (!group.trim()) setCreating(false)
                }}
                className={SSH_INPUT_CLASS}
              />
            ) : (
              <SshSelect
                value={group}
                ariaLabel={t('sshServers.more.group')}
                disabled={disabled}
                triggerClassName="w-full"
                options={[
                  { value: '', label: t('sshServers.more.noGroup') },
                  ...groupOptions.map((g) => ({ value: g, label: g })),
                  { value: NEW_GROUP, label: t('sshServers.more.newGroup') },
                ]}
                onValueChange={(v) => {
                  if (v === NEW_GROUP) {
                    onGroupChange('')
                    setCreating(true)
                  } else {
                    onGroupChange(v)
                  }
                }}
              />
            )}
          </div>
          <div className="ss-switchline">
            <span>
              <b>{t('sshServers.more.production')}</b>
              <small>{t('sshServers.more.productionHint')}</small>
            </span>
            <SettingSwitch
              label={t('sshServers.more.production')}
              checked={production}
              disabled={disabled}
              onChange={onProductionChange}
            />
          </div>
          {children}
        </div>
      )}
    </div>
  )
}
