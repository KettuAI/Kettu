import { useState } from 'react'
import { Folder01Icon, GitBranchIcon } from '@hugeicons/core-free-icons'
import { cn } from 'cn'
import type { ProjectIcon } from '@shared/project-icon'
import { Glyph } from './glyph'
import { PROJECT_ICON_GLYPHS, projectIconColorVar } from './project-icons'

/** 与 iOS（ProjectIconMark.swift）/ Android（ProjectIconComponents.kt）一致的 24×24 圆角双蓝文件夹路径。 */
const FOLDER_TAB_PATH =
  'M2.5 6.6A2.6 2.6 0 0 1 5.1 4h3.6c.7 0 1.4.3 1.9.8l.9.9c.2.2.5.3.8.3h6.1A2.6 2.6 0 0 1 21 8.6V12H2.5V6.6Z'
const FOLDER_BODY_PATH =
  'M2 11.6A2.6 2.6 0 0 1 4.6 9h14.8a2.6 2.6 0 0 1 2.6 2.6v4.8a3.6 3.6 0 0 1-3.6 3.6H5.6A3.6 3.6 0 0 1 2 16.4v-4.8Z'

/** Git 分支徽章在 24×24 文件夹机身（x:[2,22], y:[9,20]）内居中的缩放与偏移变换。 */
const REPO_BRANCH_TRANSFORM = 'translate(6.43 9.09) scale(0.455)'

/** 根据文件夹渲染尺寸微调内嵌 Git 分支描边粗细，保证 16px–26px 各档字号均清晰锐利。 */
function repoBranchStrokeWidth(size: number): number {
  if (size <= 16) return 2.35
  if (size <= 19) return 2.2
  return 1.95
}

/**
 * 默认项目双蓝圆角文件夹图标（与移动端 iOS / Android 保持 1:1 视觉统一）。
 * 当 `repo` 为真时，在机身居中叠加白色原版 Hugeicons `GitBranchIcon`。
 */
export function ProjectFolderMark({
  repo = false,
  size = 16,
  className,
  label,
}: {
  /** 是否为 Git 仓库（含单仓与多仓项目）；为真时叠加白色 Git 分支徽章。 */
  repo?: boolean
  /** 图标逻辑尺寸（像素），用于设定宽高及内嵌 Git 描边自适应。 */
  size?: number
  className?: string
  /** 可选无障碍标签；未传入时默认对读屏隐藏。 */
  label?: string
}) {
  const strokeWidth = repoBranchStrokeWidth(size)

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-project-folder=""
      data-repo={repo ? 'true' : undefined}
      className={cn('kettu-project-folder shrink-0', className)}
    >
      <path d={FOLDER_TAB_PATH} fill="var(--project-folder-tab)" />
      <path d={FOLDER_BODY_PATH} fill="var(--project-folder-body)" />
      {repo && (
        <g data-project-folder-branch="" transform={REPO_BRANCH_TRANSFORM}>
          {GitBranchIcon.map(([tag, attrs], index) => {
            const props = { ...attrs }
            const iconKey = props.key
            delete props.key
            delete props.strokeWidth
            const elementKey = typeof iconKey === 'string' ? iconKey : String(index)
            if (tag === 'circle') {
              return (
                <circle
                  key={elementKey}
                  {...props}
                  stroke="var(--on-fill)"
                  strokeWidth={strokeWidth}
                />
              )
            }
            return (
              <path key={elementKey} {...props} stroke="var(--on-fill)" strokeWidth={strokeWidth} />
            )
          })}
        </g>
      )}
    </svg>
  )
}

/**
 * 渲染项目在侧边栏、选择器、搜索、Artifacts、看板及设置中的视觉图标。
 * 自定义内置图标与 Emoji 保持原有优先级；未配置自定义图标时，统一展示与移动端一致的双蓝文件夹（Git 仓库附带白色分支标）。
 */
export function ProjectMark({
  icon,
  repo = false,
  size = 16,
  folderSize,
  fallback = 'folder-mark',
  className,
}: {
  icon?: ProjectIcon | null
  /** 保留兼容属性；默认双蓝文件夹与移动端统一，不再因展开态切换旧版敞口图形。 */
  open?: boolean
  /** 项目是否包含 Git 仓库，决定默认双蓝文件夹是否显示白色 Git 分支徽章。 */
  repo?: boolean
  size?: number
  /** 未配置自定义图标时默认双蓝文件夹的独立尺寸（未传时沿用 `size`）。 */
  folderSize?: number
  fallback?: 'folder-mark' | 'folder-glyph'
  className?: string
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)

  const renderDefault = () => {
    if (fallback === 'folder-glyph') {
      return <Glyph icon={Folder01Icon} size={size} className={cn('shrink-0', className)} />
    }
    return <ProjectFolderMark repo={repo} size={folderSize ?? size} className={className} />
  }

  if (!icon) {
    return renderDefault()
  }

  if (icon.kind === 'image') {
    const src = icon.dataUrl
    if (!src || failedSrc === src) {
      return renderDefault()
    }
    const radius = size <= 16 ? 4 : Math.max(4, Math.round(size * 0.25))
    return (
      <span
        aria-hidden="true"
        data-project-icon="image"
        style={{ width: size, height: size, borderRadius: radius }}
        className={cn(
          'inline-flex shrink-0 items-center justify-center overflow-hidden select-none',
          className,
        )}
      >
        <img
          src={src}
          alt=""
          width={size}
          height={size}
          draggable={false}
          decoding="async"
          onError={() => setFailedSrc(src)}
          className="size-full object-contain"
        />
      </span>
    )
  }

  if (icon.kind === 'emoji') {
    const fontSize = Math.max(11, Math.round(size * 0.875))
    return (
      <span
        aria-hidden="true"
        data-project-icon="emoji"
        style={{ width: size, height: size, fontSize }}
        className={cn(
          'inline-flex shrink-0 items-center justify-center leading-none select-none',
          className,
        )}
      >
        {icon.value}
      </span>
    )
  }

  const glyph = PROJECT_ICON_GLYPHS[icon.value] ?? Folder01Icon
  return (
    <span
      aria-hidden="true"
      data-project-icon={icon.value}
      data-project-icon-color={icon.color ?? 'default'}
      style={{
        width: size,
        height: size,
        ...(icon.color ? { color: projectIconColorVar(icon.color) } : {}),
      }}
      className={cn('inline-flex shrink-0 items-center justify-center', className)}
    >
      <Glyph icon={glyph} size={size} />
    </span>
  )
}
