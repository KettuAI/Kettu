import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  isMermaidSyntaxError,
  quoteProblematicFlowchartNodeLabels,
  renderWithMermaidFallback,
} from './mermaid-fallback'

interface MermaidFlowParser {
  parseFlowchart: (source: string) => {
    vertices: Map<string, { text?: string; labelType?: string }>
    edges: { start: string; end: string; text?: string }[]
  }
}

let cachedMermaidFlowParser: Promise<MermaidFlowParser> | null = null

async function loadMermaidFlowParser(): Promise<MermaidFlowParser> {
  if (!cachedMermaidFlowParser) {
    cachedMermaidFlowParser = (async () => {
      const streamdownMermaidDir = realpathSync('node_modules/@streamdown/mermaid')
      const requireFromStreamdown = createRequire(`${streamdownMermaidDir}/package.json`)
      const mermaidEntry = requireFromStreamdown.resolve('mermaid')
      const mod = (await import(pathToFileURL(mermaidEntry).href)) as {
        default: {
          initialize: (config: Record<string, unknown>) => void
          mermaidAPI: {
            getDiagramFromText: (text: string) => Promise<{
              db: {
                clear: () => void
                sanitizeText: (text: string) => string
                getVertices: () => Map<string, { text?: string; labelType?: string }>
                getEdges: () => { start: string; end: string; text?: string }[]
              }
              parser: {
                parse: (text: string) => void
                parser?: { yy: unknown }
              }
            }>
          }
        }
      }
      const mermaid = mod.default
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' })
      // Boot the real Mermaid v11 flowchart diagram once with a label-less node (avoiding
      // DOMPurify in Node's DOM-less test environment), then reuse its Jison parser + FlowDB.
      const diagram = await mermaid.mermaidAPI.getDiagramFromText('flowchart TD\n  A')
      diagram.db.sanitizeText = (text: string) => text
      if (diagram.parser.parser) {
        diagram.parser.parser.yy = diagram.db
      }
      return {
        parseFlowchart: (source: string) => {
          diagram.db.clear()
          diagram.parser.parse(`${source}\n`)
          return {
            vertices: new Map(diagram.db.getVertices()),
            edges: [...diagram.db.getEdges()],
          }
        },
      }
    })()
  }
  return cachedMermaidFlowParser
}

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
      '    %% U[群聊<br/>@机器人] F[含"双引号"]',
      '    A[ok] -->|notify<br/>@bot| B[done] %% B[foo@bar]',
      '    B -->|say "hi" in edge| C["normal quoted"]',
      '    C -- "quoted edge" --> D[plain]',
      '    style A fill:#fff',
      '    classDef highlight fill:#f9f,stroke:#333',
      '    class A highlight',
      '    linkStyle 0 stroke:#ff3',
      '    click A "https://example.com/@bot" "Open tooltip"',
      '    accTitle: Flow with "quotes"',
      '    accDescr: Desc with "quotes"',
    ].join('\n')

    expect(quoteProblematicFlowchartNodeLabels(source)).toBe(source)
  })

  it('quotes unquoted flowchart node labels containing double quotes from issue #7043 (odd and even counts)', () => {
    const issue7043 = [
      'flowchart TD',
      '  E -->|能对上：几何没问题| F[问题在"特征"解码器"这段<br/>5 个最差场景中占 3]',
    ].join('\n')

    expect(quoteProblematicFlowchartNodeLabels(issue7043)).toBe(
      [
        'flowchart TD',
        '  E -->|能对上：几何没问题| F["问题在#quot;特征#quot;解码器#quot;这段<br/>5 个最差场景中占 3"]',
      ].join('\n'),
    )

    const counts = [
      'flowchart TD',
      '  A[it is 5" tall] --> B[问题在"特征"解码器]',
      '  B --> C[问题在"特征"解码器"这段]',
      '  C --> D["a" + "b" + "c" + "d"]',
      '  D --> E["特征"解码器]',
      '  E --> G[问题在"特征"]',
      '  G --> H[unclosed"]',
      '  H --> I["unclosed]',
    ].join('\r\n')

    expect(quoteProblematicFlowchartNodeLabels(counts)).toBe(
      [
        'flowchart TD',
        '  A["it is 5#quot; tall"] --> B["问题在#quot;特征#quot;解码器"]',
        '  B --> C["问题在#quot;特征#quot;解码器#quot;这段"]',
        '  C --> D["#quot;a#quot; + #quot;b#quot; + #quot;c#quot; + #quot;d#quot;"]',
        '  D --> E["#quot;特征#quot;解码器"]',
        '  E --> G["问题在#quot;特征#quot;"]',
        '  G --> H["unclosed#quot;"]',
        '  H --> I["#quot;unclosed"]',
      ].join('\r\n'),
    )
  })

  it('quotes double-quoted text across all flowchart node shapes and subgraphs', () => {
    const source = [
      'flowchart TD',
      '  subgraph s1 [群"聊"分组]',
      '    A[say "hi"] --> B(round "hi")',
      '    B --> C{check "hi"}',
      '    C --> D([stadium "hi"])',
      '    D --> E[(db "hi")]',
      '    E --> F[[sub "hi"]]',
      '    F --> G((circle "hi"))',
      '    G --> H(((double "hi")))',
      '    H --> I{{hex "hi"}}',
      '    I --> J>flag "hi"]',
      '    J --> K[/trap "hi"\\]',
      '    K --> L[\\inv "hi"/]',
      '    L --> M[/para "hi"/]',
      '    M --> N[\\alt "hi"\\]:::highlight',
      '    N --> O(call ("hi"))',
      '  end',
    ].join('\n')

    expect(quoteProblematicFlowchartNodeLabels(source)).toBe(
      [
        'flowchart TD',
        '  subgraph s1 ["群#quot;聊#quot;分组"]',
        '    A["say #quot;hi#quot;"] --> B("round #quot;hi#quot;")',
        '    B --> C{"check #quot;hi#quot;"}',
        '    C --> D(["stadium #quot;hi#quot;"])',
        '    D --> E[("db #quot;hi#quot;")]',
        '    E --> F[["sub #quot;hi#quot;"]]',
        '    F --> G(("circle #quot;hi#quot;"))',
        '    G --> H((("double #quot;hi#quot;")))',
        '    H --> I{{"hex #quot;hi#quot;"}}',
        '    I --> J>"flag #quot;hi#quot;"]',
        '    J --> K[/"trap #quot;hi#quot;"\\]',
        '    K --> L[\\"inv #quot;hi#quot;"/]',
        '    L --> M[/"para #quot;hi#quot;"/]',
        '    M --> N[\\"alt #quot;hi#quot;"\\]:::highlight',
        '    N --> O("call (#quot;hi#quot;)")',
        '  end',
      ].join('\n'),
    )
  })

  it('handles combined @ and " in the same label and preserves existing #quot; escapes', () => {
    const source = [
      'flowchart LR',
      '  U[企业微信 "A1" 订单<br/>@机器人] --> B[mix #quot;old#quot; and "new" @ops]',
      '  B --> C[only #quot;escaped#quot;]',
    ].join('\n')

    expect(quoteProblematicFlowchartNodeLabels(source)).toBe(
      [
        'flowchart LR',
        '  U["企业微信 #quot;A1#quot; 订单<br/>@机器人"] --> B["mix #quot;old#quot; and #quot;new#quot; @ops"]',
        '  B --> C[only #quot;escaped#quot;]',
      ].join('\n'),
    )
  })

  it('fixes already-quoted labels with stray interior quotes or leading whitespace while preserving valid quoted labels', () => {
    const source = [
      'flowchart TD',
      '  A["normal quoted"] --> B["Click "Submit" button"]',
      '  B --> C["Error: "timeout""]',
      '  C --> D["`say "hi"`"]',
      '  D --> E["foo" and "bar"]',
      '  E --> F["foo", "bar"]',
      '  F --> G[ "padded" ]',
      '  G --> H["<a href=\'https://example.com\'>link</a>"]',
      '  H --> I["C:\\temp\\"]',
    ].join('\n')

    expect(quoteProblematicFlowchartNodeLabels(source)).toBe(
      [
        'flowchart TD',
        '  A["normal quoted"] --> B["Click #quot;Submit#quot; button"]',
        '  B --> C["Error: #quot;timeout#quot;"]',
        '  C --> D["`say #quot;hi#quot;`"]',
        '  D --> E["#quot;foo#quot; and #quot;bar#quot;"]',
        '  E --> F["#quot;foo#quot;, #quot;bar#quot;"]',
        '  F --> G["padded"]',
        '  G --> H["<a href=\'https://example.com\'>link</a>"]',
        '  H --> I["C:\\temp\\"]',
      ].join('\n'),
    )
  })

  it('preserves valid multiline quoted labels and @{ shape: ... } blocks alongside broken quote labels', () => {
    const source = [
      'flowchart TD',
      '  subgraph "Bare Quoted Group"',
      '    A["arr[0]',
      '    end',
      '    line 3"] --> B[问题在"特征"解码器]',
      '    B --> C@{ shape: rect, label: "Service \\"A\\"" }',
      '  end',
    ].join('\n')

    expect(quoteProblematicFlowchartNodeLabels(source)).toBe(
      [
        'flowchart TD',
        '  subgraph "Bare Quoted Group"',
        '    A["arr[0]',
        '    end',
        '    line 3"] --> B["问题在#quot;特征#quot;解码器"]',
        '    B --> C@{ shape: rect, label: "Service \\"A\\"" }',
        '  end',
      ].join('\n'),
    )
  })

  it('is idempotent and leaves valid quoted flowcharts untouched', () => {
    const valid = [
      'flowchart TD',
      '  A["normal quoted"] --> B["say #quot;hi#quot;"]',
      '  B --> C["line 1',
      '  line 2"]',
      '  C --> D@{ shape: rect, label: "Service @ops" }',
    ].join('\n')

    expect(quoteProblematicFlowchartNodeLabels(valid)).toBe(valid)

    const broken = 'flowchart TD\n  E -->|能对上| F[问题在"特征"解码器"这段<br/>5 个最差场景中占 3]'
    const once = quoteProblematicFlowchartNodeLabels(broken)
    expect(quoteProblematicFlowchartNodeLabels(once)).toBe(once)
  })

  it('leaves non-flowchart diagrams completely unchanged', () => {
    const diagrams = [
      'sequenceDiagram\n    Alice->>Bob: U[群聊<br/>@机器人] F[含"双引号"]',
      'classDiagram\n    class Bot {\n        +handle[a<br/>@bot "x"]()\n    }',
      'stateDiagram-v2\n    [*] --> S1: U[群聊<br/>@机器人 "x"]',
      'erDiagram\n    USER ||--o{ MSG : "a[b<br/>@bot]"',
      'mindmap\n  root((群聊 "x"<br/>@机器人))',
    ]

    for (const diagram of diagrams) {
      expect(quoteProblematicFlowchartNodeLabels(diagram)).toBe(diagram)
    }
  })
})

