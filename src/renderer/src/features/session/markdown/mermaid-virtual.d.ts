declare module 'virtual:kettu-mermaid' {
  import type { MermaidConfig } from '@streamdown/mermaid'
  import type { ParsedMermaidDiagram } from '@shared/diagram/reply-mermaid'

  export interface MermaidCore {
    initialize: (config: MermaidConfig) => void
    parse: (text: string) => Promise<unknown>
    mermaidAPI: {
      getDiagramFromText: (text: string) => Promise<ParsedMermaidDiagram>
    }
  }

  const mermaid: MermaidCore
  export default mermaid
}
