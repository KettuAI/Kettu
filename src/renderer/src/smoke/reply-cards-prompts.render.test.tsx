// Regression tests for reply-cards prompts, readers, files, answers, and steps.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseReplyCard } from '@shared/reply-cards'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ProjectPathContext } from '@renderer/features/files/file-refs'
import { Markdown } from '@renderer/features/session/markdown'
import { EntryIdContext } from '@renderer/features/session/media/grants'
import { ReplyContext } from '@renderer/features/session/markdown/live'
import {
  outputsOf,
  rangeWidthValues,
  readFields,
  written,
} from '@renderer/features/session/reply-cards/read-fields'
import { readFiles, readQuestions } from '@renderer/features/session/reply-cards/readers'
import ReplyCardView from '@renderer/features/session/reply-cards/reply-card'
import { seriesOf } from '@renderer/features/session/reply-cards/series'
import { applyLanguage } from '@renderer/lib/i18n'
import { useFilesStore, type ProjectFiles } from '@renderer/stores/files'
import { useReplyCardsStore } from '@renderer/stores/reply-cards'
import { useThreadsStore } from '@renderer/stores/threads'
import { mountGuard, seedStores, settle } from './fixtures'

const SESSION = 's1'
const AGENT_ENTRY = 'agent-1'

interface PromptCall {
  sessionId: string
  text: string
}

let prompts: PromptCall[] = []
let guard: ReturnType<typeof mountGuard>

function stubHost(): void {
  const api = window.kettu as unknown as Record<string, unknown>
  const noop = () => () => {}
  const request = (method: string, params: unknown): Promise<unknown> => {
    if (method === 'sessions.prompt') {
      const p = params as { sessionId: string; content: { type: string; text?: string }[] }
      const text = p.content.map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join('')
      prompts.push({ sessionId: p.sessionId, text })
      return Promise.resolve({})
    }
    return Promise.resolve({})
  }
  const served = (fn: unknown) =>
    new Proxy({} as Record<PropertyKey, unknown>, {
      get: (_target, key) => (key === 'request' ? fn : noop),
    })
  api.agents = served(request)
  api.hosts = served((_host: string, method: string, params: unknown) => request(method, params))
}

function seedThread(agentMarkdown: string, userReply?: string): void {
  const order = userReply === undefined ? [AGENT_ENTRY] : [AGENT_ENTRY, 'user-1']
  const byId: Record<string, unknown> = {
    [AGENT_ENTRY]: {
      id: AGENT_ENTRY,
      kind: 'agent',
      markdown: agentMarkdown,
      streaming: false,
      attachments: [],
      at: 1,
    },
  }
  if (userReply !== undefined) {
    byId['user-1'] = {
      id: 'user-1',
      kind: 'user',
      content: [{ type: 'text', text: userReply }],
      at: 2,
    }
  }
  useThreadsStore.setState((s) => ({
    replicas: {
      ...s.replicas,
      [SESSION]: {
        state: {
          order,
          byId,
          session: {
            id: SESSION,
            agentId: 'claude-code',
            projectPath: '/Users/me/code/app',
            status: 'ready',
            origin: 'user',
            parentId: null,
            title: 'Test',
            commands: [],
            config: [],
            queue: [],
          },
        },
      },
    } as never,
  }))
}

async function renderReply(markdown: string, userReply?: string) {
  seedThread(markdown, userReply)
  const view = render(
    <TooltipProvider>
      <EntryIdContext value={AGENT_ENTRY}>
        <ReplyContext value={SESSION}>
          <Markdown markdown={markdown} />
        </ReplyContext>
      </EntryIdContext>
    </TooltipProvider>,
    guard.rootOptions,
  )
  await act(() => import('@renderer/features/session/markdown/markdown-impl'))
  await waitFor(() => expect(view.container.querySelector('[data-card]')).not.toBeNull(), {
    timeout: 20_000,
  })
  await settle()
  return view
}

beforeEach(async () => {
  prompts = []
  applyLanguage('en')
  stubHost()
  seedStores()
  useReplyCardsStore.setState({ byKey: {} })
  useThreadsStore.setState({ replicas: {} })
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  useReplyCardsStore.setState({ byKey: {} })
  useThreadsStore.setState({ replicas: {} })
  guard.restore()
})

