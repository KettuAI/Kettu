import { describe, expect, it } from 'vitest'
import type { ThreadState, ToolEntry } from '@shared/thread'
import { pictureRun } from '@renderer/features/session/markdown/local-images'
import {
  mediaCollector,
  NamedMedia,
  namedMedia,
  sameFile,
  toolMedia,
} from '@renderer/features/session/media/named'
import { fileKey, markdownFiles, threadItems } from '@renderer/features/session/media/viewer-items'

const POSIX_ROOT = '/Users/dev/project'
const WIN_ROOT = 'C:\\Users\\Dev\\Project'
const REMOTE_POSIX_ROOT = 'kettu-host:0123456789abcdef0123456789abcdef:/home/dev/project'
const REMOTE_WIN_ROOT = 'kettu-host:0123456789abcdef0123456789abcdef:C:\\Users\\Dev\\Project'

function imgNode(target: string) {
  return {
    type: 'element',
    tagName: 'img',
    properties: { src: `/#local-image:${encodeURIComponent(target)}` },
  }
}

describe('sameFile 路径规范化', () => {
  it('统一解包 file://、file://localhost/、file:/ 与相对/绝对路径', () => {
    const expected = '/Users/dev/project/a.png'
    expect(sameFile('a.png', POSIX_ROOT)).toBe(expected)
    expect(sameFile('./a.png', POSIX_ROOT)).toBe(expected)
    expect(sameFile('././a.png', `${POSIX_ROOT}/`)).toBe(expected)
    expect(sameFile('/Users/dev/project/a.png', POSIX_ROOT)).toBe(expected)
    expect(sameFile('file:///Users/dev/project/a.png', POSIX_ROOT)).toBe(expected)
    expect(sameFile('file://localhost/Users/dev/project/a.png', POSIX_ROOT)).toBe(expected)
    expect(sameFile('FILE://LOCALHOST/Users/dev/project/a.png', POSIX_ROOT)).toBe(expected)
    expect(sameFile('file:/Users/dev/project/a.png', POSIX_ROOT)).toBe(expected)
    expect(sameFile('file:///Users/dev/project/a.png?raw=1#top', POSIX_ROOT)).toBe(expected)
  })

  it('正确折叠 . 与 ..、合并重复斜杠，并保留文件名中的双点', () => {
    expect(sameFile('./sub/../a.png', POSIX_ROOT)).toBe('/Users/dev/project/a.png')
    expect(sameFile('sub//nested/./../a.png', POSIX_ROOT)).toBe('/Users/dev/project/sub/a.png')
    expect(sameFile('../sibling/./a.png', POSIX_ROOT)).toBe('/Users/dev/sibling/a.png')
    expect(sameFile('../../../../../../a.png', POSIX_ROOT)).toBe('/a.png')
    expect(sameFile('file:///Users/dev/project/sub/../a.png', POSIX_ROOT)).toBe(
      '/Users/dev/project/a.png',
    )
    expect(sameFile('foo..bar.png', POSIX_ROOT)).toBe('/Users/dev/project/foo..bar.png')
    // 无工作区根目录时就地折叠相对路径且保留前置 ..
    expect(sameFile('./a.png')).toBe('a.png')
    expect(sameFile('./sub/../a.png')).toBe('a.png')
    expect(sameFile('./../a.png')).toBe('../a.png')
    expect(sameFile('sub/../../a.png')).toBe('../a.png')
    expect(sameFile('a.png', '/')).toBe('/a.png')
  })

  it('安全百分号解码中文/空格/括号并对非法 % 容错，不做二次解码', () => {
    const chineseRoot = '/Users/dev/我的项目'
    const expected = '/Users/dev/我的项目/截图 1 (final).png'
    expect(
      sameFile(
        'file:///Users/dev/%E6%88%91%E7%9A%84%E9%A1%B9%E7%9B%AE/%E6%88%AA%E5%9B%BE%201%20%28final%29.png',
        chineseRoot,
      ),
    ).toBe(expected)
    expect(sameFile('截图 1 (final).png', chineseRoot)).toBe(expected)
    expect(sameFile('./%E6%88%AA%E5%9B%BE%201%20(final).png', chineseRoot)).toBe(expected)

    // 非法百分号与截断 UTF-8 不抛错且不破坏周围合法编码
    expect(sameFile('100%done.png', POSIX_ROOT)).toBe('/Users/dev/project/100%done.png')
    expect(sameFile('file:///Users/dev/project/100%25done.png', POSIX_ROOT)).toBe(
      '/Users/dev/project/100%done.png',
    )
    expect(sameFile('100%ZZ%20done.png', POSIX_ROOT)).toBe('/Users/dev/project/100%ZZ done.png')
    expect(sameFile('bad%E4%B8%20ok.png', POSIX_ROOT)).toBe('/Users/dev/project/bad%E4%B8 ok.png')

    // 保留编码斜杠不拆目录，且仅解码一次
    expect(sameFile('a%2Fb.png', POSIX_ROOT)).toBe('/Users/dev/project/a%2Fb.png')
    expect(sameFile('a%2520b.png', POSIX_ROOT)).toBe('/Users/dev/project/a%20b.png')

    // 工作区目录本身的字面 %20 不被误解码，与编码后的 file:// URI 匹配
    const percentRoot = '/Users/dev/100%20dir'
    expect(sameFile('a.png', percentRoot)).toBe('/Users/dev/100%20dir/a.png')
    expect(sameFile('file:///Users/dev/100%2520dir/a.png', percentRoot)).toBe(
      '/Users/dev/100%20dir/a.png',
    )
  })

  it('统一 Windows 盘符、反斜杠、大小写与 UNC 路径，并兼容远程 kettu-host 前缀', () => {
    const expected = 'c:/users/dev/project/assets/hero.png'
    expect(sameFile('assets\\Hero.PNG', WIN_ROOT)).toBe(expected)
    expect(sameFile('./Assets/sub/../hero.png', `${WIN_ROOT}\\`)).toBe(expected)
    expect(sameFile('C:\\Users\\Dev\\Project\\assets\\HERO.png', WIN_ROOT)).toBe(expected)
    expect(sameFile('c:/users/dev/project/assets/hero.png', WIN_ROOT)).toBe(expected)
    expect(sameFile('/C:/Users/Dev/Project/assets/hero.png', WIN_ROOT)).toBe(expected)
    expect(sameFile('file:///C:/Users/Dev/Project/assets/hero.png', WIN_ROOT)).toBe(expected)
    expect(
      sameFile('file://localhost/c%3A/Users/Dev/Project/./sub/../Assets/Hero.PNG', WIN_ROOT),
    ).toBe(expected)
    expect(sameFile('..\\Other\\Pic.PNG', WIN_ROOT)).toBe('c:/users/dev/other/pic.png')

    // UNC 路径与远程 file://host/share 对齐，且不会和本地根碰撞
    expect(sameFile('\\\\Server\\Share\\Dir\\..\\A.PNG')).toBe('//server/share/a.png')
    expect(sameFile('file://server/share/a.png')).toBe('//server/share/a.png')
    expect(sameFile('file://other-host/Users/dev/project/a.png', POSIX_ROOT)).not.toBe(
      sameFile('/Users/dev/project/a.png', POSIX_ROOT),
    )

    // 远程主机前缀的 workspaceRoot 先剥离前缀再归约
    expect(sameFile('a.png', REMOTE_POSIX_ROOT)).toBe('/home/dev/project/a.png')
    expect(sameFile('file:///home/dev/project/a.png', REMOTE_POSIX_ROOT)).toBe(
      '/home/dev/project/a.png',
    )
    expect(sameFile('Assets\\Hero.PNG', REMOTE_WIN_ROOT)).toBe(expected)
    expect(sameFile('file:///C:/Users/Dev/Project/assets/hero.png', REMOTE_WIN_ROOT)).toBe(expected)
  })

  it('保留 ~/、外部 URL 与不同文件的独立性', () => {
    expect(sameFile('~/Desktop/./sub/../a.png', POSIX_ROOT)).toBe('~/Desktop/a.png')
    expect(sameFile('https://example.com/a.png', POSIX_ROOT)).toBe('https://example.com/a.png')
    expect(sameFile('a.png', POSIX_ROOT)).not.toBe(sameFile('copy/a.png', POSIX_ROOT))
    expect(sameFile('   ', POSIX_ROOT)).toBe('')
  })
})

