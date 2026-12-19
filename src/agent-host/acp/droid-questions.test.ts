// Factory Droid's AskUser over ACP v1 and v2: form elicitation as Kettu's question card,
// generic MCP form fallback to ElicitationCard, and URL sign-in preservation.

import {
  agent as v1Agent,
  methods as v1Methods,
  type CreateElicitationResponse,
} from '@agentclientprotocol/sdk/unstable'
import {
  agent as v2Agent,
  methods as v2Methods,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type { AgentId } from '@shared/agents'
import { applyPatches, threadFromSnapshot, type ThreadState } from '@shared/thread'
import { describe, expect, it } from 'vitest'
import type { PermissionAnswer, PermissionRequest, SessionTarget } from '../connection'
import { newTurnScope } from '../session-updates'
import {
  AcpConnection,
  inProcessTransport,
  v1ClientCapabilities,
  type AcpHooks,
} from './connection'
import {
  DROID_ELICITATION,
  describeDroidForm,
  droidAskContent,
  parseDroidAskForm,
} from './droid-questions'
import { DualAcpConnection } from './negotiate'
import { AcpV2Connection, v2ClientCapabilities } from './v2/connection'

const SINGLE = {
  type: 'object',
  required: ['question_1'],
  properties: {
    question_1: {
      type: 'string',
      title: 'Preferred color',
      description: 'Which color do you prefer?',
      oneOf: [
        { const: 'option_0', title: 'Red', description: 'Warm' },
        { const: 'option_1', title: 'Blue' },
        { const: 'option_2', title: 'Green (Recommended)' },
        { const: 'other', title: 'Other answer' },
      ],
    },
    question_1_other: {
      type: 'string',
      title: 'Preferred color: Other answer',
      description: 'Your own answer',
    },
  },
}

const MULTI = {
  type: 'object',
  required: ['question_2'],
  properties: {
    question_2: {
      type: 'array',
      title: 'Preferred fruits',
      description: 'Which fruits do you like?',
      minItems: 1,
      items: {
        anyOf: [
          { const: 'option_0', title: 'Apple' },
          { const: 'option_1', title: 'Pear' },
          { const: 'other', title: 'Other answer' },
        ],
      },
    },
    question_2_other: { type: 'string', title: 'Preferred fruits: Other answer' },
  },
}

const OPEN = {
  type: 'object',
  required: ['question_3'],
  properties: {
    question_3: {
      type: 'string',
      title: 'Release version',
      description: 'Which release version should we tag?',
      minLength: 1,
    },
  },
}

const STRICT_CHOICE = {
  type: 'object',
  required: ['question_4'],
  properties: {
    question_4: {
      type: 'string',
      title: 'Database',
      oneOf: [
        { const: 'option_0', title: 'SQLite' },
        { const: 'option_1', title: 'PostgreSQL' },
      ],
    },
  },
}

const BATCH = {
  type: 'object',
  required: ['question_1', 'question_2', 'question_3', 'question_4'],
  properties: {
    ...SINGLE.properties,
    ...MULTI.properties,
    ...OPEN.properties,
    ...STRICT_CHOICE.properties,
  },
}

const GENERIC_FORM = {
  type: 'object',
  required: ['name', 'email'],
  properties: {
    name: { type: 'string', title: 'Name', minLength: 1 },
    email: { type: 'string', title: 'Email', format: 'email' },
  },
}

function makeTarget(
  agentId: AgentId,
  onPermission: (req: PermissionRequest, signal: AbortSignal) => Promise<PermissionAnswer>,
): { target: SessionTarget; thread: () => ThreadState } {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 'kettu-droid-1',
      agentId,
      projectPath: '/repo',
      acpSessionId: 's1',
      status: 'ready',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  let seq = 0
  const scope = newTurnScope()
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 1_000,
      nextId: () => `e:${++seq}`,
      sessionIdFor: (id) => id,
    }),
    apply: (output) => {
      thread = applyPatches(thread, output.patches)
    },
    requestPermission: async (req, signal) => {
      thread = applyPatches(thread, req.output.patches)
      return await onPermission(req, signal)
    },
    send: () => {},
    startMode: () => null,
  }
  return { target, thread: () => thread }
}

