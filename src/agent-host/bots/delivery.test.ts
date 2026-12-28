import { describe, expect, it } from 'vitest'
import {
  BOT_DELIVERY_ACTION_NOTE_SINCE,
  botDeliveryCanAct,
  botDeliveryHasPr,
  botDeliveryHasSteps,
  botDeliveryMerged,
  botDeliveryStuck,
  botDeliveryStuckStep,
  botDeliveryWaits,
  hasPendingBotDelivery,
  hostSupportsBotDeliveryActionNote,
  isBotDeliveryPendingDecision,
  parseBotDelivery,
  type BotDelivery,
} from '@shared/bot-delivery'
import { baseRefProblem, isValidBaseRef, normalizeWorktreeBaseBranch } from '@shared/branch-name'
import {
  deliveryActionText,
  deliveryAfterAction,
  deliveryCleaned,
  deliveryContext,
  deliveryEndTriage,
  deliveryFromReport,
  deliveryMerged,
  deliveryNextText,
  deliveryPassed,
  deliveryStartTriage,
  deliveryStopped,
  deliverySynced,
  extractWorkDeliveryRules,
  extractWorkRoleRules,
  isBotWorkRulesContext,
  isLegacyBotWorkRoleContext,
  isMissingWorktreeOrRepoError,
  nonWorktreeBotWorkContext,
  sanitizeLegacyBotWorkContext,
  workRulesContext,
  type BotDeliveryReport,
} from './delivery'
import { startsWithPromptHeader, stripPromptHeaders } from '@shared/prompt-headers'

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

  it('prevents orchestrator-tool leaks and false drops of worker-facing delivery rules (#11661)', () => {
    const role = [
      '# Main Coordinator',
      '- 定期调用 `get_session` 和 `read_session_history` 巡检工作子会话，已完成代码提交的会话通过 `send_message` 提醒或 `stop_session` 停止。',
      '- 调用 `archive_session` 归档已合并的子会话。',
      '',
      '## 交付规范',
      '- 派发的工作会话在完成代码改动后必须调用 `report_delivery`：',
      '  - `summary` 用一句话写清改了什么',
      '  - `checks` 列出运行过的检查项',
      '- 收到派发任务并修改代码后，提交前跑完 `pnpm test` 再提 PR 到 `dev`',
      '- 不要派发其他工作会话来审查，直接走交付',
      '- 定期用 `get_session` 检查提交状态并汇报',
      '  ```bash',
      '  # orchestrator patrol: call get_session and stop_session',
      '  ```',
      '',
      '## Delivery Rules',
      '- Dispatched work sessions must call `report_delivery` with `rule` and `steps` before finishing.',
      '- Dispatch a separate review session before merging:',
      '  - Pick another model',
    ].join('\n')

    const extracted = extractWorkDeliveryRules(role)
    expect(extracted).toContain('派发的工作会话在完成代码改动后必须调用 `report_delivery`')
    expect(extracted).toContain('`summary` 用一句话写清改了什么')
    expect(extracted).toContain('`checks` 列出运行过的检查项')
    expect(extracted).toContain('收到派发任务并修改代码后，提交前跑完 `pnpm test` 再提 PR 到 `dev`')
    expect(extracted).toContain('Dispatched work sessions must call `report_delivery`')
    // Orchestrator tools and imperative dispatch directives remain stripped.
    expect(extracted).not.toContain('get_session')
    expect(extracted).not.toContain('read_session_history')
    expect(extracted).not.toContain('send_message')
    expect(extracted).not.toContain('stop_session')
    expect(extracted).not.toContain('archive_session')
    expect(extracted).not.toContain('不要派发其他工作会话')
    expect(extracted).not.toContain('Dispatch a separate review session')
    expect(extracted).not.toContain('Pick another model')
  })

  it('extracts explicit Work Rules / Coding Rules sections for all Bot work sub-sessions while isolating default coordinator instructions (#11661)', () => {
    const role = [
      '# Coordinator',
      '你只负责统筹调度。收到新需求先用 `start_session` 派发工作子会话，并定期 `get_session` 巡检。',
      '',
      '## 编码规范',
      '- 单文件不超过 500 行，超过请拆出辅助模块。',
      '- 禁止在渲染层引入 Node.js 内置模块。',
      '',
      '### 命令超时纪律',
      '- 执行耗时命令必须显式设置超时参数，防止卡死。',
      '',
      '### 派发与分流',
      '- 复杂需求先拆成多个子会话。',
      '',
      '## Work Rules',
      '- Always quote exact file paths and line numbers in read-only inspection findings.',
      '',
      '## 交付规则',
      '- 修改代码后运行 `pnpm lint` 并提 PR 到 `dev`。',
    ].join('\n')

    const workRules = extractWorkRoleRules(role)
    expect(workRules).toContain('## 编码规范')
    expect(workRules).toContain('单文件不超过 500 行')
    expect(workRules).toContain('### 命令超时纪律')
    expect(workRules).toContain('执行耗时命令必须显式设置超时参数')
    expect(workRules).toContain('## Work Rules')
    expect(workRules).toContain('Always quote exact file paths and line numbers')
    // Orchestration headings and delivery headings do not leak into explicit work rules.
    expect(workRules).not.toContain('统筹调度')
    expect(workRules).not.toContain('start_session')
    expect(workRules).not.toContain('### 派发与分流')
    expect(workRules).not.toContain('拆成多个子会话')
    expect(workRules).not.toContain('## 交付规则')

    // Delivery rules stay separate and are not duplicated with explicit work rules.
    const deliveryRules = extractWorkDeliveryRules(role)
    expect(deliveryRules).toContain('## 交付规则')
    expect(deliveryRules).toContain('pnpm lint')
    expect(deliveryRules).not.toContain('## 编码规范')
    expect(deliveryRules).not.toContain('单文件不超过 500 行')

    // Non-worktree context emits <kettu-bot-work-rules> without git worktree / report_delivery instructions.
    const nonWt = workRulesContext({ botName: 'Dev', botHandle: 'dev', role })
    expect(nonWt).not.toBeNull()
    expect(isBotWorkRulesContext(nonWt)).toBe(true)
    expect(startsWithPromptHeader(nonWt!)).toBe(true)
    expect(stripPromptHeaders(`${nonWt!}\nInspect parser.ts`)).toBe('Inspect parser.ts')
    expect(nonWt).toContain('## Work rules (from ROLE.md)')
    expect(nonWt).toContain('单文件不超过 500 行')
    expect(nonWt).toContain('Always quote exact file paths')
    expect(nonWt).not.toContain('report_delivery')
    expect(nonWt).not.toContain('git worktree')
    expect(nonWt).not.toContain('统筹调度')

    // Worktree deliveryContext includes both explicit work rules and code-change delivery rules.
    const wt = deliveryContext({ botName: 'Dev', botHandle: 'dev', branch: 'kettu/fix', role })
    expect(wt).toContain('## Work rules (from ROLE.md)')
    expect(wt).toContain('单文件不超过 500 行')
    expect(wt).toContain('## Delivery & check rules (apply only when changing code)')
    expect(wt).toContain('pnpm lint')
    expect(wt).not.toContain('统筹调度')

    // Remote non-Git fallback downgrades <kettu-bot-work> with explicit work rules into <kettu-bot-work-rules>.
    const downgraded = nonWorktreeBotWorkContext(wt)
    expect(downgraded).not.toBeNull()
    expect(isBotWorkRulesContext(downgraded)).toBe(true)
    expect(downgraded).toContain('单文件不超过 500 行')
    expect(downgraded).not.toContain('report_delivery')
    expect(downgraded).not.toContain('pnpm lint')

    // Without an explicit Work Rules / Coding Rules heading, non-worktree context stays null.
    const coordinatorOnly = '你只负责统筹调度。## Delivery\n- Open a PR into dev.'
    expect(workRulesContext({ botName: 'Dev', botHandle: 'dev', role: coordinatorOnly })).toBeNull()
    const wtWithoutWorkRules = deliveryContext({
      botName: 'Dev',
      botHandle: 'dev',
      branch: 'kettu/fix',
      role: coordinatorOnly,
    })
    expect(nonWorktreeBotWorkContext(wtWithoutWorkRules)).toBeNull()
  })
})

