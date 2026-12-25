import AppKit
import Foundation

private let readyMarker = "DSH_SHARE_READY\n"
private let weChatServiceName = NSSharingService.Name("com.tencent.xinWeChat.WeChatMacShare")
private let safetyTimeoutSeconds: TimeInterval = 180

private func writeStderr(_ message: String) {
  let text = message.hasSuffix("\n") ? message : "\(message)\n"
  if let data = text.data(using: .utf8) {
    try? FileHandle.standardError.write(contentsOf: data)
  }
}

private func emitReady() {
  fputs(readyMarker, stdout)
  fflush(stdout)
}

private final class AnchorWindow: NSWindow {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { true }
}

private func makeAnchorWindow(centerOnMouseScreen: Bool) -> NSWindow {
  let mouse = NSEvent.mouseLocation
  let activeScreen = NSScreen.screens.first { $0.frame.contains(mouse) } ?? NSScreen.main
  let origin: NSPoint
  if centerOnMouseScreen, let frame = activeScreen?.visibleFrame {
    origin = NSPoint(x: frame.midX, y: frame.midY)
  } else if activeScreen != nil && NSScreen.screens.contains(where: { $0.frame.contains(mouse) }) {
    origin = NSPoint(x: mouse.x, y: mouse.y)
  } else if let frame = activeScreen?.visibleFrame {
    origin = NSPoint(x: frame.midX, y: frame.midY)
  } else {
    origin = NSPoint(x: 400, y: 400)
  }

  let rect = NSRect(x: origin.x, y: origin.y, width: 1, height: 1)
  let window = AnchorWindow(
    contentRect: rect,
    styleMask: [.borderless],
    backing: .buffered,
    defer: false
  )
  window.isOpaque = false
  window.backgroundColor = .clear
  window.hasShadow = false
  window.level = .floating
  window.isReleasedWhenClosed = false
  window.collectionBehavior = [.canJoinAllSpaces, .transient]
  let contentView = NSView(frame: NSRect(x: 0, y: 0, width: 1, height: 1))
  window.contentView = contentView
  return window
}

private final class ShareAppDelegate: NSObject, NSApplicationDelegate, NSSharingServiceDelegate, NSSharingServicePickerDelegate {
  private let mode: String
  private let itemURL: URL
  private var anchorWindow: NSWindow?
  private var activeService: NSSharingService?
  private var activePicker: NSSharingServicePicker?
  private var timeoutTimer: Timer?
  private var didFinish = false

  init(mode: String, itemURL: URL) {
    self.mode = mode
    self.itemURL = itemURL
    super.init()
  }

  private func scheduleSafetyTimeout() {
    timeoutTimer?.invalidate()
    timeoutTimer = Timer.scheduledTimer(withTimeInterval: safetyTimeoutSeconds, repeats: false) { [weak self] _ in
      self?.finish(exitCode: 0)
    }
  }

  private func finish(exitCode: Int32, errorMessage: String? = nil) {
    guard !didFinish else { return }
    didFinish = true
    timeoutTimer?.invalidate()
    timeoutTimer = nil
    if let msg = errorMessage, !msg.isEmpty {
      writeStderr(msg)
    }
    if exitCode != 0 {
      exit(exitCode)
    } else {
      NSApp.terminate(nil)
    }
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    scheduleSafetyTimeout()
    if mode == "wechat" {
      launchWeChatShare()
    } else {
      launchSystemPicker()
    }
  }

  private func launchWeChatShare() {
    guard let service = NSSharingService(named: weChatServiceName) else {
      finish(
        exitCode: 2,
        errorMessage: "未找到微信共享扩展（WeChatMacShare），请确认已安装微信并在系统设置中启用「共享」扩展，或改用「复制文件」后在微信粘贴"
      )
      return
    }
    guard service.canPerform(withItems: [itemURL]) else {
      finish(
        exitCode: 3,
        errorMessage: "微信当前无法分享该文件，请确认微信扩展已启用，或改用「复制文件」后在微信粘贴"
      )
      return
    }

    let window = makeAnchorWindow(centerOnMouseScreen: true)
    anchorWindow = window
    service.delegate = self
    activeService = service

    NSApp.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
    emitReady()
    service.perform(withItems: [itemURL])
  }

