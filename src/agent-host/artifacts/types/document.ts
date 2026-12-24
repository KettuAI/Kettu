// The document type: Markdown with pictures and embedded diagrams, shown and edited in a reading
// layout and exported to Word, PDF and Markdown.

import { imagePathOf, isImagePath, markdownImages } from '@shared/artifact-document'
import {
  MAX_EMBEDDED_DIAGRAMS,
  diagramRefKey,
  isKettuTarget,
  markdownDiagramRefs,
} from '@shared/diagram-embed'
import type { ContentDraft, TypePackage } from './registry'

/** The pictures and diagram references the Markdown shows that are invalid or missing, by line. */
function checkDocument(draft: ContentDraft): string[] {
  const text = draft.entry ?? ''
  const problems: string[] = []
  for (const image of markdownImages(text)) {
    if (isKettuTarget(image.target)) continue
    const path = imagePathOf(image.target)
    const at = `document.md line ${image.line}`
    if (path === null) {
      problems.push(
        `${at} shows ${image.target}, which is not a file of the artifact; add the picture in ` +
          'files as images/<name>.png and show it as images/<name>.png, or embed a diagram as ' +
          '![Title](kettu://artifact/<id>).',
      )
    } else if (!isImagePath(path)) {
      problems.push(`${at} shows ${path}; pictures are PNG, JPEG or GIF files under images/.`)
    } else if (!draft.paths.has(path)) {
      problems.push(`${at} shows ${path}, which the version does not have; add it in files.`)
    }
  }
  const seenDiagrams = new Set<string>()
  for (const entry of markdownDiagramRefs(text)) {
    const at = `document.md line ${entry.line}`
    if (!entry.ref) {
      problems.push(
        `${at} has an invalid diagram reference "${entry.target}"; use ` +
          '![Title](kettu://artifact/<id>) or ![Title](kettu://artifact/<id>/page/<pageId>).',
      )
      continue
    }
    if (!entry.standalone) {
      problems.push(
        `${at} places diagram ${entry.ref.id} inside another block; put ![Title](${entry.target}) ` +
          'on a line of its own.',
      )
      continue
    }
    seenDiagrams.add(diagramRefKey(entry.ref))
  }
  if (seenDiagrams.size > MAX_EMBEDDED_DIAGRAMS) {
    problems.push(
      `document.md references ${seenDiagrams.size} distinct diagrams; at most ` +
        `${MAX_EMBEDDED_DIAGRAMS} are allowed.`,
    )
  }
  return problems
}

const GUIDANCE =
  'A document is Markdown in document.md, with its pictures under images/. Kettu shows it in a ' +
  'reading layout, the user types straight into it there, and it exports to Word (.docx), PDF and ' +
  'Markdown. ' +
  'To make one: write the whole text as Markdown in document.md, starting with one # heading; ' +
  'give each picture in files as images/<name>.png (PNG, JPEG or GIF), with source when it is a ' +
  'file in your working directory, and show it with ![what it shows](images/<name>.png); to place ' +
  'a live diagram artifact of the same project, put ![Title](kettu://artifact/<id>) or ' +
  '![Title](kettu://artifact/<id>/page/<pageId>) on a line of its own; then call ' +
  'create_artifact_from_type with type document. To change it, read_artifact and update_artifact ' +
  'as for any artifact, with edits on document.md. Hard rules: a document holds only document.md ' +
  'and pictures under images/; pictures come from its own files, never from URLs; embedded ' +
  'diagrams must belong to the same project; raw HTML is not shown; every write is checked, and ' +
  'a refusal says what to fix. The references markdown, images and diagrams give the detail.'

const MARKDOWN =
  'document.md is CommonMark with GitHub tables, strikethrough and task lists. Kettu shows ' +
  'headings # to ######, paragraphs, *emphasis*, **strong**, ~~strikethrough~~, `code`, links, ' +
  'bullet, numbered and task lists (nested by indenting), > quotes, fenced code blocks with a ' +
  "language for colors, tables, --- rules and pictures, a picture's title in quotes as its caption. " +
  'It also shows footnotes ([^1] and a [^1]: line), maths ($x^2$ inline, $$ on lines of their own ' +
  'for a block), mermaid code blocks as static diagrams, live embedded diagram artifacts ' +
  '(![Title](kettu://artifact/<id>) on a line of its own) and GitHub callouts (> [!NOTE], [!TIP], ' +
  '[!IMPORTANT], [!WARNING], [!CAUTION]). Raw HTML is not shown. When the user edits, the blocks ' +
  'they did not touch keep their Markdown as written. Links open in the browser after the user ' +
  'confirms; write them in full, such ' +
  'as https://example.com. For Word, headings become Word headings, lists and tables stay lists ' +
  'and tables, code is set in a monospace face and pictures keep their size up to the page width. ' +
  'Write for reading: short sections under ## headings, paragraphs of a few sentences, a table ' +
  'where the reader compares, a picture or diagram where it shows more than words.'

const IMAGES =
  'Pictures are PNG, JPEG or GIF files under images/, such as images/chart.png or ' +
  'images/screens/login.png; their extension must match their kind, and SVG is not taken. Give ' +
  'each in files with source, the path of the file in your working directory, so its bytes never ' +
  'pass through you; one file is at most 20 MiB, and a version 64 MiB and 256 files. Show one ' +
  'with ![what it shows](images/chart.png) on a line of its own; the text in brackets is read ' +
  'aloud and shown when the picture cannot be. A version may keep pictures the text does not ' +
  'show, but every picture the text shows must be a file of the version. To remove one, give ' +
  '{"path": "images/old.png", "remove": true} in update_artifact and take it out of the text.'

const DIAGRAMS =
  'A document can embed a live diagram artifact of the same project on a line of its own: ' +
  '![Label](kettu://artifact/<id>) shows its first page, and ' +
  '![Label](kettu://artifact/<id>/page/<pageId>) shows a named page of a multi-page diagram. ' +
  'Changes to the diagram appear live in the document without updating document.md; Word, PDF, ' +
  'Markdown exports and published copies freeze the diagram as a picture at export time. Up to ' +
  `${MAX_EMBEDDED_DIAGRAMS} distinct diagrams per document. Fenced \`\`\`mermaid code blocks ` +
  'continue to render inline as before and are not converted into diagram references.'

export const documentType: TypePackage = {
  name: 'document',
  title: 'Document',
  summary:
    'A document to read and edit: Markdown with pictures and live diagrams, exported to Word, PDF and Markdown.',
  formats: { 1: { check: checkDocument } },
  guidance: GUIDANCE,
  references: {
    markdown: { title: 'What Markdown shows', text: MARKDOWN },
    images: { title: 'Pictures', text: IMAGES },
    diagrams: { title: 'Embedded diagrams', text: DIAGRAMS },
  },
  capabilities: ['content'],
  exports: ['docx', 'pdf', 'md'],
}
