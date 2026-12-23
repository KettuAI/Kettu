// Choosing who draws each part of the interface: on a theme's own page, one part of it at a time,
// and among the installed themes, every part some theme draws.

import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { componentId, componentSpec, type ComponentId } from '@shared/theme-components/catalog'
import type { TemplateErrorCode } from '@shared/theme-components/expression'
import type { ThemeComponentNote, ThemeComponentProblem } from '@shared/theme-components/files'
import { isComponentPack, readThemeMix, workingComponents } from '@shared/theme-mix'
import { BUILTIN_THEME_ID, type InstalledTheme } from '@shared/themes'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { SettingSelect } from '@renderer/features/settings/controls'
import { componentSources, setInspecting } from '@renderer/features/theme-components/sync'
import { errorMessage } from '@renderer/lib/host'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThemesStore } from '@renderer/stores/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { glideListRows } from './list-glide'
import './theme-components.css'

const ComponentPreview = lazyPart(() => import('@renderer/features/theme-components/preview'))

type Picks = Readonly<Record<string, string>>

function usePicks(): [Picks, (next: Picks) => void] {
  const picks = useSettingsStore((s) => s.settings.appearance.themeComponents)
  const setPicks = (next: Picks): void => {
    useSettingsStore
      .getState()
      .update({ appearance: { themeComponents: { ...next } } })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }
  return [picks, setPicks]
}

const without = (picks: Picks, id: string): Picks =>
  Object.fromEntries(Object.entries(picks).filter(([name]) => name !== id))

function useComponentName(): (id: ComponentId) => string {
  const { t } = useTranslation('components')
  // The names are keyed by id with dashes, since a dot steps into an object there.
  return (id) => t(`names.${id.replaceAll('.', '-')}` as 'names.composer-foot')
}

/** How wide a part stands in the interface, so its preview is not stretched. */
function previewWidth(id: ComponentId): string | undefined {
  if (id.startsWith('sidebar.')) return 'calc(264px * var(--ui-scale))'
  if (/^(?:menu|tooltip)\./.test(id)) return 'calc(240px * var(--ui-scale))'
  if (id.startsWith('tray.')) return 'calc(320px * var(--ui-scale))'
  if (/^(?:dialog|popover|board|panel|window\.toast)/.test(id)) {
    return 'calc(420px * var(--ui-scale))'
  }
  return id.startsWith('ui.') ? 'max-content' : undefined
}

function Row({
  id,
  by,
  notes = [],
  end,
}: {
  id: ComponentId
  by: string
  notes?: readonly ThemeComponentNote[]
  end: ReactNode
}) {
  const nameOf = useComponentName()
  const { t } = useTranslation('components')
  return (
    <div className="mx-theme-set-row mx-theme-set-row--col">
      <div className="mx-theme-set-row__head">
        <div className="mx-theme-set-row__text">
          <b>{nameOf(id)}</b>
          {componentSpec(id).trust && <small>{t('choose.trust')}</small>}
          <Notes notes={notes} />
        </div>
        <div className="mx-theme-set-row__ctrl">{end}</div>
      </div>
      <div className="kc-preview" aria-hidden inert>
        <div className="kc-preview__part" style={{ width: previewWidth(id) }}>
          <PartBoundary>
            <ComponentPreview id={id} by={by} />
          </PartBoundary>
        </div>
      </div>
    </div>
  )
}

/** On a pack's card among the themes: the first part it draws, in place of a picture of colors. */
export function ComponentPackPreview({ item }: { item: InstalledTheme }) {
  const [id] = workingComponents(item)
  return (
    <div className="mk4-tc__pv kc-preview kc-preview--card" aria-hidden inert>
      <div className="kc-preview__part" style={{ width: id && previewWidth(id) }}>
        <PartBoundary>{id && <ComponentPreview id={id} by={item.id} />}</PartBoundary>
      </div>
    </div>
  )
}

function useProblem(): (problem: ThemeComponentProblem) => string {
  const { t } = useTranslation('components')
  return ({ file, line, code, detail }) => {
    const reason = file.endsWith('.css')
      ? t('choose.reasons.css')
      : t(`choose.reasons.${code as TemplateErrorCode}`, { detail })
    return t('choose.problem', { reason, file, line })
  }
}

const partOf = (file: string): string => file.replace(/^components\/|\.\w+$/g, '')

/** What to put right in a part that is drawn all the same. */
function Notes({ notes }: { notes: readonly ThemeComponentNote[] }) {
  const { t } = useTranslation('components')
  return notes.map(({ file, line, code, detail }, at) => (
    <small key={at} className="kc-choose__problem">
      {t('choose.note', { reason: t(`choose.notes.${code}`, { detail }), file, line })}
    </small>
  ))
}

