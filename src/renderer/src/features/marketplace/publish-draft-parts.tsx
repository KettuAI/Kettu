// What only a draft's page shows of the version it prepares: how it differs from the one people
// have, what a theme's checks found, and the files that go up.

import type { ReactNode } from 'react'
import {
  File02Icon,
  GithubIcon,
  LockKeyIcon,
  PencilEdit02Icon,
  Shield01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PublishPlan } from '@shared/agent-host'
import type { PublishThemeCheckSummary } from '@shared/market-inspect'
import type { MineListing } from '@shared/market-publish'
import type { MarketPublishAsk } from '@shared/thread'
import { bytes } from '@renderer/lib/format'
import { MarketDialog, MarketDialogBody, MarketDialogFoot, MarketDialogHead } from './market-dialog'
import { MarketButton, Shelf, Tray, TrayLine } from './market-ui'
import { CheckMark } from './publish-parts'
import { problemLine } from './publish-review-model'
import { listed } from './publish-words'

/** How a new version differs from the one people have now. */
export function CompareShelf({
  ask,
  plan,
  listing,
  follows,
  onFiles,
}: {
  ask: MarketPublishAsk
  plan: PublishPlan | null
  listing: MineListing | null
  /** The listing's text comes from its repository. */
  follows: boolean
  onFiles: () => void
}) {
  const { t } = useTranslation('marketplace')
  const before = listing?.versions.find((each) => each.version === ask.previous)?.permissions
  const after = ask.plugin?.permissions
  const added = after?.filter((each) => !before?.includes(each)) ?? []
  const removed = before?.filter((each) => !after?.includes(each)) ?? []
  const joiner = t('publishPage.version.joiner')
  const permissions =
    before && after
      ? [
          added.length > 0 && t('publishPage.version.permissionsAdded', { list: listed(added) }),
          removed.length > 0 &&
            t('publishPage.version.permissionsRemoved', { list: listed(removed) }),
        ]
          .filter(Boolean)
          .join(joiner) || t('publishPage.version.permissionsSame')
      : null
  const github = plan?.github
  const commit = github?.commit?.slice(0, 7)
  return (
    <Shelf
      title={
        ask.previous
          ? t('publishPage.version.against', { version: ask.previous })
          : t('publishPage.version.files')
      }
    >
      <Tray>
        <TrayLine
          icon={File02Icon}
          title={t('publishPage.version.filesRow')}
          line={
            ask.changes === null
              ? t('publishPage.version.filesUnknown', { count: ask.files.length })
              : ask.changes.length === 0
                ? t('publishFlow.review.noChanges')
                : ask.changes
                    .slice(0, 4)
                    .map((change) =>
                      t(`publishPage.version.change.${change.status}`, {
                        path: change.path,
                        added: change.added ?? 0,
                        removed: change.removed ?? 0,
                      }),
                    )
                    .join(joiner)
          }
        >
          <MarketButton look="quiet" onClick={onFiles}>
            {t('published.listing.viewFiles')}
          </MarketButton>
        </TrayLine>
        {commit && (
          <TrayLine
            icon={GithubIcon}
            title={t('publishPage.version.sourceRow')}
            line={
              github?.tag
                ? t('publishPage.version.sourceRelease', { tag: github.tag, commit })
                : t('publishPage.version.sourceCommit', { commit })
            }
          />
        )}
        {permissions && (
          <TrayLine
            icon={LockKeyIcon}
            title={t('publishPage.version.permissionsRow')}
            line={permissions}
          />
        )}
        <TrayLine
          icon={PencilEdit02Icon}
          title={t('publishPage.version.textRow')}
          line={t(follows ? 'publishPage.version.textFollows' : 'publishPage.version.textKept')}
        />
        <TrayLine
          icon={Shield01Icon}
          title={t('publishPage.version.reviewRow')}
          line={t(
            ask.visibility === 'private'
              ? 'publishPage.version.reviewPrivate'
              : 'publishPage.version.reviewPublic',
          )}
        />
      </Tray>
    </Shelf>
  )
}

/** What the host found in a theme's files. */
export function ThemeChecksShelf({ theme }: { theme: PublishThemeCheckSummary }) {
  const { t } = useTranslation('marketplace')
  const [only] = theme.modes
  const modes =
    theme.modes.length === 2 ? t('themes.modesBoth') : only ? t(`themes.modeOnly.${only}`) : null
  const contrast = theme.contrastIssues > 0
  return (
    <Shelf title={t('publishFlow.review.themeChecks')}>
      <Tray>
        <TrayLine
          icon={<CheckMark state="ok" />}
          title={t('redesign.publish.themeCheck.manifestTitle')}
          line={t(
            theme.hasCss
              ? 'redesign.publish.themeCheck.manifestWithCss'
              : 'redesign.publish.themeCheck.manifestSafe',
          )}
        />
        <TrayLine
          icon={<CheckMark state={contrast ? 'info' : 'ok'} />}
          title={t('redesign.publish.themeCheck.assetsTitle')}
          line={[
            modes,
            t('redesign.publish.themeCheck.fontsCount', { count: theme.fontCount }),
            t('redesign.publish.themeCheck.imagesCount', { count: theme.imageCount }),
            contrast
              ? t('redesign.publish.themeCheck.contrastWarn', { count: theme.contrastIssues })
              : t('redesign.publish.themeCheck.contrastOk'),
          ]
            .filter(Boolean)
            .join(' · ')}
        />
        <TrayLine
          icon={<CheckMark state="ok" />}
          title={t('redesign.publish.themeCheck.optionsTitle')}
          line={
            theme.optionsCount > 0
              ? t('redesign.publish.themeCheck.optionsCount', { count: theme.optionsCount })
              : t('redesign.publish.themeCheck.optionsNone')
          }
        />
        {theme.hints && theme.hints.length > 0 && (
          <TrayLine
            icon={<CheckMark state="info" />}
            title={t('redesign.publish.themeCheck.hintsTitle')}
            line={theme.hints.map((hint, at) => (
              <span key={at} className="block">
                {problemLine(hint)}
              </span>
            ))}
          />
        )}
      </Tray>
    </Shelf>
  )
}

/** The files a version uploads, with their sizes. */
export function UploadsDialog({
  open,
  onOpenChange,
  tile,
  ask,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  tile: ReactNode
  ask: MarketPublishAsk
}) {
  const { t } = useTranslation(['marketplace', 'session'])
  return (
    <MarketDialog open={open} onOpenChange={onOpenChange} width="wide">
      <MarketDialogHead
        tile={tile}
        title={t('marketplace:published.dialogs.files.title', {
          name: ask.item.name,
          version: ask.version ?? '',
        })}
        line={t('session:marketPublish.filesSize', {
          count: ask.files.length,
          size: bytes(ask.bytes),
        })}
      />
      <MarketDialogBody>
        <ul className="mkt-files" data-selectable="">
          {ask.files.map((file) => (
            <li key={file.path}>
              <code>{file.path}</code>
              <small>{bytes(file.size)}</small>
            </li>
          ))}
        </ul>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={() => onOpenChange(false)}>
          {t('marketplace:market.do.close')}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}
