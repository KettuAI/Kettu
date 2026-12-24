// Under a server whose host key on another synced computer is not the one trusted here: both stay as
// they are until the user says which one is right.

import { AlertCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ManagedSshServer } from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import { Trans } from '@renderer/components/trans'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useConfigSyncStore } from '@renderer/stores/config-sync'
import { useHostScope } from '@renderer/stores/host-scope'
import { SetButton } from '../controls'

export function SshSyncedKeyNotice({ server }: { server: ManagedSshServer }) {
  const { t } = useTranslation('settings')
  // The sync of this computer says nothing about the servers of another one.
  const syncedHere = useHostScope().hostId === null && !isWeb
  const conflict = useConfigSyncStore((s) =>
    syncedHere
      ? s.state?.conflicts.find((c) => c.hostKeys && c.itemId === `ssh-bookmark:${server.id}`)
      : undefined,
  )
  const busy = useConfigSyncStore((s) => s.busy === `conflict:${conflict?.id}`)
  const resolveConflict = useConfigSyncStore((s) => s.resolveConflict)
  const here = server.hostKey?.fingerprint
  if (!conflict?.hostKeys || !here || here === conflict.hostKeys.remote) return null

  const choose = (strategy: 'local' | 'remote'): void => {
    void resolveConflict(conflict.id, strategy).catch((error: unknown) =>
      toast(errorMessage(error)),
    )
  }

  return (
    <div className="ss-fix">
      <div className="k-alert ss-alert-stack" data-tone="amber">
        <Icon icon={AlertCircleIcon} size={18} />
        <span className="k-alert__body">
          <b>{t('sshServers.syncedKey.title')}</b>
          <small>
            <Trans
              i18nKey="sshServers.syncedKey.body"
              ns="settings"
              values={{
                here,
                there: conflict.hostKeys.remote,
                device: conflict.remoteDeviceName || t('sync.pending.unnamedComputer'),
              }}
              components={{
                code1: <code className="ss-code" data-selectable="" />,
                code2: <code className="ss-code" data-selectable="" />,
              }}
            />
          </small>
        </span>
        <span className="ss-acts">
          <SetButton
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => choose('local')}
          >
            {t('sshServers.syncedKey.keep')}
          </SetButton>
          <SetButton
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => choose('remote')}
          >
            {t('sshServers.syncedKey.take')}
          </SetButton>
        </span>
      </div>
    </div>
  )
}
