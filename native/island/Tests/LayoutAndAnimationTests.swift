import AppKit
import Foundation
import QuartzCore
import SwiftUI

// 测试桩：替代 build.mjs 在打包阶段由 generate.mjs 生成的图标与色板常量，避免依赖 Electron 与渲染层编译。
let markSVG: [String: String] = [:]
let markPNG: [String: String] = [:]
let agentDotHex: [String: String] = [:]
let tokenHex: [String: String] = [
  "attention-dot": "#f5a623",
  "attention": "#f5a623",
  "danger": "#f87171",
  "success": "#3ec27a",
  "warning": "#fbbf24",
  "usage-red": "#f87171",
  "usage-green": "#3ec27a",
  "send": "#f2581b",
  "shell-accent": "#4f8eff",
  "merged": "#a855f7",
]
let brandFoxPNG = ""

@main
struct IslandTestRunner {
  private static var passed = 0
  private static var failed = 0

  private static func expect(
    _ condition: @autoclosure () -> Bool, _ message: String, line: Int = #line
  ) {
    if condition() {
      passed += 1
    } else {
      failed += 1
      fputs("FAIL [line \(line)]: \(message)\n", stderr)
    }
  }

  private static func expectApprox(
    _ a: CGFloat, _ b: CGFloat, tol: CGFloat = 1e-6, _ message: String, line: Int = #line
  ) {
    expect(abs(a - b) <= tol, "\(message) (got \(a), expected \(b))", line: line)
  }

  static func main() {
    testCompactAndOpenSizing()
    testTopAnchorPixelAlignment()
    testHitAreaAndShoulderContainment()
    testTransitionPlan()
    testModelHookOrdering()
    testSignalAnimationFrameRateAndReduceMotion()
    testCompactWindowPremeasurement()
    testLimitNoticeMeterAndTrailingToneDecoding()

    if failed > 0 {
      fputs("kettu-island tests failed: \(failed) failed, \(passed) passed\n", stderr)
      exit(1)
    }
    print("kettu-island tests passed: \(passed) assertions")
  }

  /// 1. 验证收起与通知态紧贴胶囊尺寸，面积显著收敛，展开态保留完整阴影边距。
  private static func testCompactAndOpenSizing() {
    let plain4K = IslandGeometry(notchWidth: 0, notchHeight: 32, hasNotch: false, maxHeight: 1008)
    let model = IslandModel(store: Store(), send: { _ in })
    model.geometry = plain4K
    model.setPart("left", 16.5)
    model.setPart("right", 28)

    let collapsedContent = model.frameSize(for: .collapsed)
    let collapsedSize = IslandPanelLayout.targetSize(
      mode: .collapsed, geometry: plain4K, contentSize: collapsedContent)
    let grownContent = model.frameSize(for: .grown)
    let grownSize = IslandPanelLayout.targetSize(
      mode: .grown, geometry: plain4K, contentSize: grownContent)
    let openSize = IslandPanelLayout.targetSize(
      mode: .open, geometry: plain4K, contentSize: model.frameSize(for: .open))

    expectApprox(
      collapsedSize.width, collapsedContent.width + 2 * IslandPanelLayout.compactHorizontalMargin,
      "收起态窗口宽度应紧贴胶囊与凹肩边距")
    expectApprox(
      collapsedSize.height, collapsedContent.height + IslandPanelLayout.compactBottomMargin,
      "收起态窗口高度应紧贴胶囊高度")
    expect(collapsedSize.height <= 40, "收起态窗口高度不应超过 40pt（实际 \(collapsedSize.height)）")

    let openArea = openSize.width * openSize.height
    let collapsedArea = collapsedSize.width * collapsedSize.height
    expect(
      openArea / collapsedArea > 40,
      "收起态面积相对展开态应缩小 40 倍以上（实际 \(openArea / collapsedArea)x）")

    expectApprox(
      grownSize.width, grownContent.width + 2 * IslandPanelLayout.compactHorizontalMargin,
      "通知态窗口宽度应紧贴通知胶囊")
    expectApprox(
      grownSize.height, grownContent.height + IslandPanelLayout.compactBottomMargin,
      "通知态窗口高度应紧贴通知胶囊")
    expect(openArea / (grownSize.width * grownSize.height) > 12, "通知态面积应远小于展开态")

    expectApprox(openSize.width, Metrics.openWidth + 2 * Metrics.margin, "展开态宽度应保留阴影边距")
    expectApprox(
      openSize.height, plain4K.maxHeight + Metrics.margin, "展开态高度应保留最大面板与阴影边距")
  }

