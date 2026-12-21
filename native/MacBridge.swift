import Foundation
import AppKit
import ApplicationServices
import CoreGraphics
import Carbon
import ScreenCaptureKit

struct Fault: Error { let code: String }
func fail(_ code: String) throws -> Never { throw Fault(code: code) }
func attr(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func str(_ element: AXUIElement, _ name: String) -> String { attr(element, name) as? String ?? "" }
func children(_ element: AXUIElement, _ name: String = "AXChildren", _ limit: Int = 80) -> [AXUIElement] {
    var values: CFArray?
    if AXUIElementCopyAttributeValues(element, name as CFString, 0, limit, &values) == .success { return values as? [AXUIElement] ?? [] }
    return []
}
func rect(_ element: AXUIElement) -> CGRect? {
    guard let p = attr(element, "AXPosition"), let s = attr(element, "AXSize"), CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero; var size = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &point), AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: point, size: size)
}
func checkAX(_ status: AXError) throws {
    if status == .success { return }
    if status == .invalidUIElement { try fail("stale_target") }
    if status == .cannotComplete { try fail("ambiguous_result") }
    if status == .apiDisabled { try fail("accessibility_denied") }
    try fail("unsupported_action")
}
let mutations = Set(["activate", "launch", "open", "press", "select", "setValue", "scroll", "shortcut"])