function makeHooks(overrides: Partial<AcpHooks> = {}): AcpHooks {
  return {
    agentId: 'droid',
    name: 'Factory Droid',
    account: () => {},
    traffic: () => {},
    ignored: () => {},
    log: () => {},
    ...overrides,
  }
}

describe('parseDroidAskForm', () => {
  it('reads single-select with descriptions and recommended labels, multi-select, open-ended, and non-other choices', () => {
    const ask = parseDroidAskForm(BATCH)
    expect(ask).not.toBeNull()
    expect(ask!.questions).toEqual([
      {
        header: 'Preferred color',
        question: 'Which color do you prefer?',
        multiSelect: false,
        options: [
          { label: 'Red', description: 'Warm' },
          { label: 'Blue' },
          { label: 'Green (Recommended)' },
        ],
        allowsText: true,
        secret: false,
      },
      {
        header: 'Preferred fruits',
        question: 'Which fruits do you like?',
        multiSelect: true,
        options: [{ label: 'Apple' }, { label: 'Pear' }],
        allowsText: true,
        secret: false,
      },
      {
        header: 'Release version',
        question: 'Which release version should we tag?',
        multiSelect: false,
        options: [],
        allowsText: true,
        secret: false,
      },
      {
        header: '',
        question: 'Database',
        multiSelect: false,
        options: [{ label: 'SQLite' }, { label: 'PostgreSQL' }],
        allowsText: false,
        secret: false,
      },
    ])
  })

  it('orders question_1 through question_10 numerically rather than by property order', () => {
    const properties: Record<string, unknown> = {}
    for (const n of [10, 2, 1, 9, 3]) {
      properties[`question_${n}`] = {
        type: 'string',
        title: `Topic ${n}`,
        description: `Question ${n}?`,
        minLength: 1,
      }
    }
    const ask = parseDroidAskForm({ type: 'object', properties })
    expect(ask?.questions.map((q) => q.header)).toEqual([
      'Topic 1',
      'Topic 2',
      'Topic 3',
      'Topic 9',
      'Topic 10',
    ])
  })

  it('keeps an explicit other option when no sibling _other field exists', () => {
    const ask = parseDroidAskForm({
      type: 'object',
      properties: {
        question_1: {
          type: 'string',
          title: 'Choice',
          oneOf: [
            { const: 'a', title: 'Alpha' },
            { const: 'other', title: 'Other' },
          ],
        },
      },
    })
    expect(ask?.questions[0]).toMatchObject({
      allowsText: false,
      options: [{ label: 'Alpha' }, { label: 'Other' }],
    })
  })

  it('rejects non-Droid or unsupported schemas so generic forms fall back to ElicitationCard', () => {
    const form = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      type: 'object',
      properties,
      ...extra,
    })
    const plain = { type: 'string', title: 'Answer' }
    const choice = {
      type: 'string',
      title: 'Pick',
      oneOf: [{ const: 'option_0', title: 'One' }],
    }

    expect(parseDroidAskForm(null)).toBeNull()
    expect(parseDroidAskForm({ properties: { question_1: plain } })).toBeNull()
    expect(parseDroidAskForm(form({}))).toBeNull()
    expect(parseDroidAskForm(form({ question_x: plain }))).toBeNull()
    expect(parseDroidAskForm(form({ question_1_other: plain }))).toBeNull()
    expect(parseDroidAskForm(form({ question_1: { type: 'number', title: 'Count' } }))).toBeNull()
    expect(parseDroidAskForm(form({ question_1: { ...choice, oneOf: [] } }))).toBeNull()
    expect(
      parseDroidAskForm(form({ question_1: { type: 'string', title: 'Pick', enum: ['a'] } })),
    ).toBeNull()
    expect(parseDroidAskForm(form({ question_1: { ...plain, title: '  ' } }))).toBeNull()
    expect(parseDroidAskForm(form({ question_1: { type: 'array', title: 'List' } }))).toBeNull()
    expect(
      parseDroidAskForm(
        form({ question_1: plain, question_1_other: { ...plain, title: 'Other' } }),
      ),
    ).toBeNull()
    expect(
      parseDroidAskForm(
        form({ question_1: choice, question_1_other: { ...plain, title: 'Other' } }),
      ),
    ).toBeNull()
    expect(
      parseDroidAskForm(form({ question_1: { type: 'string', title: 'Email', format: 'email' } })),
    ).toBeNull()
    expect(
      parseDroidAskForm(form({ question_1: { type: 'string', title: 'Code', maxLength: 6 } })),
    ).toBeNull()
    expect(
      parseDroidAskForm(form({ question_1: { type: 'string', title: 'Code', minLength: 2 } })),
    ).toBeNull()
    expect(
      parseDroidAskForm(
        form({
          question_1: {
            type: 'array',
            title: 'Tags',
            minItems: 2,
            items: { anyOf: [{ const: 'option_0', title: 'One' }] },
          },
        }),
      ),
    ).toBeNull()
    expect(
      parseDroidAskForm(
        form(
          {
            question_1: SINGLE.properties.question_1,
            question_1_other: SINGLE.properties.question_1_other,
          },
          { required: ['question_1', 'question_1_other'] },
        ),
      ),
    ).toBeNull()
    expect(parseDroidAskForm(form({ question_1: plain, question_01: plain }))).toBeNull()
    expect(
      parseDroidAskForm(
        form({
          question_1: {
            type: 'string',
            title: 'Only other',
            oneOf: [{ const: 'other', title: 'Other' }],
          },
          question_1_other: { type: 'string', title: 'Other' },
        }),
      ),
    ).toBeNull()
  })
})