describe('report_delivery misfilled rule fallback (#6822)', () => {
  it('keeps manual merge action available and stops instructing auto-delivery when rule is filled but steps are empty', () => {
    const misfilledReport: BotDeliveryReport = {
      summary: 'Fixed retry timeout',
      checks: [
        { name: 'Type check', ok: true },
        { name: 'Tests', ok: true, count: 12 },
      ],
      checksMs: 2400,
      rule: 'Run tests and build before delivery',
      steps: [],
    }
    const delivery = deliveryFromReport(
      undefined,
      misfilledReport,
      { base: 'main', added: 24, removed: 4, files: 2, uncommitted: 0 },
      1000,
    )

    expect(botDeliveryHasSteps(delivery)).toBe(false)
    expect(botDeliveryWaits(delivery)).toBe(true)
    expect(botDeliveryStuck(delivery)).toBeNull()
    expect(isBotDeliveryPendingDecision(delivery)).toBe(true)

    // Must NOT tell the worker "Now deliver as the rule says"; guide it to stop and let the user choose.
    const nextText = deliveryNextText(delivery)
    expect(nextText).not.toMatch(/Now deliver as the rule says/i)
    expect(nextText).toMatch(/No automated git delivery steps/i)
    expect(nextText).toMatch(/leave the change committed in its worktree/i)
    expect(nextText).toMatch(/delivery card/i)

    // End-of-turn stop handling keeps it cleanly awaiting user choice without marking a step stuck.
    const afterTurn = deliveryStopped(delivery, 2000)
    expect(botDeliveryWaits(afterTurn)).toBe(true)
    expect(botDeliveryStuck(afterTurn)).toBeNull()

    // User picking manual merge populates merge steps and exits waiting state.
    const afterMerge = deliveryAfterAction(afterTurn, 'merge')
    expect(afterMerge.choice).toBe('merge')
    expect(botDeliveryHasSteps(afterMerge)).toBe(true)
    expect(botDeliveryWaits(afterMerge)).toBe(false)
    expect(afterMerge.steps).toEqual([
      { kind: 'push', state: 'todo' },
      { kind: 'merge', state: 'todo', into: 'main' },
      { kind: 'cleanup', state: 'todo' },
    ])
  })

  it('switches to active rule delivery when a worker follows up with real git steps', () => {
    const first = deliveryFromReport(
      undefined,
      {
        summary: 'Added cache guard',
        checks: [{ name: 'Tests', ok: true }],
        checksMs: 800,
        rule: 'Open a PR into dev',
        steps: [],
      },
      { base: 'dev', added: 15, removed: 2, files: 1, uncommitted: 0 },
      1000,
    )
    expect(botDeliveryWaits(first)).toBe(true)

    const second = deliveryFromReport(
      first,
      {
        summary: 'Added cache guard',
        checks: [{ name: 'Tests', ok: true }],
        checksMs: 800,
        rule: 'Open a PR into dev',
        steps: [
          { kind: 'push', state: 'running' },
          { kind: 'pr', state: 'todo' },
        ],
      },
      { base: 'dev', added: 15, removed: 2, files: 1, uncommitted: 0 },
      1500,
    )
    expect(botDeliveryHasSteps(second)).toBe(true)
    expect(botDeliveryWaits(second)).toBe(false)
    expect(deliveryNextText(second)).toContain('Now deliver as the rule says')
  })

  it('does not wait when a misfilled-rule delivery has empty worktree, is discarded, or is merged', () => {
    const emptyDelivery = deliveryFromReport(
      undefined,
      {
        summary: 'No-op check',
        checks: [{ name: 'Tests', ok: true }],
        checksMs: 300,
        rule: 'Run tests before delivery',
        steps: [],
      },
      { base: 'main', added: 0, removed: 0, files: 0, uncommitted: 0 },
      1000,
    )
    expect(emptyDelivery.empty).toBe(true)
    expect(botDeliveryWaits(emptyDelivery)).toBe(false)
    expect(isBotDeliveryPendingDecision(emptyDelivery)).toBe(false)

    const cleanupOnly: BotDelivery = {
      summary: 'Cleanup-only legacy state',
      checks: [],
      checksMs: null,
      rule: 'Run tests before delivery',
      steps: [{ kind: 'cleanup', state: 'todo' }],
      base: 'main',
      added: 4,
      removed: 1,
      files: 1,
      reportedAt: 1000,
    }
    expect(botDeliveryHasSteps(cleanupOnly)).toBe(false)
    expect(botDeliveryWaits(cleanupOnly)).toBe(true)
    expect(isBotDeliveryPendingDecision(cleanupOnly)).toBe(true)

    const discarded = deliveryAfterAction(cleanupOnly, 'discard')
    expect(botDeliveryWaits(discarded)).toBe(false)
    expect(isBotDeliveryPendingDecision(discarded)).toBe(false)

    const merged = deliveryMerged(cleanupOnly)
    expect(botDeliveryWaits(merged)).toBe(false)
    expect(isBotDeliveryPendingDecision(merged)).toBe(false)
  })

  it('instructs workers in <kettu-bot-work> to pass null for rule when rules only cover checks or manual merge', () => {
    const ctx = deliveryContext({
      botName: 'Dev',
      botHandle: 'dev',
      branch: 'kettu/fix-6822',
      role: '## Verification\n- Run `pnpm test` and `pnpm build` before delivery.',
    })
    expect(ctx).toContain('git delivery workflow rule')
    expect(ctx).toMatch(/pass null when rules only cover tests, builds, or reviews/i)
    expect(ctx).toMatch(/manual user merge/i)
  })

  it('detects and sanitizes legacy pre-#6628 <kettu-bot-work> blocks while leaving modern blocks untouched (#6863)', () => {
    const legacyMixed = [
      '<kettu-bot-work>',
      'You are doing work for Kettu Bot "Dev Ops" (@dev-ops). This session changes code in its own git worktree on branch kettu/fix-6863; keep every change there and commit it.',
      'Before delivering, run the checks the role file names.',
      '',
      '## Role instructions (ROLE.md)',
      '你只负责统筹调度和结果验证。收到新会话先读 `rules/triage.md`，再把具体任务分派给工作会话执行。',
      '',
      '## Delivery rules',
      '- Run `pnpm test` before delivery.',
      '- Open a PR targeting `dev`.',
      '</kettu-bot-work>',
    ].join('\n')

    expect(isLegacyBotWorkRoleContext(legacyMixed)).toBe(true)

    const upgraded = sanitizeLegacyBotWorkContext(legacyMixed)
    expect(isLegacyBotWorkRoleContext(upgraded)).toBe(false)
    expect(upgraded).toContain('<kettu-bot-work>')
    expect(upgraded).toContain('execution work session')
    expect(upgraded).toContain('Kettu Bot "Dev Ops" (@dev-ops)')
    expect(upgraded).toContain('on branch kettu/fix-6863')
    expect(upgraded).toContain('## Delivery & check rules (apply only when changing code)')
    expect(upgraded).toContain('Open a PR targeting `dev`.')
    expect(upgraded).not.toContain('## Role instructions (ROLE.md)')
    expect(upgraded).not.toContain('rules/triage.md')
    expect(upgraded).not.toContain('统筹调度')

    // Custom legacy wrapper without the standard v0.1.80 sentence still strips raw ROLE.md.
    const customLegacy = [
      '<kettu-bot-work>',
      'Custom legacy worktree wrapper.',
      '',
      '## Role instructions (ROLE.md)',
      'You are the main coordinator. Dispatch work sessions with start_session.',
      '</kettu-bot-work>',
    ].join('\n')
    expect(isLegacyBotWorkRoleContext(customLegacy)).toBe(true)
    const strippedCustom = sanitizeLegacyBotWorkContext(customLegacy)
    expect(isLegacyBotWorkRoleContext(strippedCustom)).toBe(false)
    expect(strippedCustom).toContain('Custom legacy worktree wrapper.')
    expect(strippedCustom).not.toContain('## Role instructions (ROLE.md)')
    expect(strippedCustom).not.toContain('start_session')

    // Modern post-#6628 <kettu-bot-work> and <kettu-bot-context> pass through byte-for-byte.
    const modern = deliveryContext({
      botName: 'Dev Ops',
      botHandle: 'dev-ops',
      branch: 'kettu/fix-6863',
      role: '## Delivery\n- Open a PR into `dev`.',
    })
    expect(isLegacyBotWorkRoleContext(modern)).toBe(false)
    expect(sanitizeLegacyBotWorkContext(modern)).toBe(modern)

    const mainContext = [
      '<kettu-bot-context>',
      'You are Kettu Bot "Dev Ops" (@dev-ops, id=bot-1).',
      '',
      '## Role instructions (ROLE.md)',
      '你只负责统筹调度。',
      '</kettu-bot-context>',
    ].join('\n')
    expect(isLegacyBotWorkRoleContext(mainContext)).toBe(false)
    expect(sanitizeLegacyBotWorkContext(mainContext)).toBe(mainContext)
  })
})

