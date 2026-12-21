// Delete asks first, in a popover anchored to the button that asked, saying whether the server's
// login goes with it.

import { useState } from 'react'
import { Delete02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { serverSignInMode, sshServerDisplayName, type ManagedSshServer } from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button as IconButton } from '@renderer/components/affect/button'
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import type { SshCredentialMeta } from '@shared/ssh-vault'

export function SshDeleteConfirm({
  server,
  credentials,
  usage,
  onConfirm,
  variant = 'icon',
  disabled,
}: {
  server: ManagedSshServer
  credentials: SshCredentialMeta[]
  usage: Map<string, ManagedSshServer[]>
  onConfirm: () => void
  variant?: 'icon' | 'button'
  disabled?: boolean
}) {
  const { t } = useTranslation('settings')
  const [open, setOpen] = useState(false)
  const name = sshServerDisplayName(server)
  const credId = serverSignInMode(server) === 'ssh_config' ? undefined : server.credentialId
  const cred = credId ? credentials.find((c) => c.id === credId) : undefined
  const others = credId ? (usage.get(credId) ?? []).filter((s) => s.id !== server.id) : []
  const loginWord =
    cred?.authType === 'managed_password'
      ? t('sshServers.deleteConfirm.password')
      : t('sshServers.deleteConfirm.key')
  const body = !cred
    ? t('sshServers.deleteConfirm.bodyPlain')
    : others.length > 0
      ? t('sshServers.deleteConfirm.bodyShared', {
          other: others.slice(0, 2).map(sshServerDisplayName).join('、'),
          login: loginWord,
        })
      : t('sshServers.deleteConfirm.bodyOwn', { login: loginWord })

  const label = t('sshServers.actions.remove')
  const triggerButton =
    variant === 'icon' ? (
      <IconButton
        variant="ghost"
        size="md"
        className="k-danger-icon"
        aria-label={label}
        disabled={disabled}
        icon={<Icon icon={Delete02Icon} size={14} />}
      />
    ) : (
      <button type="button" className="ui-sg-danger" disabled={disabled}>
        {t('sshServers.deleteConfirm.deleteServer')}
      </button>
    )

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {variant === 'icon' ? (
        <Tooltip>
          <TooltipTrigger render={<PopoverTrigger render={triggerButton} />} />
          <TooltipContent>{label}</TooltipContent>
        </Tooltip>
      ) : (
        <PopoverTrigger render={triggerButton} />
      )}
      <PopoverContent align="end" side="bottom" className="ss-confirm">
        <b>{t('sshServers.deleteConfirm.title', { name })}</b>
        <p>{body}</p>
        <span className="ss-confirm__btns">
          <Button type="button" variant="outline" size="sm" onClick={() => setOpen(false)}>
            {t('sshServers.actions.cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            autoFocus
            onClick={() => {
              setOpen(false)
              onConfirm()
            }}
          >
            {t('sshServers.deleteConfirm.delete')}
          </Button>
        </span>
      </PopoverContent>
    </Popover>
  )
}
