import { describe, expect, it } from 'vitest'
import {
  isMermaidSyntaxError,
  quoteProblematicFlowchartNodeLabels,
  renderWithMermaidFallback,
} from './mermaid-fallback'

describe('quoteProblematicFlowchartNodeLabels', () => {
  it('quotes unquoted flowchart node label containing <br/>@机器人 from issue #5216 without altering other nodes or edge labels', () => {
    const source = [
      'flowchart LR',
      '    U[企业微信用户<br/>@机器人 导出上周 A1 已出库订单] --> B[桥接进程]',
      '    B -->|Webhook| K[Kettu 导出 Bot<br/>只读示例代码 + DBX 只读查询]',
      '    K -->|读 Entity/Mapper XML 理解口径<br/>COUNT 和样例行核对 SQL| K',
      '    K -->|回调：SQL + 预估行数 + 口径说明| B',
      '    B -->|只读账号执行<br/>statement_timeout + 行数上限| DB[(PostgreSQL)]',
      '    B -->|生成 xlsx/csv，分片上传<br/>aibot_upload_media_*| W[企业微信]',
      '    W -->|file 消息回复| U',
    ].join('\n')

    const expected = source.replace(
      'U[企业微信用户<br/>@机器人 导出上周 A1 已出库订单]',
      'U["企业微信用户<br/>@机器人 导出上周 A1 已出库订单"]',
    )

    expect(quoteProblematicFlowchartNodeLabels(source)).toBe(expected)
  })

  it('quotes problematic @ labels across flowchart node shapes and graph declarations', () => {
    const source = [
      'graph TD',
      '    A(@机器人) --> B{检查<br/>@bot}',
      '    B --> C([群聊<br/>@机器人])',
      '    C --> D[(db@primary)]',
      '    D --> E[[sub<br/>@bot]]',
      '    E --> F((c<br/>@bot))',
      '    F --> G(((dc<br/>@bot)))',
      '    G --> H{{hex<br/>@bot}}',
      '    H --> I>flag<br/>@bot]',
      '    I --> J[/trap<br/>@bot\\]',
      '    J --> K[\\inv<br/>@bot/]',
      '    K --> L[say "hi"<br/>@bot]:::highlight',
      '    L --> M[foo @{bar}]',
    ].join('\n')

    expect(quoteProblematicFlowchartNodeLabels(source)).toBe(
      [
        'graph TD',
        '    A("@机器人") --> B{"检查<br/>@bot"}',
        '    B --> C(["群聊<br/>@机器人"])',
        '    C --> D[("db@primary")]',
        '    D --> E[["sub<br/>@bot"]]',
        '    E --> F(("c<br/>@bot"))',
        '    F --> G((("dc<br/>@bot")))',
        '    G --> H{{"hex<br/>@bot"}}',
        '    H --> I>"flag<br/>@bot"]',
        '    I --> J[/"trap<br/>@bot"\\]',
        '    J --> K[\\"inv<br/>@bot"/]',
        '    K --> L["say #quot;hi#quot;<br/>@bot"]:::highlight',
        '    L --> M["foo @{bar}"]',
      ].join('\n'),
    )
  })

  it('handles subgraph titles and YAML frontmatter or init directives before flowchart header', () => {
    const source = [
      '---',
      'title: Bot Flow',
      '---',
      '%%{init: {"theme": "base"}}%%',
      'flowchart LR',
      '    subgraph s1 [群聊<br/>@机器人]',
      '        U[用户<br/>@机器人] --> B[处理]',
      '    end',
    ].join('\n')

    expect(quoteProblematicFlowchartNodeLabels(source)).toBe(
      [
        '---',
        'title: Bot Flow',
        '---',
        '%%{init: {"theme": "base"}}%%',
        'flowchart LR',
        '    subgraph s1 ["群聊<br/>@机器人"]',
        '        U["用户<br/>@机器人"] --> B[处理]',
        '    end',
      ].join('\n'),
    )
  })

  it('leaves already-quoted labels untouched', () => {
    const source = [
      'flowchart LR',
      '    U["企业微信用户<br/>@机器人"] --> B["`markdown <br/>@机器人`"]',
      '    B --> C["a[0]<br/>@bot"]',
    ].join('\n')

    expect(quoteProblematicFlowchartNodeLabels(source)).toBe(source)
  })

  it('preserves valid Mermaid v11 @{ shape: ... } node definitions and edge IDs', () => {
    const source = [
      'flowchart LR',
      '    A@{ shape: rect, label: "Service @ops" } e1@--> B[群聊<br/>@机器人]',
      '    C@{',
      '      shape: cyl',
      '      label: "db[0]@prod"',
      '    } --> D[ok]',
    ].join('\n')

    expect(quoteProblematicFlowchartNodeLabels(source)).toBe(
      [
        'flowchart LR',
        '    A@{ shape: rect, label: "Service @ops" } e1@--> B["群聊<br/>@机器人"]',
        '    C@{',
        '      shape: cyl',
        '      label: "db[0]@prod"',
        '    } --> D[ok]',
      ].join('\n'),
    )
  })

  it('does not alter comments, directives, style statements, or pipe edge labels', () => {
    const source = [
      'flowchart LR',
      '    %% U[群聊<br/>@机器人]',
      '    A[ok] -->|notify<br/>@bot| B[done] %% B[foo@bar]',
      '    style A fill:#fff',
      '    click A "https://example.com/@bot"',
    ].join('\n')

    expect(quoteProblematicFlowchartNodeLabels(source)).toBe(source)
  })

  it('leaves non-flowchart diagrams completely unchanged', () => {
    const diagrams = [
      'sequenceDiagram\n    Alice->>Bob: U[群聊<br/>@机器人]',
      'classDiagram\n    class Bot {\n        +handle[a<br/>@bot]()\n    }',
      'stateDiagram-v2\n    [*] --> S1: U[群聊<br/>@机器人]',
      'erDiagram\n    USER ||--o{ MSG : "a[b<br/>@bot]"',
      'mindmap\n  root((群聊<br/>@机器人))',
    ]

    for (const diagram of diagrams) {
      expect(quoteProblematicFlowchartNodeLabels(diagram)).toBe(diagram)
    }
  })
})

