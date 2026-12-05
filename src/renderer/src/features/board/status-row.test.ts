import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@renderer/features/shell/panel-button', () => ({
  PaneIcon: () => createElement('span', { className: 'mock-icon' }),
}))

vi.mock('@renderer/features/sidebar/sortable-list', () => ({
  SortableGroup: ({
    children,
    className,
  }: {
    children: (ref: () => void) => ReactNode
    className?: string
  }) =>
    createElement(
      'div',
      { className },
      children(() => {}),
    ),
}))

import { BoardSection } from './section-shell'
import { BranchPair, StatusRow } from './status-row'

describe('StatusRow 独立双行弹性布局', () => {
  it('将 Row 1 与 Row 2 拆分到独立弹性行中，避免 Row 1 右侧指标挤压副标题与分支对', () => {
    const html = renderToStaticMarkup(
      createElement(StatusRow, {
        icon: createElement('span', null, 'PR'),
        iconTone: 'success',
        title: 'docs(readme): sync sponsor wall to main',
        subinfo: '#4164',
        metric: createElement('span', null, '+52 -0'),
        label: 'Checks',
        labelTone: 'info',
        subtitle: createElement(BranchPair, { head: 'docs/readme-sync-main', base: 'main' }),
        trailing: createElement('button', { type: 'button' }, 'AF'),
        trailingOnHover: true,
        subother: 'Watching CI',
      }),
    )

    expect(html).toContain('class="kb-st-main"')
    expect(html).toContain('class="kb-st-row1"')
    expect(html).toContain('class="kb-st-row2 kb-st-row2--hover-trail"')
    expect(html).toContain('class="kb-st-trailing kb-st-trailing--hover"')
    expect(html).toContain('class="kb-st-subother"')
  })

  it('常驻右侧操作按钮（如 Stop）正常占位，不启用 hover 叠加类', () => {
    const html = renderToStaticMarkup(
      createElement(StatusRow, {
        icon: createElement('span', null, 'T'),
        title: 'Watch KettuAI/Kettu#4164 CI',
        metric: '1:11',
        label: 'Watch',
        subtitle: createElement('span', null, 'CI/Prepare'),
        trailing: createElement('button', { type: 'button' }, 'Stop'),
        trailingOnHover: false,
      }),
    )

    expect(html).toContain('class="kb-st-row2"')
    expect(html).not.toContain('kb-st-row2--hover-trail')
    expect(html).toContain('class="kb-st-trailing"')
  })

  it('compact 模式下仅有 trailing 而无 subtitle 时不启用绝对定位叠加，防止 Row 2 高度塌陷', () => {
    const html = renderToStaticMarkup(
      createElement(StatusRow, {
        icon: createElement('span', null, 'A'),
        title: 'Subagent',
        label: 'Running',
        trailing: createElement('button', { type: 'button' }, 'Stop'),
        trailingOnHover: true,
      }),
    )

    expect(html).toContain('class="kb-st-row2"')
    expect(html).not.toContain('kb-st-row2--hover-trail')
    expect(html).not.toContain('kb-st-subtitle')
  })
})

describe('BoardSection 窄窗叠层卡内滚动标记', () => {
  it('展开且分配了 overlayMaxHeight 时标记 data-body-scroll、设置 --kb-sec-max-h 并渲染卡内底渐隐', () => {
    const html = renderToStaticMarkup(
      createElement(BoardSection, {
        id: 'status',
        index: 0,
        title: 'Status',
        open: true,
        onToggleOpen: () => {},
        overlayMaxHeight: 420,
        children: createElement('div', null, 'Row 1'),
      }),
    )

    expect(html).toContain('data-body-scroll="true"')
    expect(html).toContain('--kb-sec-max-h:420px')
    expect(html).toContain('kb-sec-body-content')
    expect(html).toContain('kb-sec-inner-fade')
  })

  it('未限高或已收起时不启用卡内滚动，保持完整自然展开', () => {
    const expanded = renderToStaticMarkup(
      createElement(BoardSection, {
        id: 'status',
        index: 0,
        title: 'Status',
        open: true,
        onToggleOpen: () => {},
        overlayMaxHeight: null,
        children: createElement('div', null, 'Row 1'),
      }),
    )
    const collapsed = renderToStaticMarkup(
      createElement(BoardSection, {
        id: 'status',
        index: 0,
        title: 'Status',
        open: false,
        onToggleOpen: () => {},
        overlayMaxHeight: 420,
        children: createElement('div', null, 'Row 1'),
      }),
    )

    expect(expanded).not.toContain('data-body-scroll')
    expect(expanded).not.toContain('kb-sec-inner-fade')
    expect(collapsed).not.toContain('data-body-scroll')
    expect(collapsed).not.toContain('kb-sec-inner-fade')
  })
})
