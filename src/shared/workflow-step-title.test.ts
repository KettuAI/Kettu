import { describe, expect, it } from 'vitest'
import {
  extractEditableStepSuffix,
  isWorkflowStepSystemPromptTitle,
  resolveStepTitleParts,
  workflowStepFallbackTitle,
} from './workflow-step-title'

describe('workflow-step-title', () => {
  it('renders tree density with immutable prefix and working fallback when no generated title yet', () => {
    const res = resolveStepTitleParts({
      density: 'tree',
      summary: {
        title: 'Build feature · Design',
        task: {
          taskId: 't-1',
          stepId: 'design',
          roundId: 'r-1',
          stepIndex: 2,
          stepPrefix: '02 Design',
          round: 1,
          workflowShortName: 'Feature',
          taskTitle: 'Build feature',
          stepMode: 'review',
          generatedTitle: null,
        },
      },
      workingLabel: 'Working…',
      waitingInputLabel: 'Waiting for input…',
    })

    expect(res.badge).toBe('02 Design')
    expect(res.suffix).toBe('Working…')
    expect(res.full).toBe('[02 Design] Working…')
    expect(res.hasDynamicTitle).toBe(false)
  })

  it('uses waitingInputLabel for input steps before dynamic title arrives', () => {
    const res = resolveStepTitleParts({
      density: 'tree',
      summary: {
        title: null,
        task: {
          taskId: 't-1',
          stepId: 'brief',
          roundId: 'r-1',
          stepIndex: 1,
          stepPrefix: '01 需求输入',
          round: 1,
          workflowShortName: '功能交付',
          stepMode: 'input',
          generatedTitle: null,
        },
      },
      workingLabel: '进行中…',
      waitingInputLabel: '等待输入…',
    })

    expect(res.badge).toBe('01 需求输入')
    expect(res.suffix).toBe('等待输入…')
    expect(res.full).toBe('[01 需求输入] 等待输入…')
  })

  it('renders flat density with workflow short name, prefix, multi-round badge, and dynamic title', () => {
    const res = resolveStepTitleParts({
      density: 'flat',
      summary: {
        title: null,
        task: {
          taskId: 't-1',
          stepId: 'design',
          roundId: 'r-2',
          stepIndex: 2,
          stepPrefix: '02 设计',
          round: 2,
          workflowShortName: '重构流',
          taskTitle: 'Workflow 两段式体验重构',
          stepMode: 'collab',
          generatedTitle: '梳理两段式流程与 Schema',
        },
      },
      workingLabel: '进行中…',
      waitingInputLabel: '等待输入…',
    })

    expect(res.badge).toBe('重构流 · 02 设计 · R2')
    expect(res.suffix).toBe('梳理两段式流程与 Schema')
    expect(res.full).toBe('[重构流 · 02 设计 · R2] 梳理两段式流程与 Schema')
    expect(res.hasDynamicTitle).toBe(true)
  })

  it('locks user-renamed suffix while preserving immutable system prefix', () => {
    const summary = {
      title: '自定义安全复核',
      task: {
        taskId: 't-1',
        stepId: 'review',
        roundId: 'r-1',
        stepIndex: 3,
        stepPrefix: '03 Review',
        round: 1,
        workflowShortName: 'Ship',
        generatedTitle: 'Old generated title',
        titleLocked: true,
      },
    }

    const res = resolveStepTitleParts({
      density: 'flat',
      summary,
      workingLabel: 'Working…',
      waitingInputLabel: 'Waiting for input…',
    })
    expect(res.badge).toBe('Ship · 03 Review')
    expect(res.suffix).toBe('自定义安全复核')
    expect(res.titleLocked).toBe(true)
    expect(
      extractEditableStepSuffix({ title: '[03 Review] 自定义安全复核', task: summary.task }),
    ).toBe('自定义安全复核')
  })

  it('extracts editable suffix cleanly without exposing bracket prefix', () => {
    expect(
      extractEditableStepSuffix({
        title: '[02 Design] Draft API contract',
        task: {
          taskId: 't-1',
          stepId: 'design',
          roundId: 'r-1',
          stepPrefix: '02 Design',
          generatedTitle: null,
          titleLocked: true,
        },
      }),
    ).toBe('Draft API contract')
  })

  it('does not show working fallback on completed or unstarted steps without a dynamic title', () => {
    const done = resolveStepTitleParts({
      density: 'tree',
      step: {
        id: 'build',
        name: 'Implement & Verify',
        prefix: '03 Build',
        mode: 'review',
        state: 'done',
        generatedTitle: null,
      },
      workingLabel: 'Working…',
      waitingInputLabel: 'Waiting for input…',
    })
    expect(done.badge).toBe('03 Build')
    expect(done.suffix).toBe('Implement & Verify')
    expect(done.hasDynamicTitle).toBe(false)

    const unstartedSameName = resolveStepTitleParts({
      density: 'tree',
      step: {
        id: 'ship',
        name: 'Ship',
        prefix: '04 Ship',
        mode: 'auto',
        state: 'not_reached',
        generatedTitle: null,
      },
      workingLabel: 'Working…',
      waitingInputLabel: 'Waiting for input…',
    })
    expect(unstartedSameName.badge).toBe('04 Ship')
    expect(unstartedSameName.suffix).toBe('')
    expect(unstartedSameName.full).toBe('[04 Ship]')
  })

  it('omits the working fallback while a step is held by user, restores it on resume, and keeps generated titles', () => {
    const baseSummary = {
      title: '修好结账金额 · Edit',
      task: {
        taskId: 't-1',
        stepId: 'edit',
        roundId: 'r-1',
        stepIndex: 2,
        stepName: 'Edit',
        stepPrefix: '02 修改',
        round: 1,
        workflowShortName: '修问题',
        taskTitle: '修好结账金额',
        stepMode: 'auto' as const,
        generatedTitle: null,
      },
    }

    // Held via step.heldByUser (sidebar step row / top bar before view loads)
    const heldByStep = resolveStepTitleParts({
      density: 'tree',
      locale: 'zh-CN',
      summary: baseSummary,
      step: {
        id: 'edit',
        name: 'Edit',
        displayName: '修改',
        prefix: '02 修改',
        mode: 'auto',
        state: 'waiting',
        generatedTitle: null,
        heldByUser: 'stopped',
      },
      round: {
        stepId: 'edit',
        n: 1,
        state: 'working',
        generatedTitle: null,
      },
      workingLabel: '进行中…',
      waitingInputLabel: '等待输入…',
    })
    expect(heldByStep.badge).toBe('02 修改')
    expect(heldByStep.suffix).toBe('')
    expect(heldByStep.full).toBe('[02 修改]')
    expect(heldByStep.hasDynamicTitle).toBe(false)

    // Held via round.heldByUser (flowchart right inspector / talking state / unknown value normalized)
    const heldByRound = resolveStepTitleParts({
      density: 'tree',
      locale: 'zh-CN',
      summary: baseSummary,
      step: {
        id: 'edit',
        name: 'Edit',
        displayName: '修改',
        prefix: '02 修改',
        mode: 'auto',
        state: 'waiting',
        generatedTitle: null,
      },
      round: {
        stepId: 'edit',
        n: 1,
        state: 'working',
        generatedTitle: null,
        heldByUser: 'talking',
      },
      workingLabel: '进行中…',
      waitingInputLabel: '等待输入…',
    })
    expect(heldByRound.suffix).toBe('')
    expect(heldByRound.full).toBe('[02 修改]')

    // Unknown future heldByUser values still normalize as held (inactive)
    const heldUnknown = resolveStepTitleParts({
      density: 'tree',
      locale: 'zh-CN',
      summary: baseSummary,
      step: {
        id: 'edit',
        name: 'Edit',
        displayName: '修改',
        prefix: '02 修改',
        mode: 'auto',
        state: 'waiting',
        generatedTitle: null,
        heldByUser: 'future_hold_mode' as unknown as 'talking',
      },
      round: {
        stepId: 'edit',
        n: 1,
        state: 'working',
        generatedTitle: null,
      },
      workingLabel: '进行中…',
      waitingInputLabel: '等待输入…',
    })
    expect(heldUnknown.suffix).toBe('')
    expect(heldUnknown.full).toBe('[02 修改]')

    // After Keep going (heldByUser cleared, step running again): Working fallback returns
    const resumed = resolveStepTitleParts({
      density: 'tree',
      locale: 'zh-CN',
      summary: baseSummary,
      step: {
        id: 'edit',
        name: 'Edit',
        displayName: '修改',
        prefix: '02 修改',
        mode: 'auto',
        state: 'running',
        generatedTitle: null,
      },
      round: {
        stepId: 'edit',
        n: 1,
        state: 'working',
        generatedTitle: null,
      },
      workingLabel: '进行中…',
      waitingInputLabel: '等待输入…',
    })
    expect(resumed.suffix).toBe('进行中…')
    expect(resumed.full).toBe('[02 修改] 进行中…')

    // Existing generatedTitle stays intact while held
    const heldWithDynamic = resolveStepTitleParts({
      density: 'tree',
      locale: 'zh-CN',
      summary: {
        ...baseSummary,
        task: { ...baseSummary.task, generatedTitle: '修复优惠券舍入误差' },
      },
      step: {
        id: 'edit',
        name: 'Edit',
        displayName: '修改',
        prefix: '02 修改',
        mode: 'auto',
        state: 'waiting',
        generatedTitle: '修复优惠券舍入误差',
        heldByUser: 'stopped',
      },
      round: {
        stepId: 'edit',
        n: 1,
        state: 'working',
        generatedTitle: '修复优惠券舍入误差',
        heldByUser: 'stopped',
      },
      workingLabel: '进行中…',
      waitingInputLabel: '等待输入…',
    })
    expect(heldWithDynamic.badge).toBe('02 修改')
    expect(heldWithDynamic.suffix).toBe('修复优惠券舍入误差')
    expect(heldWithDynamic.hasDynamicTitle).toBe(true)
  })

  it('builds human-readable fallback titles from task/workflow and step name', () => {
    expect(
      workflowStepFallbackTitle({
        taskTitle: 'Fix login timeout',
        workflowName: 'Bug Fix',
        stepName: 'Investigate',
        stepPrefix: '01 Investigate',
        stepId: 'investigate',
      }),
    ).toBe('Fix login timeout · Investigate')

    expect(
      workflowStepFallbackTitle({
        taskTitle: '   ',
        workflowName: 'Bug Fix',
        stepName: 'Investigate',
      }),
    ).toBe('Bug Fix · Investigate')

    expect(
      workflowStepFallbackTitle({
        workflowShortName: 'Ship',
        stepPrefix: '02 Design',
        stepId: 'design',
      }),
    ).toBe('Ship · Design')

    expect(
      workflowStepFallbackTitle({
        taskTitle: 'Plan',
        stepName: 'Plan',
      }),
    ).toBe('Plan')

    expect(workflowStepFallbackTitle({ stepId: 'verify' })).toBe('verify')
    expect(workflowStepFallbackTitle({})).toBeNull()
  })

  it('detects raw workflow system prompt slices and never exposes them as dynamic suffixes (#6823)', () => {
    const polluted = 'You are doing one step of a task that Kettu runs through the'
    expect(isWorkflowStepSystemPromptTitle(polluted)).toBe(true)
    expect(
      isWorkflowStepSystemPromptTitle(
        'You are doing one remote step on host "builder" for the workflow "Ship".',
      ),
    ).toBe(true)
    expect(isWorkflowStepSystemPromptTitle('The step "Plan" starts again (round 2).')).toBe(true)
    expect(isWorkflowStepSystemPromptTitle('Fix login timeout · Investigate')).toBe(false)
    expect(isWorkflowStepSystemPromptTitle('Audit auth timeout')).toBe(false)

    const summary = {
      title: polluted,
      task: {
        taskId: 't-1',
        stepId: 'investigate',
        roundId: 'r-1',
        stepIndex: 1,
        stepName: 'Investigate',
        stepPrefix: '01 Investigate',
        round: 1,
        workflowShortName: 'Bug Fix',
        taskTitle: 'Fix login timeout',
        stepMode: 'auto' as const,
        generatedTitle: null,
      },
    }

    const running = resolveStepTitleParts({
      density: 'flat',
      summary,
      workingLabel: 'Working…',
      waitingInputLabel: 'Waiting for input…',
    })
    expect(running.badge).toBe('Bug Fix · 01 Investigate')
    expect(running.suffix).toBe('Working…')
    expect(running.hasDynamicTitle).toBe(false)
    expect(running.full).not.toContain('You are doing one step')
    expect(extractEditableStepSuffix(summary)).toBe('')

    const customPrefixFallback = {
      title: 'Ship v0.2 · Requirement Brief',
      task: {
        taskId: 't-2',
        stepId: 'brief',
        roundId: 'r-1',
        stepIndex: 1,
        stepName: 'Requirement Brief',
        stepPrefix: '01 Brief',
        round: 1,
        workflowShortName: 'Release',
        taskTitle: 'Ship v0.2',
        stepMode: 'auto' as const,
        generatedTitle: null,
      },
    }
    const resolvedCustom = resolveStepTitleParts({
      density: 'flat',
      summary: customPrefixFallback,
      workingLabel: 'Working…',
      waitingInputLabel: 'Waiting for input…',
    })
    expect(resolvedCustom.badge).toBe('Release · 01 Brief')
    expect(resolvedCustom.suffix).toBe('Working…')
    expect(resolvedCustom.hasDynamicTitle).toBe(false)
    expect(extractEditableStepSuffix(customPrefixFallback)).toBe('')
  })
})
