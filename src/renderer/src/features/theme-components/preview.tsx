// A part as a theme draws it, with made-up data, for choosing it. Loaded when a list shows one.

import { useEffect, useState } from 'react'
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
    read = compileComponents(new Map([[id, by]]), revision)
    compiled.set(key, read)
    read.catch(() => compiled.delete(key))
  }
  return read
}

/** What Kettu puts in a part's places, named here instead of drawn. */
const place = (name: string) => <span className="kc-preview__place">{name}</span>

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
      <View of={part} data={COMPONENT_SAMPLES[id]} partOf={place} fallback={null} />
    </>
  )
}
