// Getting a local MCP server from outside the Marketplace: its button, with the dialog that shows
// what it runs and takes the values it needs.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { CatalogServer } from '@shared/marketplace'
import { Button } from '@renderer/components/affect/button'
import { useInstalling } from './hooks'
import { ServerDialog } from './use-sign-in'

export function InstallButton({ server }: { server: CatalogServer }) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)
  const busy = useInstalling(server.id)
  return (
    <>
      <Button loading={busy} onClick={() => setOpen(true)}>
        {t(busy ? 'market.is.installing' : 'market.do.install')}
      </Button>
      {open && <ServerDialog server={server} open onOpenChange={setOpen} />}
    </>
  )
}