describe('isMermaidSyntaxError', () => {
  it('recognizes Mermaid parse/lex errors and excludes unrelated runtime errors', () => {
    expect(isMermaidSyntaxError(new Error("Parse error on line 2: ... got 'LINK_ID'"))).toBe(true)
    expect(isMermaidSyntaxError(new Error('Lexical error on line 2. Unrecognized text.'))).toBe(
      true,
    )
    expect(isMermaidSyntaxError(new SyntaxError('Unexpected token'))).toBe(true)
    expect(isMermaidSyntaxError(new Error('Network timeout'))).toBe(false)
    expect(isMermaidSyntaxError(new Error('Cancelled'))).toBe(false)
  })
})

describe('renderWithMermaidFallback', () => {
  it('renders directly without transforming when the initial attempt succeeds', async () => {
    const calls: { id: string; source: string }[] = []
    const cleaned: string[] = []
    let seq = 0

    const result = await renderWithMermaidFallback({
      code: 'flowchart LR\n    U[群聊<br/>@机器人] --> B[ok]',
      allocateId: () => `id-${++seq}`,
      render: async (id, source) => {
        calls.push({ id, source })
        return { svg: '<svg/>' }
      },
      cleanupTempNodes: (id) => cleaned.push(id),
    })

    expect(result).toEqual({ value: { svg: '<svg/>' }, renderId: 'id-1' })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.source).toContain('U[群聊<br/>@机器人]')
    expect(cleaned).toEqual([])
  })

  it('retries once with quoted fallback source on syntax error and cleans up the failed render id', async () => {
    const calls: { id: string; source: string }[] = []
    const cleaned: string[] = []
    let seq = 0

    const result = await renderWithMermaidFallback({
      code: 'flowchart LR\n    U[群聊<br/>@机器人] --> B[ok]',
      allocateId: () => `id-${++seq}`,
      render: async (id, source) => {
        calls.push({ id, source })
        if (calls.length === 1) {
          throw new Error("Parse error on line 2: Expecting 'SQE', got 'LINK_ID'")
        }
        return { svg: '<svg viewBox="0 0 10 10"/>' }
      },
      cleanupTempNodes: (id) => cleaned.push(id),
    })

    expect(result).toEqual({ value: { svg: '<svg viewBox="0 0 10 10"/>' }, renderId: 'id-2' })
    expect(calls).toHaveLength(2)
    expect(calls[1]!.source).toBe('flowchart LR\n    U["群聊<br/>@机器人"] --> B[ok]')
    expect(cleaned).toEqual(['id-1'])
  })

  it('does not retry on non-syntax errors or when fallback produces no change', async () => {
    let attempts = 0
    const cleaned: string[] = []
    let seq = 0

    await expect(
      renderWithMermaidFallback({
        code: 'flowchart LR\n    U[群聊<br/>@机器人] --> B[ok]',
        allocateId: () => `id-${++seq}`,
        render: async () => {
          attempts++
          throw new Error('DOM unavailable')
        },
        cleanupTempNodes: (id) => cleaned.push(id),
      }),
    ).rejects.toThrow('DOM unavailable')
    expect(attempts).toBe(1)
    expect(cleaned).toEqual(['id-1'])

    attempts = 0
    cleaned.length = 0
    await expect(
      renderWithMermaidFallback({
        code: 'sequenceDiagram\n    A->>B: U[群聊<br/>@机器人]',
        allocateId: () => `id-${++seq}`,
        render: async () => {
          attempts++
          throw new Error('Parse error on line 2')
        },
        cleanupTempNodes: (id) => cleaned.push(id),
      }),
    ).rejects.toThrow('Parse error on line 2')
    expect(attempts).toBe(1)
    expect(cleaned).toEqual(['id-2'])
  })
})