describe('#12341 two drafts in one reply', () => {
  const CUSTOMER = [
    'title: Customer update',
    'to: Customer team',
    'subject: Delivery',
    '---',
    'The parcel arrives tomorrow.',
  ].join('\n')

  const WAREHOUSE = [
    'title: Warehouse update',
    'to: Warehouse team',
    'subject: Inventory',
    '---',
    'Please count remaining boxes.',
  ].join('\n')

  const TWO_DRAFTS = `\`\`\`ui draft\n${CUSTOMER}\n\`\`\`\n\n\`\`\`ui draft\n${WAREHOUSE}\n\`\`\``
  const ONE_DRAFT = `\`\`\`ui draft\n${CUSTOMER}\n\`\`\``

  it('sends an unambiguous prompt for Customer update and only marks that draft Sent on reopen', async () => {
    const view = await renderReply(TWO_DRAFTS)
    const buttons = screen.getAllByRole('button', { name: 'Send' })
    expect(buttons).toHaveLength(2)

    act(() => buttons[0]!.click())
    await settle()

    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toContain('Customer update')
    expect(prompts[0]!.text).not.toContain('Warehouse update')

    // Only Customer update is folded as Sent; Warehouse update stays open.
    const cards = view.container.querySelectorAll('[data-card="draft"]')
    expect(cards).toHaveLength(2)
    expect(cards[0]!.hasAttribute('data-folded')).toBe(true)
    expect(cards[0]!.textContent).toContain('Sent')
    expect(cards[1]!.hasAttribute('data-folded')).toBe(false)
    expect(cards[1]!.querySelector('button[type="button"]')).not.toBeNull()

    // Simulate reopening the thread: clear in-memory card store and remount with next user message.
    view.unmount()
    useReplyCardsStore.setState({ byKey: {} })
    const reopened = await renderReply(TWO_DRAFTS, prompts[0]!.text)
    const reopenedCards = reopened.container.querySelectorAll('[data-card="draft"]')
    expect(reopenedCards[0]!.hasAttribute('data-folded')).toBe(true)
    expect(reopenedCards[0]!.textContent).toContain('Sent')
    expect(reopenedCards[1]!.hasAttribute('data-folded')).toBe(false)
  })

  it('sends an unambiguous prompt for Warehouse update and only marks that draft Sent on reopen', async () => {
    const view = await renderReply(TWO_DRAFTS)
    const buttons = screen.getAllByRole('button', { name: 'Send' })
    act(() => buttons[1]!.click())
    await settle()

    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toContain('Warehouse update')
    expect(prompts[0]!.text).not.toContain('Customer update')

    view.unmount()
    useReplyCardsStore.setState({ byKey: {} })
    const reopened = await renderReply(TWO_DRAFTS, prompts[0]!.text)
    const reopenedCards = reopened.container.querySelectorAll('[data-card="draft"]')
    expect(reopenedCards[0]!.hasAttribute('data-folded')).toBe(false)
    expect(reopenedCards[1]!.hasAttribute('data-folded')).toBe(true)
    expect(reopenedCards[1]!.textContent).toContain('Sent')
  })

  it('keeps the original wording when a reply has only one draft', async () => {
    const view = await renderReply(ONE_DRAFT)
    act(() => screen.getByRole('button', { name: 'Send' }).click())
    await settle()

    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toBe('Send it')

    // Legacy prompt still marks a single-draft reply as Sent on reopen.
    view.unmount()
    useReplyCardsStore.setState({ byKey: {} })
    const reopened = await renderReply(ONE_DRAFT, 'Send it')
    expect(
      reopened.container.querySelector('[data-card="draft"]')!.hasAttribute('data-folded'),
    ).toBe(true)
  })

  it('leaves both drafts unmarked for an old unnamed prompt, and identifies edited and tone changes', async () => {
    const legacy = await renderReply(TWO_DRAFTS, 'Send it')
    const legacyCards = legacy.container.querySelectorAll('[data-card="draft"]')
    expect(legacyCards[0]!.hasAttribute('data-folded')).toBe(false)
    expect(legacyCards[1]!.hasAttribute('data-folded')).toBe(false)
    legacy.unmount()

    // Tone change identifies which draft.
    const view = await renderReply(TWO_DRAFTS)
    const shorter = screen.getAllByRole('button', { name: 'Shorter' })
    act(() => shorter[1]!.click())
    await settle()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toContain('Warehouse update')
    expect(prompts[0]!.text).toContain('Shorter')
    view.unmount()

    // Edited draft identifies which draft and only marks that one on reopen.
    prompts = []
    useReplyCardsStore.setState({ byKey: {} })
    const editView = await renderReply(TWO_DRAFTS)
    const editables = screen.getAllByRole('button', { name: 'Edit the text' })
    act(() => editables[0]!.click())
    const textarea = screen.getByLabelText('Text')
    fireEvent.change(textarea, { target: { value: 'The parcel arrives Friday.' } })
    fireEvent.blur(textarea)
    act(() => screen.getAllByRole('button', { name: 'Send' })[0]!.click())
    await settle()

    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toContain('Customer update')
    expect(prompts[0]!.text).toContain('The parcel arrives Friday.')

    editView.unmount()
    useReplyCardsStore.setState({ byKey: {} })
    const reopened = await renderReply(TWO_DRAFTS, prompts[0]!.text)
    const cards = reopened.container.querySelectorAll('[data-card="draft"]')
    expect(cards[0]!.hasAttribute('data-folded')).toBe(true)
    expect(cards[1]!.hasAttribute('data-folded')).toBe(false)
  })

  it('falls back to recipient + subject, then ordinal when drafts cannot be told apart', async () => {
    const noTitle = [
      '```ui draft\nto: Alice\nsubject: Launch\n---\nBody A.\n```',
      '```ui draft\nto: Bob\nsubject: Rollback\n---\nBody B.\n```',
    ].join('\n\n')
    const view1 = await renderReply(noTitle)
    act(() => screen.getAllByRole('button', { name: 'Send' })[0]!.click())
    await settle()
    expect(prompts[0]!.text).toContain('Alice')
    expect(prompts[0]!.text).toContain('Launch')
    view1.unmount()

    prompts = []
    useReplyCardsStore.setState({ byKey: {} })
    const untitled = ['```ui draft\nOption A.\n```', '```ui draft\nOption B.\n```'].join('\n\n')
    const view2 = await renderReply(untitled)
    act(() => screen.getAllByRole('button', { name: 'Use this' })[1]!.click())
    await settle()
    expect(prompts[0]!.text).toContain('2')
    view2.unmount()

    useReplyCardsStore.setState({ byKey: {} })
    const reopened = await renderReply(untitled, prompts[0]!.text)
    const cards = reopened.container.querySelectorAll('[data-card="draft"]')
    expect(cards[0]!.hasAttribute('data-folded')).toBe(false)
    expect(cards[1]!.hasAttribute('data-folded')).toBe(true)
    reopened.unmount()

    // Same title on both drafts falls back to ordinal so they stay unambiguous.
    prompts = []
    useReplyCardsStore.setState({ byKey: {} })
    const sameTitle = [
      '```ui draft\ntitle: Update\nto: Alice\n---\nBody A.\n```',
      '```ui draft\ntitle: Update\nto: Bob\n---\nBody B.\n```',
    ].join('\n\n')
    const view3 = await renderReply(sameTitle)
    act(() => screen.getAllByRole('button', { name: 'Send' })[0]!.click())
    await settle()
    expect(prompts[0]!.text).toBe('Send it (draft 1)')
    view3.unmount()

    // Normal follow-up asking for shorter drafts leaves both open.
    useReplyCardsStore.setState({ byKey: {} })
    const followUp = await renderReply(TWO_DRAFTS, 'Make both drafts shorter')
    const followUpCards = followUp.container.querySelectorAll('[data-card="draft"]')
    expect(followUpCards[0]!.hasAttribute('data-folded')).toBe(false)
    expect(followUpCards[1]!.hasAttribute('data-folded')).toBe(false)
    followUp.unmount()
  })

  it('works in zh-CN and keeps legacy wording when no thread entry is available', async () => {
    await applyLanguage('zh-CN')
    const zhDrafts = [
      '```ui draft\ntitle: 客户通知\nto: 客户团队\nsubject: 发货\n---\n包裹明天送达。\n```',
      '```ui draft\ntitle: 仓库通知\nto: 仓库团队\nsubject: 库存\n---\n请核对剩余箱数。\n```',
    ].join('\n\n')

    const view = await renderReply(zhDrafts)
    act(() => screen.getAllByRole('button', { name: '发送' })[0]!.click())
    await settle()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toBe('发出去吧（客户通知）')

    view.unmount()
    useReplyCardsStore.setState({ byKey: {} })
    const reopened = await renderReply(zhDrafts, prompts[0]!.text)
    const cards = reopened.container.querySelectorAll('[data-card="draft"]')
    expect(cards[0]!.hasAttribute('data-folded')).toBe(true)
    expect(cards[0]!.textContent).toContain('已发送')
    expect(cards[1]!.hasAttribute('data-folded')).toBe(false)
    reopened.unmount()

    // Legacy unnamed Chinese prompt leaves both unmarked when two drafts exist.
    useReplyCardsStore.setState({ byKey: {} })
    const legacy = await renderReply(zhDrafts, '发出去吧')
    const legacyCards = legacy.container.querySelectorAll('[data-card="draft"]')
    expect(legacyCards[0]!.hasAttribute('data-folded')).toBe(false)
    expect(legacyCards[1]!.hasAttribute('data-folded')).toBe(false)
    legacy.unmount()
  })
})

