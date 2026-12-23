// A menu bar item that shows Kettu's sessions and answers a permission request. It knows nothing
// of Kettu: each line it reads is what to show, and each line it writes is what the user did.

import AppKit

struct Session: Decodable {
  let title: String
  let state: String
}

struct Request: Decodable {
  let id: String
  let text: String
}

struct Show: Decodable {
  let sessions: [Session]
  let request: Request?
}

final class Pulse: NSObject, NSApplicationDelegate {
  private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  private var request: Request?

  func applicationDidFinishLaunching(_ notification: Notification) {
    draw(Show(sessions: [], request: nil))
    Thread.detachNewThread { [self] in
      while let line = readLine() {
        // A line this version does not know is passed over, so the script can learn new ones.
        guard let show = try? JSONDecoder().decode(Show.self, from: Data(line.utf8)) else { continue }
        DispatchQueue.main.async { self.draw(show) }
      }
      // The input ended: the plugin was stopped, and the program leaves by itself.
      DispatchQueue.main.async { NSApp.terminate(nil) }
    }
    say(["type": "hello"])
  }

  private func draw(_ show: Show) {
    request = show.request
    item.button?.title = show.request == nil ? "\u{25CF} \(show.sessions.count)" : "\u{25CF} !"
    let menu = NSMenu()
    if let request = show.request {
      menu.addItem(withTitle: request.text, action: nil, keyEquivalent: "")
      for (title, action) in [("Allow Once", #selector(allow)), ("Deny", #selector(deny))] {
        menu.addItem(withTitle: title, action: action, keyEquivalent: "").target = self
      }
      menu.addItem(.separator())
    }
    for session in show.sessions {
      menu.addItem(withTitle: "\(session.title): \(session.state)", action: nil, keyEquivalent: "")
    }
    if show.sessions.isEmpty {
      menu.addItem(withTitle: "No session is working", action: nil, keyEquivalent: "")
    }
    item.menu = menu
  }

  @objc private func allow() { answer(true) }
  @objc private func deny() { answer(false) }

  private func answer(_ allow: Bool) {
    guard let request else { return }
    say(["type": "answer", "id": request.id, "allow": allow])
  }

  private func say(_ message: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: message) else { return }
    FileHandle.standardOutput.write(data + Data("\n".utf8))
  }
}

let app = NSApplication.shared
let pulse = Pulse()
app.delegate = pulse
app.run()
