// The dialog that asks to install and approve a workflow: the steps the user approves, read from the
// listing's own file without installing anything.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useHostScope } from '@renderer/stores/host-scope'
import type { MarketplaceTab } from '@renderer/stores/view'
import {
  DialogPart,
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { listingMaker } from './makers'
import { StepsPicture } from './market-pictures'
import { MarketButton } from './market-ui'
import { communitySubject } from './tile-art'
import { ItemTile } from './tiles'
import { useListingText } from './use-item-text'
import { addCommunityWorkflow } from './workflow-actions'
import { localSteps, listedFlow, useListingFlow, type Listed } from './listing-flow'

/** Asks to install a workflow, which approves its steps in the same act. */
export function InstallFlowDialog({
  item,
  tab,
  open,
  onOpenChange,
}: {
  item: Listed
  tab?: MarketplaceTab
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [busy, setBusy] = useState(false)
  return (
    <MarketDialog
      surface="install"
      width="wide"
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next)
      }}
    >
      <InstallFlowForm item={item} tab={tab} onBusy={setBusy} onDone={() => onOpenChange(false)} />
    </MarketDialog>
  )
}

function InstallFlowForm({
  item,
  tab,
  onBusy,
  onDone,
}: {
  item: Listed
  tab?: MarketplaceTab
  onBusy: (busy: boolean) => void
  onDone: () => void
}) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const flow = useListingFlow(item)
  const { name } = useListingText(item, { workflow: flow.workflow })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const steps = flow.workflow ? localSteps(flow.workflow, i18n.language) : listedFlow(item)
  const install = async () => {
    setBusy(true)
    onBusy(true)
    setError(null)
    const outcome = await addCommunityWorkflow(scope, item, {
      tab,
      stay: true,
      approve: true,
      silentError: true,
      onError: setError,
    })
    setBusy(false)
    onBusy(false)
    if (outcome !== 'failed') onDone()
  }
  return (
    <>
      <MarketDialogHead
        tile={<ItemTile subject={communitySubject({ ...item, icon: null })} />}
        title={t('market.get.title', { name })}
        line={[listingMaker(item).name, t('market.one.workflow'), item.version]
          .filter(Boolean)
          .join(' · ')}
      />
      <MarketDialogBody>
        {steps.length > 0 && (
          <DialogPart label={t('market.get.steps')}>
            <StepsPicture steps={steps} />
          </DialogPart>
        )}
        <p>{t('market.get.stepsLine')}</p>
        <MarketDialogError>{error}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton disabled={busy} onClick={onDone}>
          {t('market.do.cancel')}
        </MarketButton>
        <MarketButton look="main" deed="get" busy={busy} onClick={() => void install()}>
          {t(busy ? 'market.is.installing' : 'market.do.installAndApprove')}
        </MarketButton>
      </MarketDialogFoot>
    </>
  )
}