describe('mediaCollector、namedMedia 与 NamedMedia 去重协调', () => {
  it('mediaCollector 与 namedMedia 在块内按规范化路径去重并保留首次原始写法', () => {
    const collector = mediaCollector(POSIX_ROOT)
    collector.link('file:///Users/dev/project/a.png')
    collector.code('a.png')
    collector.code('./a.png')
    collector.code('/Users/dev/project/sub/../a.png')
    expect(collector.found).toEqual(['file:///Users/dev/project/a.png'])

    // 目录上下文拼接裸名后与 file:// 等价去重
    const withFolder = mediaCollector(POSIX_ROOT)
    withFolder.code('/Users/dev/project/shots/')
    withFolder.code('a.png')
    withFolder.link('file://localhost/Users/dev/project/shots/a.png')
    expect(withFolder.found).toEqual(['/Users/dev/project/shots/a.png'])

    // HAST 区块中行内代码与 #local: 链接混写等价去重
    const block = {
      type: 'element',
      tagName: 'p',
      children: [
        { type: 'element', tagName: 'code', children: [{ type: 'text', value: 'a.png' }] },
        { type: 'element', tagName: 'code', children: [{ type: 'text', value: './a.png' }] },
        {
          type: 'element',
          tagName: 'a',
          properties: {
            href: `#local:${encodeURIComponent('file:///Users/dev/project/a.png')}`,
          },
          children: [{ type: 'text', value: 'a.png' }],
        },
      ],
    }
    expect(namedMedia(block, POSIX_ROOT)).toEqual(['a.png'])
  })

  it('NamedMedia 块内去重、跨块去重并由显式 ![]() 压制等价路径的自动预览', () => {
    const named = new NamedMedia<number>((a, b) => a < b, POSIX_ROOT)
    const claim1 = {
      at: 1,
      paths: ['file:///Users/dev/project/a.png', './a.png', 'b.png'],
    }
    const claim2 = {
      at: 2,
      paths: ['/Users/dev/project/b.png', 'file://localhost/Users/dev/project/c.png'],
    }
    const unclaim1 = named.claim(claim1)
    const unclaim2 = named.claim(claim2)

    // 块 1 自身去重，块 2 仅保留尚未展示的 c.png
    expect(named.shown(claim1)).toEqual(['file:///Users/dev/project/a.png', 'b.png'])
    expect(named.shown(claim2)).toEqual(['file://localhost/Users/dev/project/c.png'])

    // 显式 ![]() 使用相对路径 a.png 时，压制块 1 的 file:// 链接自动预览
    const unimageA = named.image('a.png')
    expect(named.shown(claim1)).toEqual(['b.png'])

    // 显式图片卸载后恢复展示
    unimageA()
    expect(named.shown(claim1)).toEqual(['file:///Users/dev/project/a.png', 'b.png'])

    // 动态更新 workspaceRoot 后重新按新工作区归约并触发通知
    let notifications = 0
    const unsub = named.subscribe(() => {
      notifications++
    })
    const winClaim = {
      at: 3,
      paths: ['file:///c:/Users/Dev/Project/assets/hero.png'],
    }
    const unclaimWin = named.claim(winClaim)
    const unimageWin = named.image('Assets\\Hero.PNG')
    // 切换前工作区是 POSIX，无法将相对路径 Assets\Hero.PNG 归约到 c:/...
    expect(named.shown(winClaim)).toEqual(['file:///c:/Users/Dev/Project/assets/hero.png'])

    const beforeSwitch = notifications
    named.setWorkspaceRoot(WIN_ROOT)
    expect(notifications).toBeGreaterThan(beforeSwitch)
    expect(named.shown(winClaim)).toEqual([])

    unimageWin()
    expect(named.shown(winClaim)).toEqual(['file:///c:/Users/Dev/Project/assets/hero.png'])
    unsub()
    unclaimWin()
    unclaim2()
    unclaim1()
  })
})