@MainActor final class Engine {
    var generation = 0
    func state() -> [String: Any] {
        let front = NSWorkspace.shared.frontmostApplication
        let locked = (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool ?? false
        var result: [String:Any] = ["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess(),
                "secureInput": IsSecureEventInputEnabled(),"postEvent":CGPreflightPostEventAccess(), "locked": locked || front?.bundleIdentifier == "com.apple.loginwindow",
                "foreground": front?.bundleIdentifier ?? "", "pid": front?.processIdentifier ?? 0, "generation": generation]
        if AXIsProcessTrusted(), result["locked"] as? Bool == false, let front = front {
            let root = AXUIElementCreateApplication(front.processIdentifier)
            AXUIElementSetMessagingTimeout(root,0.4)
            if let window = attr(root,"AXFocusedWindow"), CFGetTypeID(window) == AXUIElementGetTypeID() { result["focusedWindow"] = info(window as! AXUIElement) }
            if let focused = attr(root,"AXFocusedUIElement"), CFGetTypeID(focused) == AXUIElementGetTypeID() { result["focusedElement"] = info(focused as! AXUIElement) }
        }
        return result
    }
    func app(_ bundle: String) throws -> NSRunningApplication {
        let apps = NSWorkspace.shared.runningApplications.filter { $0.bundleIdentifier == bundle && !$0.isTerminated }
        guard apps.count == 1 else { try fail(apps.isEmpty ? "app_not_running" : "ambiguous_app") }
        return apps[0]
    }
    func guardUI(_ bundle: String, _ focused: Bool = false) throws {
        let s = state()
        if s["locked"] as? Bool == true { try fail("desktop_locked") }
        if s["secureInput"] as? Bool == true { try fail("secure_input") }
        if !AXIsProcessTrusted() { try fail("accessibility_denied") }
        if focused && NSWorkspace.shared.frontmostApplication?.bundleIdentifier != bundle { try fail("focus_changed") }
    }
    func root(_ bundle: String) throws -> AXUIElement {
        let element = AXUIElementCreateApplication(try app(bundle).processIdentifier)
        AXUIElementSetMessagingTimeout(element, 0.4)
        return element
    }
    func windows(_ root: AXUIElement) -> [AXUIElement] { children(root, "AXWindows", 30) }
    func label(_ e: AXUIElement) -> String {
        if str(e, "AXSubrole") == "AXSecureTextField" { return "[secure]" }
        return ["AXTitle", "AXDescription", "AXHelp"].map { str(e, $0) }.first { !$0.isEmpty } ?? ""
    }
    func info(_ e: AXUIElement) -> [String: Any] {
        let role = str(e, "AXRole")
        // Editable values, selected text and document titles are never returned.
        return ["id":String(CFHash(e)),"parentId":attr(e,"AXParent").map { String(CFHash($0)) } ?? "", "role": role, "identifier": str(e, "AXIdentifier"), "label": role.contains("Text") || role == "AXWindow" ? "[private]" : String(label(e).prefix(100)),
                "enabled": attr(e, "AXEnabled") as? Bool ?? false, "actions": actionNames(e)]
    }
    func actionNames(_ e: AXUIElement) -> [String] {
        var names: CFArray?
        return AXUIElementCopyActionNames(e,&names) == .success ? Array((names as? [String] ?? []).prefix(8)) : []
    }
    func matches(_ e: AXUIElement, _ selector: [String: Any]) -> Bool {
        if let role = selector["role"] as? String, role != str(e, "AXRole") { return false }
        if let id = selector["identifier"] as? String, id != str(e, "AXIdentifier") { return false }
        if let name = selector["label"] as? String, name != label(e) { return false }
        return true
    }
    func walk(_ start: AXUIElement, _ maxDepth: Int, _ maxNodes: Int) -> ([(AXUIElement, Int)], Bool) {
        var queue: [(AXUIElement, Int)] = [(start, 0)]; var index = 0; var seen: [AXUIElement] = []; var out: [(AXUIElement, Int)] = []; var limited = false
        while index < queue.count && out.count < maxNodes {
            let (e, depth) = queue[index]; index += 1
            if seen.contains(where:{CFEqual($0,e)}) { continue }; seen.append(e)
            out.append((e, depth))
            var count: CFIndex = 0
            _ = AXUIElementGetAttributeValueCount(e,"AXChildren" as CFString,&count)
            if count > 80 || (depth >= maxDepth && count > 0) { limited = true }
            if depth < maxDepth { queue += children(e).map { ($0, depth + 1) } }
        }
        return (out, limited || index < queue.count)
    }
    func query(_ bundle: String, _ selector: [String: Any], _ depth: Int = 12, _ cap: Int = 400) throws -> ([AXUIElement], Bool) {
        let r = try root(bundle)
        var starts = windows(r)
        if selector["scope"] as? String == "menu", let menu = attr(r,"AXMenuBar"), CFGetTypeID(menu) == AXUIElementGetTypeID() { starts = [menu as! AXUIElement] }
        if let title = selector["windowTitle"] as? String { starts = starts.filter { str($0, "AXTitle") == title } }
        if let id = selector["windowIdentifier"] as? String { starts = starts.filter { str($0, "AXIdentifier") == id } }
        if starts.isEmpty && selector["windowTitle"] == nil && selector["windowIdentifier"] == nil { starts = [r] }
        var hits: [AXUIElement] = []; var truncated = false
        for start in starts.prefix(10) {
            let (nodes, cut) = walk(start, depth, cap); truncated = truncated || cut
            hits += nodes.filter { matches($0.0, selector) }.map { $0.0 }
        }
        return (hits, truncated)
    }
    func one(_ bundle: String, _ selector: [String: Any]) throws -> AXUIElement {
        let (hits, truncated) = try query(bundle, selector)
        if truncated { try fail("snapshot_limit") }
        guard hits.count == 1 else { try fail(hits.isEmpty ? "target_missing" : "ambiguous_target") }
        if str(hits[0], "AXSubrole") == "AXSecureTextField" { try fail("secure_field") }
        return hits[0]
    }
    func evidence(_ bundle: String, _ e: AXUIElement) throws -> String {
        return "\(try app(bundle).processIdentifier):\(CFHash(e)):\(str(e, "AXRole")):\(str(e, "AXIdentifier")):\(generation)"
    }
    func verify(_ bundle: String, _ condition: [String: Any]) throws -> Bool {
        let selector = condition["selector"] as? [String: Any] ?? [:]
        let (hits, truncated) = try query(bundle, selector)
        if truncated { return false }
        let name = condition["attribute"] as? String ?? "exists"
        if name == "exists" { return (hits.count == 1) == (condition["equals"] as? Bool ?? true) }
        if name == "count" { return hits.count == (condition["equals"] as? Int ?? -1) }
        guard hits.count == 1, str(hits[0], "AXSubrole") != "AXSecureTextField" else { return false }
        let key = ["value": "AXValue", "title": "AXTitle", "enabled": "AXEnabled", "selected":"AXSelected"][name] ?? ""
        if key.isEmpty { return false }
        if let expected = condition["equals"] as? String { let value = attr(hits[0],key);return (value as? String ?? (value as? NSNumber)?.stringValue ?? "") == expected }
        if let expected = condition["equals"] as? Bool { return attr(hits[0], key) as? Bool == expected }
        return false
    }
    func run(_ a: [String: Any]) async throws -> [String: Any] {
        let command = a["command"] as? String ?? "state"
        if command == "state" { return state() }
        if command == "apps" {
            let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && ((a["bundleId"] as? String)==nil || $0.bundleIdentifier == a["bundleId"] as? String) }.prefix(60).map { app -> [String: Any] in
                var row: [String: Any] = ["bundleId": app.bundleIdentifier ?? "", "pid": app.processIdentifier, "active": app.isActive]
                if a["includeWindows"] as? Bool == true, AXIsProcessTrusted(), state()["locked"] as? Bool == false { row["windows"] = windows(AXUIElementCreateApplication(app.processIdentifier)).map { info($0) } }
                return row
            }
            return ["count":apps.count,"apps":apps]
        }
        let bundle = a["bundleId"] as? String ?? ""
        if command == "launch" {
            if state()["locked"] as? Bool == true { try fail("desktop_locked") }
            if let existing = NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == bundle }) { return ["running": !existing.isTerminated, "reused": true] }
            guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { try fail("app_unavailable") }
            let config = NSWorkspace.OpenConfiguration(); config.activates = false
            let launched = try await NSWorkspace.shared.openApplication(at: url, configuration: config)
            generation += 1; return ["running": !launched.isTerminated, "reused": false]
        }
        try guardUI(bundle, mutations.contains(command) && command != "activate")
        let application = try app(bundle)
        if command == "open" {
            guard let path = a["path"] as? String, path.hasPrefix("/"), FileManager.default.fileExists(atPath:path), let appURL = application.bundleURL else { try fail("invalid_path") }
            let config = NSWorkspace.OpenConfiguration(); config.activates = true
            _ = try await NSWorkspace.shared.open([URL(fileURLWithPath:path)], withApplicationAt:appURL, configuration:config)
            generation += 1
            guard try verify(bundle,a["expect"] as? [String:Any] ?? [:]) else { try fail("verification_failed_after_action") }; return ["opened":true,"verified":true]
        }
        if command == "activate" {
            application.activate(options: [])
            let end = Date().addingTimeInterval(2)
            while Date() < end && NSWorkspace.shared.frontmostApplication?.bundleIdentifier != bundle { try await Task.sleep(for: .milliseconds(50)) }
            guard NSWorkspace.shared.frontmostApplication?.bundleIdentifier == bundle else { try fail("focus_changed") }
            if let selector = a["selector"] as? [String:Any] {
                let window = try one(bundle,selector)
                guard str(window,"AXRole") == "AXWindow" else { try fail("window_required") }
                try checkAX(AXUIElementPerformAction(window,"AXRaise" as CFString))
                guard let focused = attr(try root(bundle),"AXFocusedWindow"), CFEqual(focused,window) else { try fail("focus_changed") }
            }
            generation += 1; return ["active": true, "pid": application.processIdentifier]
        }
        if command == "wait" {
            let end = Date().addingTimeInterval(Double(a["timeoutMs"] as? Int ?? 5000) / 1000)
            repeat {
                try guardUI(bundle)
                if try verify(bundle, a["expect"] as? [String: Any] ?? [:]) { return ["verified": true] }
                try await Task.sleep(for: .milliseconds(100))
            } while Date() < end
            try fail("timeout")
        }
        let selector = a["selector"] as? [String: Any] ?? [:]
        if command == "inspect" {
            let (hits, cut) = try query(bundle, selector, selector.isEmpty ? (a["depth"] as? Int ?? 4) : 12, selector.isEmpty ? (a["limit"] as? Int ?? 80) : 400)
            if let condition = a["expect"] as? [String:Any], !(try verify(bundle,condition)) { try fail("verification_failed") }
            let (nodes, subtreeCut) = hits.count == 1 && !selector.isEmpty ? walk(hits[0],a["depth"] as? Int ?? 4,a["limit"] as? Int ?? 80) : (hits.map { ($0,0) },false)
            return ["count": hits.count, "truncated": cut || subtreeCut, "elements": try nodes.prefix(30).map { node -> [String: Any] in let e = node.0; var d = info(e); d["depth"] = node.1; d["evidence"] = try evidence(bundle, e); return d }]
        }
        let target = try one(bundle, selector)
        if let old = a["evidence"] as? String, old != (try evidence(bundle, target)) { try fail("stale_target") }
        let focusBefore = attr(try root(bundle), "AXFocusedUIElement")
        if let focused = focusBefore, CFGetTypeID(focused)==AXUIElementGetTypeID(), str(focused as! AXUIElement,"AXSubrole")=="AXSecureTextField" { try fail("secure_field") }
        let inputBefore = CGEventSource.counterForEventType(.combinedSessionState, eventType: .keyDown) + CGEventSource.counterForEventType(.combinedSessionState, eventType: .leftMouseDown)
        // Resolve twice immediately before acting; never retain a selector's old AX reference for input.
        let fresh = try one(bundle, selector)
        guard CFEqual(target, fresh) else { try fail("stale_target") }
        try guardUI(bundle, true)
        if inputBefore != CGEventSource.counterForEventType(.combinedSessionState, eventType: .keyDown) + CGEventSource.counterForEventType(.combinedSessionState, eventType: .leftMouseDown) { try fail("user_interference") }
        if let f = focusBefore, let now = attr(try root(bundle), "AXFocusedUIElement"), !CFEqual(f, now) { try fail("focus_changed") }
        if command == "screenshot" { return try await screenshot(bundle, target) }
        if command == "press" || command == "select" {
            let supported = actionNames(fresh)
            if command == "select" && attr(fresh,"AXSelected") != nil { try checkAX(AXUIElementSetAttributeValue(fresh,"AXSelected" as CFString,kCFBooleanTrue)) }
            else { let name = command == "press" ? "AXPress" : (supported.contains("AXPick") ? "AXPick" : "AXPress"); guard supported.contains(name) else { try fail("unsupported_action") }; try checkAX(AXUIElementPerformAction(fresh,name as CFString)) }
        } else if command == "setValue" {
            var settable = DarwinBoolean(false)
            try checkAX(AXUIElementIsAttributeSettable(fresh, "AXValue" as CFString, &settable))
            guard settable.boolValue else { try fail("unsupported_action") }
            try checkAX(AXUIElementSetAttributeValue(fresh, "AXFocused" as CFString, kCFBooleanTrue))
            try checkAX(AXUIElementSetAttributeValue(fresh, "AXValue" as CFString, (a["text"] as? String ?? "") as CFString))
        } else if command == "scroll" {
            let direction = a["direction"] as? String ?? "down"
            let action = ["down":"AXScrollDownByPage", "up":"AXScrollUpByPage", "left":"AXScrollLeftByPage", "right":"AXScrollRightByPage"][direction] ?? ""
            try checkAX(AXUIElementPerformAction(fresh, action as CFString))
        } else if command == "shortcut" {
            guard !IsSecureEventInputEnabled() else { try fail("secure_input") }
            guard CGPreflightPostEventAccess() else { try fail("input_denied") }
            let keys: [String: CGKeyCode] = ["a":0,"c":8,"v":9,"x":7,"n":45,"s":1,"w":13,"f":3,"delete":51,"return":36,"escape":53,"tab":48,"left":123,"right":124,"down":125,"up":126]
            guard let key = keys[a["key"] as? String ?? ""] else { try fail("unsupported_key") }
            var flags: CGEventFlags = []
            for modifier in a["modifiers"] as? [String] ?? [] {
                if modifier == "command" { flags.insert(.maskCommand) }; if modifier == "shift" { flags.insert(.maskShift) }
                if modifier == "option" { flags.insert(.maskAlternate) }; if modifier == "control" { flags.insert(.maskControl) }
            }
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: true), let up = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false) else { try fail("input_unavailable") }
            down.flags = flags; up.flags = flags; down.post(tap: .cghidEventTap); up.post(tap: .cghidEventTap)
        } else { try fail("unsupported_command") }
        generation += 1
        let end = Date().addingTimeInterval(2)
        let quietInput = CGEventSource.counterForEventType(.combinedSessionState,eventType:.keyDown) + CGEventSource.counterForEventType(.combinedSessionState,eventType:.leftMouseDown)
        while Date() < end {
            try guardUI(bundle, true)
            if quietInput != CGEventSource.counterForEventType(.combinedSessionState,eventType:.keyDown) + CGEventSource.counterForEventType(.combinedSessionState,eventType:.leftMouseDown) { try fail("user_interference_after_action") }
            if try verify(bundle, a["expect"] as? [String: Any] ?? [:]) { return ["performed": true, "verified": true, "generation": generation] }
            try await Task.sleep(for: .milliseconds(50))
        }
        try fail("verification_failed_after_action")
    }
    func screenshot(_ bundle: String, _ target: AXUIElement) async throws -> [String: Any] {
        guard CGPreflightScreenCaptureAccess() else { try fail("screen_recording_denied") }
        guard str(target, "AXRole") == "AXWindow", let bounds = rect(target) else { try fail("window_required") }
        let (nodes, cut) = walk(target, 20, 1000)
        guard !cut else { try fail("privacy_unverifiable") }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        let pid = try app(bundle).processIdentifier
        let windows = content.windows.filter { $0.owningApplication?.processID == pid && abs($0.frame.minX - bounds.minX) < 2 && abs($0.frame.minY - bounds.minY) < 2 }
        guard windows.count == 1 else { try fail("ambiguous_window") }
        guard bounds.width > 0 && bounds.height > 0 else { try fail("invalid_bounds") }
        let scale = min(1.0,1600.0/max(bounds.width,bounds.height))
        let config = SCStreamConfiguration(); config.width = max(1,Int(bounds.width*scale)); config.height = max(1,Int(bounds.height*scale)); config.showsCursor = false
        let image = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: windows[0]), configuration: config)
        try guardUI(bundle, true)
        let (after, changed) = walk(target,20,1000)
        guard !changed, rect(target) == bounds, nodes.map({CFHash($0.0)}) == after.map({CFHash($0.0)}), nodes.map({rect($0.0)}) == after.map({rect($0.0)}) else { try fail("privacy_unverifiable") }
        guard nodes.count > 1 else { try fail("privacy_unverifiable") }
        guard let canvas = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { try fail("capture_failed") }
        canvas.draw(image, in: CGRect(x:0,y:0,width:image.width,height:image.height)); canvas.setFillColor(NSColor.black.cgColor)
        // Mask all text-bearing and opaque visual regions; no image bytes leave the helper.
        for (e, _) in nodes {
            let role = str(e, "AXRole")
            if children(e).isEmpty && role != "AXWindow" || role.contains("Text") || ["AXWebArea","AXImage","AXUnknown"].contains(role) || (!label(e).isEmpty && role != "AXWindow") {
                guard let r = rect(e) else { try fail("privacy_unverifiable") }
                canvas.fill(CGRect(x:(r.minX-bounds.minX)*scale,y:(bounds.height-(r.maxY-bounds.minY))*scale,width:r.width*scale,height:r.height*scale).insetBy(dx:-3,dy:-3))
            }
        }
        canvas.fill(CGRect(x:0,y:(bounds.height-40)*scale,width:bounds.width*scale,height:40*scale))
        guard let masked = canvas.makeImage(), let png = NSBitmapImageRep(cgImage: masked).representation(using: .png, properties: [:]) else { try fail("capture_failed") }
        let dir = URL(fileURLWithPath: ProcessInfo.processInfo.environment["MACBRIDGE_SCREENSHOT_DIR"] ?? NSTemporaryDirectory()).appendingPathComponent("screenshots", isDirectory:true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories:true, attributes:[.posixPermissions:0o700])
        let file = dir.appendingPathComponent(UUID().uuidString + ".png"); try png.write(to:file, options:.atomic)
        try FileManager.default.setAttributes([.posixPermissions:0o600], ofItemAtPath:file.path)
        return ["path":file.path,"masked":true,"width":image.width,"height":image.height]
    }
}
@main struct Main {
    @MainActor static func main() async {
        let engine = Engine()
        while let line = readLine() {
            var id: Any = NSNull()
            var reply: [String: Any]
            do {
                guard line.utf8.count <= 65536, let data = line.data(using:.utf8), let request = try JSONSerialization.jsonObject(with:data) as? [String:Any], request["version"] as? Int == 1 else { try fail("protocol_version") }
                guard let requestID = request["id"] as? Int else { try fail("invalid_request") }; id = requestID
                let actions = request["actions"] as? [[String:Any]] ?? [request["action"] as? [String:Any] ?? [:]]
                guard !actions.isEmpty && actions.count <= 20 else { try fail("batch_limit") }
                var results: [[String:Any]] = []
                for action in actions {
                    if mutations.contains(action["command"] as? String ?? "") || action["command"] as? String == "screenshot" {
                        guard let secret = ProcessInfo.processInfo.environment["MACBRIDGE_CHANNEL_SECRET"], !secret.isEmpty, request["authorization"] as? String == secret else { try fail("approval_required") }
                    }
                    do {
                        let result = try await engine.run(action)
                        if let verification = action["verification"] as? [String:Any], let path = verification["path"] as? String {
                            guard !path.contains(".") && !path.contains("[") else { try fail("batch_verification_unsupported") }
                            let actual = result[path]
                            if let expected = verification["equals"] { guard let actual = actual, let left = try? JSONSerialization.data(withJSONObject:["value":actual],options:[.sortedKeys]), let right = try? JSONSerialization.data(withJSONObject:["value":expected],options:[.sortedKeys]), left == right else { try fail("verification_failed") } }
                            else if actual == nil { try fail("verification_failed") }
                        }
                        results.append(["ok":true,"data":result])
                    } catch let error as Fault {
                        results.append(["ok":false,"class":error.code]); break
                    }
                }
                if request["actions"] != nil { reply = ["version":1,"id":id,"ok":results.allSatisfy { $0["ok"] as? Bool == true },"data": ["steps":results]] }
                else if let result = results.first { reply = ["version":1,"id":id,"ok":result["ok"] ?? false]; if let data = result["data"] { reply["data"] = data }; if let code = result["class"] { reply["class"] = code } }
                else { try fail("invalid_request") }
            } catch let error as Fault { reply = ["version":1,"id":id,"ok":false,"class":error.code] }
            catch { reply = ["version":1,"id":id,"ok":false,"class":"native_error"] }
            if let data = try? JSONSerialization.data(withJSONObject:reply, options:[.sortedKeys]), let text = String(data:data,encoding:.utf8) { print(text); fflush(stdout) }
        }
    }
}
