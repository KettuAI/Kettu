// A part as a theme draws it, with made-up data, for choosing it. Loaded when a list shows one.

import { useEffect, useState, type ReactElement } from 'react'
import type { ComponentId } from '@shared/theme-components/catalog'
import { COMPONENT_SAMPLES } from '@shared/theme-components/samples'
import { useThemesStore } from '@renderer/stores/themes'
import { compileComponents } from './runtime'

type Compiled = Awaited<ReturnType<typeof compileComponents>>

const compiled = new Map<string, Promise<Compiled>>()
let compiledAt = -1

/** Reads one part of a theme, once for each state of the installed themes. */
function compile(id: ComponentId, by: string, revision: number): Promise<Compiled> {
  if (compiledAt !== revision) {
    compiledAt = revision
    compiled.clear()
  }
  const key = `${by}:${id}`
  let read = compiled.get(key)
  if (!read) {
    read = compileComponents(
      new Map([[id, by]]),
      useThemesStore.getState().state.installed,
      revision,
    )
    compiled.set(key, read)
    read.catch(() => compiled.delete(key))
  }
  return read
}

/** What Kettu puts in a part's places, named here instead of drawn. */
const place = (name: string) => <span className="kc-preview__place">{name}</span>

/** The element of Kettu's a small part is drawn in, for those that take their size from it. */
const FRAME: Partial<Record<ComponentId, ReactElement>> = {
  'ui.button': (
    <span
      data-variant="primary"
      data-size="sm"
      className="inline-flex h-(--control-height) items-center gap-1.5 rounded-lg px-3 text-ui font-medium"
    />
  ),
  'ui.switch': (
    <span className="relative inline-flex h-(--switch-height) w-(--switch-width) rounded-(--switch-radius)" />
  ),
  'ui.checkbox': <span className="flex size-4 rounded-sm" />,
  'ui.segmented': <span className="inline-flex" />,
  'ui.input': <span className="flex h-(--button-height) w-56 items-center text-control" />,
  'ui.badge': <span data-tone="recommended" className="inline-flex w-fit items-center" />,
  'ui.avatar': <span data-kind="bot" className="relative inline-flex size-8" />,
  'ui.empty': <div className="flex flex-col items-center" />,
  'ui.ring': <span className="inline-flex" />,
  'ui.steps': <span className="inline-flex" />,
  'ui.bar': <span className="block w-40" />,
  'ui.spinner': <span className="inline-block size-4" />,
}

export default function ComponentPreview({ id, by }: { id: ComponentId; by: string }) {
  const revision = useThemesStore((s) => s.revision)
  const [drawn, setDrawn] = useState<Compiled | null>(null)
  useEffect(() => {
    let current = true
    compile(id, by, revision).then(
      (next) => {
        if (current) setDrawn(next)
      },
      (error: unknown) => console.warn(`Could not draw ${id} of ${by}`, error),
    )
    return () => {
      current = false
    }
  }, [id, by, revision])
  const part = drawn?.active[id]
  if (!part) return null
  const { View } = part
  return (
    <>
      <style>{drawn.css}</style>
      <View
        of={part}
        data={COMPONENT_SAMPLES[id]}
        partOf={place}
        fallback={null}
        root={{ render: FRAME[id] }}
      />
    </>
  )
}
