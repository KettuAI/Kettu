import { describe, expect, it } from 'vitest'
import { extractEditableStepSuffix, resolveStepTitleParts } from './workflow-step-title'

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
})