  /// 2. 验证顶部锚点像素级对齐：跨模式、奇偶宽、多屏负坐标、1x/2x 缩放均零跳动。
  private static func testTopAnchorPixelAlignment() {
    let anchors: [(CGPoint, CGFloat)] = [
      (CGPoint(x: 1280, y: 1440), 2.0),       // 4K 2x 主屏
      (CGPoint(x: 756.5, y: 982), 2.0),       // 半点物理像素对齐刘海中心
      (CGPoint(x: -960, y: 1080), 1.0),       // 左侧 1x 副屏负 X 坐标
      (CGPoint(x: 1920.3, y: 1200.4), 1.0),   // 1x 屏小数坐标归一化
    ]
    let widths: [CGFloat] = [213.3, 257.5, 275, 299.1, 398, 488]
    let heights: [CGFloat] = [36, 36.2, 80, 1036]

    for (rawAnchor, scale) in anchors {
      let expectedAnchor = IslandPanelLayout.alignedAnchor(rawAnchor, backingScale: scale)
      var baselineMidX: CGFloat?
      var baselineMaxY: CGFloat?
      for w in widths {
        for h in heights {
          let rect = IslandPanelLayout.panelFrame(
            anchorTop: rawAnchor, targetSize: CGSize(width: w, height: h), backingScale: scale)
          expect(Int(rect.width) % 2 == 0, "窗口宽度必须为偶数整点（got \(rect.width)）")
          expect(rect.width >= w, "窗口宽度不能小于目标宽")
          expect(rect.height >= h, "窗口高度不能小于目标高")
          expectApprox(rect.midX, expectedAnchor.x, "所有尺寸下窗口水平中点必须精确锁定锚点 X")
          expectApprox(rect.maxY, expectedAnchor.y, "所有尺寸下窗口顶边必须精确锁定锚点 Y")
          if let mx = baselineMidX {
            expectApprox(rect.midX, mx, "不同模式之间切换时胶囊水平中点必须零跳动")
          } else {
            baselineMidX = rect.midX
          }
          if let my = baselineMaxY {
            expectApprox(rect.maxY, my, "不同模式之间切换时胶囊顶边必须零跳动")
          } else {
            baselineMaxY = rect.maxY
          }
        }
      }
    }
  }

  /// 3. 验证紧凑窗口严格包裹 1pt 指针命中扩展区域与左右 7pt 凹肩。
  private static func testHitAreaAndShoulderContainment() {
    let notch = IslandGeometry(notchWidth: 196, notchHeight: 37, hasNotch: true, maxHeight: 687)
    let anchor = CGPoint(x: 756, y: 982)
    let contentSize = CGSize(width: 267.5, height: notch.notchHeight)
    let targetSize = IslandPanelLayout.targetSize(
      mode: .collapsed, geometry: notch, contentSize: contentSize)
    let panelRect = IslandPanelLayout.panelFrame(
      anchorTop: anchor, targetSize: targetSize, backingScale: 2)
    let hitRect = NSRect(
      x: anchor.x - contentSize.width / 2,
      y: anchor.y - contentSize.height,
      width: contentSize.width,
      height: contentSize.height
    ).insetBy(dx: -1, dy: -1)
    let clampedHitRect = NSRect(
      x: hitRect.minX,
      y: hitRect.minY,
      width: hitRect.width,
      height: min(hitRect.maxY, anchor.y) - hitRect.minY)
    expect(panelRect.contains(clampedHitRect), "收起态窗口必须完整包裹屏幕内的指针命中热区")
    expect(
      panelRect.minX <= anchor.x - contentSize.width / 2 - Metrics.shoulder,
      "收起态窗口左边界必须完整容纳 7pt 凹肩")
    expect(
      panelRect.maxX >= anchor.x + contentSize.width / 2 + Metrics.shoulder,
      "收起态窗口右边界必须完整容纳 7pt 凹肩")
  }