describe('Source base branch persistence, normalization, and merge target (#7492)', () => {
  it('validates base refs safely and normalizes worktree base refs to clean branch names', () => {
    expect(isValidBaseRef('dev')).toBe(true)
    expect(isValidBaseRef('release/v1.0')).toBe(true)
    expect(isValidBaseRef('origin/dev')).toBe(true)
    expect(isValidBaseRef('refs/heads/dev')).toBe(true)
    expect(isValidBaseRef('HEAD')).toBe(true)

    for (const bad of [
      '',
      '-x',
      '--all',
      '@',
      'main..dev',
      'dev@{upstream}',
      'HEAD~1',
      'main^',
      'dev:file',
      'a b',
      'dev.lock',
      '.hidden',
      'a//b',
      '/dev',
      'dev/',
    ]) {
      expect(baseRefProblem(bad)).not.toBeNull()
      expect(isValidBaseRef(bad)).toBe(false)
    }

    expect(normalizeWorktreeBaseBranch('dev')).toBe('dev')
    expect(normalizeWorktreeBaseBranch('origin/dev')).toBe('dev')
    expect(normalizeWorktreeBaseBranch('upstream/release/v1', 'upstream')).toBe('release/v1')
    expect(normalizeWorktreeBaseBranch('refs/heads/dev')).toBe('dev')
    expect(normalizeWorktreeBaseBranch('refs/remotes/origin/release/v1')).toBe('release/v1')
    expect(normalizeWorktreeBaseBranch('HEAD')).toBeNull()
    expect(normalizeWorktreeBaseBranch('')).toBeNull()
    expect(normalizeWorktreeBaseBranch(null)).toBeNull()
  })

  it('persists source base branch on delivery records and targets it on Merge and Push & PR actions', () => {
    const reported = deliveryFromReport(
      undefined,
      BASE_REPORT,
      { base: 'origin/dev', added: 12, removed: 3, files: 2, uncommitted: 0 },
      1000,
    )
    expect(reported.base).toBe('dev')

    const afterMerge = deliveryAfterAction(reported, 'merge')
    expect(afterMerge.steps).toEqual([
      { kind: 'push', state: 'todo' },
      { kind: 'merge', state: 'todo', into: 'dev' },
      { kind: 'cleanup', state: 'todo' },
    ])
    expect(deliveryActionText('merge', afterMerge)).toContain('merge this change into dev')
    expect(deliveryActionText('merge', afterMerge)).not.toContain('into main')

    const afterPr = deliveryAfterAction(reported, 'push_pr')
    expect(deliveryActionText('push_pr', afterPr)).toContain('pull request into dev')
    expect(deliveryActionText('merge', afterMerge, 'squash commit message')).toContain(
      '\n\nUser note: squash commit message',
    )
    expect(deliveryActionText('push_pr', afterPr, '  keep draft  ')).toContain(
      '\n\nUser note: keep draft',
    )
    expect(deliveryActionText('merge', afterMerge, '   ')).toBe(
      deliveryActionText('merge', afterMerge),
    )
    expect(deliveryActionText('discard', afterMerge, 'ignored on discard')).toBeNull()

    expect(BOT_DELIVERY_ACTION_NOTE_SINCE).toBe('0.1.111')
    expect(hostSupportsBotDeliveryActionNote('0.1.110', true)).toBe(false)
    expect(hostSupportsBotDeliveryActionNote('0.1.110', false)).toBe(false)
    expect(hostSupportsBotDeliveryActionNote('0.1.111', true)).toBe(true)
    expect(hostSupportsBotDeliveryActionNote('0.0.0', true)).toBe(true)
    expect(hostSupportsBotDeliveryActionNote(null, false)).toBe(true)
    expect(hostSupportsBotDeliveryActionNote(null, true)).toBe(false)

    // When change reading fails or has HEAD, fallbackBase preserves the recorded source branch.
    const fromFallback = deliveryFromReport(
      undefined,
      BASE_REPORT,
      { base: 'HEAD', added: null, removed: null, files: null, uncommitted: null },
      2000,
      'release/v2',
    )
    expect(fromFallback.base).toBe('release/v2')

    expect(isMissingWorktreeOrRepoError(Object.assign(new Error('nope'), { code: 'ENOENT' }))).toBe(
      true,
    )
    expect(isMissingWorktreeOrRepoError(new Error('fatal: not a git repository'))).toBe(true)
    expect(isMissingWorktreeOrRepoError(new Error('EPERM operation not permitted'))).toBe(false)
  })
})

