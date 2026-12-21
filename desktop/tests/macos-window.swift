import ApplicationServices
import Foundation
import Metal

enum WindowCheckError: Error {
    case unavailable(String)
    case failed(String)
}

let timeout: TimeInterval = 20
let pollingInterval: TimeInterval = 0.2
let reservedWidth: CGFloat = 80
let titleHeight: CGFloat = 36

func waitFor(_ description: String, until condition: () -> Bool) throws {
    let deadline = Date().addingTimeInterval(timeout)
    while !condition() {
        guard Date() < deadline else { throw WindowCheckError.failed(description) }
        Thread.sleep(forTimeInterval: pollingInterval)
    }
}

func hasVisibleWindow(_ process: Process) -> Bool {
    let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]]
    return windows?.contains { window in
        window[kCGWindowOwnerPID as String] as? Int32 == process.processIdentifier
            && window[kCGWindowLayer as String] as? Int == 0
    } == true
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var attributeValue: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &attributeValue) == .success else {
        return nil
    }
    return attributeValue
}

func position(_ element: AXUIElement) throws -> CGPoint {
    var origin = CGPoint.zero
    guard let coordinates = attribute(element, kAXPositionAttribute),
          CFGetTypeID(coordinates) == AXValueGetTypeID(),
          AXValueGetValue(coordinates as! AXValue, .cgPoint, &origin) else {
        throw WindowCheckError.failed("Missing accessibility position")
    }
    return origin
}

func verifyControls(_ process: Process) throws {
    let application = AXUIElementCreateApplication(process.processIdentifier)
    let windows = attribute(application, kAXWindowsAttribute) as? [AXUIElement]
    guard let window = windows?.first,
          let close = attribute(window, kAXCloseButtonAttribute),
          let minimize = attribute(window, kAXMinimizeButtonAttribute),
          let zoom = attribute(window, kAXZoomButtonAttribute) ?? attribute(window, "AXFullScreenButton") else {
        throw WindowCheckError.failed("Missing native window controls")
    }
    let origin = try position(window)
    let buttons = [close, minimize, zoom].map { $0 as! AXUIElement }
    let positions = try buttons.map(position)
    guard positions.allSatisfy({ (0..<reservedWidth).contains($0.x - origin.x)
        && (0..<titleHeight).contains($0.y - origin.y) }),
          positions[0].x < positions[1].x, positions[1].x < positions[2].x else {
        throw WindowCheckError.failed("Unexpected button positions: \(positions) relative to \(origin)")
    }
    guard AXUIElementPerformAction(buttons[1], kAXPressAction as CFString) == .success else {
        throw WindowCheckError.failed("Minimize button did not respond")
    }
    try waitFor("Minimize") { attribute(window, kAXMinimizedAttribute) as? Bool == true }
    guard AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse) == .success else {
        throw WindowCheckError.failed("Could not restore the window")
    }
    try waitFor("Restore") { hasVisibleWindow(process) && attribute(window, kAXMinimizedAttribute) as? Bool == false }
    _ = AXUIElementPerformAction(buttons[0], kAXPressAction as CFString)
    try waitFor("Close") { !process.isRunning }
    guard process.terminationStatus == 0 else { throw WindowCheckError.failed("Abnormal exit") }
    print("Verified AppKit button order, minimize, restore and close")
}

func checkWindow(_ package: URL) throws {
    guard MTLCreateSystemDefaultDevice() != nil else {
        throw WindowCheckError.unavailable("No Metal device. Window and button checks skipped.")
    }
    let state = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try Data(#"{"snapshot":{"welcome":true}}"#.utf8).write(to: state)
    defer { try? FileManager.default.removeItem(at: state) }
    let process = Process()
    process.executableURL = package.appendingPathComponent("Contents/Resources/app/native/codebun-ui")
    process.arguments = ["--state", state.path]
    var environment = ProcessInfo.processInfo.environment
    environment["CODEBUN_UI_SIZE"] = "900x640"
    environment.removeValue(forKey: "CODEBUN_UI_FRAME")
    environment.removeValue(forKey: "CODEBUN_UI_ASSETS")
    process.environment = environment
    try process.run()
    defer { if process.isRunning { process.terminate() } }
    try waitFor("Window did not appear") { !process.isRunning || hasVisibleWindow(process) }
    guard process.isRunning else { throw WindowCheckError.failed("UI exited during launch") }
    print("Found an onscreen CodeBun window")
    guard AXIsProcessTrusted() else {
        throw WindowCheckError.unavailable("Accessibility unavailable. Button checks skipped.")
    }
    try verifyControls(process)
}

do {
    guard CommandLine.arguments.count >= 2 else { throw WindowCheckError.failed("Expected CodeBun.app path") }
    try checkWindow(URL(fileURLWithPath: CommandLine.arguments[1]))
} catch {
    print("::error::\(error)")
    exit(1)
}