describe('droidAskContent', () => {
  it('encodes single choices, sorted multi-choices, open text, and custom answers', () => {
    const ask = parseDroidAskForm(BATCH)!
    expect(
      droidAskContent(ask, [
        { question: 0, choices: [2] },
        { question: 1, choices: [1, 0, 1] },
        { question: 2, choices: [], text: '  v1.2  ' },
        { question: 3, choices: [1] },
      ]),
    ).toEqual({
      question_1: 'option_2',
      question_2: ['option_0', 'option_1'],
      question_3: 'v1.2',
      question_4: 'option_1',
    })

    expect(
      droidAskContent(ask, [
        { question: 0, choices: [], text: 'Purple' },
        { question: 1, choices: [0], text: 'Kiwi' },
        { question: 2, choices: [], text: 'v1' },
        { question: 3, choices: [0] },
      ]),
    ).toEqual({
      question_1: 'other',
      question_1_other: 'Purple',
      question_2: ['option_0', 'other'],
      question_2_other: 'Kiwi',
      question_3: 'v1',
      question_4: 'option_0',
    })

    expect(
      droidAskContent(ask, [
        { question: 0, choices: [0] },
        { question: 1, choices: [], text: 'Kiwi' },
        { question: 2, choices: [], text: 'v1' },
        { question: 3, choices: [0] },
      ]),
    ).toEqual({
      question_1: 'option_0',
      question_2: ['other'],
      question_2_other: 'Kiwi',
      question_3: 'v1',
      question_4: 'option_0',
    })
  })

  it('fills skipped required questions with (skipped) when text/other is accepted, and returns null otherwise', () => {
    const ask = parseDroidAskForm(BATCH)!
    // Skip required multi-select (has _other) and required open-ended question.
    expect(
      droidAskContent(ask, [
        { question: 0, choices: [0] },
        { question: 3, choices: [1] },
      ]),
    ).toEqual({
      question_1: 'option_0',
      question_2: ['other'],
      question_2_other: '(skipped)',
      question_3: '(skipped)',
      question_4: 'option_1',
    })

    // Skip required single-select without _other -> cannot satisfy schema.
    expect(
      droidAskContent(ask, [
        { question: 0, choices: [0] },
        { question: 1, choices: [0] },
        { question: 2, choices: [], text: 'v1' },
      ]),
    ).toBeNull()

    // All-skipped batch where every required question supports text or _other.
    const skippable = parseDroidAskForm({
      type: 'object',
      required: ['question_1', 'question_2', 'question_3'],
      properties: {
        ...SINGLE.properties,
        ...MULTI.properties,
        ...OPEN.properties,
      },
    })!
    expect(droidAskContent(skippable, [])).toEqual({
      question_1: 'other',
      question_1_other: '(skipped)',
      question_2: ['other'],
      question_2_other: '(skipped)',
      question_3: '(skipped)',
    })

    // Optional-only empty submission returns null so caller declines.
    const optionalOnly = parseDroidAskForm({
      type: 'object',
      properties: { question_1: { type: 'string', title: 'Notes', minLength: 1 } },
    })!
    expect(droidAskContent(optionalOnly, [])).toBeNull()
  })

  it('preserves a valid required empty-string choice while still handling skipped answers', () => {
    const strictEmptyConst = parseDroidAskForm({
      type: 'object',
      required: ['question_1'],
      properties: {
        question_1: {
          type: 'string',
          title: 'Prefix',
          oneOf: [
            { const: '', title: 'None' },
            { const: 'dev', title: 'Dev' },
          ],
        },
      },
    })!
    expect(strictEmptyConst.questions[0]?.options).toEqual([{ label: 'None' }, { label: 'Dev' }])
    expect(droidAskContent(strictEmptyConst, [{ question: 0, choices: [0] }])).toEqual({
      question_1: '',
    })
    expect(droidAskContent(strictEmptyConst, [])).toBeNull()
    expect(droidAskContent(strictEmptyConst, [{ question: 0, choices: [] }])).toBeNull()

    const emptyConstWithOther = parseDroidAskForm({
      type: 'object',
      required: ['question_1'],
      properties: {
        question_1: {
          type: 'string',
          title: 'Prefix',
          oneOf: [
            { const: '', title: 'None' },
            { const: 'dev', title: 'Dev' },
            { const: 'other', title: 'Other' },
          ],
        },
        question_1_other: { type: 'string', title: 'Prefix: Other' },
      },
    })!
    expect(droidAskContent(emptyConstWithOther, [{ question: 0, choices: [0] }])).toEqual({
      question_1: '',
    })
    expect(droidAskContent(emptyConstWithOther, [])).toEqual({
      question_1: 'other',
      question_1_other: '(skipped)',
    })
    expect(
      droidAskContent(emptyConstWithOther, [{ question: 0, choices: [], text: '   ' }]),
    ).toEqual({
      question_1: 'other',
      question_1_other: '(skipped)',
    })
  })
})