  /// 4. 验证扩缩过渡状态机：扩立即、缩延时、交叉维度联合包络、切屏与冷启动一步到位。
  private static func testTransitionPlan() {
    let anchor = CGPoint(x: 1280, y: 1440)
    let collapsed = IslandPanelLayout.panelFrame(
      anchorTop: anchor, targetSize: CGSize(width: 276, height: 36), backingScale: 2)
    let grown = IslandPanelLayout.panelFrame(
      anchorTop: anchor, targetSize: CGSize(width: 398, height: 80), backingScale: 2)
    let open = IslandPanelLayout.panelFrame(
      anchorTop: anchor, targetSize: CGSize(width: 488, height: 1036), backingScale: 2)

    let expandPlan = IslandPanelLayout.planTransition(
      current: collapsed, target: open, anchorTop: anchor, backingScale: 2,
      anchorChanged: false, allowImmediateShrink: false)
    expect(expandPlan.immediate == open, "收起切展开必须同步立刻扩窗")
    expect(expandPlan.deferred == nil, "收起切展开不应安排延迟缩窗")

    let collapsePlan = IslandPanelLayout.planTransition(
      current: open, target: collapsed, anchorTop: anchor, backingScale: 2,
      anchorChanged: false, allowImmediateShrink: false)
    expect(collapsePlan.immediate == nil, "展开切收起时动画未完不得立刻缩窗")
    expect(collapsePlan.deferred == collapsed, "展开切收起应安排延迟缩窗至紧凑尺寸")

    let wideCollapsed = IslandPanelLayout.panelFrame(
      anchorTop: anchor, targetSize: CGSize(width: 420, height: 36), backingScale: 2)
    let crossPlan = IslandPanelLayout.planTransition(
      current: grown, target: wideCollapsed, anchorTop: anchor, backingScale: 2,
      anchorChanged: false, allowImmediateShrink: false)
    let expectedEnvelope = IslandPanelLayout.panelFrame(
      anchorTop: anchor, targetSize: CGSize(width: 420, height: 80), backingScale: 2)
    expect(crossPlan.immediate == expectedEnvelope, "宽增高减过渡应先立刻扩到联合包络避免裁切")
    expect(crossPlan.deferred == wideCollapsed, "宽增高减过渡应在动画收敛后缩回目标高度")

    let otherAnchor = CGPoint(x: 756, y: 982)
    let otherCollapsed = IslandPanelLayout.panelFrame(
      anchorTop: otherAnchor, targetSize: CGSize(width: 276, height: 36), backingScale: 2)
    let moveScreenPlan = IslandPanelLayout.planTransition(
      current: open, target: otherCollapsed, anchorTop: otherAnchor, backingScale: 2,
      anchorChanged: true, allowImmediateShrink: false)
    expect(moveScreenPlan.immediate == otherCollapsed, "屏幕或锚点变更时必须立即迁移窗口")
    expect(moveScreenPlan.deferred == nil, "屏幕迁移后不应残留旧延迟缩窗")

    let coldPlan = IslandPanelLayout.planTransition(
      current: .zero, target: collapsed, anchorTop: anchor, backingScale: 2,
      anchorChanged: false, allowImmediateShrink: false)
    expect(coldPlan.immediate == collapsed, "首次创建窗口应直接按当前模式紧贴尺寸设置")
    expect(coldPlan.deferred == nil, "首次创建窗口不应安排延迟缩窗")

    expect(
      IslandPanelLayout.shrinkDelay(reduceMotion: true)
        < IslandPanelLayout.shrinkDelay(reduceMotion: false),
      "降动效时的缩窗延时应短于默认弹簧动画延时")
  }

  /// 5. 验证 Model 回调时序：onWillModeChange 必须在 mode 更新前同步触发。
  private static func testModelHookOrdering() {
    let model = IslandModel(store: Store(), send: { _ in })
    var events: [String] = []
    model.onWillModeChange = { next in
      events.append("will:\(next):current=\(model.mode)")
    }
    model.onModeChange = { next in
      events.append("did:\(next):current=\(model.mode)")
    }
    model.prepare()
    model.expand(by: .click)
    expect(
      events == ["will:open:current=hidden", "did:open:current=open"],
      "onWillModeChange 必须在 mode 更新前同步触发，保证先扩窗再进入展开态（实际 \(events)）")

    var layoutCallbacks = 0
    model.onLayoutChange = { layoutCallbacks += 1 }
    model.setPart("left", 24)
    model.setPart("left", 24.1)
    model.setPart("right", 38)
    expect(layoutCallbacks == 2, "左右翼宽度有效变化时应触发 onLayoutChange（实际 \(layoutCallbacks)）")
  }

  /// 6. 验证 Signals.swift CoreAnimation 帧率上限与 reduceMotion 停播逻辑。
  private static func testSignalAnimationFrameRateAndReduceMotion() {
    let dots = DotsView(frame: NSRect(x: 0, y: 0, width: 12, height: 12))
    dots.configure(pattern: .chase, size: 12, reduceMotion: false)
    let activeDotAnims = (dots.layer?.sublayers ?? []).compactMap { $0.animation(forKey: "opacity") }
    expect(activeDotAnims.count == 8, "chase 模式应有 8 个活跃圆点动画（实际 \(activeDotAnims.count)）")
    if #available(macOS 12.0, *) {
      let expected = CAFrameRateRange(minimum: 24, maximum: 60, preferred: 30)
      for anim in activeDotAnims {
        expect(
          anim.preferredFrameRateRange == expected,
          "DotsView 动画必须限帧为 (24, 60, preferred: 30)（实际 \(anim.preferredFrameRateRange)）")
      }
    }