describe('chat prompt settlement and rule-less follow-up steps for Bot delivery cards', () => {
  it('clears waiting, stuck, pending decision, and pending delivery state on deliveryPassed', () => {
    const waiting = deliveryFromReport(
      undefined,
      BASE_REPORT,
      { base: 'dev', added: 10, removed: 2, files: 2, uncommitted: 0 },
      1000,
    )
    expect(botDeliveryWaits(waiting)).toBe(true)
    expect(isBotDeliveryPendingDecision(waiting)).toBe(true)
    expect(hasPendingBotDelivery(waiting)).toBe(true)

    const passed = deliveryPassed(waiting, 2000)
    expect(passed.passedAt).toBe(2000)
    expect(botDeliveryWaits(passed)).toBe(false)
    expect(botDeliveryStuck(passed)).toBeNull()
    expect(isBotDeliveryPendingDecision(passed)).toBe(false)
    expect(hasPendingBotDelivery(passed)).toBe(false)
    expect(parseBotDelivery(passed)?.passedAt).toBe(2000)

    // Idempotent when already passed or non-waiting.
    expect(deliveryPassed(passed, 3000)).toBe(passed)

    // Stuck rule-based delivery also clears stoppedAt and stuck status when passed.
    const stuck: BotDelivery = {
      ...waiting,
      rule: 'Push and open PR',
      steps: [{ kind: 'push', state: 'failed' }],
      stoppedAt: 1500,
    }
    expect(botDeliveryStuck(stuck)).not.toBeNull()
    const passedStuck = deliveryPassed(stuck, 2500)
    expect(passedStuck.passedAt).toBe(2500)
    expect(passedStuck.stoppedAt).toBeUndefined()
    expect(botDeliveryWaits(passedStuck)).toBe(false)
    expect(botDeliveryStuck(passedStuck)).toBeNull()

    // Merge and cleanup converge cleanly and strip passedAt.
    expect(deliveryMerged(passed).passedAt).toBeUndefined()
    expect(deliveryCleaned(passed, 4000, true).passedAt).toBeUndefined()
  })

  it('keeps progressed git delivery steps reported with rule: null and resets passedAt on newer reports', () => {
    const initial = deliveryFromReport(
      undefined,
      BASE_REPORT,
      { base: 'dev', added: 14, removed: 3, files: 2, uncommitted: 0 },
      1000,
    )
    const passed = deliveryPassed(initial, 1500)

    // Follow-up turn pushes branch and opens PR without ROLE.md rule or card click.
    const prReported = deliveryFromReport(
      passed,
      {
        ...BASE_REPORT,
        rule: null,
        steps: [
          { kind: 'push', state: 'done' },
          { kind: 'pr', state: 'done', pr: 405 },
        ],
      },
      { base: 'dev', added: 14, removed: 3, files: 2, uncommitted: 0 },
      2000,
    )
    expect(prReported.passedAt).toBeUndefined()
    expect(prReported.steps).toEqual([
      { kind: 'push', state: 'done' },
      { kind: 'pr', state: 'done', pr: 405 },
    ])
    expect(botDeliveryHasSteps(prReported)).toBe(true)
    expect(botDeliveryWaits(prReported)).toBe(false)
    expect(isBotDeliveryPendingDecision(prReported)).toBe(false)
    expect(deliveryNextText(prReported)).toContain('All reported delivery steps are done')

    // Unstarted todo-only steps with rule: null on a fresh turn still wait for user choice.
    const accidentalTodo = deliveryFromReport(
      undefined,
      {
        ...BASE_REPORT,
        rule: null,
        steps: [{ kind: 'push', state: 'todo' }],
      },
      { base: 'dev', added: 4, removed: 1, files: 1, uncommitted: 0 },
      3000,
    )
    expect(accidentalTodo.steps).toEqual([])
    expect(botDeliveryWaits(accidentalTodo)).toBe(true)

    // A fresh rule-less report after a failed-then-passed delivery drops stale failed steps and awaits choice again.
    const failedThenPassed = deliveryPassed(
      {
        ...initial,
        rule: 'Push and open PR',
        steps: [
          { kind: 'push', state: 'done' },
          { kind: 'pr', state: 'failed' },
        ],
      },
      3500,
    )
    const freshAfterRework = deliveryFromReport(
      failedThenPassed,
      { ...BASE_REPORT, rule: null, steps: [{ kind: 'pr', state: 'done', pr: 406 }] },
      { base: 'dev', added: 14, removed: 3, files: 2, uncommitted: 0 },
      4000,
    )
    expect(freshAfterRework.passedAt).toBeUndefined()
    expect(freshAfterRework.steps).toEqual([
      { kind: 'push', state: 'done' },
      { kind: 'pr', state: 'done', pr: 406 },
    ])
    expect(botDeliveryWaits(freshAfterRework)).toBe(false)
  })
})