describe('describeDroidForm', () => {
  it('extracts toolCallId and property keys for diagnostics', () => {
    expect(
      describeDroidForm({
        toolCallId: 'call_42',
        requestedSchema: { type: 'object', properties: { a: {}, b: {} } },
      }),
    ).toEqual({ toolCallId: 'call_42', keys: ['a', 'b'] })
    expect(describeDroidForm({})).toEqual({ toolCallId: null, keys: [] })
  })
})

describe('Factory Droid AskUser over ACP v1', () => {
  it('advertises elicitation.form for droid and its added agents only', () => {
    expect(v1ClientCapabilities('droid').elicitation).toEqual(DROID_ELICITATION)
    expect(v1ClientCapabilities('droid~work').elicitation).toEqual(DROID_ELICITATION)
    expect(v2ClientCapabilities('droid').elicitation).toEqual(DROID_ELICITATION)
    expect(v2ClientCapabilities('droid~work').elicitation).toEqual(DROID_ELICITATION)
    expect(v1ClientCapabilities('gemini').elicitation).toEqual({ url: {} })
    expect(v2ClientCapabilities('gemini').elicitation).toEqual({ url: {} })
  })

  it('renders single-select, multi-select with custom answer, and open-ended forms in QuestionCard', async () => {
    let seenCapabilities: Record<string, unknown> | null = null
    const responses: CreateElicitationResponse[] = []
    const app = v1Agent({ name: 'Factory Droid' })
      .onRequest(v1Methods.agent.initialize, (ctx) => {
        seenCapabilities = ctx.params.clientCapabilities as unknown as Record<string, unknown>
        return {
          protocolVersion: 1,
          agentInfo: { name: 'Factory Droid', version: '1.36.0' },
          agentCapabilities: { loadSession: true },
        }
      })
      .onRequest(v1Methods.agent.session.new, () => ({ sessionId: 's1' }))
      .onRequest(v1Methods.agent.session.prompt, async (ctx) => {
        await ctx.client.notify(v1Methods.client.session.update, {
          sessionId: 's1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'ask-1',
            title: 'Run AskUser',
            kind: 'other',
            status: 'in_progress',
          },
        })
        responses.push(
          await ctx.client.request(v1Methods.client.elicitation.create, {
            sessionId: 's1',
            mode: 'form',
            toolCallId: 'ask-1',
            message: 'Answer the question',
            requestedSchema: SINGLE,
          }),
        )
        responses.push(
          await ctx.client.request(v1Methods.client.elicitation.create, {
            sessionId: 's1',
            mode: 'form',
            message: 'Answer multi-select',
            requestedSchema: MULTI,
          }),
        )
        responses.push(
          await ctx.client.request(v1Methods.client.elicitation.create, {
            sessionId: 's1',
            mode: 'form',
            message: 'Answer open-ended',
            requestedSchema: OPEN,
          }),
        )
        return { stopReason: 'end_turn' as const }
      })

    const asked: PermissionRequest[] = []
    const conn = AcpConnection.connect(
      inProcessTransport(app),
      makeHooks({ agentId: 'droid~work' }),
    )
    await conn.initialize('1.0.0')
    expect(seenCapabilities).toMatchObject({ elicitation: { form: {}, url: {} } })

    const { sessionId } = await conn.newSession('/repo')
    const { target, thread } = makeTarget('droid~work', async (req) => {
      asked.push(req)
      if (asked.length === 1) return { answers: [{ question: 0, choices: [1] }] }
      if (asked.length === 2) return { answers: [{ question: 0, choices: [0], text: 'Kiwi' }] }
      return { answers: [{ question: 0, choices: [], text: 'v1.2.3' }] }
    })
    conn.register(sessionId, target)

    const result = await conn.prompt(sessionId, [{ type: 'text', text: 'go' }])
    expect(result.stopReason).toBe('end_turn')
    expect(asked).toHaveLength(3)
    expect(asked[0]?.questions?.[0]).toMatchObject({
      header: 'Preferred color',
      question: 'Which color do you prefer?',
      allowsText: true,
      options: [
        { label: 'Red', description: 'Warm' },
        { label: 'Blue' },
        { label: 'Green (Recommended)' },
      ],
    })
    expect(responses).toEqual([
      { action: 'accept', content: { question_1: 'option_1' } },
      {
        action: 'accept',
        content: { question_2: ['option_0', 'other'], question_2_other: 'Kiwi' },
      },
      { action: 'accept', content: { question_3: 'v1.2.3' } },
    ])
    // Synthetic entries (without toolCallId) are marked completed once answered; call-linked entry keeps Droid's status.
    const state = thread()
    const entries = state.order.map((id) => state.byId[id]!).filter((e) => e.kind === 'tool')
    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatchObject({
      id: 't:ask-1',
      title: 'Which color do you prefer?',
      status: 'in_progress',
    })
    expect(entries[1]).toMatchObject({ status: 'completed' })
    expect(entries[2]).toMatchObject({ status: 'completed' })
    conn.close()
  })

  it('handles fallback optionId answers and declines on optionId "other"', async () => {
    const responses: CreateElicitationResponse[] = []
    const app = v1Agent({ name: 'Factory Droid' })
      .onRequest(v1Methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Factory Droid', version: '1.36.0' },
      }))
      .onRequest(v1Methods.agent.session.new, () => ({ sessionId: 's1' }))
      .onRequest(v1Methods.agent.session.prompt, async (ctx) => {
        responses.push(
          await ctx.client.request(v1Methods.client.elicitation.create, {
            sessionId: 's1',
            mode: 'form',
            message: 'Pick one',
            requestedSchema: SINGLE,
          }),
        )
        responses.push(
          await ctx.client.request(v1Methods.client.elicitation.create, {
            sessionId: 's1',
            mode: 'form',
            message: 'Pick one',
            requestedSchema: SINGLE,
          }),
        )
        return { stopReason: 'end_turn' as const }
      })

    let call = 0
    const conn = AcpConnection.connect(inProcessTransport(app), makeHooks())
    await conn.initialize('1.0.0')
    const { sessionId } = await conn.newSession('/repo')
    const { target } = makeTarget('droid', async () =>
      ++call === 1 ? { optionId: 'answer:2' } : { optionId: 'other' },
    )
    conn.register(sessionId, target)

    await conn.prompt(sessionId, [{ type: 'text', text: 'go' }])
    expect(responses).toEqual([
      { action: 'accept', content: { question_1: 'option_2' } },
      { action: 'decline' },
    ])
    conn.close()
  })

  it('accepts an empty-string required choice without declining or skipping, while preserving real cancel and skip', async () => {
    const strictEmptyConst = {
      type: 'object',
      required: ['question_1'],
      properties: {
        question_1: {
          type: 'string',
          title: 'Prefix',
          oneOf: [
            { const: '', title: 'None' },
            { const: 'dev', title: 'Dev' },
          ],
        },
      },
    }
    const emptyConstWithOther = {
      type: 'object',
      required: ['question_1'],
      properties: {
        question_1: {
          type: 'string',
          title: 'Prefix',
          oneOf: [
            { const: '', title: 'None' },
            { const: 'dev', title: 'Dev' },
            { const: 'other', title: 'Other' },
          ],
        },
        question_1_other: { type: 'string', title: 'Prefix: Other' },
      },
    }

    const responses: CreateElicitationResponse[] = []
    const app = v1Agent({ name: 'Factory Droid' })
      .onRequest(v1Methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Factory Droid', version: '1.36.0' },
      }))
      .onRequest(v1Methods.agent.session.new, () => ({ sessionId: 's1' }))
      .onRequest(v1Methods.agent.session.prompt, async (ctx) => {
        for (const schema of [
          strictEmptyConst,
          strictEmptyConst,
          strictEmptyConst,
          emptyConstWithOther,
          emptyConstWithOther,
          emptyConstWithOther,
        ]) {
          responses.push(
            await ctx.client.request(v1Methods.client.elicitation.create, {
              sessionId: 's1',
              mode: 'form',
              message: 'Pick prefix',
              requestedSchema: schema,
            }),
          )
        }
        return { stopReason: 'end_turn' as const }
      })

    const scripted: PermissionAnswer[] = [
      { answers: [{ question: 0, choices: [0] }] },
      { answers: [] },
      'cancelled',
      { answers: [{ question: 0, choices: [0] }] },
      { answers: [] },
      'cancelled',
    ]
    let call = 0
    const conn = AcpConnection.connect(inProcessTransport(app), makeHooks())
    await conn.initialize('1.0.0')
    const { sessionId } = await conn.newSession('/repo')
    const { target } = makeTarget('droid', async () => scripted[call++]!)
    conn.register(sessionId, target)

    await conn.prompt(sessionId, [{ type: 'text', text: 'go' }])
    expect(responses).toEqual([
      { action: 'accept', content: { question_1: '' } },
      { action: 'decline' },
      { action: 'cancel' },
      { action: 'accept', content: { question_1: '' } },
      { action: 'accept', content: { question_1: 'other', question_1_other: '(skipped)' } },
      { action: 'cancel' },
    ])
    conn.close()
  })

  it('falls back to ElicitationCard for generic MCP forms and declines unrepresentable schemas', async () => {
    const responses: CreateElicitationResponse[] = []
    const ignored: string[] = []
    const app = v1Agent({ name: 'Factory Droid' })
      .onRequest(v1Methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Factory Droid', version: '1.36.0' },
      }))
      .onRequest(v1Methods.agent.session.new, () => ({ sessionId: 's1' }))
      .onRequest(v1Methods.agent.session.prompt, async (ctx) => {
        responses.push(
          await ctx.client.request(v1Methods.client.elicitation.create, {
            sessionId: 's1',
            mode: 'form',
            message: 'Provide credentials',
            requestedSchema: GENERIC_FORM,
          }),
        )
        responses.push(
          await ctx.client.request(v1Methods.client.elicitation.create, {
            sessionId: 's1',
            mode: 'form',
            message: 'Provide credentials again',
            requestedSchema: GENERIC_FORM,
          }),
        )
        responses.push(
          await ctx.client.request(v1Methods.client.elicitation.create, {
            sessionId: 's1',
            mode: 'form',
            toolCallId: 'bad-1',
            message: 'Unsupported nested object',
            requestedSchema: {
              type: 'object',
              properties: { nested: { type: 'object', properties: {} } },
            } as never,
          }),
        )
        return { stopReason: 'end_turn' as const }
      })

    const asked: PermissionRequest[] = []
    const conn = AcpConnection.connect(
      inProcessTransport(app),
      makeHooks({ ignored: (_sessionId, what) => ignored.push(what) }),
    )
    await conn.initialize('1.0.0')
    const { sessionId } = await conn.newSession('/repo')
    const { target } = makeTarget('droid', async (req) => {
      asked.push(req)
      if (asked.length === 1) return { values: { name: 'Ada', email: 'ada@example.com' } }
      return { optionId: 'decline' }
    })
    conn.register(sessionId, target)

    await conn.prompt(sessionId, [{ type: 'text', text: 'go' }])
    expect(asked).toHaveLength(2)
    expect(asked[0]?.elicitation).toMatchObject({
      kind: 'form',
      server: 'Factory Droid',
      message: 'Provide credentials',
    })
    expect(responses).toEqual([
      { action: 'accept', content: { name: 'Ada', email: 'ada@example.com' } },
      { action: 'decline' },
      { action: 'decline' },
    ])
    expect(ignored).toContain('unrecognized droid form elicitation (toolCallId=bad-1, keys=nested)')
    conn.close()
  })

  it('withdraws an open AskUser card when Droid ends the tool call', async () => {
    let response: CreateElicitationResponse | null = null
    let signalAborted = false
    let releaseCard!: () => void
    const cardOpened = new Promise<void>((resolve) => {
      releaseCard = resolve
    })
    const app = v1Agent({ name: 'Factory Droid' })
      .onRequest(v1Methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Factory Droid', version: '1.36.0' },
      }))
      .onRequest(v1Methods.agent.session.new, () => ({ sessionId: 's1' }))
      .onRequest(v1Methods.agent.session.prompt, async (ctx) => {
        const pending = ctx.client.request(v1Methods.client.elicitation.create, {
          sessionId: 's1',
          mode: 'form',
          toolCallId: 'ask-abort',
          message: 'Pick one',
          requestedSchema: SINGLE,
        })
        await cardOpened
        await ctx.client.notify(v1Methods.client.session.update, {
          sessionId: 's1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'ask-abort',
            status: 'failed',
          },
        })
        response = await pending
        return { stopReason: 'end_turn' as const }
      })

    const conn = AcpConnection.connect(inProcessTransport(app), makeHooks())
    await conn.initialize('1.0.0')
    const { sessionId } = await conn.newSession('/repo')
    const { target } = makeTarget(
      'droid',
      (_req, signal) =>
        new Promise((_resolve, reject) => {
          releaseCard()
          signal.addEventListener('abort', () => {
            signalAborted = true
            reject(new Error('aborted'))
          })
        }),
    )
    conn.register(sessionId, target)

    await conn.prompt(sessionId, [{ type: 'text', text: 'go' }])
    expect(signalAborted).toBe(true)
    expect(response).toEqual({ action: 'cancel' })
    conn.close()
  })

  it('still opens Droid device-pairing sign-in URL elicitations alongside form support', async () => {
    const opened: string[] = []
    let urlResponse: CreateElicitationResponse | null = null
    const app = v1Agent({ name: 'Factory Droid' })
      .onRequest(v1Methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Factory Droid', version: '1.36.0' },
        authMethods: [{ id: 'device-pairing', name: 'Device pairing' }],
      }))
      .onRequest(v1Methods.agent.authenticate, async (ctx) => {
        urlResponse = await ctx.client.request(v1Methods.client.elicitation.create, {
          mode: 'url',
          requestId: ctx.requestId,
          elicitationId: 'el_pair',
          message: 'Open Factory to finish signing in.',
          url: 'https://app.factory.ai/device?code=ABCD-1234',
        })
        return {}
      })

    const conn = AcpConnection.connect(inProcessTransport(app), makeHooks())
    await conn.initialize('1.0.0')
    await conn.authenticate('device-pairing', {
      openLink: (url) => opened.push(url),
      signal: new AbortController().signal,
    })
    expect(opened).toEqual(['https://app.factory.ai/device?code=ABCD-1234'])
    expect(urlResponse).toEqual({ action: 'accept' })
    conn.close()
  })
})