    dots.configure(pattern: .chase, size: 12, reduceMotion: true)
    let reducedDotAnims = (dots.layer?.sublayers ?? []).compactMap { $0.animation(forKey: "opacity") }
    expect(reducedDotAnims.isEmpty, "DotsView 在 reduceMotion 下不得运行任何 CAAnimation")

    dots.configure(pattern: .think, size: 12, reduceMotion: false)
    dots.stopAnimations()
    expect((dots.layer?.sublayers ?? []).isEmpty, "DotsView.stopAnimations 应清空子图层与循环动画")

    let spinner = SpinnerView(frame: NSRect(x: 0, y: 0, width: 10, height: 10))
    spinner.configure(size: 10, reduceMotion: false)
    let spinAnims = (spinner.layer?.sublayers ?? []).compactMap { $0.animation(forKey: "spin") }
    expect(spinAnims.count == 1, "SpinnerView 非降动效下应有 1 个旋转动画（实际 \(spinAnims.count)）")
    if #available(macOS 12.0, *) {
      let expected = CAFrameRateRange(minimum: 24, maximum: 60, preferred: 30)
      for anim in spinAnims {
        expect(
          anim.preferredFrameRateRange == expected,
          "SpinnerView 动画必须限帧为 (24, 60, preferred: 30)（实际 \(anim.preferredFrameRateRange)）")
      }
    }

    spinner.configure(size: 10, reduceMotion: true)
    let reducedSpinAnims = (spinner.layer?.sublayers ?? []).compactMap { $0.animation(forKey: "spin") }
    expect(reducedSpinAnims.isEmpty, "SpinnerView 在 reduceMotion 下不得运行任何 CAAnimation")

    spinner.configure(size: 10, reduceMotion: false)
    spinner.stopAnimations()
    expect((spinner.layer?.sublayers ?? []).isEmpty, "SpinnerView.stopAnimations 应清空子图层与旋转动画")
  }

  /// 7. 验证在紧凑 NSHostingView（276×36pt）内启用 measuring 时，SwiftUI 仍能准确测出展开面板高度。
  private static func testCompactWindowPremeasurement() {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)

    let model = IslandModel(store: Store(), send: { _ in })
    model.geometry = IslandGeometry(notchWidth: 0, notchHeight: 32, hasNotch: false, maxHeight: 1008)
    let host = NSHostingView(rootView: IslandRoot(model: model))
    host.sizingOptions = []
    host.frame = NSRect(x: 0, y: 0, width: 276, height: 36)
    model.prepare()
    host.layoutSubtreeIfNeeded()
    RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    host.layoutSubtreeIfNeeded()
    expect(
      model.panelHeight > 60,
      "紧凑 276×36 宿主视图内预测量展开面板高度应大于 60pt（实际 \(model.panelHeight)）")
  }

  /// 8. Verify IslandNotice decodes optional meter.level and trailingTone with backwards compatibility.
  private static func testLimitNoticeMeterAndTrailingToneDecoding() {
    let modernJSON = """
    {
      "key": "limit",
      "kind": "limit",
      "marks": [{ "harness": "antigravity", "color": null }],
      "title": "Google AI Pro",
      "detail": "5-hour · Gemini",
      "meter": { "percent": 82, "reached": false, "text": "82%", "level": "ok" },
      "trailing": "Claude and GPT weekly used up",
      "trailingTone": "warn",
      "button": null,
      "link": null
    }
    """
    let modern = try? JSONDecoder().decode(IslandNotice.self, from: Data(modernJSON.utf8))
    expect(modern != nil, "Modern limit notice JSON should decode")
    expect(modern?.meter?.level == "ok", "meter.level should decode as ok")
    expect(modern?.meter?.reached == false, "meter.reached should decode as false")
    expect(modern?.trailingTone == "warn", "trailingTone should decode as warn")

    let legacyJSON = """
    {
      "key": "limit",
      "kind": "limit",
      "marks": [{ "harness": "claude-code", "color": null }],
      "title": "Claude Max",
      "detail": "5-hour",
      "meter": { "percent": 95, "reached": false, "text": "95%" },
      "trailing": "Resets 5:00 PM",
      "button": null,
      "link": null
    }
    """
    let legacy = try? JSONDecoder().decode(IslandNotice.self, from: Data(legacyJSON.utf8))
    expect(legacy != nil, "Legacy limit notice JSON without level/trailingTone should decode")
    expect(legacy?.meter?.level == nil, "Legacy meter.level should default to nil")
    expect(legacy?.trailingTone == nil, "Legacy trailingTone should default to nil")
  }
}
