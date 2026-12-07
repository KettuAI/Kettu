// ZCode 图标标记：使用 currentColor 绘制几何折线 Z 字与代码切角轮廓，适配明暗双主题与单色模式。
export const viewBox = '0 0 16 16'

/** 绘制 ZCode 矢量标记。 */
export function Body() {
  return (
    <g fill="currentColor" fillRule="evenodd" clipRule="evenodd">
      <path d="M2.25 2.25h11.5v2.35L6.52 11.4h7.23v2.35H2.25V11.4l7.23-6.8H2.25V2.25z" />
      <path d="M1.25 6.35L3.6 4.75v1.6l-1.2.85 1.2.85v1.6l-2.35-1.6V6.35zm13.5 3.3l-2.35 1.6v-1.6l1.2-.85-1.2-.85v-1.6l2.35 1.6v1.7z" />
    </g>
  )
}