describe('Factory Droid AskUser over ACP v2 and DualAcpConnection', () => {
  it('handles AskUser form elicitations and generic MCP forms over ACP v2', async () => {
    const responses: unknown[] = []
    const app = v2Agent({ name: 'Factory Droid' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Factory Droid', version: '1.36.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's-v2' }))
      .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
        setTimeout(() => {
          void (async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's-v2',
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            responses.push(
              await ctx.client.request(v2Methods.client.elicitation.create, {
                sessionId: 's-v2',
                mode: 'form',
                toolCallId: 'v2-ask-1',
                message: 'Answer questions',
                requestedSchema: {
                  type: 'object',
                  required: ['question_2', 'question_10'],
                  properties: {
                    question_10: {
                      type: 'string',
                      title: 'Ten',
                      description: 'Question ten?',
                      oneOf: [
                        { const: 'option_0', title: 'Yes' },
                        { const: 'other', title: 'Other' },
                      ],
                    },
                    question_10_other: { type: 'string', title: 'Other' },
                    question_2: {
                      type: 'string',
                      title: 'Two',
                      description: 'Question two?',
                      minLength: 1,
                    },
                  },
                },
              } as never),
            )
            responses.push(
              await ctx.client.request(v2Methods.client.elicitation.create, {
                sessionId: 's-v2',
                mode: 'form',
                message: 'Generic MCP form',
                requestedSchema: GENERIC_FORM,
              } as never),
            )
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's-v2',
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
          })()
        }, 0)
        return { messageId: 'msg-1' }
      })

    const asked: PermissionRequest[] = []
    const conn = AcpV2Connection.connect(inProcessTransport(app), makeHooks())
    await conn.initialize('1.0.0')
    const { sessionId } = await conn.newSession('/repo')
    const { target } = makeTarget('droid', async (req) => {
      asked.push(req)
      if (asked.length === 1) {
        return {
          answers: [
            { question: 0, choices: [], text: 'alpha' },
            { question: 1, choices: [0] },
          ],
        }
      }
      return { values: { name: 'Grace', email: 'grace@example.com' } }
    })
    conn.register(sessionId, target)

    const result = await conn.prompt(sessionId, [{ type: 'text', text: 'start' }])
    expect(result.stopReason).toBe('end_turn')
    expect(asked).toHaveLength(2)
    expect(asked[0]?.questions?.map((q) => q.header)).toEqual(['Two', 'Ten'])
    expect(asked[1]?.elicitation).toMatchObject({ kind: 'form', server: 'Factory Droid' })
    expect(responses).toEqual([
      { action: 'accept', content: { question_2: 'alpha', question_10: 'option_0' } },
      { action: 'accept', content: { name: 'Grace', email: 'grace@example.com' } },
    ])
    conn.close()
  })

  it('negotiates elicitation.form for Droid through DualAcpConnection onto v1', async () => {
    let seenInit: Record<string, unknown> | null = null
    let elicitationAnswer: unknown = null
    const droidV1 = v1Agent({ name: 'Factory Droid' })
      .onRequest(v1Methods.agent.initialize, (ctx) => {
        seenInit = ctx.params as unknown as Record<string, unknown>
        return {
          protocolVersion: 1,
          agentInfo: { name: 'Factory Droid', version: '1.36.0' },
          agentCapabilities: { loadSession: true },
        }
      })
      .onRequest(v1Methods.agent.session.new, () => ({ sessionId: 's-dual' }))
      .onRequest(v1Methods.agent.session.prompt, async (ctx) => {
        elicitationAnswer = await ctx.client.request(v1Methods.client.elicitation.create, {
          sessionId: 's-dual',
          mode: 'form',
          toolCallId: 'ask-dual',
          message: 'Answer',
          requestedSchema: SINGLE,
        })
        return { stopReason: 'end_turn' as const }
      })

    const conn = DualAcpConnection.connect(inProcessTransport(droidV1), makeHooks())
    const init = await conn.initialize('1.0.0')
    expect(init.protocolVersion).toBe(1)
    expect(seenInit).toMatchObject({
      clientCapabilities: { elicitation: { form: {}, url: {} } },
    })

    const { sessionId } = await conn.newSession('/repo')
    const { target } = makeTarget('droid', async () => ({
      answers: [{ question: 0, choices: [], text: 'Violet' }],
    }))
    conn.register(sessionId, target)

    const result = await conn.prompt(sessionId, [{ type: 'text', text: 'ask' }])
    expect(result.stopReason).toBe('end_turn')
    expect(elicitationAnswer).toEqual({
      action: 'accept',
      content: { question_1: 'other', question_1_other: 'Violet' },
    })
    conn.close()
  })
})
