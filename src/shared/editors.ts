/** 外部应用类别：代码编辑器 / IDE 或外部终端。 */
export type EditorKind = 'editor' | 'terminal'

/** 本机可供会话或文件在外部打开的应用（编辑器或外部终端）。 */
export interface EditorApp {
  /** 已知应用标识（如 `vscode`、`ghostty`），或用户自定义应用的 `custom:<hash>`。 */
  id: string
  name: string
  /** 应用类别：编辑器或终端；缺省视作编辑器以兼容旧版响应。 */
  kind?: EditorKind
  /** 应用图标的 PNG `data:` URL；无法读取或 Linux 平台为 null。 */
  icon: string | null
}

/** `editors:list`：按固定顺序返回的已安装已知应用，随后为用户自定义添加的应用。 */
export interface EditorList {
  editors: EditorApp[]
  /** 上次用于打开的应用 ID，未记录或已不可用时为 null。 */
  last: string | null
}
