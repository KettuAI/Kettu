// What shows once a version is published: that it is live, or held for review, with the link to
// share it and the way to its page.

import { Clock01Icon, Copy01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PublishResult } from '@shared/market-publish'
import { marketplaceShareUrl } from '@shared/marketplace-links'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Dialog } from '@renderer/components/ui/dialog'
import { useCopied } from '@renderer/features/session/entries/use-copied'
import { SettingsDialogContent } from '@renderer/features/settings/settings-dialog'
import { FindingsList } from './published-findings'
import { usePublishedIcon } from './published-hooks'
import { listingSubject } from './published-model'
import { ItemTile } from './tiles'

export function PublishLiveDialog({
  result,
  version,
  minKettuVersion = null,
  onDone,
  onView,
  more = false,
}: {
  result: PublishResult
  /** The version that was published, which a held one is not yet. */
  version: string
  /** Minimum Kettu version required by this version (e.g. workflow with `limits.parallel`). */
  minKettuVersion?: string | null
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
  const byLink = result.visibility === 'link'
  const link = held ? null : marketplaceShareUrl(result.shareUrl)
  const [copied, copy] = useCopied()
  const section =
    result.kind === 'skill'
      ? t('marketplace:sections.skills')
      : result.kind === 'workflow'
        ? t('marketplace:sections.workflow')
        : result.kind === 'mcp-server'
          ? t('marketplace:sections.mcp')
          : result.kind === 'theme' || result.kind === 'avatar-pack'
            ? t('marketplace:page.tabs.themes')
            : result.kind === 'card'
              ? t('marketplace:page.tabs.cards')
              : t('marketplace:sections.plugins')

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
              : t(
                  result.visibility === 'public'
                    ? 'marketplace:publishFlow.live.title'
                    : 'marketplace:publishFlow.live.linkTitle',
                  { name: result.name },
                )}
          </h2>
          <p data-selectable="">
            {held
              ? t(
                  result.visibility === 'private'
                    ? 'marketplace:publishFlow.live.heldBody'
                    : 'marketplace:publishFlow.live.heldLinkBody',
                  { version: result.held },
                )
              : result.visibility === 'private'
                ? t('marketplace:publishFlow.live.privateBody', { version })
                : byLink
                  ? t('marketplace:publishFlow.live.linkBody', { version })
                  : t('marketplace:publishFlow.live.body', { version, section })}
          </p>
          {held && findings.length > 0 && (
            <div className="pf-live__findings">
              <FindingsList findings={findings} compact />
            </div>
          )}
          {link && (minKettuVersion ?? result.minKettuVersion) && (
            <p className="text-small text-secondary">
              {t('marketplace:share.workflowMinKettuInline', {
                version: minKettuVersion ?? result.minKettuVersion,
              })}
            </p>
          )}
          {link && (
            <div className="pf-live__link">
              <code data-selectable="">{link.replace(/^https:\/\//, '')}</code>
              <button type="button" data-copied={copied || undefined} onClick={() => copy(link)}>
                <Icon icon={copied ? Tick02Icon : Copy01Icon} size={15} />
                <span aria-live="polite">
                  {t(copied ? 'marketplace:share.copied' : 'marketplace:share.copy')}
                </span>
              </button>
            </div>
          )}
          <div className="pf-live__acts">
            {more ? (
              <Button size="md" variant="primary" onClick={onDone}>
                {t('marketplace:publishFlow.live.next')}
              </Button>
            ) : held ? (
              <Button size="md" variant="primary" onClick={onDone}>
                {t('marketplace:redesign.common.done')}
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
