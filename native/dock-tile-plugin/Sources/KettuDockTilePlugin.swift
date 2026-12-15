import AppKit
import Foundation

// Renders Kettu's selected custom app icon in the macOS Dock tile while the app is not running.
// Loaded out-of-process by com.apple.dock.extra from Contents/PlugIns/KettuDockTile.docktileplugin.
@objc(KettuDockTilePlugIn)
final class KettuDockTilePlugin: NSObject, NSDockTilePlugIn {
    private static let defaultIconId = "kettu"
    private static let notificationName = Notification.Name("sh.kettu.app.dock-icon-changed")
    private static let maxDockIconBytes = 8 * 1024
    private static let maxSettingsBytes = 512 * 1024
    private static let maxImageBytes = 10 * 1024 * 1024

    private struct DockIconState: Decodable {
        let icon: String?
        let themeIconPath: String?
    }

    private struct SettingsAppearance: Decodable {
        let appIcon: String?
    }

    private struct SettingsFile: Decodable {
        let appearance: SettingsAppearance?
    }

    private struct ResolvedChoice {
        let icon: String
        let themeIconPath: String?
    }

    private var tile: NSDockTile?
    private let notificationCenter = DistributedNotificationCenter.default()
    private let pluginBundle = Bundle(for: KettuDockTilePlugin.self)

    private lazy var appIconsDir: URL? = {
        let pluginsDir = pluginBundle.bundleURL.deletingLastPathComponent()
        let contentsDir = pluginsDir.deletingLastPathComponent()
        guard pluginsDir.lastPathComponent == "PlugIns",
              contentsDir.lastPathComponent == "Contents" else {
            return nil
        }
        return contentsDir
            .appendingPathComponent("Resources/app-icons", isDirectory: true)
            .resolvingSymlinksInPath()
            .standardizedFileURL
    }()

    private lazy var userDataDir: URL = {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Kettu", isDirectory: true)
            .resolvingSymlinksInPath()
            .standardizedFileURL
    }()

    func setDockTile(_ dockTile: NSDockTile?) {
        if Thread.isMainThread {
            attach(dockTile)
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.attach(dockTile)
            }
        }
    }

    private func attach(_ dockTile: NSDockTile?) {
        notificationCenter.removeObserver(self)
        tile = dockTile
        guard dockTile != nil else { return }
        notificationCenter.addObserver(
            self,
            selector: #selector(handleIconChanged(_:)),
            name: Self.notificationName,
            object: nil,
            suspensionBehavior: .deliverImmediately
        )
        render()
    }

    @objc private func handleIconChanged(_ notification: Notification) {
        if Thread.isMainThread {
            render()
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.render()
            }
        }
    }

    private func render() {
        guard let tile else { return }
        if let image = resolveImage() {
            let view = NSImageView(frame: NSRect(origin: .zero, size: tile.size))
            view.imageScaling = .scaleProportionallyUpOrDown
            view.image = image
            tile.contentView = view
        } else {
            // Clearing contentView restores the bundle's native icon (including Liquid Glass).
            tile.contentView = nil
        }
        tile.display()
    }

    private func resolveImage() -> NSImage? {
        let choice = readChoice()

        if let themePath = choice.themeIconPath, !themePath.isEmpty, themePath.hasPrefix("/") {
            let themeURL = URL(fileURLWithPath: themePath)
            if let image = loadImage(at: themeURL, allowedDirectory: userDataDir) {
                return image
            }
        }

        let normalized = choice.icon == "default" ? Self.defaultIconId : choice.icon
        guard normalized != Self.defaultIconId,
              isSafeIconId(normalized),
              let appIconsDir else {
            return nil
        }

        let iconURL = appIconsDir.appendingPathComponent("\(normalized).png", isDirectory: false)
        return loadImage(at: iconURL, allowedDirectory: appIconsDir)
    }

    private func readChoice() -> ResolvedChoice {
        let dockIconURL = userDataDir.appendingPathComponent("dock-icon.json", isDirectory: false)
        if let data = readBoundedFile(at: dockIconURL, maxBytes: Self.maxDockIconBytes),
           let state = try? JSONDecoder().decode(DockIconState.self, from: data) {
            return ResolvedChoice(
                icon: state.icon ?? Self.defaultIconId,
                themeIconPath: state.themeIconPath
            )
        }

        // Fall back to settings.json before the first dock-icon.json write (e.g. right after upgrade).
        let settingsURL = userDataDir.appendingPathComponent("settings.json", isDirectory: false)
        if let data = readBoundedFile(at: settingsURL, maxBytes: Self.maxSettingsBytes),
           let settings = try? JSONDecoder().decode(SettingsFile.self, from: data),
           let appIcon = settings.appearance?.appIcon {
            return ResolvedChoice(icon: appIcon, themeIconPath: nil)
        }

        return ResolvedChoice(icon: Self.defaultIconId, themeIconPath: nil)
    }

    private func readBoundedFile(at url: URL, maxBytes: Int) -> Data? {
        guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
              values.isRegularFile == true,
              let fileSize = values.fileSize,
              fileSize > 0,
              fileSize <= maxBytes else {
            return nil
        }
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        return try? handle.read(upToCount: maxBytes)
    }

    private func loadImage(at url: URL, allowedDirectory: URL) -> NSImage? {
        let resolved = url.resolvingSymlinksInPath().standardizedFileURL
        guard isWithinDirectory(resolved, directory: allowedDirectory) else { return nil }
        guard let values = try? resolved.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
              values.isRegularFile == true,
              let fileSize = values.fileSize,
              fileSize > 0,
              fileSize <= Self.maxImageBytes else {
            return nil
        }
        guard let image = NSImage(contentsOf: resolved),
              image.isValid,
              image.size.width > 0,
              image.size.height > 0 else {
            return nil
        }
        return image
    }

    private func isWithinDirectory(_ fileURL: URL, directory: URL) -> Bool {
        let basePath = directory.path.hasSuffix("/") ? directory.path : directory.path + "/"
        return fileURL.path.hasPrefix(basePath)
    }

    private func isSafeIconId(_ value: String) -> Bool {
        guard !value.isEmpty, value.utf8.count <= 64 else { return false }
        return value.utf8.allSatisfy { byte in
            (byte >= 0x61 && byte <= 0x7A) || // a-z
            (byte >= 0x30 && byte <= 0x39) || // 0-9
            byte == 0x2D                      // -
        }
    }

    deinit {
        notificationCenter.removeObserver(self)
    }
}
