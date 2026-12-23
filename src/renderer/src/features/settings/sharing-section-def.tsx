// Settings, Sharing as data.

import { useEffect, useMemo } from 'react'
import { Share08Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { mediumAgo } from '@renderer/lib/format'
import { useHostContext, useHostHas } from '@renderer/lib/host-features'
import { artifactListShown, useArtifactsStore } from '@renderer/stores/artifacts'
import { useHostScope } from '@renderer/stores/host-scope'
import { useViewStore } from '@renderer/stores/view'
import { useCloudOffHere } from './use-cloud-off-here'
import {
  AutoPublishSwitch,
  KettuSharingAccount,
  KettuStorage,
  NoSharing,
  PublishedRow,
  SharingAccount,
  SharingPending,
} from './sharing-section'
import type { RowDef, SectionDef } from './model'
import { UnlinkedRow } from './unlinked-pages'
import { group } from './section-group'

/** Each published artifact's title, read while there are published pages to name. */
function usePublishedTitles(some: boolean): ReadonlyMap<string, string> {
  useEffect(() => {
    if (!some) return
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [some])
  const list = useArtifactsStore((s) => s.list)
  const deleted = useArtifactsStore((s) => s.deleted)
  return useMemo(
    () => new Map([...(deleted ?? []), ...(list ?? [])].map((item) => [item.id, item.title])),
    [list, deleted],
  )
}

export function useSharingSection(): SectionDef {
  const { t } = useTranslation('settings')
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'artifacts')
  const { hostId, sharing } = useHostScope()
  const { useSharingStore } = sharing
  const account = useSharingStore((s) => s.status?.cloudflare ?? null)
  const kettu = useSharingStore((s) => s.status?.kettu.account ?? null)
  const pages = useSharingStore(useShallow((s) => s.status?.published ?? []))
  const unlinked = useSharingStore(useShallow((s) => s.status?.unlinked ?? []))
  const unanswered = useSharingStore((s) => (s.status?.unanswered?.length ?? 0) > 0)
  const onHost = useHostContext()
  const blocked = useSharingStore(useShallow((s) => s.status?.auto.blocked ?? []))
  // 仅在分享设置页激活时请求产物标题列表。
  const titles = usePublishedTitles(active && hostId === null && pages.length > 0)
  const shares = useHostHas('sharing')
  const cloudOff = useCloudOffHere()
  const base = {
    id: 'sharing' as const,
    title: t('sections.sharing'),
    description: t('pages.sharing'),
    icon: Share08Icon,
  }
  // A host that publishes nothing, as the daemon, says so in place of the account and the pages.
  if (shares !== true) {
    return {
      ...base,
      rows: [
        {
          id: 'cloudflare',
          setting: 'sharing.cloudflare',
          description: shares === false ? t('sharing.none.title') : null,
          searchOnly: true,
          render: () => null,
        },
      ],
      footer: shares === false ? <NoSharing /> : <SharingPending />,
    }
  }
  const rows: RowDef[] = []
  // Self-hosted, nothing publishes to Kettu, so only the own Cloudflare account and the pages show.
  if (!cloudOff) {
    const kettuGroup = group('kettu', t('sharing.groups.kettu'))
    const full = blocked.filter((entry) => entry.reason === 'storage_full').length
    const large = blocked.length - full
    rows.push(
      {
        id: 'kettu',
        setting: 'sharing.kettu',
        // Not the email, which search results would show past Hide account.
        description: kettu ? null : undefined,
        group: kettuGroup,
        layout: 'custom',
        render: () => <KettuSharingAccount />,
      },
      {
        id: 'auto',
        setting: 'sharing.auto',
        description: [
          t('sharing.auto.description'),
          ...(full > 0 ? [t('sharing.auto.blockedFull', { count: full })] : []),
          ...(large > 0 ? [t('sharing.auto.blockedLarge', { count: large })] : []),
        ].join(' '),
        group: kettuGroup,
        render: () => <AutoPublishSwitch />,
      },
    )
    if (kettu) {
      rows.push({
        id: 'kettu-storage',
        setting: 'sharing.kettu-storage',
        group: kettuGroup,
        render: () => <KettuStorage />,
      })
    }
  }
  const published: RowDef[] = []
  if (pages.length > 0) {
    const list = group('published', t('sharing.groups.published'), { count: pages.length })
    published.push(
      ...pages.map((page): RowDef => {
        const title = titles.get(page.id)
        return {
          id: `published-${page.id}`,
          setting: 'sharing.published',
          item: {
            name: title ?? page.url,
            description: title
              ? page.url
              : t('sharing.published.version', {
                  version: page.version,
                  ago: mediumAgo(page.publishedAt),
                }),
          },
          group: list,
          layout: 'custom',
          render: () => <PublishedRow page={page} title={title} />,
        }
      }),
    )
  }
  const cloudflare: RowDef = {
    id: 'cloudflare',
    setting: 'sharing.cloudflare',
    description: account ? `${account.subdomain}.workers.dev` : t('sharing.account.description'),
    group: group('cloudflare', t('sharing.groups.account')),
    layout: 'custom',
    render: () => <SharingAccount />,
  }
  if (pages.length === 0) {
    published.push({
      id: 'published-empty',
      setting: 'sharing.published',
      group: group('published', t('sharing.groups.published')),
      layout: 'custom',
      render: () => (
        <p className="ui-ss-empty">
          {t(unanswered ? 'sharing.published.unanswered' : 'sharing.published.empty')}
        </p>
      ),
    })
  }
  if (unlinked.length > 0) {
    const list = group('unlinked', t('sharing.unlinked.title'), {
      count: unlinked.length,
      description: t('sharing.unlinked.description', onHost),
    })
    published.push(
      ...unlinked.map((page): RowDef => ({
        id: `unlinked-${page.ref}`,
        setting: 'sharing.published',
        item: { name: page.url, description: t('sharing.unlinked.title') },
        group: list,
        layout: 'custom',
        render: () => <UnlinkedRow page={page} />,
      })),
    )
  }
  // Cloudflare account only shows in local mode (when Kettu cloud is off).
  if (cloudOff) rows.push(cloudflare, ...published)
  else rows.push(...published)
  return { ...base, rows }
}