/** On a theme's page: the parts it draws, each to use on its own. */
export function ThemeComponentsSection({ item }: { item: InstalledTheme }) {
  const { t } = useTranslation('components')
  const nameOf = useComponentName()
  const problemText = useProblem()
  const [picks, setPicks] = usePicks()
  const state = useThemesStore((s) => s.state)
  const shownId = useThemesStore((s) => s.shownId)
  const components = workingComponents(item)
  const problems = item.componentProblems ?? []
  if (components.length === 0 && problems.length === 0) return null
  const sources = componentSources(state, shownId, picks)
  const wrong = [...Map.groupBy(problems, ({ file }) => partOf(file))]
  const notesOf = (name: string): ThemeComponentNote[] =>
    (item.componentNotes ?? []).filter(({ file }) => partOf(file) === name)
  return (
    <section className="mx-group">
      <div className="mx-themes-head">
        <h3>
          {t('choose.title')}
          <small>{components.length + wrong.length}</small>
        </h3>
      </div>
      <p className="kc-choose__about">
        {isComponentPack(item) ? t('choose.packHint') : t('choose.description')}
      </p>
      <div className="mx-list">
        {components.map((id) => {
          const inUse = sources.get(id) === item.id
          const picked = picks[id] === item.id
          return (
            <Row
              key={id}
              id={id}
              by={item.id}
              notes={notesOf(id)}
              end={
                inUse && !picked ? (
                  <span className="mx-done">
                    <Icon icon={Tick02Icon} size={14} />
                    {t('choose.inUse')}
                  </span>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label={`${inUse ? t('choose.stop') : t('choose.use')} ${nameOf(id)}`}
                    onClick={() =>
                      setPicks(picked ? without(picks, id) : { ...picks, [id]: item.id })
                    }
                  >
                    {inUse ? t('choose.stop') : t('choose.use')}
                  </Button>
                )
              }
            />
          )
        })}
        {wrong.map(([name, found]) => {
          const id = componentId(name)
          return (
            <div key={name} className="mx-theme-set-row">
              <div className="mx-theme-set-row__text">
                <b>{id ? nameOf(id) : name}</b>
                {found.map((problem, at) => (
                  <small key={at} className="kc-choose__problem">
                    {problemText(problem)}
                  </small>
                ))}
                <Notes notes={notesOf(name)} />
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

/** Among the installed themes: every part some theme draws, and whose drawing is used. */
export function ThemeComponentsMix({ installed }: { installed: readonly InstalledTheme[] }) {
  const { t } = useTranslation('components')
  const nameOf = useComponentName()
  const [stored, setPicks] = usePicks()
  const picks = readThemeMix({ themeComponents: stored }).components
  const state = useThemesStore((s) => s.state)
  const shownId = useThemesStore((s) => s.shownId)
  const drawn = [...new Set(installed.flatMap(workingComponents))]
  const sources = componentSources(state, shownId, picks)
  return (
    <section className="mx-group mx-mix">
      <div className="mx-mix__head kc-choose__head">
        <div>
          <h3>{t('choose.mixTitle')}</h3>
          <p>{drawn.length > 0 ? t('choose.mixDescription') : t('inspect.about')}</p>
        </div>
        <div className="kc-choose__acts">
          {Object.keys(picks).length > 0 && (
            <Button size="sm" variant="ghost" onClick={() => setPicks({})}>
              {t('choose.followAll')}
            </Button>
          )}
          <Button size="sm" variant="secondary" onClick={() => setInspecting(true)}>
            {t('inspect.start')}
          </Button>
        </div>
      </div>
      <div ref={glideListRows} className="mx-list" hidden={drawn.length === 0}>
        {drawn.map((id) => (
          <Row
            key={id}
            id={id}
            by={sources.get(id) ?? BUILTIN_THEME_ID}
            end={
              <SettingSelect
                label={nameOf(id)}
                value={picks[id] ?? ''}
                options={[
                  { value: '', label: t('choose.follow') },
                  { value: BUILTIN_THEME_ID, label: 'Kettu' },
                  ...installed
                    .filter((item) => workingComponents(item).includes(id))
                    .map((item) => ({ value: item.id, label: item.theme.name })),
                ]}
                onChange={(by) => setPicks(by ? { ...picks, [id]: by } : without(picks, id))}
              />
            }
          />
        ))}
      </div>
    </section>
  )
}
