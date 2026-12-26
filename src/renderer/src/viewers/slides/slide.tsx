// One slide, laid out by its layout at the deck's size in CSS pixels, as the PowerPoint export
// places it, or with its parts where the user moved them, and the elements placed on it over
// them; scaled to fit by whoever shows it.

import {
  useContext,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  bulletParts,
  ELEMENT_TABLE_SIZE,
  ELEMENT_TEXT_SIZE,
  type Bullet,
  type Column,
  type Slide,
  type SlideBox,
  type SlideElement,
  type TextStyle,
} from '@shared/artifact-slides'
import { diagramRefKey } from '@shared/diagram-embed'
import { EmbeddedDiagramFigure } from '../common/embedded-diagram'
import type { TextPath } from './deck'
import { SlideDiagrams, SlideImages, SlideWriting } from './slide-writing'

function SlideDiagram({
  diagram,
  page,
  alt,
  dataPart,
}: {
  diagram: string
  page?: string
  alt?: string
  dataPart?: string
}) {
  const ctx = useContext(SlideDiagrams)
  const key = diagramRefKey({ id: diagram, ...(page ? { page } : {}) })
  return (
    <EmbeddedDiagramFigure
      variant="slide"
      id={diagram}
      pageId={page}
      alt={alt}
      snapshot={ctx.snapshots[key]}
      mode={ctx.mode}
      driven={ctx.driven}
      onOpen={ctx.onOpen}
      onRestore={ctx.onRestore}
      onRetry={ctx.onRetry}
      dataPart={dataPart}
    />
  )
}

export interface SlideEditing {
  /** A text was changed in place, as it now reads. */
  input(path: TextPath, text: string): void
  /** The user left a text, as it now reads. */
  leave(path: TextPath, text: string): void
}

function samePath(a: TextPath, b: TextPath): boolean {
  return a.length === b.length && a.every((key, i) => key === b[i])
}

/** A text an agent is writing: its new words tinted and its caret after them, in one run. */
function Written({ value, words, kept }: { value: string; words: string; kept: number }) {
  const at = value.indexOf(words)
  if (at < 0) return <span className="slide-writing">{value}</span>
  return (
    <span className="slide-writing">
      {value.slice(0, at + kept)}
      <span className="slide-writing__new">{words.slice(kept)}</span>
      {value.slice(at + words.length)}
    </span>
  )
}

function commitOnEnter(event: KeyboardEvent<HTMLElement>): void {
  if (
    (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) ||
    event.key === 'Escape'
  ) {
    event.preventDefault()
    event.currentTarget.blur()
  }
}

function typedText(element: HTMLElement): string {
  return element.innerText.replace(/\n$/, '')
}

type TextTag = 'div' | 'span' | 'li' | 'p' | 'blockquote' | 'figcaption' | 'th' | 'td'

/** A text the user changes in place; what they type stays as typed while a new version comes in. */
function EditableText({
  value,
  path,
  editing,
  className,
  as: Tag,
  part,
}: {
  value: string
  path: TextPath
  editing: SlideEditing
  className: string
  as: TextTag
  part?: string
}) {
  const ref = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const element = ref.current
    if (element && document.activeElement !== element && typedText(element) !== value) {
      element.textContent = value
    }
  })
  return (
    <Tag
      ref={ref as never}
      className={`${className} slide-editable`}
      data-text=""
      data-part={part}
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      spellCheck
      onKeyDown={commitOnEnter}
      onInput={(event) => editing.input(path, typedText(event.currentTarget))}
      onBlur={(event) => editing.leave(path, typedText(event.currentTarget))}
    />
  )
}

/** A text of the slide; while editing, one the user can change in place. */
function Text({
  value,
  path,
  editing,
  className,
  as: Tag = 'div',
  part,
}: {
  value: string | undefined
  path: TextPath
  editing: SlideEditing | null
  className: string
  as?: TextTag
  /** The layout's part it is, which a click selects to move. */
  part?: string
}) {
  const writing = useContext(SlideWriting)
  if (value === undefined) return null
  if (!editing) {
    return (
      <Tag className={className} data-text="" data-part={part}>
        {writing && samePath(writing.path, path) ? (
          <Written value={value} words={writing.words} kept={writing.kept} />
        ) : (
          value
        )}
      </Tag>
    )
  }
  return (
    <EditableText
      value={value}
      path={path}
      editing={editing}
      className={className}
      as={Tag}
      part={part}
    />
  )
}