describe('#12342 ordinary words in ask questions are not multi-select', () => {
  const ACCOUNT_ASK = [
    'title: Account settings',
    '| Question | Options | Suggested |',
    '|---|---|---|',
    '| Allow multiple devices? | Yes, No | Yes |',
    '| Notify by email? | Yes, No | Yes |',
  ].join('\n')

  it('keeps “Allow multiple devices?” intact as single-select and submits only No', async () => {
    const view = render(
      <TooltipProvider>
        <EntryIdContext value={AGENT_ENTRY}>
          <ReplyCardView name="ask" source={ACCOUNT_ASK} done sessionId={SESSION} />
        </EntryIdContext>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    expect(view.container.textContent).toContain('Allow multiple devices?')
    expect(view.container.textContent).not.toContain('Allowdevices?')
    expect(view.container.textContent).not.toContain('Pick any')

    const radios = screen.getAllByRole('radio')
    expect(radios).toHaveLength(2)
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)

    // First question has Yes checked; click No, go on and submit.
    act(() => radios[1]!.click())
    act(() => screen.getByRole('button', { name: 'Next' }).click())
    expect(view.container.textContent).toContain('Notify by email?')
    expect(screen.getAllByRole('radio')).toHaveLength(2)
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    act(() => screen.getByRole('button', { name: 'Go with these' }).click())
    await settle()

    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toBe('Allow multiple devices? No\nNotify by email? Yes')

    // Reopening restores the single-choice answer without altering the question wording.
    view.unmount()
    useReplyCardsStore.setState({ byKey: {} })
    seedThread(`\`\`\`ui ask\n${ACCOUNT_ASK}\n\`\`\``, prompts[0]!.text)
    const reopened = render(
      <TooltipProvider>
        <EntryIdContext value={AGENT_ENTRY}>
          <ReplyCardView name="ask" source={ACCOUNT_ASK} done sessionId={SESSION} />
        </EntryIdContext>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    const cardEl = reopened.container.querySelector('[data-card="ask"]')!
    expect(cardEl.hasAttribute('data-folded')).toBe(true)
    expect(cardEl.textContent).toContain('No · Yes')
  })

  it('recognizes explicit hint clauses while keeping ordinary questions single-select', () => {
    const card = parseReplyCard(
      'ask',
      [
        '| Question | Options | Suggested | Note |',
        '|---|---|---|---|',
        '| Allow multiple devices? | Yes, No | Yes | |',
        '| Do you want to select all files by default? | Yes, No | Yes | |',
        '| Is one server enough, or multiple? | One, Multiple | One | |',
        '| 是否支持多选功能？ | 是, 否 | 是 | |',
        '| Sync sessions? | Yes, No | Yes | Supports multiple devices |',
        '| 要哪些平台？（可以多选） | macOS, Linux, Windows | macOS, Linux | |',
        '| 要哪些平台（可多选，最多 3 个） | macOS, Linux, Windows, iOS | macOS, Linux | |',
        '| 支持哪些系统？可以多选 | macOS, Linux | macOS, Linux | |',
        '| 允许多选 | A, B | A, B | |',
        '| 选择目标 | Web, Mobile, Desktop | Web, Mobile | 可多选，建议至少两个 |',
        '| Which platforms? (select all that apply, up to 3) | macOS, Linux, Windows, iOS | macOS, Linux | |',
        '| Which platforms (pick multiple)? | macOS, Linux | macOS, Linux | |',
        '| Which ones? Pick multiple | A, B | A, B | |',
        '| Which ones? You can choose multiple | A, B | A, B | |',
        '| Multiple answers allowed | A, B | A, B | |',
        '| 複数選択できます | A, B | A, B | |',
        '| Which targets? | Web, Mobile | Web, Mobile | multiple |',
        '| 需要哪些功能？ | 搜索, 导出 | 搜索, 导出 | 多选题 |',
        '| 要哪些功能？（多选题） | 搜索, 导出 | 搜索, 导出 | |',
        '| Which ways to sign in? (pick any) | Email, Passkey | Email, Passkey | |',
      ].join('\n'),
      true,
    )
    const questions = readQuestions(card)
    expect(questions[0]).toMatchObject({ text: 'Allow multiple devices?', many: false })
    expect(questions[1]).toMatchObject({
      text: 'Do you want to select all files by default?',
      many: false,
    })
    expect(questions[2]).toMatchObject({
      text: 'Is one server enough, or multiple?',
      many: false,
    })
    expect(questions[3]).toMatchObject({ text: '是否支持多选功能？', many: false })
    expect(questions[4]).toMatchObject({
      text: 'Sync sessions?',
      many: false,
      detail: 'Supports multiple devices',
    })
    expect(questions[5]).toMatchObject({
      text: '要哪些平台？',
      many: true,
      suggested: ['macOS', 'Linux'],
    })
    expect(questions[6]).toMatchObject({
      text: '要哪些平台（可多选，最多 3 个）',
      many: true,
      suggested: ['macOS', 'Linux'],
    })
    expect(questions[7]).toMatchObject({
      text: '支持哪些系统？',
      many: true,
      suggested: ['macOS', 'Linux'],
    })
    expect(questions[8]).toMatchObject({
      text: '允许多选',
      many: true,
      suggested: ['A', 'B'],
    })
    expect(questions[9]).toMatchObject({
      text: '选择目标',
      many: true,
      detail: '可多选，建议至少两个',
      suggested: ['Web', 'Mobile'],
    })
    expect(questions[10]).toMatchObject({
      text: 'Which platforms? (select all that apply, up to 3)',
      many: true,
      suggested: ['macOS', 'Linux'],
    })
    expect(questions[11]).toMatchObject({
      text: 'Which platforms?',
      many: true,
      suggested: ['macOS', 'Linux'],
    })
    expect(questions[12]).toMatchObject({
      text: 'Which ones?',
      many: true,
      suggested: ['A', 'B'],
    })
    expect(questions[13]).toMatchObject({
      text: 'Which ones?',
      many: true,
      suggested: ['A', 'B'],
    })
    expect(questions[14]).toMatchObject({
      text: 'Multiple answers allowed',
      many: true,
      suggested: ['A', 'B'],
    })
    expect(questions[15]).toMatchObject({
      text: '複数選択できます',
      many: true,
      suggested: ['A', 'B'],
    })
    expect(questions[16]).toMatchObject({
      text: 'Which targets?',
      many: true,
      detail: '',
      suggested: ['Web', 'Mobile'],
    })
    expect(questions[17]).toMatchObject({
      text: '需要哪些功能？',
      many: true,
      detail: '',
      suggested: ['搜索', '导出'],
    })
    expect(questions[18]).toMatchObject({
      text: '要哪些功能？',
      many: true,
      suggested: ['搜索', '导出'],
    })
    // #12085 (pick any) is intentionally out of scope for this PR.
    expect(questions[19]).toMatchObject({
      text: 'Which ways to sign in? (pick any)',
      many: false,
    })
  })
})

describe('#12079 form preserves decimal precision matching outputs', () => {
  const RATE_FORM = [
    'out: Total = p0 * 1000',
    '| Name | Value | Unit |',
    '|---|---|---|',
    '| Rate | 0.004 | USD |',
    '| Price | 123.45 | USD |',
    '| Count | 4 | items |',
  ].join('\n')

  it('displays and submits 0.004, 0.0041 after increase, and 123.45 without rounding', async () => {
    const view = render(
      <TooltipProvider>
        <EntryIdContext value={AGENT_ENTRY}>
          <ReplyCardView name="form" source={RATE_FORM} done sessionId={SESSION} />
        </EntryIdContext>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    expect(view.container.textContent).toContain('0.004')
    expect(view.container.textContent).toContain('123.45')

    act(() => screen.getByRole('button', { name: 'Work it out with these' }).click())
    await settle()

    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toBe(
      [
        'Work it out with these values:',
        '- Rate: 0.004 USD',
        '- Price: 123.45 USD',
        '- Count: 4 items',
      ].join('\n'),
    )

    // Fresh copy: increase Rate once before submitting.
    view.unmount()
    prompts = []
    useReplyCardsStore.setState({ byKey: {} })

    const view2 = render(
      <TooltipProvider>
        <EntryIdContext value={AGENT_ENTRY}>
          <ReplyCardView name="form" source={RATE_FORM} done sessionId={SESSION} />
        </EntryIdContext>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    act(() => screen.getByRole('button', { name: 'Increase Rate' }).click())
    await settle()

    expect(view2.container.textContent).toContain('0.0041')
    expect(view2.container.textContent).toContain('4.1')

    act(() => screen.getByRole('button', { name: 'Work it out with these' }).click())
    await settle()

    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toBe(
      [
        'Work it out with these values:',
        '- Rate: 0.0041 USD',
        '- Price: 123.45 USD',
        '- Count: 4 items',
      ].join('\n'),
    )
  })

  it('groups large numbers, keeps 15 significant digits, strips float tails, measures range widths, and keeps outputs compact', () => {
    expect(written(0.004)).toBe('0.004')
    expect(written(0.0041)).toBe('0.0041')
    expect(written(123.45)).toBe('123.45')
    expect(written(1234567.89)).toBe('1,234,567.89')
    expect(written(123456789.1234)).toBe('123,456,789.1234')
    expect(written(0.1 + 0.2)).toBe('0.3')
    expect(written(0.004 + 0.0001 + 0.0001)).toBe('0.0042')

    const decimalSlider = rangeWidthValues({ min: 0, max: 1, step: 0.001 }, 0.125).map(written)
    expect(decimalSlider).toContain('0.999')
    expect(decimalSlider).toContain('0.125')

    const signedSlider = rangeWidthValues({ min: -100, max: 10, step: 0.25 }).map(written)
    expect(signedSlider).toContain('-99.75')
    expect(signedSlider).toContain('-100')

    const card = parseReplyCard(
      'form',
      ['out: Big = p0 * 1000000', '| Name | Value |', '|---|---|', '| Factor | 1.5 |'].join('\n'),
      true,
    )
    const outputs = outputsOf(card, readFields(card), {})
    expect(outputs[0]!.text).toBe('1.5M')
  })
})

describe('#12080 negative signs and currency prefixes stay consistent across forms, charts, and tables', () => {
  const SIGN_FORM = [
    '| Name | Value | Unit |',
    '|---|---|---|',
    '| Offset | −12 | ms |',
    '| Refund | -$25 | |',
    '| Control | -12 | ms |',
    '| UnicodeRefund | −$25 | |',
    '| Range | 10-20 | |',
    '| Code | A-12 | |',
  ].join('\n')

  it('preserves negative signs, currency symbols, ranges, and IDs in form display and submission', async () => {
    const view = render(
      <TooltipProvider>
        <EntryIdContext value={AGENT_ENTRY}>
          <ReplyCardView name="form" source={SIGN_FORM} done sessionId={SESSION} />
        </EntryIdContext>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    expect(view.container.textContent).toContain('-12 ms')
    expect(view.container.textContent).toContain('-$25')

    act(() => screen.getByRole('button', { name: 'Work it out with these' }).click())
    await settle()

    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toBe(
      [
        'Work it out with these values:',
        '- Offset: -12 ms',
        '- Refund: -$25',
        '- Control: -12 ms',
        '- UnicodeRefund: -$25',
        '- Range: 10-20',
        '- Code: A-12',
      ].join('\n'),
    )
  })

  it('preserves signs in chart series and sorts negative table values ascending', async () => {
    const chartCard = parseReplyCard(
      'chart',
      ['| Item | Amount |', '|---|---|', '| A | −12 |', '| B | -$25 |', '| C | -12 |'].join('\n'),
      true,
    )
    expect(seriesOf(chartCard)).toEqual([{ name: 'Amount', values: [-12, -25, -12] }])

    const tableSource = [
      '| Item | Delta |',
      '|---|---|',
      '| First | −12 |',
      '| Second | 2 |',
      '| Third | -1 |',
    ].join('\n')
    const view = render(
      <TooltipProvider>
        <ReplyCardView name="table" source={tableSource} done sessionId={SESSION} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    act(() => screen.getByRole('button', { name: 'Delta' }).click())
    await settle()

    const cells = [...view.container.querySelectorAll('tbody tr td:nth-child(2)')].map(
      (td) => td.textContent,
    )
    expect(cells).toEqual(['−12', '-1', '2'])
    view.unmount()

    const currencyTable = [
      '| Item | Delta |',
      '|---|---|',
      '| First | $5 |',
      '| Second | −$10 |',
      '| Third | -$25 |',
    ].join('\n')
    const view2 = render(
      <TooltipProvider>
        <ReplyCardView name="table" source={currencyTable} done sessionId={SESSION} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    act(() => screen.getByRole('button', { name: 'Delta' }).click())
    await settle()
    const currencyCells = [...view2.container.querySelectorAll('tbody tr td:nth-child(2)')].map(
      (td) => td.textContent,
    )
    expect(currencyCells).toEqual(['-$25', '−$10', '$5'])
  })
})

describe('#12978 ask card exact suggestions take precedence over + splitting', () => {
  it('selects and submits C++ instead of C regardless of option order', async () => {
    const cFirst = [
      'title: Options',
      '| Question | Options | Suggested |',
      '|---|---|---|',
      '| Language | C, C++, Rust | C++ |',
      '| OS | Windows, Linux | Linux |',
    ].join('\n')

    const view1 = render(
      <TooltipProvider>
        <EntryIdContext value={AGENT_ENTRY}>
          <ReplyCardView name="ask" source={cFirst} done sessionId={SESSION} />
        </EntryIdContext>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    expect(screen.getByRole('radio', { name: 'C' }).getAttribute('aria-checked')).toBe('false')
    const cpp = screen.getByRole('radio', { name: 'C++ Suggested' })
    expect(cpp.getAttribute('aria-checked')).toBe('true')
    act(() => screen.getByRole('button', { name: 'Next' }).click())
    const linux = screen.getByRole('radio', { name: 'Linux Suggested' })
    expect(linux.getAttribute('aria-checked')).toBe('true')
    act(() => screen.getByRole('button', { name: 'Go with these' }).click())
    await settle()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toBe('Language C++\nOS Linux')
    view1.unmount()

    prompts = []
    useReplyCardsStore.setState({ byKey: {} })
    const cppFirst = cFirst.replace('C, C++, Rust', 'C++, C, Rust')
    render(
      <TooltipProvider>
        <EntryIdContext value={AGENT_ENTRY}>
          <ReplyCardView name="ask" source={cppFirst} done sessionId={SESSION} />
        </EntryIdContext>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const cppNow = screen.getByRole('radio', { name: 'C++ Suggested' })
    expect(cppNow.getAttribute('aria-checked')).toBe('true')
    act(() => screen.getByRole('button', { name: 'Next' }).click())
    act(() => screen.getByRole('button', { name: 'Go with these' }).click())
    await settle()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toBe('Language C++\nOS Linux')
  })

  it('handles exact matches, comma lists, spaced/tight plus lists, and non-matching trailing pluses', () => {
    const card = parseReplyCard(
      'ask',
      [
        '| Question | Options | Suggested |',
        '|---|---|---|',
        '| Languages (pick multiple) | C, C++, Rust | C++ |',
        '| Languages (pick multiple) | C, C++, Rust | C++, Rust |',
        '| Languages (pick multiple) | C, C++, Rust | C++ + Rust |',
        '| Flags (pick multiple) | A, B, C | A + B |',
        '| Flags (pick multiple) | A, B, C | A+B |',
        '| Flags (pick multiple) | A, B, C | A＋B |',
        '| Missing | C, Rust | C++ |',
        '| Literal plus (pick multiple) | A, A + B, B | A + B |',
      ].join('\n'),
      true,
    )
    const questions = readQuestions(card)
    expect(questions[0]!.suggested).toEqual(['C++'])
    expect(questions[1]!.suggested).toEqual(['C++', 'Rust'])
    expect(questions[2]!.suggested).toEqual(['C++', 'Rust'])
    expect(questions[3]!.suggested).toEqual(['A', 'B'])
    expect(questions[4]!.suggested).toEqual(['A', 'B'])
    expect(questions[5]!.suggested).toEqual(['A', 'B'])
    expect(questions[6]!.suggested).toEqual([])
    expect(questions[7]!.suggested).toEqual(['A + B'])
  })
})

describe('#12979 files card resolves Markdown link destinations', () => {
  const PROJECT = '/Users/me/code/app'

  function seedProjectFiles(paths: string[]): void {
    useFilesStore.setState({
      byProject: {
        [PROJECT]: {
          paths,
          folders: ['packages', 'packages/web'],
          ignored: [],
          ignoredFolders: [],
          partialFolders: [],
          externalSymlinks: [],
          known: new Set(paths),
          knownFolders: new Set(['packages', 'packages/web']),
          truncated: false,
          error: null,
        } satisfies ProjectFiles,
      },
      open: {},
    })
  }

  afterEach(() => {
    useFilesStore.setState({ byProject: {}, open: {} })
  })

  it('preserves link destinations in readFiles while keeping display labels', () => {
    const card = parseReplyCard(
      'files',
      [
        '| Path | +added −removed | Note |',
        '|---|---|---|',
        '| [package.json](packages/web/package.json) | +4 −2 | Price update |',
        '| [Web package](packages/web/package.json) | +1 −0 | Descriptive label |',
        '| [`[id].tsx`](src/app/(auth)/[id].tsx) | +2 −1 | Route group |',
        '| [notes.md](<docs/my notes.md> "Notes") | +3 −0 | Angle brackets |',
        '| packages/web/package.json | +4 −2 | Bare path |',
      ].join('\n'),
      true,
    )
    const files = readFiles(card)
    expect(files[0]).toMatchObject({
      path: 'package.json',
      target: 'packages/web/package.json',
    })
    expect(files[1]).toMatchObject({
      path: 'Web package',
      target: 'packages/web/package.json',
    })
    expect(files[2]).toMatchObject({
      path: '[id].tsx',
      target: 'src/app/(auth)/[id].tsx',
    })
    expect(files[3]).toMatchObject({
      path: 'notes.md',
      target: 'docs/my notes.md',
    })
    expect(files[4]).toMatchObject({ path: 'packages/web/package.json' })
    expect(files[4]!.target).toBeUndefined()
  })

  it('opens the Markdown link destination instead of a root file sharing the label', async () => {
    seedProjectFiles(['package.json', 'packages/web/package.json'])
    const source = [
      'title: Changes',
      '| Path | +added −removed | Note |',
      '|---|---|---|',
      '| [package.json](packages/web/package.json) | +4 −2 | Price update |',
      '| [Web package](packages/web/package.json) | +1 −0 | Friendly label |',
      '| [package.json](https://example.com/package.json) | +1 −0 | External URL |',
    ].join('\n')

    const view = render(
      <TooltipProvider>
        <ProjectPathContext value={PROJECT}>
          <ReplyCardView name="files" source={source} done sessionId={SESSION} />
        </ProjectPathContext>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const rows = view.container.querySelectorAll<HTMLElement>('.rc-row.rc-file')
    expect(rows).toHaveLength(3)
    expect(rows[0]!.getAttribute('role')).toBe('button')
    expect(rows[1]!.getAttribute('role')).toBe('button')
    expect(rows[2]!.getAttribute('role')).toBeNull()

    act(() => rows[0]!.click())
    await settle()
    expect(useFilesStore.getState().open[PROJECT]?.map((file) => file.path)).toEqual([
      'packages/web/package.json',
    ])

    useFilesStore.setState((s) => ({ open: { ...s.open, [PROJECT]: [] } }))
    act(() => rows[1]!.click())
    await settle()
    expect(useFilesStore.getState().open[PROJECT]?.map((file) => file.path)).toEqual([
      'packages/web/package.json',
    ])
  })
})

describe('#12980 ask card restores answers from unconsumed lines in order', () => {
  const PREFIX_ASK = [
    'title: Options',
    '| Question | Options | Suggested |',
    '|---|---|---|',
    '| Deploy target | Beta, Stable | Beta |',
    '| Deploy | Yes, No | Yes |',
  ].join('\n')

  const REVERSED_ASK = [
    'title: Options',
    '| Question | Options | Suggested |',
    '|---|---|---|',
    '| Deploy | Yes, No | Yes |',
    '| Deploy target | Beta, Stable | Beta |',
  ].join('\n')

  it('preserves Beta · Yes on reopen when a shorter question shares a prefix with an earlier one', async () => {
    const view = render(
      <TooltipProvider>
        <EntryIdContext value={AGENT_ENTRY}>
          <ReplyCardView name="ask" source={PREFIX_ASK} done sessionId={SESSION} />
        </EntryIdContext>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    act(() => screen.getByRole('button', { name: 'Next' }).click())
    act(() => screen.getByRole('button', { name: 'Go with these' }).click())
    await settle()

    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toBe('Deploy target Beta\nDeploy Yes')
    expect(view.container.querySelector('[data-card="ask"]')!.textContent).toContain('Beta · Yes')

    view.unmount()
    useReplyCardsStore.setState({ byKey: {} })
    seedThread(`\`\`\`ui ask\n${PREFIX_ASK}\n\`\`\``, prompts[0]!.text)
    const reopened = render(
      <TooltipProvider>
        <EntryIdContext value={AGENT_ENTRY}>
          <ReplyCardView name="ask" source={PREFIX_ASK} done sessionId={SESSION} />
        </EntryIdContext>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const cardEl = reopened.container.querySelector('[data-card="ask"]')!
    expect(cardEl.hasAttribute('data-folded')).toBe(true)
    expect(cardEl.textContent).toContain('Beta · Yes')
    expect(cardEl.textContent).not.toContain('target Beta')
  })

  it('keeps reversed question order working and never reuses a single line for two questions', async () => {
    seedThread(`\`\`\`ui ask\n${REVERSED_ASK}\n\`\`\``, 'Deploy Yes\nDeploy target Beta')
    const reversed = render(
      <TooltipProvider>
        <EntryIdContext value={AGENT_ENTRY}>
          <ReplyCardView name="ask" source={REVERSED_ASK} done sessionId={SESSION} />
        </EntryIdContext>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    expect(reversed.container.querySelector('[data-card="ask"]')!.textContent).toContain(
      'Yes · Beta',
    )
    reversed.unmount()

    useReplyCardsStore.setState({ byKey: {} })
    seedThread(`\`\`\`ui ask\n${PREFIX_ASK}\n\`\`\``, 'Deploy target Beta')
    const partial = render(
      <TooltipProvider>
        <EntryIdContext value={AGENT_ENTRY}>
          <ReplyCardView name="ask" source={PREFIX_ASK} done sessionId={SESSION} />
        </EntryIdContext>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    const cardEl = partial.container.querySelector('[data-card="ask"]')!
    expect(cardEl.hasAttribute('data-folded')).toBe(true)
    expect(cardEl.textContent).not.toContain('target Beta')
  })
})

describe('#12982 unchecked steps with ing words render as wait', () => {
  it('renders - [ ] Review pricing as wait and - [x] Verify as ok', async () => {
    const source = ['- [ ] Review pricing', '- [x] Verify'].join('\n')
    const view = render(
      <TooltipProvider>
        <ReplyCardView name="steps" source={source} done sessionId={SESSION} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const items = [...view.container.querySelectorAll<HTMLLIElement>('.rc-steps > li')]
    expect(items).toHaveLength(2)
    expect(items[0]!.getAttribute('data-state')).toBe('wait')
    expect(items[1]!.getAttribute('data-state')).toBe('ok')
  })
})

describe('#14219 literal choice card preserves URL and colon labels', () => {
  it('selects distinct URL options and submits the exact literal value', async () => {
    const source = [
      'literal: true',
      '| Option |',
      '| --- |',
      '| https://one.example |',
      '| https://two.example |',
      '| Plan A: keep `v1` |',
    ].join('\n')
    const view = await renderReply(`\`\`\`ui choice\n${source}\n\`\`\``)

    const radios = [...view.container.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    expect(radios).toHaveLength(3)
    expect(view.container.querySelectorAll('[role="radio"] a')).toHaveLength(0)

    fireEvent.click(radios[1]!)
    expect(radios[0]!.getAttribute('aria-checked')).toBe('false')
    expect(radios[1]!.getAttribute('aria-checked')).toBe('true')

    const submit = view.container.querySelector<HTMLButtonElement>('.rc-foot .rc-button')!
    fireEvent.click(submit)
    await waitFor(() => expect(prompts).toHaveLength(1))
    expect(prompts[0]!.text).toBe('https://two.example')

    view.unmount()
    useReplyCardsStore.setState({ byKey: {} })
    const answered = await renderReply(`\`\`\`ui choice\n${source}\n\`\`\``, 'Plan A: keep `v1`')
    const cardEl = answered.container.querySelector('[data-card="choice"]')!
    expect(cardEl.hasAttribute('data-folded')).toBe(true)
    expect(cardEl.textContent).toContain('Plan A: keep `v1`')
  })

  it('folds to the one option picked when its label holds another (#14219)', async () => {
    const card = (more: string) =>
      `\`\`\`ui choice\nliteral: true\n${more}| Option |\n| --- |\n| Yes |\n| Yes, and deploy |\n| No |\n\`\`\``
    const folded = async (more: string, said: string) => {
      const view = await renderReply(card(more), said)
      const text = view.container.querySelector('[data-card="choice"]')!.textContent
      view.unmount()
      useReplyCardsStore.setState({ byKey: {} })
      return text
    }
    const one = await folded('', 'Yes, and deploy')
    expect(one).toContain('Yes, and deploy')
    expect(one).not.toContain('Yes, Yes')
    expect(await folded('pick: many\n', 'Yes, No')).toContain('Yes, No')
    expect(await folded('pick: many\n', 'Yes, and deploy')).not.toContain('Yes, Yes')
  })
})
