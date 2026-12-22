// What shows once a version is published: that it is live, or held for review, with the link to
// share it and the way to its page.

import { Clock01Icon, Copy01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PublishResult } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Dialog } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { SettingsDialogContent } from '@renderer/features/settings/settings-dialog'
import { FindingsList } from './published-findings'
import { usePublishedIcon } from './published-hooks'
import { listingSubject } from './published-model'
import { ItemTile } from './tiles'

/** The listing's page on the public site, with and without the scheme. */
function shareAddress(result: Pick<PublishResult, 'handle' | 'slug'>): {
  full: string
  shown: string
} {
  const shown = `kettu.sh/marketplace/@${result.handle}/${result.slug}`
  return { full: `https://${shown}`, shown }
}

export function PublishLiveDialog({
  result,
  version,
  onDone,
  onView,
  more = false,
}: {
  result: PublishResult
  /** The version that was published, which a held one is not yet. */
  version: string
  onDone: () => void
  onView: () => void
  /** Another picked item is reviewed next, which Done goes on to. */
  more?: boolean
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const icon = usePublishedIcon(result.id)
  const held = result.held !== undefined
  const findings = held
    ? (result.versions.find((item) => item.version === result.held)?.findings ?? [])
    : []
  const shared = !held && result.visibility === 'public'
  const address = shareAddress(result)
  const section =
    result.kind === 'skill'
      ? t('marketplace:sections.skills')
      : result.kind === 'workflow'
        ? t('marketplace:sections.workflow')
        : result.kind === 'mcp-server'
          ? t('marketplace:sections.mcp')
          : result.kind === 'theme' || result.kind === 'avatar-pack'
            ? t('marketplace:page.tabs.themes')
            : t('marketplace:sections.plugins')

  const copy = () => {
    void navigator.clipboard?.writeText(address.full).then(() => {
      toast(t('marketplace:redesign.publish.linkCopied'), undefined, { tone: 'success' })
    })
  }

  return (
    <Dialog protected surface="publish" open onOpenChange={(open) => !open && onDone()}>
      <SettingsDialogContent className="pf-live">
        <div className="pf-live__body">
          <span className="pf-live__mark">
            <ItemTile subject={listingSubject(result, icon)} size="big" />
            <span className="pf-live__badge" data-held={held || undefined} aria-hidden="true">
              <Icon icon={held ? Clock01Icon : Tick02Icon} size={13} />
            </span>
          </span>
          <h2>
            {held
              ? t('marketplace:publishFlow.live.heldTitle', { name: result.name })
              : t('marketplace:publishFlow.live.title', { name: result.name })}
          </h2>
          <p data-selectable="">
            {held
              ? t('marketplace:publishFlow.live.heldBody', { version: result.held })
              : result.visibility === 'private'
                ? t('marketplace:publishFlow.live.privateBody', { version })
                : t('marketplace:publishFlow.live.body', { version, section })}
          </p>
          {held && findings.length > 0 && (
            <div className="pf-live__findings">
              <FindingsList findings={findings} compact />
            </div>
          )}
          {shared && (
            <div className="pf-live__link">
              <code data-selectable="">{address.shown}</code>
              <button
                type="button"
                aria-label={t('marketplace:redesign.publish.copyLink')}
                onClick={copy}
              >
                <Icon icon={Copy01Icon} size={15} />
              </button>
            </div>
          )}
          <div className="pf-live__acts">
            {more ? (
              <Button size="md" variant="primary" onClick={onDone}>
                {t('marketplace:publishFlow.live.next')}
              </Button>
            ) : (
              <>
                <Button size="md" variant="secondary" onClick={onDone}>
                  {t('marketplace:redesign.common.done')}
                </Button>
                <Button size="md" variant="primary" onClick={onView}>
                  {t('marketplace:redesign.publish.viewListing')}
                </Button>
              </>
            )}
          </div>
        </div>
      </SettingsDialogContent>
    </Dialog>
  )
}