describe('isMermaidSyntaxError', () => {
  it('recognizes Mermaid parse/lex errors and excludes unrelated runtime errors', () => {
    expect(isMermaidSyntaxError(new Error("Parse error on line 2: ... got 'LINK_ID'"))).toBe(true)
    expect(isMermaidSyntaxError(new Error("Expecting 'SQE', got 'STR'"))).toBe(true)
    expect(isMermaidSyntaxError(new Error("got 'STR'"))).toBe(true)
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

  it('retries and parses the exact #7043 reproduction cleanly with the real Mermaid v11 parser', async () => {
    const { parseFlowchart } = await loadMermaidFlowParser()
    const issue7043 = [
      'flowchart TD',
      '  E -->|能对上：几何没问题| F[问题在"特征"解码器"这段<br/>5 个最差场景中占 3]',
    ].join('\n')

    expect(() => parseFlowchart(issue7043)).toThrow(/Parse error.*got 'STR'/s)

    const attempts: string[] = []
    const cleaned: string[] = []
    let seq = 0

    const { value, renderId } = await renderWithMermaidFallback({
      code: issue7043,
      allocateId: () => `id-${++seq}`,
      render: async (_id, source) => {
        attempts.push(source)
        return parseFlowchart(source)
      },
      cleanupTempNodes: (id) => cleaned.push(id),
    })

    expect(renderId).toBe('id-2')
    expect(attempts).toHaveLength(2)
    expect(cleaned).toEqual(['id-1'])
    expect(value.vertices.get('F')?.text).toBe(
      '问题在#quot;特征#quot;解码器#quot;这段<br/>5 个最差场景中占 3',
    )
    expect(value.edges[0]?.text).toBe('能对上：几何没问题')
  })

  it('produces valid Mermaid v11 flowchart syntax across shapes, quote variants, and @ + " labels', async () => {
    const { parseFlowchart } = await loadMermaidFlowParser()
    const brokenDiagrams = [
      'flowchart TD\n  A[问题在"特征"解码器]',
      'flowchart TD\n  A[it is 5" tall] --> B["Click "Submit" button"]',
      'flowchart TD\n  A["foo" and "bar"] --> B["`say "hi"`"]',
      'flowchart TD\n  A["unclosed]',
      'flowchart TD\n  A[unclosed"] --> B["unclosed]',
      'flowchart TD\n  A[ "padded" ] --> B[企业微信 "A1"<br/>@机器人]',
      'flowchart TD\n  A(round "hi") --> B{check "hi"} --> C([stadium "hi"]) --> D[(db "hi")]',
      'flowchart TD\n  A[[sub "hi"]] --> B((c "hi")) --> C(((dc "hi"))) --> D{{hex "hi"}} --> E>flag "hi"]',
      'flowchart TD\n  subgraph s1 [群"聊"分组]\n    A["arr[0]\n    line 2"] --> B[问题在"特征"解码器]\n  end',
    ]

    for (const raw of brokenDiagrams) {
      expect(() => parseFlowchart(raw)).toThrow(/Parse error/i)
      const fixed = quoteProblematicFlowchartNodeLabels(raw)
      expect(fixed).not.toBe(raw)
      expect(() => parseFlowchart(fixed)).not.toThrow()
    }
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