describe('Bot-chat triage and PR-preserving merge recovery for stuck deliveries', () => {
  it('holds stuck rule-based deliveries out of Waiting for you while triaging, and settles or falls back cleanly', () => {
    const stuck: BotDelivery = {
      summary: 'Fix sync dotfiles and move reads',
      checks: [{ name: 'Tests', ok: true, count: 82 }],
      checksMs: 32_000,
      rule: 'Open a --base dev PR and squash-merge into dev once all required checks pass green.',
      steps: [
        { kind: 'push', state: 'done' },
        { kind: 'pr', state: 'done', pr: 13067 },
        { kind: 'ci', state: 'failed', passed: 8, total: 10 },
        { kind: 'merge', state: 'todo', into: 'dev' },
        { kind: 'cleanup', state: 'todo' },
      ],
      base: 'dev',
      added: 120,
      removed: 20,
      files: 6,
      stoppedAt: 1500,
      reportedAt: 1000,
    }

    expect(botDeliveryHasPr(stuck)).toBe(true)
    expect(botDeliveryStuck(stuck)).toMatchObject({ step: { kind: 'ci' }, failed: true })
    expect(botDeliveryWaits(stuck)).toBe(true)

    const triaging = deliveryStartTriage(stuck)
    expect(triaging.triaging).toBe(true)
    expect(parseBotDelivery(triaging)?.triaging).toBe(true)
    expect(botDeliveryStuck(triaging)).toBeNull()
    expect(botDeliveryStuckStep(triaging)).toMatchObject({ step: { kind: 'ci' }, failed: true })
    expect(botDeliveryWaits(triaging)).toBe(false)
    expect(isBotDeliveryPendingDecision(triaging)).toBe(false)
    expect(hasPendingBotDelivery(triaging)).toBe(true)

    // Remote sync preserves and clears triaging.
    const syncedOn = deliverySynced(stuck, triaging)
    expect(syncedOn.triaging).toBe(true)

    // Fallback when Bot chat cannot handle it restores stuck waiting state.
    const escalated = deliveryEndTriage(triaging)
    expect(escalated.triaging).toBeUndefined()
    expect(botDeliveryStuck(escalated)).toMatchObject({ step: { kind: 'ci' }, failed: true })
    expect(botDeliveryWaits(escalated)).toBe(true)
    expect(deliverySynced(syncedOn, escalated).triaging).toBeUndefined()

    // Normal Bot chat turn settles triaging into passedAt.
    const settled = deliveryPassed(triaging, 2500)
    expect(settled.passedAt).toBe(2500)
    expect(settled.triaging).toBeUndefined()
    expect(settled.stoppedAt).toBeUndefined()
    expect(botDeliveryWaits(settled)).toBe(false)
    expect(botDeliveryStuck(settled)).toBeNull()

    // No-rule deliveries are never put into triage.
    const noRule = deliveryFromReport(
      undefined,
      BASE_REPORT,
      { base: 'dev', added: 5, removed: 1, files: 1, uncommitted: 0 },
      1000,
    )
    expect(botDeliveryHasPr(noRule)).toBe(false)
    expect(deliveryStartTriage(noRule)).toBe(noRule)
  })

  it('preserves completed push, PR number, and CI steps when merging a stuck PR delivery', () => {
    const stuckWithPr: BotDelivery = {
      summary: 'Fix sync dotfiles',
      checks: [{ name: 'Tests', ok: true }],
      checksMs: 5000,
      rule: 'Open a --base dev PR and merge when CI is green.',
      steps: [
        { kind: 'push', state: 'done' },
        { kind: 'pr', state: 'done', pr: 13067 },
        { kind: 'ci', state: 'failed', passed: 8, total: 10 },
        { kind: 'merge', state: 'todo', into: 'dev' },
        { kind: 'cleanup', state: 'todo' },
      ],
      base: 'dev',
      added: 40,
      removed: 10,
      files: 3,
      stoppedAt: 1500,
      reportedAt: 1000,
    }

    const afterMerge = deliveryAfterAction(stuckWithPr, 'merge')
    expect(afterMerge.choice).toBe('merge')
    expect(afterMerge.stoppedAt).toBeUndefined()
    expect(afterMerge.steps).toEqual([
      { kind: 'push', state: 'done' },
      { kind: 'pr', state: 'done', pr: 13067 },
      { kind: 'ci', state: 'todo' },
      { kind: 'merge', state: 'todo', into: 'dev' },
      { kind: 'cleanup', state: 'todo' },
    ])
    expect(botDeliveryWaits(afterMerge)).toBe(false)
    expect(deliveryActionText('merge', afterMerge)).toContain('pull request #13067 into dev')

    // If CI already passed and only merge failed, keep ci: done intact.
    const ciGreenMergeFailed: BotDelivery = {
      ...stuckWithPr,
      steps: [
        { kind: 'push', state: 'done' },
        { kind: 'pr', state: 'done', pr: 13067 },
        { kind: 'ci', state: 'done', passed: 10, total: 10 },
        { kind: 'merge', state: 'failed', into: 'dev' },
        { kind: 'cleanup', state: 'todo' },
      ],
    }
    expect(deliveryAfterAction(ciGreenMergeFailed, 'merge').steps).toEqual([
      { kind: 'push', state: 'done' },
      { kind: 'pr', state: 'done', pr: 13067 },
      { kind: 'ci', state: 'done', passed: 10, total: 10 },
      { kind: 'merge', state: 'todo', into: 'dev' },
      { kind: 'cleanup', state: 'todo' },
    ])
  })

  it('keeps unsettled worktree deliveries actionable after chat follow-up (passedInChat) while blocking genuine rework (#13184)', () => {
    const waiting = deliveryFromReport(
      undefined,
      BASE_REPORT,
      { base: 'main', added: 15, removed: 2, files: 2, uncommitted: 0 },
      1000,
    )
    expect(botDeliveryWaits(waiting)).toBe(true)
    expect(botDeliveryCanAct(waiting)).toBe(true)

    // Follow-up message in Bot chat quiets attention but leaves the unsettled worktree actionable.
    const chatPassed = deliveryPassed(waiting, 2000, { inChat: true })
    expect(chatPassed.passedAt).toBe(2000)
    expect(chatPassed.passedInChat).toBe(true)
    expect(parseBotDelivery(chatPassed)?.passedInChat).toBe(true)
    expect(botDeliveryWaits(chatPassed)).toBe(false)
    expect(botDeliveryCanAct(chatPassed)).toBe(true)

    // Syncing to/from remote work host preserves passedInChat, and acting clears both flags.
    const synced = deliverySynced(waiting, chatPassed)
    expect(synced.passedAt).toBe(2000)
    expect(synced.passedInChat).toBe(true)
    const afterMerge = deliveryAfterAction(chatPassed, 'merge')
    expect(afterMerge.passedAt).toBeUndefined()
    expect(afterMerge.passedInChat).toBeUndefined()
    expect(afterMerge.choice).toBe('merge')
    expect(botDeliveryCanAct(afterMerge)).toBe(false)

    // Genuine rework on the work session clears passedInChat so stale card actions are refused.
    const reworked = deliveryPassed(chatPassed, 3000)
    expect(reworked.passedAt).toBe(3000)
    expect(reworked.passedInChat).toBeUndefined()
    expect(botDeliveryCanAct(reworked)).toBe(false)
    expect(deliverySynced(synced, reworked).passedInChat).toBeUndefined()

    // Merged or cleaned deliveries clear passedInChat too.
    expect(deliveryMerged(chatPassed).passedInChat).toBeUndefined()
    expect(deliveryCleaned(chatPassed, 4000, true).passedInChat).toBeUndefined()
  })
})
