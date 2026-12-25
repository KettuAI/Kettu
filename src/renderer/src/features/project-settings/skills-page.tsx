import { useMemo, useState } from 'react'
import { ArrowUpRight01Icon, Search01Icon, SparklesIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import { displayTitle } from '@shared/marketplace'
import type { ProjectOwnSkill } from '@shared/project-skill-view'
import { harnessOf } from '@shared/thread'
import { Button } from '@renderer/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@renderer/components/ui/input-group'
import { Switch } from '@renderer/components/ui/switch'
import { toast, undoToast } from '@renderer/components/ui/toast'
import { setSkillInProject, setSkillsInProject } from '@renderer/features/marketplace/actions'
import { useChoosableAgents } from '@renderer/features/marketplace/hooks'
import { useEnrichedInstalledSkills } from '@renderer/features/marketplace/installed-skills-model'
import { keptItemKey } from '@renderer/features/marketplace/model'
import { skillSubject } from '@renderer/features/marketplace/tile-art'
import { ItemTile } from '@renderer/features/marketplace/tiles'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { useLeave } from './leave'
import {
  Folded,
  Group,
  Lead,
  ListCard,
  LoadingRows,
  Nothing,
  Page,
  QuietButton,
  Row,
  TextButton,
} from './parts'
import { usePinnedOrder, type ProjectSkills } from './project-library'

const STACK = 4

const folderOf = (skill: ProjectOwnSkill, path = skill.folder): string =>
  path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')))

export function SkillsPage({ project, skills }: { project: Project; skills: ProjectSkills }) {
  const { t } = useTranslation('sidebar')
  const leave = useLeave()
  const scope = useHostScope()
  const hostId = hostOfPath(project.path)
  const path = hostPath(project.path)
  const { ready, summarize } = skills
  const pinned = usePinnedOrder(ready, () => summarize().managed.map(({ skill }) => skill.id))
  const summary = useMemo(() => summarize(pinned), [summarize, pinned])
  const kept = useMemo(() => summary.managed.map(({ skill }) => skill), [summary])
  const texts = useEnrichedInstalledSkills(kept).items
  const textOf = useMemo(() => new Map(texts.map((item) => [item.skill.id, item])), [texts])
  // OpenCode's one server reads the same skill folders for every project.
  const openCode = useChoosableAgents().some((agent) => harnessOf(agent.id) === 'opencode')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())

  const wanted = query.trim().toLowerCase()
  // A letter or two is in every description.
  const deep = wanted.length > 2 || /[^\x20-\x7e]/.test(wanted)
  const matches = (names: (string | undefined)[], description: string) =>
    !wanted ||
    names.some((name) => name?.toLowerCase().includes(wanted)) ||
    (deep && description.toLowerCase().includes(wanted))
  const found = summary.managed.filter(({ skill }) => {
    const text = textOf.get(skill.id)
    return matches([text?.title, skill.name, text?.publisherName], skill.description)
  })
  const usable = found.filter((item) => item.canToggle)
  const off = found.filter((item) => !item.canToggle)
  const own = summary.own.filter((skill) =>
    matches([skill.name, displayTitle(skill.name)], skill.description),
  )
  const ownFolders = [...Map.groupBy(own, (skill) => folderOf(skill)).entries()]
  const switches = summary.managed.filter((item) => item.canToggle)
  const anyOn = switches.some((item) => item.active)

  const openMarket = () =>
    leave(() => openMarketplace({ tab: 'installed', subtab: 'skills', hostId }))
  const searchMarket = (text: string) =>
    leave(() => {
      openMarketplace({ tab: 'skills', hostId })
      scope.useMarketplaceStore.setState({ query: text })
    })

  const flip = async (id: string, on: boolean) => {
    setBusy((now) => new Set(now).add(id))
    try {
      await setSkillInProject(scope, id, path, on)
    } finally {
      setBusy((now) => new Set([...now].filter((other) => other !== id)))
    }
  }
  const flipAll = async () => {
    const on = !anyOn
    const ids = switches.filter((item) => item.active !== on).map((item) => item.skill.id)
    if (!(await setSkillsInProject(scope, ids, path, on))) return
    undoToast(
      {
        title: t(on ? 'projectSettings.skills.turnedOn' : 'projectSettings.skills.turnedOff', {
          count: ids.length,
        }),
      },
      {
        label: t('projectSettings.undo'),
        onClick: () => void setSkillsInProject(scope, ids, path, !on),
      },
      { icon: SparklesIcon },
    )
  }
  const showFolder = (skill: ProjectOwnSkill) => {
    void scope.api.showItem(folderOf(skill, skill.path)).catch((error: unknown) => {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    })
  }

  if (ready && summary.managed.length === 0 && summary.own.length === 0) {
    return (
      <Page title={t('projectSettings.pages.skills')}>
        <Nothing
          icon={<Glyph icon={SparklesIcon} size={20} />}
          title={t('projectSettings.skills.none')}
          action={
            <Button
              type="button"
              variant="outline"
              size="md"
              onClick={() => leave(() => openMarketplace({ tab: 'skills', hostId }))}
            >
              {t('projectSettings.goAdd')}
            </Button>
          }
        >
          {t('projectSettings.useWhenAdded')}
        </Nothing>
      </Page>
    )
  }

  const managedRow = (item: (typeof found)[number]) => {
    const { skill, active, canToggle } = item
    const text = textOf.get(skill.id)
    const title = text?.title ?? displayTitle(skill.name)
    return (
      <Row
        key={skill.id}
        tile
        off={!active}
        data-project-skill={skill.id}
        title={skill.description}
        icon={<ItemTile subject={text?.tileSubject ?? skillSubject(skill.name)} size="compact" />}
        name={
          <button
            type="button"
            className="focus-ring"
            onClick={() =>
              leave(() =>
                openMarketplace({ item: keptItemKey('skill', skill.id), tab: 'installed', hostId }),
              )
            }
          >
            {title}
          </button>
        }
        note={text?.publisherName}
        end={
          canToggle ? (
            <>
              {item.scope === 'only-this' && (
                <span className="kettu-ps__note">{t('projectSettings.onlyHere')}</span>
              )}
              <Switch
                checked={active}
                disabled={busy.has(skill.id)}
                aria-label={title}
                onCheckedChange={(on) => void flip(skill.id, on)}
              />
            </>
          ) : (
            item.pluginDisabled && (
              <span className="kettu-ps__note">{t('projectSettings.pluginOff')}</span>
            )
          )
        }
      />
    )
  }

  return (
    <Page
      title={t('projectSettings.pages.skills')}
      action={
        <QuietButton onClick={openMarket}>
          {t('projectSettings.skills.manage')}
          <Glyph icon={ArrowUpRight01Icon} size={14} />
        </QuietButton>
      }
    >
      <Lead>
        {t('projectSettings.skills.lead')}
        {openCode && ` ${t('projectSettings.skills.openCode')}`}
      </Lead>
      {!ready ? (
        <LoadingRows />
      ) : (
        <>
          <div className="kettu-ps__bar">
            <InputGroup className="h-7 flex-1">
              <InputGroupAddon>
                <Glyph icon={Search01Icon} size={14} />
              </InputGroupAddon>
              <InputGroupInput
                value={query}
                placeholder={t('projectSettings.skills.search')}
                aria-label={t('projectSettings.skills.search')}
                spellCheck={false}
                autoComplete="off"
                className="text-control"
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape' || event.nativeEvent.isComposing || !query) return
                  event.preventDefault()
                  event.stopPropagation()
                  setQuery('')
                }}
              />
            </InputGroup>
            {!wanted && switches.length > 0 && (
              <Button type="button" variant="outline" size="md" onClick={() => void flipAll()}>
                {t(anyOn ? 'projectSettings.skills.allOff' : 'projectSettings.skills.allOn')}
              </Button>
            )}
          </div>
          {wanted && usable.length + off.length + own.length === 0 && (
            <div className="kettu-ps__card kettu-ps__no-hit">
              {t('projectSettings.skills.noMatch')}
              <Button
                type="button"
                variant="outline"
                size="md"
                className="max-w-full"
                onClick={() => searchMarket(query.trim())}
              >
                <span className="truncate">
                  {t('projectSettings.skills.searchMarket', { query: query.trim() })}
                </span>
                <Glyph icon={ArrowUpRight01Icon} size={14} />
              </Button>
            </div>
          )}
          {usable.length > 0 && <ListCard>{usable.map(managedRow)}</ListCard>}
          {ownFolders.map(([folder, list]) => (
            <Group
              key={folder}
              title={t('projectSettings.from', { source: folder })}
              actions={
                <TextButton onClick={() => showFolder(list[0]!)}>
                  {t(
                    scope.hostId === null && !isWeb
                      ? 'projectSettings.openFolder'
                      : 'projectSettings.copyPath',
                  )}
                </TextButton>
              }
            >
              <ListCard>
                {list.map((skill) => (
                  <Row
                    key={skill.folder}
                    tile
                    data-project-own-skill={skill.folder}
                    title={skill.description}
                    icon={<ItemTile subject={skillSubject(skill.name)} size="compact" />}
                    name={displayTitle(skill.name)}
                    end={<span className="kettu-ps__note">{t('projectSettings.readOnly')}</span>}
                  />
                ))}
              </ListCard>
            </Group>
          ))}
          {off.length > 0 && (
            <div className="kettu-ps__group">
              <Folded
                key={wanted ? 'found' : 'all'}
                tile
                forceOpen={wanted !== ''}
                label={t('projectSettings.skills.offEverywhere')}
                count={off.length}
                preview={
                  <span className="kettu-ps__stack" aria-hidden>
                    {off.slice(0, STACK).map(({ skill }) => (
                      <ItemTile
                        key={skill.id}
                        subject={textOf.get(skill.id)?.tileSubject ?? skillSubject(skill.name)}
                        size="small"
                      />
                    ))}
                  </span>
                }
              >
                {off.map(managedRow)}
              </Folded>
            </div>
          )}
        </>
      )}
    </Page>
  )
}
