import { describe, expect, it } from 'vitest'
import { botDeliveryMerged, botDeliveryWaits, type BotDelivery } from '@shared/bot-delivery'
import {
  deliveryCleaned,
  deliveryContext,
  deliveryFromReport,
  deliveryMerged,
  deliveryNextText,
  extractWorkDeliveryRules,
  type BotDeliveryReport,
} from './delivery'

const BASE_REPORT: BotDeliveryReport = {
  summary: 'Shipped feature',
  checks: [{ name: 'Tests', ok: true, count: 4 }],
  checksMs: 1200,
  rule: null,
  steps: [],
}

describe('bot delivery state transitions (#5613)', () => {
  it('keeps merge: done steps on rule-less cards and clears waiting state', () => {
    const initial = deliveryFromReport(
      undefined,
      BASE_REPORT,
      { base: 'main', added: 10, removed: 2, files: 1, uncommitted: 0 },
      1000,
    )
    expect(botDeliveryWaits(initial)).toBe(true)
    expect(botDeliveryMerged(initial)).toBe(false)
    expect(initial.steps).toEqual([])

    // Reused work session merges locally and reports merge: done without a card button choice.
    const mergedReport: BotDeliveryReport = {
      ...BASE_REPORT,
      steps: [{ kind: 'merge', state: 'done', into: 'main' }],
    }
    const updated = deliveryFromReport(
      initial,
      mergedReport,
      { base: 'main', added: 0, removed: 0, files: 0, uncommitted: 0 },
      2000,
    )
    expect(botDeliveryMerged(updated)).toBe(true)
    expect(botDeliveryWaits(updated)).toBe(false)
    expect(updated.steps).toEqual([
      { kind: 'merge', state: 'done', into: 'main' },
      { kind: 'cleanup', state: 'todo' },
    ])
    expect(deliveryNextText(updated)).toContain('The change is merged')
  })

  it('converges a waiting card as merged even when worktree cleanup is deferred', () => {
    const waiting: BotDelivery = {
      summary: 'Feature A',
      checks: [],
      checksMs: null,
      rule: null,
      steps: [],
      base: 'main',
      added: 5,
      removed: 0,
      files: 1,
      stoppedAt: 1500,
      reportedAt: 1000,
    }
    expect(botDeliveryWaits(waiting)).toBe(true)

    const merged = deliveryMerged(waiting)
    expect(botDeliveryMerged(merged)).toBe(true)
    expect(botDeliveryWaits(merged)).toBe(false)
    expect(merged.cleanedAt).toBeUndefined()
    expect(merged.stoppedAt).toBeUndefined()
    expect(merged.steps).toEqual([
      { kind: 'merge', state: 'done', into: 'main' },
      { kind: 'cleanup', state: 'todo' },
    ])

    // Once the worktree is removed later, cleanup moves to done and cleanedAt is stamped.
    const cleaned = deliveryCleaned(merged, 3000, true)
    expect(botDeliveryMerged(cleaned)).toBe(true)
    expect(botDeliveryWaits(cleaned)).toBe(false)
    expect(cleaned.cleanedAt).toBe(3000)
    expect(cleaned.steps).toEqual([
      { kind: 'merge', state: 'done', into: 'main' },
      { kind: 'cleanup', state: 'done' },
    ])
  })

  it('adds merge: done when cleaning a merged rule-less card directly', () => {
    const waiting = deliveryFromReport(
      undefined,
      BASE_REPORT,
      { base: 'main', added: 8, removed: 1, files: 2, uncommitted: 0 },
      1000,
    )
    const cleaned = deliveryCleaned(waiting, 2500, true)
    expect(botDeliveryMerged(cleaned)).toBe(true)
    expect(botDeliveryWaits(cleaned)).toBe(false)
    expect(cleaned.cleanedAt).toBe(2500)
    expect(cleaned.steps).toEqual([
      { kind: 'merge', state: 'done', into: 'main' },
      { kind: 'cleanup', state: 'done' },
    ])
  })
})

