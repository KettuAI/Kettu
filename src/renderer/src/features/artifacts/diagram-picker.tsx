// Dialog for placing a live diagram reference inside a document or slide: pick an existing
// diagram (and page, if multi-page) of the same project, or create a new diagram artifact.

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  FlowchartIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { ARTIFACT_TITLE_CHARS, longer } from '@shared/artifacts'
import {
  DIAGRAM_STARTERS,
  type DiagramStarter,
  type EmbeddedDiagramPageSummary,
} from '@shared/diagram-embed'
import { DIAGRAM_FILE, parseDiagram } from '@shared/diagram/format'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Field, FieldError, FieldLabel } from '@renderer/components/ui/field'
import { Input } from '@renderer/components/ui/input'
import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'
import {
  artifactHost,
  errorCode,
  errorMessage,
  hostAt,
  learnArtifactHost,
} from '@renderer/lib/host'
import { artifactListShown, useArtifactsStore } from '@renderer/stores/artifacts'
import './diagram-picker.css'

export interface PickedDiagram {
  id: string
  page?: string
  title: string
}

export function DiagramPicker({
  open,
  hostArtifactId,
  project,
  onOpenChange,
  onPick,
}: {
  open: boolean
  hostArtifactId: string
  project: string | null
  onOpenChange: (open: boolean) => void
  onPick: (picked: PickedDiagram) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false}>
        {open && (
          <DiagramPickerBody
            hostArtifactId={hostArtifactId}
            project={project}
            onClose={() => onOpenChange(false)}
            onPick={(picked) => {
              onPick(picked)
              onOpenChange(false)
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function nextDefaultTitle(base: string, existing: readonly { title: string }[]): string {
  const taken = new Set(existing.map((item) => item.title.trim().toLowerCase()))
  if (!taken.has(base.trim().toLowerCase())) return base
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${base} ${n}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return base
}

function DiagramPickerBody({
  hostArtifactId,
  project,
  onClose,
  onPick,
}: {
  hostArtifactId: string
  project: string | null
  onClose: () => void
  onPick: (picked: PickedDiagram) => void
}) {
  const { t, i18n } = useTranslation(['artifacts', 'common'])
  const hostId = artifactHost(hostArtifactId)
  const list = useArtifactsStore((s) => s.list)

  useEffect(() => {
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [])

  const diagrams = useMemo(() => {
    if (!list || project === null) return []
    return list.filter(
      (a) => a.type === 'diagram' && a.project === project && artifactHost(a.id) === hostId,
    )
  }, [list, project, hostId])

  const [tab, setTab] = useState<'existing' | 'new'>(() =>
    diagrams.length > 0 ? 'existing' : 'new',
  )
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<string | null>(null)
  const [pagesById, setPagesById] = useState<Record<string, EmbeddedDiagramPageSummary[]>>({})

  // New diagram form state
  const [title, setTitle] = useState('')
  const [starter, setStarter] = useState<DiagramStarter>('flow')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const defaultBaseTitle = t(`diagramPicker.starters.${starter}.defaultTitle`)
  const defaultTitle = useMemo(
    () => nextDefaultTitle(defaultBaseTitle, diagrams),
    [defaultBaseTitle, diagrams],
  )
  const trimmed = title.trim()
  const resolvedTitle = trimmed || defaultTitle
  const tooLong = longer(resolvedTitle, ARTIFACT_TITLE_CHARS)
  const canCreate = !tooLong && !busy

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return diagrams
    return diagrams.filter((d) => d.title.toLowerCase().includes(q))
  }, [diagrams, query])

  // Lazily load page summaries for visible diagrams so multi-page diagrams offer page picking.
  const fetchedRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (tab !== 'existing') return
    let active = true
    for (const item of filtered.slice(0, 20)) {
      const key = `${item.id}:${item.version}`
      if (fetchedRef.current.has(key)) continue
      fetchedRef.current.add(key)
      void hostAt(hostId, 'artifacts.file', {
        id: item.id,
        version: item.version,
        path: DIAGRAM_FILE,
      })
        .then(({ bytes }) => {
          if (!active) return
          const parsed = parseDiagram(new TextDecoder().decode(bytes))
          if (!('diagram' in parsed)) return
          setPagesById((prev) => ({
            ...prev,
            [item.id]: parsed.diagram.pages.map((p) => ({ id: p.id, name: p.name })),
          }))
        })
        .catch(() => {})
    }
    return () => {
      active = false
    }
  }, [tab, filtered, hostId])

  const glideRef = useCallback((el: HTMLDivElement | null) => {
    if (!el || !supportsFineHover()) return
    return attachGlideFill(el, {
      resolve: (target) => target.closest('.k-dg-pick__row'),
    })
  }, [])

  const submitNew = async (event: FormEvent) => {
    event.preventDefault()
    if (!canCreate) return
    setBusy(true)
    setError(null)
    try {
      const locale = i18n.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
      const created = await hostAt(hostId, 'artifacts.createDiagram', {
        fromId: hostArtifactId,
        title: resolvedTitle,
        starter,
        locale,
      })
      if (hostId !== null) learnArtifactHost(created.id, hostId)
      onPick({ id: created.id, title: created.title })
    } catch (err) {
      const code = errorCode(err)
      setError(
        code === 'unknown_method' || code === 'unsupported'
          ? t('diagramPicker.hostOutdated')
          : errorMessage(err),
      )
      setBusy(false)
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('diagramPicker.title')}</DialogTitle>
        <DialogDescription>{t('diagramPicker.description')}</DialogDescription>
      </DialogHeader>

      <div className="k-dg-pick__tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'existing'}
          className="k-dg-pick__tab"
          onClick={() => setTab('existing')}
        >
          {t('diagramPicker.existing')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'new'}
          className="k-dg-pick__tab"
          onClick={() => setTab('new')}
        >
          {t('diagramPicker.new')}
        </button>
      </div>

      {tab === 'existing' ? (
        <div className="flex flex-col gap-3">
          {diagrams.length > 0 && (
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('diagramPicker.search')}
              aria-label={t('diagramPicker.search')}
              autoFocus
            />
          )}
          {filtered.length > 0 ? (
            <div ref={glideRef} className="k-dg-pick__list" role="list">
              {filtered.map((item) => {
                const pages = pagesById[item.id]
                const multi = (pages?.length ?? 0) > 1
                const isOpen = expanded === item.id
                return (
                  <div key={item.id} role="listitem">
                    <button
                      type="button"
                      className="k-dg-pick__row"
                      onClick={() => {
                        if (multi) setExpanded(isOpen ? null : item.id)
                        else onPick({ id: item.id, title: item.title })
                      }}
                    >
                      <HugeiconsIcon
                        icon={FlowchartIcon}
                        size={16}
                        strokeWidth={1.9}
                        className="k-dg-pick__row-icon"
                        aria-hidden
                      />
                      <span className="k-dg-pick__row-name">{item.title}</span>
                      {multi && (
                        <span className="k-dg-pick__row-meta">
                          {t('diagramPicker.pagesCount', { count: pages!.length })}
                        </span>
                      )}
                      {multi && (
                        <HugeiconsIcon
                          icon={isOpen ? ArrowDown01Icon : ArrowRight01Icon}
                          size={14}
                          strokeWidth={1.9}
                          className="k-dg-pick__row-icon"
                          aria-hidden
                        />
                      )}
                    </button>
                    {multi && isOpen && pages && (
                      <div className="k-dg-pick__pages">
                        {pages.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            className="k-dg-pick__page"
                            onClick={() =>
                              onPick({
                                id: item.id,
                                page: p.id,
                                title: `${item.title} · ${p.name}`,
                              })
                            }
                          >
                            {p.name}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="k-dg-pick__empty">
              <span>
                {diagrams.length === 0
                  ? t('diagramPicker.emptyProject')
                  : t('diagramPicker.emptySearch')}
              </span>
              {diagrams.length === 0 && (
                <Button variant="outline" size="sm" onClick={() => setTab('new')}>
                  <HugeiconsIcon icon={Add01Icon} size={15} strokeWidth={1.9} aria-hidden />
                  {t('diagramPicker.createFirst')}
                </Button>
              )}
            </div>
          )}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" onClick={onClose} />}>
              {t('common:actions.cancel')}
            </DialogClose>
          </DialogFooter>
        </div>
      ) : (
        <form className="flex flex-col gap-3" onSubmit={(event) => void submitNew(event)}>
          <Field data-invalid={tooLong || error !== null || undefined}>
            <FieldLabel htmlFor="diagram-embed-title">{t('diagramPicker.nameLabel')}</FieldLabel>
            <Input
              id="diagram-embed-title"
              value={title}
              onChange={(event) => {
                setTitle(event.target.value)
                setError(null)
              }}
              placeholder={defaultTitle}
              autoFocus
            />
            {tooLong && (
              <FieldError>{t('dialog.titleTooLong', { max: ARTIFACT_TITLE_CHARS })}</FieldError>
            )}
            {error && <FieldError>{error}</FieldError>}
          </Field>

          <Field>
            <FieldLabel>{t('diagramPicker.starterLabel')}</FieldLabel>
            <div className="k-dg-pick__starters">
              {DIAGRAM_STARTERS.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  className="k-dg-pick__starter"
                  aria-pressed={starter === kind}
                  onClick={() => setStarter(kind)}
                >
                  <span className="k-dg-pick__starter-name">
                    {t(`diagramPicker.starters.${kind}.name`)}
                  </span>
                  <span className="k-dg-pick__starter-desc">
                    {t(`diagramPicker.starters.${kind}.desc`)}
                  </span>
                </button>
              ))}
            </div>
          </Field>

          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" onClick={onClose} />}>
              {t('common:actions.cancel')}
            </DialogClose>
            <Button type="submit" disabled={!canCreate}>
              {busy ? t('diagramPicker.creating') : t('diagramPicker.createAndPlace')}
            </Button>
          </DialogFooter>
        </form>
      )}
    </>
  )
}
