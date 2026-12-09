import Foundation

/// 灵动岛原生 NSPanel 的动态窗口尺寸、顶部像素对齐锚点与扩缩过渡规划（纯逻辑，便于独立单测）。
enum IslandPanelLayout {
  /// 收起与通知态左右安全边距：覆盖顶部凹肩（7pt）以及抗锯齿和 1pt 鼠标命中容差。
  static let compactHorizontalMargin: CGFloat = Metrics.shoulder + 2
  /// 收起与通知态底部安全边距：覆盖底部圆角抗锯齿与 1pt 鼠标命中容差，顶部紧贴屏顶不留空。
  static let compactBottomMargin: CGFloat = 4
  /// 展开态水平边距：覆盖大卡片圆角与 20pt 阴影扩散。
  static let openHorizontalMargin: CGFloat = Metrics.margin
  /// 展开态底部边距：覆盖 y=9、radius=20 的底部阴影，避免裁切。
  static let openBottomMargin: CGFloat = Metrics.margin

  /// 窗口收缩过渡计划：增大维度立刻扩展，缩小维度待弹簧动画收敛后再延时缩回。
  struct FramePlan: Equatable {
    /// 需要立即提交给 NSPanel 的新 frame（nil 表示当前尺寸已足够）。
    let immediate: NSRect?
    /// 动画收尾后需要缩回的目标 frame（nil 表示无需延迟缩窗）。
    let deferred: NSRect?
  }

  /// 收起/收窄后等待 SwiftUI 弹簧或降动效淡出完全静止的延时（秒）。
  static func shrinkDelay(reduceMotion: Bool) -> TimeInterval {
    reduceMotion ? 0.28 : 0.6
  }

  /// 按当前屏幕缩放倍率对齐顶边中点，确保窗口帧与指针命中区域共用完全一致的物理像素锚点。
  static func alignedAnchor(_ top: CGPoint, backingScale: CGFloat) -> CGPoint {
    let scale = max(backingScale, 1)
    return CGPoint(
      x: (top.x * scale).rounded() / scale,
      y: (top.y * scale).rounded() / scale)
  }

  /// 计算指定模式下 NSPanel 所需最小尺寸：收起/通知态紧贴可见胶囊，仅展开态使用完整大尺寸。
  static func targetSize(mode: Mode, geometry: IslandGeometry, contentSize: CGSize) -> CGSize {
    switch mode {
    case .open:
      let width =
        max(Metrics.openWidth, geometry.notchWidth + Metrics.openWings, Metrics.grownWidth)
        + 2 * openHorizontalMargin
      let height = geometry.maxHeight + openBottomMargin
      return CGSize(width: width, height: height)
    case .grown, .collapsed, .rest, .hidden:
      let width = max(contentSize.width, 1) + 2 * compactHorizontalMargin
      let height = max(contentSize.height, geometry.notchHeight) + compactBottomMargin
      return CGSize(width: width, height: height)
    }
  }

  /// 围绕屏幕顶部锚点生成 NSPanel 的屏幕坐标矩形。
  /// 宽度始终向上取整为偶数整点，确保 `width / 2` 为精确整数，使各模式缩放时胶囊水平中点与顶边像素级零跳动。
  static func panelFrame(anchorTop: CGPoint, targetSize: CGSize, backingScale: CGFloat) -> NSRect {
    let anchor = alignedAnchor(anchorTop, backingScale: backingScale)
    let evenWidth = ceil(max(targetSize.width, 2) / 2) * 2
    let alignedHeight = ceil(max(targetSize.height, 1))
    return NSRect(
      x: anchor.x - evenWidth / 2,
      y: anchor.y - alignedHeight,
      width: evenWidth,
      height: alignedHeight)
  }

  /// 根据当前 frame 与目标 frame 规划过渡策略：
  /// - 切换屏幕/锚点变化/不可见窗口直接一步到位；
  /// - 同锚点内若任意维度扩大，立刻扩到包住新旧两者的联合包络，避免裁切展开动画；
  /// - 同锚点内若有维度缩小，延后到动画收敛后再缩回紧凑尺寸。
  static func planTransition(
    current: NSRect,
    target: NSRect,
    anchorTop: CGPoint,
    backingScale: CGFloat,
    anchorChanged: Bool,
    allowImmediateShrink: Bool
  ) -> FramePlan {
    if current.isEmpty || anchorChanged || allowImmediateShrink {
      return FramePlan(immediate: framesEqual(current, target) ? nil : target, deferred: nil)
    }

    let eps: CGFloat = 0.01
    let needsGrowWidth = target.width > current.width + eps
    let needsGrowHeight = target.height > current.height + eps
    let needsShrinkWidth = target.width < current.width - eps
    let needsShrinkHeight = target.height < current.height - eps

    if needsGrowWidth || needsGrowHeight {
      let envelopeSize = CGSize(
        width: max(current.width, target.width),
        height: max(current.height, target.height))
      let envelopeFrame = panelFrame(
        anchorTop: anchorTop, targetSize: envelopeSize, backingScale: backingScale)
      return FramePlan(
        immediate: framesEqual(current, envelopeFrame) ? nil : envelopeFrame,
        deferred: (needsShrinkWidth || needsShrinkHeight) ? target : nil)
    }

    if needsShrinkWidth || needsShrinkHeight {
      return FramePlan(immediate: nil, deferred: target)
    }

    return FramePlan(immediate: framesEqual(current, target) ? nil : target, deferred: nil)
  }

  private static func framesEqual(_ lhs: NSRect, _ rhs: NSRect) -> Bool {
    let eps: CGFloat = 0.01
    return abs(lhs.origin.x - rhs.origin.x) <= eps
      && abs(lhs.origin.y - rhs.origin.y) <= eps
      && abs(lhs.size.width - rhs.size.width) <= eps
      && abs(lhs.size.height - rhs.size.height) <= eps
  }
}