function Bullets({
  bullets,
  path,
  editing,
  part,
}: {
  bullets: readonly Bullet[]
  path: TextPath
  editing: SlideEditing | null
  part?: string
}) {
  return (
    <ul className="slide-bullets" data-part={part}>
      {bullets.map((bullet, i) => {
        const { text, bullets: under } = bulletParts(bullet)
        const at = typeof bullet === 'string' ? [...path, i] : [...path, i, 'text']
        return (
          <li key={i}>
            <Text value={text} path={at} editing={editing} className="slide-point" as="span" />
            {under.length > 0 && (
              <ul className="slide-bullets slide-sub">
                {under.map((point, j) => (
                  <Text
                    key={j}
                    value={point}
                    path={[...path, i, 'bullets', j]}
                    editing={editing}
                    className="slide-point"
                    as="li"
                  />
                ))}
              </ul>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function ColumnView({
  column,
  path,
  editing,
  part,
}: {
  column: Column
  path: TextPath
  editing: SlideEditing | null
  part?: string
}) {
  return (
    <div className="slide-column" data-part={part}>
      <Text
        value={column.heading}
        path={[...path, 'heading']}
        editing={editing}
        className="slide-heading"
      />
      <Text value={column.text} path={[...path, 'text']} editing={editing} className="slide-text" />
      {column.bullets && (
        <Bullets bullets={column.bullets} path={[...path, 'bullets']} editing={editing} />
      )}
    </div>
  )
}

/** A box's place as an absolutely placed element's style. */
function boxStyle(box: SlideBox): CSSProperties {
  return { left: box.x, top: box.y, width: box.w, height: box.h }
}

function textLook(style: TextStyle, size: number): CSSProperties {
  return {
    fontSize: style.size ?? size,
    fontWeight: style.bold ? 700 : undefined,
    fontStyle: style.italic ? 'italic' : undefined,
    color: style.color,
    textAlign: style.align,
    justifyContent:
      style.valign === 'middle' ? 'center' : style.valign === 'bottom' ? 'flex-end' : undefined,
  }
}

/** An element's text: its lines as points when it is a list, each changed in place. */
function ElementText({
  text,
  style,
  path,
  editing,
}: {
  text: string
  style: TextStyle
  path: TextPath
  editing: SlideEditing | null
}) {
  if (!style.bullets) {
    return <Text value={text} path={path} editing={editing} className="slide-el-words" />
  }
  const lines = text.split('\n')
  // A point typed into stands for its line of the one text the element holds.
  const line = (k: number): SlideEditing | null =>
    editing && {
      input: (_, typed) => editing.input(path, lines.with(k, typed).join('\n')),
      leave: (_, typed) => editing.leave(path, lines.with(k, typed).join('\n')),
    }
  return (
    <ul className="slide-bullets slide-el-points">
      {lines.map((point, k) => (
        <Text
          key={k}
          value={point}
          path={[...path, k]}
          editing={line(k)}
          className="slide-point"
          as="li"
        />
      ))}
    </ul>
  )
}

function ElementView({
  element,
  index,
  path,
  editing,
}: {
  element: SlideElement
  index: number
  path: TextPath
  editing: SlideEditing | null
}) {
  const image = useContext(SlideImages)
  const at = [...path, index]
  const place = boxStyle(element)
  switch (element.type) {
    case 'text':
      return (
        <div
          className="slide-el slide-el-text"
          data-element={index}
          style={{ ...place, ...textLook(element, ELEMENT_TEXT_SIZE) }}
        >
          <ElementText
            text={element.text}
            style={element}
            path={[...at, 'text']}
            editing={editing}
          />
        </div>
      )
    case 'image':
      return (
        <img
          className="slide-el slide-el-image"
          data-element={index}
          style={place}
          src={image(element.image)}
          alt={element.alt ?? ''}
          draggable={false}
        />
      )
    case 'diagram':
      return (
        <div className="slide-el slide-el-diagram" data-element={index} style={place}>
          <SlideDiagram diagram={element.diagram} page={element.page} alt={element.alt} />
        </div>
      )
    case 'shape': {
      const { w, h } = element
      const stroke = element.line ?? (element.shape === 'line' ? 'var(--slide-text)' : 'none')
      const look = {
        fill: element.fill ?? 'none',
        stroke,
        strokeWidth: 1.5,
        vectorEffect: 'non-scaling-stroke' as const,
      }
      return (
        <div
          className="slide-el slide-el-shape"
          data-element={index}
          style={{
            ...place,
            ...textLook({ align: 'center', valign: 'middle', ...element }, ELEMENT_TEXT_SIZE),
          }}
        >
          <svg
            className="slide-el-art"
            viewBox={`0 0 ${w} ${h}`}
            preserveAspectRatio="none"
            aria-hidden
          >
            {element.shape === 'ellipse' ? (
              <ellipse cx={w / 2} cy={h / 2} rx={w / 2} ry={h / 2} {...look} />
            ) : element.shape === 'line' ? (
              <line x1={0} y1={0} x2={w} y2={h} {...look} />
            ) : (
              <rect
                width={w}
                height={h}
                rx={element.shape === 'round-rect' ? Math.min(w, h) / 6 : 0}
                {...look}
              />
            )}
          </svg>
          {element.text !== undefined && (
            <ElementText
              text={element.text}
              style={element}
              path={[...at, 'text']}
              editing={editing}
            />
          )}
        </div>
      )
    }
    case 'table':
      return (
        <div className="slide-el" data-element={index} style={place}>
          <table className="slide-table" style={{ fontSize: element.size ?? ELEMENT_TABLE_SIZE }}>
            <tbody>
              {element.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <Text
                      key={c}
                      value={cell}
                      path={[...at, 'rows', r, c]}
                      editing={editing}
                      className=""
                      as="td"
                    />
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
  }
}

/** The layout's parts by name, each as it shows inside the box it was moved to. */
function placedParts(
  slide: Slide,
  at: TextPath,
  editing: SlideEditing | null,
  image: (path: string) => string,
): Record<string, ReactNode> {
  const text = (key: string) => [...at, key]
  const title =
    'title' in slide ? (
      <Text value={slide.title} path={text('title')} editing={editing} className="slide-title" />
    ) : null
  switch (slide.layout) {
    case 'title':
    case 'section':
      return {
        title: (
          <div
            className={
              slide.layout === 'section' ? 'slide-headline slide-section' : 'slide-headline'
            }
          >
            <span className="slide-accent" aria-hidden />
            <Text
              value={slide.title}
              path={text('title')}
              editing={editing}
              className="slide-display"
            />
          </div>
        ),
        subtitle: (
          <Text
            value={slide.subtitle}
            path={text('subtitle')}
            editing={editing}
            className="slide-subtitle"
          />
        ),
      }
    case 'bullets':
      return {
        title,
        bullets: <Bullets bullets={slide.bullets} path={text('bullets')} editing={editing} />,
        image: slide.image ? (
          <img className="slide-picture" src={image(slide.image)} alt={slide.alt ?? ''} />
        ) : null,
        diagram: slide.diagram ? (
          <SlideDiagram diagram={slide.diagram} page={slide.page} alt={slide.alt} />
        ) : null,
      }
    case 'two-column':
      return {
        title,
        left: <ColumnView column={slide.left} path={text('left')} editing={editing} />,
        right: <ColumnView column={slide.right} path={text('right')} editing={editing} />,
      }
    case 'image':
      return {
        title,
        image: <img className="slide-picture" src={image(slide.image)} alt={slide.alt} />,
        caption: (
          <Text
            value={slide.caption}
            path={text('caption')}
            editing={editing}
            className="slide-caption"
          />
        ),
      }
    case 'diagram':
      return {
        title,
        diagram: <SlideDiagram diagram={slide.diagram} page={slide.page} alt={slide.alt} />,
        caption: (
          <Text
            value={slide.caption}
            path={text('caption')}
            editing={editing}
            className="slide-caption"
          />
        ),
      }
    case 'quote':
      return {
        quote: (
          <Text
            value={slide.quote}
            path={text('quote')}
            editing={editing}
            className="slide-said"
            as="blockquote"
          />
        ),
        attribution:
          slide.attribution !== undefined ? (
            <div className="slide-by">
              <span aria-hidden>— </span>
              <Text
                value={slide.attribution}
                path={text('attribution')}
                editing={editing}
                className=""
                as="span"
              />
            </div>
          ) : null,
      }
    case 'stats':
      return { title, stats: <Stats slide={slide} at={at} editing={editing} /> }
    case 'table':
      return { title, table: <TableView slide={slide} at={at} editing={editing} /> }
    case 'blank':
      return {}
  }
}

function Stats({
  slide,
  at,
  editing,
  part,
}: {
  slide: Extract<Slide, { layout: 'stats' }>
  at: TextPath
  editing: SlideEditing | null
  part?: string
}) {
  return (
    <div className="slide-stats" data-part={part}>
      {slide.stats.map((stat, i) => (
        <div key={i} className="slide-stat">
          <Text
            value={stat.value}
            path={[...at, 'stats', i, 'value']}
            editing={editing}
            className="slide-figure-value"
          />
          <Text
            value={stat.label}
            path={[...at, 'stats', i, 'label']}
            editing={editing}
            className="slide-figure-label"
          />
        </div>
      ))}
    </div>
  )
}

function TableView({
  slide,
  at,
  editing,
  part,
}: {
  slide: Extract<Slide, { layout: 'table' }>
  at: TextPath
  editing: SlideEditing | null
  part?: string
}) {
  return (
    <table
      className={slide.rows.length > 10 ? 'slide-table slide-dense' : 'slide-table'}
      data-part={part}
    >
      <thead>
        <tr>
          {slide.columns.map((column, c) => (
            <Text
              key={c}
              value={column}
              path={[...at, 'columns', c]}
              editing={editing}
              className=""
              as="th"
            />
          ))}
        </tr>
      </thead>
      <tbody>
        {slide.rows.map((row, r) => (
          <tr key={r}>
            {row.map((cell, c) => (
              <Text
                key={c}
                value={cell}
                path={[...at, 'rows', r, c]}
                editing={editing}
                className=""
                as="td"
              />
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function SlideView({
  slide,
  index,
  editing,
  label,
}: {
  slide: Slide
  index: number
  editing: SlideEditing | null
  label: string
}) {
  const image = useContext(SlideImages)
  const at: TextPath = ['slides', index]
  const text = (key: string) => [...at, key]
  const title = 'title' in slide ? slide.title : undefined
  const heading = (
    <Text
      value={title}
      path={text('title')}
      editing={editing}
      className="slide-title"
      part="title"
    />
  )
  const elements = slide.elements?.map((element, i) => (
    <ElementView key={i} element={element} index={i} path={[...at, 'elements']} editing={editing} />
  ))
  if (slide.boxes) {
    const parts = placedParts(slide, at, editing, image)
    return (
      <section className="slide" aria-label={label} data-layout={slide.layout} data-placed="">
        {Object.entries(parts).map(([name, node]) => {
          const box = slide.boxes?.[name]
          if (!node || !box) return null
          return (
            <div key={name} className="slide-box" data-box={name} style={boxStyle(box)}>
              {node}
            </div>
          )
        })}
        {elements}
      </section>
    )
  }
  let body
  switch (slide.layout) {
    case 'title':
    case 'section':
      body = (
        <div className={slide.layout === 'title' ? 'slide-cover' : 'slide-cover slide-section'}>
          <span className="slide-accent" data-part="title" aria-hidden />
          <Text
            value={slide.title}
            path={text('title')}
            editing={editing}
            className="slide-display"
            part="title"
          />
          <Text
            value={slide.subtitle}
            path={text('subtitle')}
            editing={editing}
            className="slide-subtitle"
            part="subtitle"
          />
        </div>
      )
      break
    case 'bullets':
      body = (
        <>
          {heading}
          <div className="slide-body">
            <Bullets
              bullets={slide.bullets}
              path={text('bullets')}
              editing={editing}
              part="bullets"
            />
            {slide.image && (
              <img
                className="slide-picture slide-half"
                src={image(slide.image)}
                alt={slide.alt ?? ''}
                data-part="image"
              />
            )}
            {slide.diagram && (
              <SlideDiagram
                diagram={slide.diagram}
                page={slide.page}
                alt={slide.alt}
                dataPart="diagram"
              />
            )}
          </div>
        </>
      )
      break
    case 'two-column':
      body = (
        <>
          {heading}
          <div className="slide-body">
            <ColumnView column={slide.left} path={text('left')} editing={editing} part="left" />
            <ColumnView column={slide.right} path={text('right')} editing={editing} part="right" />
          </div>
        </>
      )
      break
    case 'image':
      body = (
        <>
          {heading}
          <figure className="slide-figure">
            <img
              className="slide-picture"
              src={image(slide.image)}
              alt={slide.alt}
              data-part="image"
            />
            <Text
              value={slide.caption}
              path={text('caption')}
              editing={editing}
              className="slide-caption"
              as="figcaption"
              part="caption"
            />
          </figure>
        </>
      )
      break
    case 'diagram':
      body = (
        <>
          {heading}
          <figure className="slide-figure">
            <SlideDiagram
              diagram={slide.diagram}
              page={slide.page}
              alt={slide.alt}
              dataPart="diagram"
            />
            <Text
              value={slide.caption}
              path={text('caption')}
              editing={editing}
              className="slide-caption"
              as="figcaption"
              part="caption"
            />
          </figure>
        </>
      )
      break
    case 'quote':
      body = (
        <figure className="slide-quote">
          <Text
            value={slide.quote}
            path={text('quote')}
            editing={editing}
            className="slide-said"
            as="blockquote"
            part="quote"
          />
          {slide.attribution !== undefined && (
            <figcaption className="slide-by" data-part="attribution">
              <span aria-hidden>— </span>
              <Text
                value={slide.attribution}
                path={text('attribution')}
                editing={editing}
                className=""
                as="span"
              />
            </figcaption>
          )}
        </figure>
      )
      break
    case 'stats':
      body = (
        <>
          {heading}
          <Stats slide={slide} at={at} editing={editing} part="stats" />
        </>
      )
      break
    case 'table':
      body = (
        <>
          {heading}
          <TableView slide={slide} at={at} editing={editing} part="table" />
        </>
      )
      break
    case 'blank':
      body = null
      break
  }
  return (
    <section className="slide" aria-label={label} data-layout={slide.layout}>
      {body}
      {elements}
    </section>
  )
}
