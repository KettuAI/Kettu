// What the events of a cue task mean for the conversation: the user's words, the answers, the
// steps of the work in between and what waits for the user's approval.

import {
  list,
  record,
  text,
  time,
  type ExternalAsk,
  type ExternalFile,
  type ExternalMessage,
  type ExternalRead,
  type Json,
} from '../types'

/** What waits for a plain yes or no, by https://open.manus.ai/docs/v2 (confirmation events). */
const YES_OR_NO: ReadonlySet<string> = new Set([
  'gmailSendAction',
  'outlookSendMailsAction',
  'googleCalendarCreate',
  'googleCalendarUpdate',
  'googleCalendarDelete',
  'outlookCalendarCreate',
  'outlookCalendarUpdate',
  'outlookCalendarDelete',
  'terminalExecute',
  'shopifyAction',
  'videoGenerateApprovalRequest',
  'deployAction',
  'webdevRunAction',
  'mapreduceAction',
])

/** What can only be turned down here: agreeing takes a choice or a value the card has no place for. */
const ONLY_NO: ReadonlySet<string> = new Set([
  'webdevRequestSecrets',
  'metaMarketingAction',
  'needConnectMyBrowser',
  'selfConfigSaveAction',
  'addonInteraction',
])

export function cueContent(content: unknown): string {
  if (typeof content === 'string') return content
  return list(content)
    .flatMap((part) => (part.type === 'text' ? [text(part.text) ?? ''] : []))
    .join('\n')
}

function files(value: unknown): ExternalFile[] {
  return list(value).map((item) => {
    const name = text(item.filename) ?? text(item.file_name) ?? 'file'
    const mimeType =
      text(item.content_type) ?? (item.type === 'image' ? 'image/png' : 'application/octet-stream')
    return { name, mimeType, source: text(item.url) }
  })
}

/** The answer to send for what the user picked on the card. */
export function cueAnswer(type: string, optionId: string): Json {
  const accept = optionId === 'allow_once'
  if (type === 'apiHighCreditNotice') return { action: accept ? 'accept' : 'reject' }
  if (type === 'needConnectMyBrowser' || type === 'selfConfigSaveAction') return { action: 'skip' }
  if (type === 'addonInteraction') return { action: 'decline' }
  return { accept }
}

/** Whether all the answer takes is a yes or a no, for a type newer than the list above. */
function takesYesOrNo(schema: Json): boolean {
  const required = Array.isArray(schema.required) ? schema.required : []
  const accept = record(record(schema.properties).accept)
  return accept.type === 'boolean' && required.every((name) => name === 'accept')
}

function askOf(detail: Json): { ask: ExternalAsk; type: string } | null {
  const id = text(detail.waiting_for_event_id)
  const type = text(detail.waiting_for_event_type)
  // A question is answered by the next message, not by a card.
  if (!id || !type || type === 'messageAskUser' || type === 'cascadeAskUser') return null
  const no: ExternalAsk['options'][number] = { id: 'reject_once', name: null, kind: 'reject_once' }
  const yes: ExternalAsk['options'][number] = { id: 'allow_once', name: null, kind: 'allow_once' }
  const both =
    YES_OR_NO.has(type) ||
    type === 'apiHighCreditNotice' ||
    (!ONLY_NO.has(type) && takesYesOrNo(record(detail.confirm_input_schema)))
  const options = both ? [yes, no] : ONLY_NO.has(type) ? [no] : []
  return { ask: { id, title: text(detail.waiting_description) ?? type, detail: '', options }, type }
}

const stepStatus = (value: unknown): 'in_progress' | 'completed' | 'failed' =>
  value === 'error' || value === 'rollback'
    ? 'failed'
    : value === 'pending_confirmation'
      ? 'in_progress'
      : 'completed'

/** `events` in any order; `types` learns what each open ask is, for its answer. */
export function readCueEvents(events: readonly Json[], types: Map<string, string>): ExternalRead {
  const ordered = events
    .map((event, index) => ({ event, index, at: time(event.timestamp) ?? 0 }))
    .sort((a, b) => a.at - b.at || a.index - b.index)
  const messages: ExternalMessage[] = []
  let working: boolean | null = null
  let ask: ExternalAsk | null = null
  let answered = true
  for (const { event } of ordered) {
    const id = text(event.id)
    const type = text(event.type)
    if (!id || !type) continue
    const at = time(event.timestamp)
    const body = record(event[type])
    if (type === 'user_message') {
      const own = files(body.attachments)
      const words = cueContent(body.content)
      if (words.trim() || own.length > 0) {
        messages.push({ id, at, kind: 'user', text: words, files: own, ref: null })
      }
      working = true
      answered = false
      ask = null
    } else if (type === 'assistant_message') {
      const own = files(body.attachments)
      const words = cueContent(body.content).trim()
      const question = record(body.question_expectation)
      const options = Array.isArray(question.options)
        ? question.options.filter((item): item is string => typeof item === 'string')
        : []
      const shown = options.length > 0 ? `${words}\n\n${options.map((o) => `- ${o}`).join('\n')}` : words
      const proactive = answered && body.delivery_kind !== 'progress'
      if (shown.trim() || own.length > 0) {
        messages.push({
          id,
          at,
          kind: 'agent',
          text: shown,
          files: own,
          streaming: false,
          proactive,
        })
      }
    } else if (type === 'error_message') {
      messages.push({ id, at, kind: 'error', text: cueContent(body.content) })
    } else if (type === 'user_stop') {
      working = false
      answered = true
      ask = null
    } else if (type === 'status_update') {
      const status = body.agent_status
      working = status === 'running'
      ask = null
      if (status === 'waiting') {
        const found = askOf(record(body.status_detail))
        if (found) {
          types.set(found.ask.id, found.type)
          ask = found.ask
          // The answer to the card lets it go on, so the turn is not over.
          working = true
        }
      } else if (status === 'stopped' || status === 'error') {
        answered = true
      }
    } else if (type === 'explanation') {
      const words = cueContent(body.content).trim()
      if (words) messages.push({ id, at, kind: 'thought', text: words })
    } else if (type === 'tool_used') {
      const title = text(body.brief) ?? text(body.tool)
      if (title) {
        messages.push({
          id: text(body.action_id) ?? id,
          at,
          kind: 'step',
          title,
          detail: text(body.description) ?? '',
          status: stepStatus(body.status),
        })
      }
    }
  }
  return { messages, working, asks: ask ? [ask] : [] }
}
