import type { CSSProperties, ReactNode } from 'react'
import { FileAddIcon, FileEditIcon, FileRemoveIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ReplyCard } from '@shared/reply-cards'
import { GlideList } from '@renderer/components/glide-list'
import { useFileRef } from '@renderer/features/files/file-refs'
import { openFile } from '@renderer/stores/files'
import { useCard } from './card-context'
import { px } from './measure'
import { CardText, Icon, More, WaitRows } from './parts'
import { readFiles, type ChangedFile } from './readers'

const FIRST = 7
const BAR = 52
const group = (n: number): string => n.toLocaleString('en-US')

/** `+18 -31` as a total beside the title. */
export function FilesTotal({ card }: { card: ReplyCard }) {
  const files = readFiles(card)
  const added = files.reduce((sum, file) => sum + file.added, 0)
  const removed = files.reduce((sum, file) => sum + file.removed, 0)
  if (added + removed === 0) return null
  return (
    <span className="rc-counts">
      <b>+{group(added)}</b>
      <s>−{group(removed)}</s>
    </span>
  )
}

/** What changed and by how much. A file of the project opens at a press. */
export function Files({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const { memory, remember, measure } = useCard()
  const files = readFiles(card)
  const top = Math.max(1, ...files.map(({ added, removed }) => added + removed))
  const counted = files.some(({ added, removed }) => added + removed > 0)
  const folds = card.done && files.length > FIRST + 1
  const shown = folds && !memory.all ? files.slice(0, FIRST) : files
  const widest = (side: 'added' | 'removed') =>
    px(
      Math.ceil(Math.max(0, ...files.map((file) => measure(`+${group(file[side])}`, 12.5, 500)))) +
        2,
    )
  return (
    <>
      <GlideList
        rows=".rc-row"
        className="rc-files"
        style={
          { '--rc-added': widest('added'), '--rc-removed': widest('removed') } as CSSProperties
        }
      >
        {shown.map((file, i) => (
          <FileRow key={i} file={file} top={top} counted={counted} />
        ))}
        {!card.done && <WaitRows count={Math.max(0, 3 - files.length)} height={28} />}
      </GlideList>
      {folds && (
        <More
          open={memory.all === true}
          more={t('cards.files.more', { count: files.length - FIRST })}
          onToggle={() => remember({ all: !memory.all })}
        />
      )}
    </>
  )
}

const FILE_ICON = { added: FileAddIcon, deleted: FileRemoveIcon, modified: FileEditIcon }

function FileRow({ file, top, counted }: { file: ChangedFile; top: number; counted: boolean }) {
  const { path, target, change, added, removed, note } = file
  const dest = target ?? path
  const ref = useFileRef(change === 'deleted' ? null : dest, true)
  const cut = path.lastIndexOf('/', path.length - 2)
  const size = added + removed
  const width = size === 0 ? 0 : Math.max(2, Math.round((size / top) * BAR))
  const green = size === 0 ? 0 : Math.round((added / size) * width)
  const inside: ReactNode = (
    <>
      <Icon icon={FILE_ICON[change]} className="rc-file-icon" />
      <span className="rc-lines">
        <span className="rc-file-name">
          <b>{path.slice(cut + 1)}</b>
          <span>{path.slice(0, Math.max(0, cut))}</span>
        </span>
        {note && (
          <span className="rc-detail">
            <CardText>{note}</CardText>
          </span>
        )}
      </span>
      {counted && (
        <>
          <span className="rc-counts">
            <b>{added > 0 && `+${group(added)}`}</b>
            <s>{removed > 0 && `−${group(removed)}`}</s>
          </span>
          <span className="rc-file-bar" aria-hidden>
            {green > 0 && <i style={{ width: px(green) }} />}
            {width - green > 0 && <u style={{ width: px(width - green) }} />}
          </span>
        </>
      )}
    </>
  )
  if (!ref || ref.folder) {
    return (
      <div className="rc-row rc-file" data-change={change} title={dest}>
        {inside}
      </div>
    )
  }
  return (
    <div
      className="rc-row rc-file"
      data-change={change}
      role="button"
      tabIndex={0}
      title={dest}
      data-opens="pane:files"
      onClick={(event) => {
        // A link in the note opens itself.
        if ((event.target as Element).closest('a, button')) return
        openFile(ref.projectPath, ref.path, ref.line, {
          preview: true,
          ...(ref.root && { root: ref.root }),
          ...(ref.granted && { granted: true }),
        })
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || event.target !== event.currentTarget) return
        event.currentTarget.click()
      }}
    >
      {inside}
    </div>
  )
}
