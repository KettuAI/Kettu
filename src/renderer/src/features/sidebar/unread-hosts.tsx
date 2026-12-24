import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { retryLists, useListReads } from '@renderer/app/list-reads'
import { Button } from '@renderer/components/ui/button'
import { useHostLabel } from './host-label'

/** The shown hosts whose lists could not be read, above what was read of them before. */
export function UnreadHosts({ hosts }: { hosts: readonly (string | null)[] }) {
  const failed = useListReads((s) => s.failed)
  return hosts
    .filter((hostId) => failed[hostId ?? ''])
    .map((hostId) => (
      <UnreadHost
        key={hostId ?? ''}
        hostId={hostId}
        sessions={failed[hostId ?? '']!.includes('lists')}
      />
    ))
}

function UnreadHost({ hostId, sessions }: { hostId: string | null; sessions: boolean }) {
  const { t } = useTranslation(['sidebar', 'common'])
  const name = useHostLabel(hostId)
  const [trying, setTrying] = useState(false)
  const retry = () => {
    setTrying(true)
    void retryLists(hostId).finally(() => setTrying(false))
  }
  return (
    <div role="status" className="ui-as-side__empty flex flex-col items-start gap-2">
      <p>{sessions ? t('hosts.unread', { name }) : t('hosts.unreadAgents', { name })}</p>
      <Button variant="outline" size="xs" disabled={trying} onClick={retry}>
        {t('common:actions.retry')}
      </Button>
    </div>
  )
}