  private func launchSystemPicker() {
    let window = makeAnchorWindow(centerOnMouseScreen: false)
    anchorWindow = window
    guard let view = window.contentView else {
      finish(exitCode: 4, errorMessage: "无法初始化系统分享锚点视图")
      return
    }

    NSApp.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)

    let picker = NSSharingServicePicker(items: [itemURL])
    picker.delegate = self
    activePicker = picker

    emitReady()
    picker.show(relativeTo: view.bounds, of: view, preferredEdge: .minY)
  }

  func sharingService(
    _ sharingService: NSSharingService,
    sourceWindowForShareItems items: [Any],
    sharingContentScope: UnsafeMutablePointer<NSSharingService.SharingContentScope>
  ) -> NSWindow? {
    sharingContentScope.pointee = .item
    return anchorWindow
  }

  func sharingService(_ sharingService: NSSharingService, didShareItems items: [Any]) {
    finish(exitCode: 0)
  }

  func sharingService(
    _ sharingService: NSSharingService,
    didFailToShareItems items: [Any],
    error: any Error
  ) {
    let nsError = error as NSError
    if nsError.domain == NSCocoaErrorDomain && nsError.code == NSUserCancelledError {
      finish(exitCode: 0)
      return
    }
    finish(exitCode: 0, errorMessage: "分享未完成：\(error.localizedDescription)")
  }

  func sharingServicePicker(
    _ sharingServicePicker: NSSharingServicePicker,
    delegateFor sharingService: NSSharingService
  ) -> (any NSSharingServiceDelegate)? {
    return self
  }

  func sharingServicePicker(
    _ sharingServicePicker: NSSharingServicePicker,
    didChoose service: NSSharingService?
  ) {
    if let chosen = service {
      activeService = chosen
    } else {
      finish(exitCode: 0)
    }
  }
}

private func runCopyFile(fileURL: URL) -> Never {
  let pasteboard = NSPasteboard.general
  pasteboard.clearContents()
  guard pasteboard.writeObjects([fileURL as NSURL]) else {
    writeStderr("写入系统剪贴板失败，请重试")
    exit(1)
  }
  emitReady()
  exit(0)
}

private func runProbeWeChat(fileURL: URL) -> Never {
  guard let service = NSSharingService(named: weChatServiceName) else {
    writeStderr("WECHAT_UNAVAILABLE")
    exit(2)
  }
  guard service.canPerform(withItems: [fileURL]) else {
    writeStderr("WECHAT_CANNOT_PERFORM")
    exit(3)
  }
  fputs("WECHAT_PROBE_OK title=\(service.title)\n", stdout)
  fflush(stdout)
  exit(0)
}

signal(SIGPIPE, SIG_IGN)
let args = CommandLine.arguments
guard args.count >= 3 else {
  writeStderr("参数不足，用法：macos-share <wechat|system|copy-file> <filePath>")
  exit(64)
}

let mode = args[1]
let filePath = args[2]

guard mode == "wechat" || mode == "system" || mode == "copy-file" || mode == "probe-wechat" else {
  writeStderr("不支持的分享模式：\(mode)")
  exit(64)
}

guard !filePath.isEmpty, FileManager.default.fileExists(atPath: filePath) else {
  writeStderr("目标文件不存在：\(filePath)")
  exit(66)
}

let itemURL = URL(fileURLWithPath: filePath)

if mode == "probe-wechat" {
  runProbeWeChat(fileURL: itemURL)
}

if mode == "copy-file" {
  runCopyFile(fileURL: itemURL)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
private let delegate = ShareAppDelegate(mode: mode, itemURL: itemURL)
app.delegate = delegate
app.run()
