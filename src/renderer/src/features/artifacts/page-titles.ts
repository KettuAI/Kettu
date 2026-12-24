import { useEffect, useState } from 'react'
import { host } from '@renderer/lib/host'

/** The titles read so far, by the artifact and the file's version: a version never changes. */
const read = new Map<string, Promise<string>>()

/** The page's own title, tidied; empty when it has none or cannot be read. */
function titleOf(id: string, version: number, path: string): Promise<string> {
  const key = `${id}\n${version}\n${path}`
  let title = read.get(key)
  if (!title) {
    title = host('artifacts.file', { id, version, path }).then(
      ({ bytes }) =>
        // Parsed apart from any page: nothing in it runs or loads.
        new DOMParser()
          .parseFromString(new TextDecoder().decode(bytes), 'text/html')
          .title.replace(/\s+/g, ' ')
          .trim(),
      () => {
        read.delete(key)
        return ''
      },
    )
    read.set(key, title)
  }
  return title
}

/** The title of each page of a website, by its file; those not read yet are missing. */
export function usePageTitles(
  id: string,
  version: number | null,
  paths: readonly string[],
): ReadonlyMap<string, string> {
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map())
  const files = paths.join('\n')
  useEffect(() => {
    if (version === null || files === '') return
    let live = true
    const list = files.split('\n')
    void Promise.all(list.map((path) => titleOf(id, version, path))).then((found) => {
      if (live) setTitles(new Map(list.map((path, i) => [path, found[i]!])))
    })
    return () => {
      live = false
    }
  }, [id, version, files])
  return titles
}