describe('pictureRun、toolMedia 与媒体查看器分页去重', () => {
  it('pictureRun 按规范化键去重，不把等价别名误判为多图网格或虚增计数', () => {
    const duplicateOnly = {
      type: 'element',
      tagName: 'p',
      children: [imgNode('a.png'), imgNode('file:///Users/dev/project/a.png')],
    }
    expect(pictureRun(duplicateOnly, POSIX_ROOT)).toBeNull()

    const withAlias = {
      type: 'element',
      tagName: 'p',
      children: [
        imgNode('a.png'),
        imgNode('b.png'),
        imgNode('c.png'),
        imgNode('file://localhost/Users/dev/project/sub/../a.png'),
      ],
    }
    expect(pictureRun(withAlias, POSIX_ROOT)).toEqual(['a.png', 'b.png', 'c.png'])

    const windowsAlias = {
      type: 'element',
      tagName: 'p',
      children: [
        imgNode('Assets\\Hero.PNG'),
        imgNode('file:///c:/Users/Dev/Project/assets/hero.png'),
      ],
    }
    expect(pictureRun(windowsAlias, WIN_ROOT)).toBeNull()
  })

  it('toolMedia 对 diff 与 location 的等价路径写法去重', () => {
    const entry: Pick<ToolEntry, 'toolKind' | 'content' | 'locations'> = {
      toolKind: 'edit',
      content: [{ type: 'diff', path: 'shots/out.png', oldText: '', newText: '' }],
      locations: [
        { path: '/Users/dev/project/shots/out.png' },
        { path: 'file:///Users/dev/project/shots/./out.png' },
        { path: 'shots/second.png' },
      ],
    }
    expect(toolMedia(entry, POSIX_ROOT)).toEqual(['shots/out.png', 'shots/second.png'])
  })

  it('markdownFiles 压制显式 ![]() 对应的链接/行内代码并消除查看器重复分页', () => {
    // 场景 1：file:// 链接 + 相对路径 ![]()
    const md1 = [
      '已保存到工作区：[a.png](file:///Users/dev/project/a.png)',
      '',
      '![预览](a.png)',
    ].join('\n')
    expect(markdownFiles(md1, POSIX_ROOT)).toEqual([{ path: 'a.png', alt: '预览' }])

    // 场景 1 变体：file:// 链接 + 行内代码 + 绝对路径 ![]()
    const md1b = [
      '链接 [中文图](file://localhost/Users/dev/project/%E4%B8%AD%E6%96%87%201.png) 与 `中文 1.png`',
      '',
      '![说明](/Users/dev/project/sub/../中文 1.png)',
    ].join('\n')
    expect(markdownFiles(md1b, POSIX_ROOT)).toEqual([
      { path: '/Users/dev/project/sub/../中文 1.png', alt: '说明' },
    ])

    // 场景 2：同段内 ./ 等价写法
    const md2 = '已生成 `a.png`（也可写作 `./a.png`）。'
    expect(markdownFiles(md2, POSIX_ROOT)).toEqual([{ path: 'a.png', alt: '' }])

    // 不同物理路径的独立文件保留各自项
    const mdDistinct = '对比 `a.png` 和 `copy/a.png`。'
    expect(markdownFiles(mdDistinct, POSIX_ROOT)).toEqual([
      { path: 'a.png', alt: '' },
      { path: 'copy/a.png', alt: '' },
    ])
  })

  it('fileKey 与 threadItems 对等价路径生成统一键且无重复页，切换 workspaceRoot 不命中旧缓存', () => {
    expect(fileKey('e1', 'a.png', POSIX_ROOT)).toBe(
      fileKey('e1', 'file:///Users/dev/project/./sub/../a.png', POSIX_ROOT),
    )
    expect(fileKey('e1', 'Assets\\Hero.PNG', WIN_ROOT)).toBe(
      fileKey('e1', 'file:///c:/Users/Dev/Project/assets/hero.png', WIN_ROOT),
    )

    const agentEntry = {
      id: 'agent-1',
      kind: 'agent' as const,
      markdown: [
        '已保存到：[a.png](file:///Users/dev/project/a.png) 和 `b.png`',
        '',
        '![首图](a.png)',
        '',
        '再次提到 `./b.png`',
      ].join('\n'),
      attachments: [],
      streaming: false,
      createdAt: 1,
    }
    const state = {
      order: ['agent-1'],
      byId: { 'agent-1': agentEntry },
    } as unknown as ThreadState

    // 第一段中的 a.png 链接被第二段显式 ![首图](a.png) 压制，故展示顺序为第一段下的 b.png 在前、第二段的 a.png 在后
    const itemsPosix = threadItems(state, POSIX_ROOT)
    expect(itemsPosix).toHaveLength(2)
    expect(itemsPosix.map((item) => item.key)).toEqual([
      fileKey('agent-1', 'b.png', POSIX_ROOT),
      fileKey('agent-1', 'a.png', POSIX_ROOT),
    ])

    // 同一 entry 对象传入不同 workspaceRoot 时重新计算而非复用旧缓存
    const itemsOther = threadItems(state, '/other/workspace')
    expect(itemsOther.map((item) => item.key)).not.toEqual(itemsPosix.map((item) => item.key))
  })
})