describe('Bot worktree context ROLE.md isolation (#6363)', () => {
  it('excludes coordinator triage/dispatch ROLE.md from <kettu-bot-work> and guides read-only tasks clearly', () => {
    const coordinatorRole =
      '你只负责统筹调度和结果验证。收到新会话先读 `rules/triage.md`，再把具体任务分派给工作会话执行。'

    expect(extractWorkDeliveryRules(coordinatorRole)).toBe('')

    const ctx = deliveryContext({
      botName: 'Dev Coordinator',
      botHandle: 'dev-coord',
      branch: 'kettu/inspect-java-field',
      role: coordinatorRole,
    })

    expect(ctx).toContain('<kettu-bot-work>')
    expect(ctx).toContain('</kettu-bot-work>')
    expect(ctx).toContain('execution work session')
    expect(ctx).toContain('do not triage or re-dispatch this task')
    expect(ctx).toContain(
      'If the assigned task is read-only, investigative, or requires no code changes',
    )
    expect(ctx).toContain('Only if the assigned task changes code or files')
    expect(ctx).not.toContain('## Role instructions (ROLE.md)')
    expect(ctx).not.toContain('## Delivery & check rules')
    expect(ctx).not.toContain('rules/triage.md')
    expect(ctx).not.toContain('统筹调度')
    expect(ctx).not.toContain('分派给工作会话')
  })

  it('excludes built-in English and Chinese coordinator example ROLE.md templates', () => {
    const templates = [
      'You are my engineering lead.\n\n- Break requirements into clear, scoped work sessions and dispatch each to the computer that owns the target project.\n- Prefer read-only review sessions on a different model after major edits.\n- Keep status summaries concise and surface blockers or approvals immediately.',
      'You are a strict, read-only PR reviewer.\n\n- Dispatch review sessions in read-only scope.\n- Focus on correctness, security, edge cases, race conditions and test coverage.\n- Group findings by severity and quote exact file paths.',
      'You are my CI on-call responder.\n\n- Diagnose failing builds or flaky tests on the computer where the repo lives.\n- Reproduce first, isolate root cause, then propose or dispatch a minimal fix with a regression test.',
      '你是我的研发管家。\n\n- 把需求拆解为边界清晰的工作会话，自动派发到对应项目所在的电脑。\n- 重大改动后优先安排另一个模型做只读 Code Review。\n- 汇报简明扼要，遇到需要我拍板的风险或阻塞第一时间突出提示。',
      '你是严格的只读 PR 审查官。\n\n- 始终以只读（read）权限派发审阅会话。\n- 重点检查逻辑正确性、并发竞态、安全隐患与测试覆盖。\n- 按严重程度分组汇报，并给出精确文件路径。',
      '你是我的 CI 值班员。\n\n- 到对应仓库所在的电脑上复现并定位构建或测试失败原因。\n- 坚持先复现再修补，提交最小改动并附带回归测试。',
    ]

    for (const template of templates) {
      expect(extractWorkDeliveryRules(template)).toBe('')
    }
  })

  it('preserves concise delivery-only ROLE.md under a code-change-only delivery section', () => {
    const ctx = deliveryContext({
      botName: 'Dev',
      botHandle: 'dev',
      branch: 'kettu/fix-api',
      role: 'Open a PR into dev.',
    })

    expect(ctx).not.toContain('## Role instructions (ROLE.md)')
    expect(ctx).toContain('## Delivery & check rules (apply only when changing code)')
    expect(ctx).toContain('Open a PR into dev.')
    expect(ctx).toMatch(/report_delivery[\s\S]*Open a PR into dev\./)
  })

  it('extracts only delivery and verification rules from mixed ROLE.md while stripping triage and dispatch directives', () => {
    const mixedChinese = [
      '# 研发总管',
      '',
      '你只负责统筹调度和结果验证。收到新会话先读 `rules/triage.md`，再把具体任务分派给工作会话执行。',
      '',
      '## 分流规则',
      '- 收到需求先判断是否只读',
      '- 禁止在主会话直接改代码',
      '- 把多个结果合并成一条汇报，定时推送通知给用户',
      '',
      '## 交付与检查规则',
      '- 修改代码后先跑 `pnpm typecheck` 和相关单元测试',
      '- 不要派发其他工作会话来审查，直接走交付',
      '- 提 PR 到 `dev` 分支，CI 通过后等待维护者确认再合并',
      '- 禁止直推 `main`',
    ].join('\n')

    const extractedZh = extractWorkDeliveryRules(mixedChinese)
    expect(extractedZh).toContain('## 交付与检查规则')
    expect(extractedZh).toContain('pnpm typecheck')
    expect(extractedZh).toContain('提 PR 到 `dev` 分支')
    expect(extractedZh).toContain('禁止直推 `main`')
    expect(extractedZh).not.toContain('# 研发总管')
    expect(extractedZh).not.toContain('统筹调度')
    expect(extractedZh).not.toContain('rules/triage.md')
    expect(extractedZh).not.toContain('## 分流规则')
    expect(extractedZh).not.toContain('派发')
    expect(extractedZh).not.toContain('推送通知')

    const mixedEnglish = [
      '# Engineering Lead',
      'You only coordinate and dispatch tasks via `start_session`.',
      '- Never push back on user feedback.',
      '- Break large work down and assign sub-sessions.',
      '',
      '## PR Review',
      '- Check edge cases and test coverage.',
      '',
      '## Delivery Rules',
      '- Dispatch a separate review session before merging:',
      '  - Read `rules/review.md`',
      '  - Pick another model',
      '- Before opening a PR, run checks:',
      '  ```bash',
      '  pnpm lint',
      '  pnpm test',
      '  ```',
      '- Open a PR into `dev` and wait for CI to pass.',
      '',
      '### Triage & Routing',
      '- Route docs tasks to the docs Bot with `handoff_to_bot`.',
    ].join('\n')

    const extractedEn = extractWorkDeliveryRules(mixedEnglish)
    expect(extractedEn).toContain('## Delivery Rules')
    expect(extractedEn).toContain('Before opening a PR, run checks:')
    expect(extractedEn).toContain('pnpm lint')
    expect(extractedEn).toContain('pnpm test')
    expect(extractedEn).toContain('Open a PR into `dev` and wait for CI to pass.')
    expect(extractedEn).not.toContain('# Engineering Lead')
    expect(extractedEn).not.toContain('start_session')
    expect(extractedEn).not.toContain('push back')
    expect(extractedEn).not.toContain('## PR Review')
    expect(extractedEn).not.toContain('rules/review.md')
    expect(extractedEn).not.toContain('Pick another model')
    expect(extractedEn).not.toContain('Triage & Routing')
    expect(extractedEn).not.toContain('handoff_to_bot')
  })

  it('extracts standalone delivery bullets from flat ROLE.md without leaking orchestration bullets', () => {
    const flatRole = [
      'You are my engineering lead.',
      '- Read `rules/triage.md` first and dispatch work via `start_session`.',
      '- For `api`: run `go test ./...`, push branch, and open a PR into `dev`.',
      '- For `docs`: leave changes committed in the worktree and do not push.',
    ].join('\n')

    const extracted = extractWorkDeliveryRules(flatRole)
    expect(extracted).toBe(
      [
        '- For `api`: run `go test ./...`, push branch, and open a PR into `dev`.',
        '- For `docs`: leave changes committed in the worktree and do not push.',
      ].join('\n'),
    )
  })

  it('drops delivery headings that end up empty after stripping orchestration lines', () => {
    const role = ['## Delivery', '- Dispatch a worker with `start_session` to open a PR.'].join(
      '\n',
    )
    expect(extractWorkDeliveryRules(role)).toBe('')
  })
})
