// pcmon menu-bar app. Shows live CPU / memory in the menu bar and a details menu.
// It reads the status file written by `pcmon agent`; it does no sampling itself.
// A second item opens the Jarvis window, a client of the resident helper `pcmon jarvisd` (jarvis.sock).
import Cocoa
import SwiftUI

let home = FileManager.default.homeDirectoryForCurrentUser
let appDir = home.appendingPathComponent("Library/Application Support/pcmon")
let statusURL = appDir.appendingPathComponent("status.json")
let snoozeURL = appDir.appendingPathComponent("snooze-until")
let configURL = appDir.appendingPathComponent("config.json")
let dashboardURL = appDir.appendingPathComponent("Open Dashboard.command")
let chatURL = appDir.appendingPathComponent("Open Agent.command")
let alertsLogURL = home.appendingPathComponent("Library/Logs/pcmon/alerts.log")

// ---------- formatting ----------
func bytes(_ v: Double?, base: Double = 1024) -> String {
    guard var b = v else { return "—" }
    let units = base == 1024 ? ["B", "KB", "MB", "GB", "TB"] : ["B", "kB", "MB", "GB", "TB"]
    var i = 0
    while abs(b) >= base && i < units.count - 1 { b /= base; i += 1 }
    return i == 0 ? "\(Int(b)) \(units[i])" : String(format: b >= 100 ? "%.0f %@" : "%.1f %@", b, units[i])
}
func rate(_ v: Double?) -> String { bytes(v, base: 1000) + "/s" }
func pct(_ v: Double?) -> String { v.map { String(format: "%.0f%%", $0) } ?? "—" }
func duration(_ sec: Double) -> String {
    let s = Int(sec), d = s / 86400, h = (s % 86400) / 3600, m = (s % 3600) / 60
    if d > 0 { return "\(d)d \(h)h" }
    if h > 0 { return "\(h)h \(m)m" }
    return "\(m)m"
}
func clock(_ ms: Double) -> String {
    let f = DateFormatter(); f.dateFormat = "HH:mm"
    return f.string(from: Date(timeIntervalSince1970: ms / 1000))
}

// tiny accessors for untyped JSON
extension Dictionary where Key == String, Value == Any {
    func num(_ k: String) -> Double? { (self[k] as? NSNumber)?.doubleValue }
    func str(_ k: String) -> String? { self[k] as? String }
    func obj(_ k: String) -> [String: Any]? { self[k] as? [String: Any] }
    func arr(_ k: String) -> [[String: Any]] { self[k] as? [[String: Any]] ?? [] }
}

// ---------- animated menu-bar art ----------
// Both icons are drawn in code each frame. Timers run only while something moves
// (the meter for ~0.7 s after each new sample, or while an alert pulses; Jarvis only while it hears, thinks or speaks;
// Jarvis's idle animation runs in Core Animation).
func levelColor(_ p: Double) -> NSColor { p < 60 ? .systemGreen : p < 85 ? .systemOrange : .systemRed }
func reduceMotion() -> Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

func artImage(_ size: NSSize, label: String, _ draw: @escaping (CGContext) -> Void) -> NSImage {
    let img = NSImage(size: size, flipped: false) { _ in
        guard let c = NSGraphicsContext.current?.cgContext else { return false }
        draw(c)
        return true
    }
    img.cacheMode = .never // re-render on every draw, so colors follow the menu bar's light/dark look
    img.accessibilityDescription = label
    return img
}

func vGradient(_ c: CGContext, _ top: NSColor, _ bottom: NSColor, _ r: CGRect) {
    guard let g = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: [bottom.cgColor, top.cgColor] as CFArray, locations: [0, 1]) else { return }
    c.drawLinearGradient(g, start: CGPoint(x: 0, y: r.minY), end: CGPoint(x: 0, y: r.maxY), options: [])
}

// pcmon meter: a CPU sparkline that slides each new sample in from the right, plus CPU and memory bars that ease to their new level.
final class MeterIcon {
    private var hist: [Double] = []
    private var cpuFrom = 0.0, memFrom = 0.0, cpuTo = 0.0, memTo = 0.0, cpu = 0.0, mem = 0.0
    private var since = Date.distantPast
    private let slide = 0.7
    var live = false
    private var alertSince = Date.distantPast
    private var alertKey = ""
    // a new set of alerts pulses for 4 s, then the red outline stays still (alerts like "disk full" can last for days)
    var alerts: [String] = [] {
        didSet {
            let k = alerts.sorted().joined(separator: "|")
            if k != alertKey { alertKey = k; if !k.isEmpty { alertSince = Date() } }
        }
    }
    var alert: Bool { !alerts.isEmpty }
    private var pulsing: Bool { alert && Date().timeIntervalSince(alertSince) < 4 }

    func push(cpu c: Double, mem m: Double) {
        cpuFrom = cpu; memFrom = mem; cpuTo = c; memTo = m
        hist.append(c)
        if hist.count > 14 { hist.removeFirst(hist.count - 14) }
        since = Date()
        live = true
    }
    var animating: Bool { !reduceMotion() && (pulsing || Date().timeIntervalSince(since) < slide) }

    func image() -> NSImage {
        let p = reduceMotion() ? 1 : min(1, Date().timeIntervalSince(since) / slide)
        let e = 1 - pow(1 - p, 3) // ease-out
        cpu = cpuFrom + (cpuTo - cpuFrom) * e
        mem = memFrom + (memTo - memFrom) * e
        let shift = 1 - e, t = Date().timeIntervalSinceReferenceDate
        let hist = self.hist, live = self.live, alert = self.alert, pulse = pulsing && !reduceMotion(), cpu = self.cpu, mem = self.mem
        return artImage(NSSize(width: 34, height: 18), label: "pcmon") { c in
            let chart = CGRect(x: 0.5, y: 2.5, width: 22, height: 13)
            let bg = CGPath(roundedRect: chart, cornerWidth: 3.5, cornerHeight: 3.5, transform: nil)
            c.addPath(bg); c.setFillColor(NSColor.labelColor.withAlphaComponent(0.09).cgColor); c.fillPath()

            c.saveGState(); c.addPath(bg); c.clip()
            if live && hist.count > 1 {
                let step = chart.width / 10
                var pts: [CGPoint] = []
                for (k, v) in hist.reversed().enumerated() {
                    let x = chart.maxX - 3.5 + (shift - Double(k)) * step
                    pts.append(CGPoint(x: x, y: chart.minY + 1.5 + (chart.height - 3.5) * min(max(v, 0), 100) / 100))
                    if x < chart.minX - step { break }
                }
                pts.reverse()
                let line = CGMutablePath()
                func mid(_ i: Int) -> CGPoint { CGPoint(x: (pts[i].x + pts[i + 1].x) / 2, y: (pts[i].y + pts[i + 1].y) / 2) }
                line.move(to: pts[0])
                line.addLine(to: mid(0))
                for i in 1..<(pts.count - 1) { line.addQuadCurve(to: mid(i), control: pts[i]) } // smooth through the samples
                line.addLine(to: pts[pts.count - 1])
                let col = levelColor(cpu)
                let area = line.mutableCopy()!
                area.addLine(to: CGPoint(x: pts[pts.count - 1].x, y: chart.minY))
                area.addLine(to: CGPoint(x: pts[0].x, y: chart.minY))
                area.closeSubpath()
                c.saveGState(); c.addPath(area); c.clip()
                vGradient(c, col.withAlphaComponent(0.55), col.withAlphaComponent(0.04), chart)
                c.restoreGState()
                c.addPath(line); c.setStrokeColor(col.cgColor); c.setLineWidth(1.4)
                c.setLineJoin(.round); c.setLineCap(.round); c.strokePath()
                let head = pts[pts.count - 1]
                c.setFillColor(col.withAlphaComponent(0.35).cgColor)
                c.fillEllipse(in: CGRect(x: head.x - 3, y: head.y - 3, width: 6, height: 6))
                c.setFillColor(col.cgColor)
                c.fillEllipse(in: CGRect(x: head.x - 1.6, y: head.y - 1.6, width: 3.2, height: 3.2))
            } else {
                c.setStrokeColor(NSColor.secondaryLabelColor.cgColor); c.setLineWidth(1.2)
                c.setLineDash(phase: 0, lengths: [2, 2])
                c.move(to: CGPoint(x: chart.minX + 3, y: chart.midY)); c.addLine(to: CGPoint(x: chart.maxX - 3, y: chart.midY)); c.strokePath()
            }
            c.restoreGState()
            if alert { // red pulse around the chart
                c.addPath(bg)
                c.setStrokeColor(NSColor.systemRed.withAlphaComponent(pulse ? 0.45 + 0.45 * sin(t * 5) : 0.85).cgColor)
                c.setLineWidth(1.3); c.strokePath()
            }

            for (i, v) in [cpu, mem].enumerated() { // CPU and memory bars
                let track = CGRect(x: 25.5 + Double(i) * 5, y: 2.5, width: 3, height: 13)
                c.addPath(CGPath(roundedRect: track, cornerWidth: 1.5, cornerHeight: 1.5, transform: nil))
                c.setFillColor(NSColor.labelColor.withAlphaComponent(0.15).cgColor); c.fillPath()
                guard live else { continue }
                let fill = CGRect(x: track.minX, y: track.minY, width: track.width, height: max(3, track.height * min(max(v, 0), 100) / 100))
                let col = levelColor(v)
                c.saveGState()
                c.addPath(CGPath(roundedRect: fill, cornerWidth: 1.5, cornerHeight: 1.5, transform: nil)); c.clip()
                vGradient(c, col.blended(withFraction: 0.35, of: .white) ?? col, col, fill)
                c.restoreGState()
            }
        }
    }
}

// Jarvis orb: a slowly circling glow and breathing dot when idle, a fast comet when thinking, ripples on "hey Jarvis",
// live voice bars while listening, speech-like bars while speaking, a gray ring when the helper is down.
func orbImage(state: String, level: Double, t: Double) -> NSImage {
    let (a, b): (NSColor, NSColor) = {
        switch state {
        case "wake", "listening": return (.systemRed, .systemOrange)
        case "thinking": return (.systemPurple, .systemBlue)
        case "speaking": return (.systemGreen, .systemTeal)
        case "off": return (.secondaryLabelColor, .secondaryLabelColor)
        default: return (.systemBlue, .systemCyan)
        }
    }()
    return artImage(NSSize(width: 18, height: 18), label: "Assistant (\(state))") { c in
        let o = CGPoint(x: 9, y: 9)
        func dot(_ r: Double, _ col: NSColor) {
            let space = CGColorSpaceCreateDeviceRGB()
            guard let g = CGGradient(colorsSpace: space, colors: [(col.blended(withFraction: 0.6, of: .white) ?? col).cgColor, col.cgColor] as CFArray, locations: [0, 1]) else { return }
            c.saveGState(); c.addEllipse(in: CGRect(x: o.x - r, y: o.y - r, width: 2 * r, height: 2 * r)); c.clip()
            c.drawRadialGradient(g, startCenter: CGPoint(x: o.x - r * 0.35, y: o.y + r * 0.35), startRadius: 0, endCenter: o, endRadius: r, options: [.drawsAfterEndLocation])
            c.restoreGState()
        }
        switch state {
        case "off":
            c.setStrokeColor(NSColor.secondaryLabelColor.withAlphaComponent(0.7).cgColor); c.setLineWidth(1.5)
            c.strokeEllipse(in: CGRect(x: 2.5, y: 2.5, width: 13, height: 13))
            dot(1.6, .secondaryLabelColor)
        case "listening", "speaking":
            c.setFillColor(a.withAlphaComponent(0.14).cgColor)
            c.fillEllipse(in: CGRect(x: 0.5, y: 0.5, width: 17, height: 17))
            let env = [0.55, 0.8, 1.0, 0.8, 0.55], lv = min(1, level * 1.6)
            let bars = CGMutablePath()
            for i in 0..<5 {
                let d = Double(i)
                let amp = state == "listening"
                    ? 0.1 + env[i] * (lv * (0.75 + 0.25 * sin(t * 11 + d * 1.9)) + 0.12 * (0.5 + 0.5 * sin(t * 3.2 + d)))
                    : 0.15 + env[i] * 0.75 * abs(sin(t * 6.5 + d * 0.8)) * (0.55 + 0.45 * abs(sin(t * 2.1 + d * 0.4)))
                let h = 2.5 + 11 * min(max(amp, 0.05), 1)
                bars.addPath(CGPath(roundedRect: CGRect(x: 1.6 + d * 3.1, y: o.y - h / 2, width: 2, height: h), cornerWidth: 1, cornerHeight: 1, transform: nil))
            }
            c.saveGState(); c.addPath(bars); c.clip()
            vGradient(c, b, a, CGRect(x: 0, y: 2, width: 18, height: 14))
            c.restoreGState()
        case "wake":
            for k in 0..<2 {
                let ph = (t * 1.3 + Double(k) / 2).truncatingRemainder(dividingBy: 1)
                let r = 4.5 + ph * 4
                c.setStrokeColor(a.withAlphaComponent(0.85 * (1 - ph)).cgColor); c.setLineWidth(1.3)
                c.strokeEllipse(in: CGRect(x: o.x - r, y: o.y - r, width: 2 * r, height: 2 * r))
            }
            dot(4.2 + 0.4 * sin(t * 8), a)
        case "idle-track": // the animated idle look is three parts: this still track in the button image,
            c.setStrokeColor(a.withAlphaComponent(0.2).cgColor); c.setLineWidth(2)
            c.strokeEllipse(in: CGRect(x: 2.5, y: 2.5, width: 13, height: 13))
        case "idle-sweep": // a glowing arc that Core Animation spins (bright in the middle, so either direction looks right),
            let n = 36, span = 0.6 * 2 * Double.pi
            c.setLineCap(.butt)
            for i in 0..<n {
                let f = Double(i) / Double(n), w = sin(f * Double.pi) // 0 at the ends, 1 in the middle
                c.setStrokeColor((b.blended(withFraction: f, of: a) ?? a).withAlphaComponent(pow(w, 1.4)).cgColor)
                c.setLineWidth(1.2 + 1.0 * w)
                c.addArc(center: o, radius: 6.5, startAngle: f * span, endAngle: (f + 1 / Double(n)) * span + 0.02, clockwise: false)
                c.strokePath()
            }
        case "idle-core": // and a center dot that Core Animation breathes
            c.setFillColor(a.withAlphaComponent(0.25).cgColor)
            c.fillEllipse(in: CGRect(x: o.x - 3.4, y: o.y - 3.4, width: 6.8, height: 6.8))
            dot(2.3, a)
        default: // idle (still, for Reduce Motion), thinking: comet ring
            let thinking = state == "thinking"
            let r = 6.5, head = -t * (thinking ? 7.0 : 1.1), span = (thinking ? 0.7 : 0.95) * 2 * Double.pi, n = 30
            c.setStrokeColor(a.withAlphaComponent(0.16).cgColor); c.setLineWidth(2)
            c.strokeEllipse(in: CGRect(x: o.x - r, y: o.y - r, width: 2 * r, height: 2 * r))
            c.setLineCap(.butt)
            for i in 0..<n {
                let f = Double(i) / Double(n)
                let s = head + (1 - Double(i + 1) / Double(n)) * span, e = head + (1 - f) * span
                c.setStrokeColor((b.blended(withFraction: f, of: a) ?? a).withAlphaComponent(pow(f, 1.5)).cgColor)
                c.setLineWidth(2)
                c.addArc(center: o, radius: r, startAngle: s, endAngle: e + 0.02, clockwise: false)
                c.strokePath()
            }
            dot(thinking ? 1.8 + 0.7 * abs(sin(t * 4)) : 2.1 + 0.35 * sin(t * 1.6), a)
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    var status: [String: Any]? = nil
    var timer: Timer?
    let meter = MeterIcon()
    var animTimer: Timer?
    var lastSample: Double? = nil

    let jarvisBar = JarvisBar()

    func applicationDidFinishLaunching(_ note: Notification) {
        jarvisBar.setUp()
        if let button = item.button {
            button.image = meter.image()
            button.imagePosition = .imageLeading
        }
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        item.menu = menu
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.refresh() }
    }

    var isFresh: Bool {
        guard let t = status?.num("t") else { return false }
        let interval = status?.num("interval") ?? 5
        return Date().timeIntervalSince1970 * 1000 - t < max(20_000, interval * 3000)
    }
    var activeAlerts: [[String: Any]] { status?.obj("alerts")?.arr("active") ?? [] }

    func refresh() {
        if let data = try? Data(contentsOf: statusURL),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            status = json
        }
        guard let button = item.button else { return }
        let font = NSFont.monospacedDigitSystemFont(ofSize: NSFont.systemFontSize - 1, weight: .regular)
        guard isFresh, let s = status else {
            button.attributedTitle = NSAttributedString(string: " —", attributes: [.font: font])
            button.toolTip = "pcmon agent is not running"
            meter.live = false; meter.alerts = []
            button.image = meter.image()
            return
        }
        let cpu = s.obj("cpu")?.num("total")
        let mem = s.obj("mem")
        let memPct = mem.flatMap { m in m.num("used").flatMap { u in m.num("total").map { u / $0 * 100 } } }
        let text = " CPU \(pct(cpu))  MEM \(pct(memPct))"
        var attrs: [NSAttributedString.Key: Any] = [.font: font]
        if !activeAlerts.isEmpty { attrs[.foregroundColor] = NSColor.systemRed }
        button.attributedTitle = NSAttributedString(string: activeAlerts.isEmpty ? text : text + "  ⚠︎", attributes: attrs)
        if let t = s.num("t"), t != lastSample, let c = cpu { // a new sample from the agent
            lastSample = t
            meter.push(cpu: c, mem: memPct ?? 0)
        }
        meter.alerts = activeAlerts.map { $0.str("title") ?? "Alert" }
        button.image = meter.image()
        animate()
        button.toolTip = activeAlerts.isEmpty
            ? "pcmon — all clear"
            : activeAlerts.compactMap { $0.str("title") }.joined(separator: "\n")
    }

    // runs only while the meter moves, then stops
    func animate() {
        guard animTimer == nil, meter.animating else { return }
        let tm = Timer(timeInterval: 1.0 / 30, repeats: true) { [weak self] tm in
            guard let self else { tm.invalidate(); return }
            self.item.button?.image = self.meter.image()
            if !self.meter.animating { tm.invalidate(); self.animTimer = nil }
        }
        tm.tolerance = 0.01
        RunLoop.main.add(tm, forMode: .common) // keeps moving while a menu is open
        animTimer = tm
    }

    // ---------- menu ----------
    func info(_ title: String, indent: Int = 0) -> NSMenuItem {
        let m = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        m.indentationLevel = indent
        return m
    }
    func action(_ title: String, _ sel: Selector, key: String = "") -> NSMenuItem {
        let m = NSMenuItem(title: title, action: sel, keyEquivalent: key)
        m.target = self
        return m
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        refresh()
        menu.removeAllItems()
        guard isFresh, let s = status else {
            menu.addItem(info("pcmon agent is not running"))
            menu.addItem(action("Start Agent", #selector(startAgent)))
            menu.addItem(.separator())
            menu.addItem(action("Open Dashboard…", #selector(openDashboard), key: "d"))
            menu.addItem(.separator())
            menu.addItem(action("Quit pcmon Menu Bar", #selector(quit), key: "q"))
            return
        }

        let header = info("\(s.str("host") ?? "This Mac") — \(s.str("chip") ?? "")")
        header.attributedTitle = NSAttributedString(string: header.title, attributes: [.font: NSFont.boldSystemFont(ofSize: NSFont.systemFontSize)])
        menu.addItem(header)
        if let up = s.num("uptime") { menu.addItem(info("Up \(duration(up))")) }
        menu.addItem(.separator())

        if let c = s.obj("cpu") {
            menu.addItem(info("CPU  \(pct(c.num("total")))   user \(pct(c.num("user"))) · sys \(pct(c.num("system")))"))
            if let la = c["loadavg"] as? [NSNumber] {
                menu.addItem(info("Load  " + la.map { String(format: "%.2f", $0.doubleValue) }.joined(separator: "  "), indent: 1))
            }
        }
        if let m = s.obj("mem") {
            menu.addItem(info("Memory  \(bytes(m.num("used"))) of \(bytes(m.num("total")))   pressure \(pct(m.num("pressure")))"))
            menu.addItem(info("Swap  \(bytes(m.num("swapUsed")))", indent: 1))
        }
        menu.addItem(info("GPU  \(pct(s.num("gpu")))"))
        if let n = s.obj("net") { menu.addItem(info("Network  ↓ \(rate(n.num("rx")))   ↑ \(rate(n.num("tx")))")) }
        if let d = s.obj("disk") { menu.addItem(info("Disk  read \(rate(d.num("read")))   write \(rate(d.num("write")))")) }
        for v in s.arr("volumes") {
            menu.addItem(info("\(v.str("name") ?? "Disk")  \(pct(v.num("pct"))) used · \(bytes(v.num("available"), base: 1000)) free"))
        }
        if let b = s.obj("battery") {
            let charging = (b["charging"] as? Bool) == true
            let ac = (b["ac"] as? Bool) == true
            let state = charging ? "charging" : ac ? "on AC" : "on battery"
            menu.addItem(info("Battery  \(pct(b.num("percent"))) · \(state) · health \(pct(b.num("health")))"))
        }
        if let t = s.str("thermal") { menu.addItem(info("Thermal  \(t)")) }
        if let apps = s["pm2"] as? [[String: Any]], !apps.isEmpty {
            let online = apps.filter { $0.str("status") == "online" }.count
            let sub = NSMenu()
            for a in apps {
                let st = a.str("status") ?? "?"
                let dot = st == "online" ? "●" : st == "errored" ? "✕" : "○"
                sub.addItem(info("\(dot) \(a.str("name") ?? "?")   \(st) · \(pct(a.num("cpu"))) · \(bytes(a.num("memory"))) · ↺\(Int(a.num("restarts") ?? 0))"))
            }
            let pm2Item = info("PM2  \(online)/\(apps.count) online")
            pm2Item.submenu = sub
            menu.addItem(pm2Item)
        }

        menu.addItem(.separator())
        let topCpu = NSMenu()
        for p in s.arr("topCpu") { topCpu.addItem(info("\(p.str("name") ?? "?")   \(pct(p.num("cpu")))")) }
        let topCpuItem = info("Top CPU"); topCpuItem.submenu = topCpu
        menu.addItem(topCpuItem)
        let topMem = NSMenu()
        for p in s.arr("topMem") { topMem.addItem(info("\(p.str("name") ?? "?")   \(bytes(p.num("rss")))")) }
        let topMemItem = info("Top Memory"); topMemItem.submenu = topMem
        menu.addItem(topMemItem)

        menu.addItem(.separator())
        let alerts = s.obj("alerts")
        if activeAlerts.isEmpty {
            menu.addItem(info("✓ No active alerts"))
        } else {
            for a in activeAlerts {
                let m = info("⚠︎ \(a.str("title") ?? "Alert")")
                m.toolTip = a.str("message")
                menu.addItem(m)
                if let msg = a.str("message") { menu.addItem(info(msg, indent: 1)) }
            }
        }
        let recent = alerts?.arr("recent") ?? []
        if !recent.isEmpty {
            let sub = NSMenu()
            for r in recent {
                let m = info("\(r.num("t").map(clock) ?? "")  \(r.str("title") ?? "")")
                m.toolTip = r.str("message")
                sub.addItem(m)
            }
            sub.addItem(.separator())
            sub.addItem(action("Open Alerts Log", #selector(openAlertsLog)))
            let recentItem = info("Recent Alerts"); recentItem.submenu = sub
            menu.addItem(recentItem)
        }
        if let until = alerts?.num("snoozedUntil") {
            menu.addItem(action("Resume Alerts (snoozed until \(clock(until)))", #selector(resumeAlerts)))
        } else {
            menu.addItem(action("Snooze Alerts for 1 Hour", #selector(snoozeAlerts)))
        }

        menu.addItem(.separator())
        menu.addItem(action("Open Dashboard…", #selector(openDashboard), key: "d"))
        menu.addItem(action("Ask pcmon Agent…", #selector(openChat), key: "a"))
        menu.addItem(action("Edit Alert Thresholds…", #selector(editConfig), key: ","))
        menu.addItem(.separator())
        menu.addItem(action("Quit pcmon Menu Bar", #selector(quit), key: "q"))
    }

    // ---------- actions ----------
    func runTool(_ path: String, _ args: [String]) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: path)
        p.arguments = args
        try? p.run()
    }
    @objc func openDashboard() { NSWorkspace.shared.open(dashboardURL) }
    @objc func openChat() { NSWorkspace.shared.open(chatURL) }
    @objc func editConfig() { runTool("/usr/bin/open", ["-t", configURL.path]) }
    @objc func openAlertsLog() { runTool("/usr/bin/open", ["-t", alertsLogURL.path]) }
    @objc func startAgent() { runTool("/bin/launchctl", ["kickstart", "gui/\(getuid())/com.pcmon.agent"]) }
    @objc func snoozeAlerts() {
        let until = Int((Date().timeIntervalSince1970 + 3600) * 1000)
        try? String(until).write(to: snoozeURL, atomically: true, encoding: .utf8)
    }
    @objc func resumeAlerts() { try? FileManager.default.removeItem(at: snoozeURL) }
    @objc func quit() { NSApp.terminate(nil) }
}

// ================= Jarvis window =================

let jarvisSock = appDir.appendingPathComponent("jarvis.sock").path

func unixConnect(_ path: String) -> Int32? {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8CString)
    guard bytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else { close(fd); return nil }
    withUnsafeMutableBytes(of: &addr.sun_path) { buf in for (i, b) in bytes.enumerated() { buf[i] = UInt8(bitPattern: b) } }
    let ok = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
    if ok != 0 { close(fd); return nil }
    var one: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    return fd
}

struct JMsg: Identifiable {
    let id = UUID()
    var role: String
    var text: String
    var voice = false
    var tools: [String] = []
    var meta = ""
}

final class Jarvis: ObservableObject {
    @Published var msgs: [JMsg] = []
    @Published var state = "idle"
    @Published var level: Double = 0
    @Published var partial = ""
    @Published var connected = false
    @Published var visible = false // the window is open; the orb animates only then
    @Published var name = "Atlas"  // the assistant's name (agent.wake.name), sent by the helper
    var onName: ((String) -> Void)?
    var onState: ((String) -> Void)?

    func start() { Thread { self.loop() }.start() }

    // one long-lived subscription; reconnects when the helper restarts
    private func loop() {
        while true {
            if let fd = unixConnect(jarvisSock) {
                let hello = Array("{\"op\":\"subscribe\"}\n".utf8)
                _ = hello.withUnsafeBytes { write(fd, $0.baseAddress, hello.count) }
                DispatchQueue.main.async { self.connected = true }
                var buf = Data()
                var chunk = [UInt8](repeating: 0, count: 65536)
                while true {
                    let n = read(fd, &chunk, chunk.count)
                    if n <= 0 { break }
                    buf.append(chunk, count: n)
                    while let i = buf.firstIndex(of: 10) {
                        let line = buf.subdata(in: buf.startIndex..<i)
                        buf.removeSubrange(buf.startIndex...i)
                        if let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any] {
                            DispatchQueue.main.async { self.handle(obj) }
                        }
                    }
                }
                close(fd)
                DispatchQueue.main.async { self.connected = false; self.setState("idle") }
            }
            Thread.sleep(forTimeInterval: 2)
        }
    }

    func command(_ obj: [String: Any]) {
        DispatchQueue.global().async {
            guard let fd = unixConnect(jarvisSock), var d = try? JSONSerialization.data(withJSONObject: obj) else { return }
            d.append(10)
            _ = d.withUnsafeBytes { write(fd, $0.baseAddress, d.count) }
            var b = [UInt8](repeating: 0, count: 16)
            _ = read(fd, &b, 16)
            close(fd)
        }
    }

    private func setState(_ s: String) {
        state = s
        if s != "listening" { level = 0 }
        onState?(s)
    }

    private var lastAssistant: Int? { msgs.lastIndex { $0.role == "assistant" } }

    private func handle(_ e: [String: Any]) {
        switch e.str("ev") {
        case "history":
            msgs = e.arr("items").map {
                JMsg(role: $0.str("role") ?? "system", text: $0.str("text") ?? "", voice: ($0["voice"] as? Bool) ?? false,
                     tools: $0.arr("tools").compactMap { $0.str("name") }, meta: $0.str("meta") ?? "")
            }
            setState(e.str("state") ?? "idle")
            if let n = e.str("name"), !n.isEmpty { name = n; onName?(n) }
        case "state":
            setState(e.str("state") ?? "idle")
        case "user":
            msgs.append(JMsg(role: "user", text: e.str("text") ?? "", voice: (e["voice"] as? Bool) ?? false))
            partial = ""
        case "assistant":
            msgs.append(JMsg(role: "assistant", text: ""))
        case "text":
            if let i = lastAssistant { msgs[i].text += e.str("delta") ?? "" }
        case "tool":
            if let i = lastAssistant, let name = e.str("name"), e.str("phase") == "start" || !msgs[i].tools.contains(name) { msgs[i].tools.append(name) }
        case "done":
            if let i = lastAssistant { msgs[i].meta = e.str("meta") ?? "" }
        case "level":
            level = e.num("value") ?? 0
        case "partial":
            partial = e.str("text") ?? ""
        case "system":
            msgs.append(JMsg(role: "system", text: e.str("text") ?? ""))
        case "approval":
            msgs.append(JMsg(role: "system", text: "Waiting for your OK: \(e.str("title") ?? "")"))
        default: break
        }
    }
}

// The orb: breathes when idle, reacts to your voice when listening, spins when thinking, pulses when speaking.
struct Orb: View {
    @ObservedObject var j: Jarvis
    var body: some View {
        TimelineView(.animation(minimumInterval: nil, paused: !j.visible)) { ctx in
            let t = ctx.date.timeIntervalSinceReferenceDate
            let st = j.connected ? j.state : "off"
            let (a, b): (Color, Color) = {
                switch st {
                case "wake", "listening": return (.red, .orange)
                case "thinking": return (.purple, .blue)
                case "speaking": return (.green, .teal)
                case "off": return (.gray, .gray)
                default: return (.blue, .cyan)
                }
            }()
            let voice = st == "listening" ? j.level : st == "wake" ? 0.25 + 0.2 * sin(t * 5) : 0
            let scale: Double = {
                switch st {
                case "wake", "listening": return 1 + voice * 0.35 + 0.04 * sin(t * 6)
                case "thinking": return 0.94 + 0.03 * sin(t * 4)
                case "speaking": return 1 + 0.13 * abs(sin(t * 7)) * abs(sin(t * 2.3))
                default: return 1 + 0.03 * sin(t * 1.6)
                }
            }()
            let spin = st == "thinking" ? 260.0 : st == "speaking" ? 90.0 : 25.0
            ZStack {
                if st == "wake" || st == "listening" || st == "speaking" {
                    ForEach(0..<3) { k in
                        let phase = (t * 0.9 + Double(k) / 3).truncatingRemainder(dividingBy: 1)
                        Circle().stroke(a.opacity(0.45 * (1 - phase)), lineWidth: 2)
                            .frame(width: 70, height: 70).scaleEffect(1 + phase * 0.7)
                    }
                }
                Circle()
                    .fill(AngularGradient(colors: [a, b, a.opacity(0.7), b, a], center: .center, angle: .degrees(t * spin)))
                    .frame(width: 70, height: 70)
                    .overlay(Circle().fill(RadialGradient(colors: [.white.opacity(0.45), .clear], center: .init(x: 0.35, y: 0.3), startRadius: 2, endRadius: 40)))
                    .scaleEffect(scale)
                    .shadow(color: a.opacity(0.55), radius: 14)
            }
            .frame(height: 124)
        }
    }
}

struct Bubble: View {
    let m: JMsg
    var body: some View {
        if m.role == "system" {
            Text(m.text).font(.caption).foregroundColor(.secondary).frame(maxWidth: .infinity)
        } else {
            let mine = m.role == "user"
            HStack {
                if mine { Spacer(minLength: 40) }
                VStack(alignment: mine ? .trailing : .leading, spacing: 3) {
                    if !m.tools.isEmpty {
                        Text(m.tools.map { "⚙ \($0)" }.joined(separator: "  ")).font(.caption2).foregroundColor(.secondary)
                    }
                    let md = (try? AttributedString(markdown: m.text.isEmpty ? "…" : m.text,
                                                    options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(m.text)
                    Text(md)
                        .textSelection(.enabled)
                        .padding(.horizontal, 10).padding(.vertical, 7)
                        .background(RoundedRectangle(cornerRadius: 12).fill(mine ? Color.accentColor.opacity(0.85) : Color.secondary.opacity(0.15)))
                        .foregroundColor(mine ? .white : .primary)
                    if mine && m.voice { Text("spoken").font(.caption2).foregroundColor(.secondary) }
                    if !m.meta.isEmpty { Text(m.meta).font(.caption2).foregroundColor(.secondary) }
                }
                if !mine { Spacer(minLength: 40) }
            }
        }
    }
}

struct JarvisView: View {
    @ObservedObject var j: Jarvis
    @State private var input = ""
    var openDashboard: () -> Void

    var status: String {
        if !j.connected { return "The \(j.name) helper isn't running." }
        switch j.state {
        case "wake": return "Listening…"
        case "listening": return j.partial.isEmpty ? "Listening… speak now" : "“\(j.partial)”"
        case "thinking": return "Thinking…"
        case "speaking": return "Speaking…"
        default: return "Say “hey \(j.name)”, or type below"
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(j.name).font(.headline)
                Spacer()
                Button(action: openDashboard) { Image(systemName: "rectangle.and.text.magnifyingglass") }
                    .buttonStyle(.borderless).help("Open the pcmon dashboard")
                Button { j.command(["op": "reset"]) } label: { Image(systemName: "square.and.pencil") }
                    .buttonStyle(.borderless).help("New conversation")
            }
            .padding(.horizontal, 14).padding(.top, 12)

            Orb(j: j)
            Text(status).font(.callout).foregroundColor(j.state == "idle" ? .secondary : .primary)
                .lineLimit(2).multilineTextAlignment(.center).padding(.horizontal, 16).frame(height: 36)
            if !j.connected {
                Button("Start \(j.name) helper") {
                    let p = Process()
                    p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
                    p.arguments = ["kickstart", "gui/\(getuid())/com.pcmon.jarvis"]
                    try? p.run()
                }.padding(.bottom, 6)
            }
            Divider()

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        ForEach(j.msgs) { Bubble(m: $0).id($0.id) }
                        Color.clear.frame(height: 1).id("end")
                    }
                    .padding(12)
                }
                .onChange(of: j.msgs.count) { _ in withAnimation { proxy.scrollTo("end") } }
                .onChange(of: j.msgs.last?.text ?? "") { _ in proxy.scrollTo("end") }
                .onAppear { proxy.scrollTo("end") }
            }
            Divider()

            HStack(spacing: 8) {
                TextField("Ask \(j.name)…", text: $input)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit(send)
                if j.state == "thinking" || j.state == "speaking" {
                    Button { j.command(["op": "stop"]) } label: { Image(systemName: "stop.circle.fill").font(.title2) }
                        .buttonStyle(.borderless).foregroundColor(.secondary).help("Stop")
                }
                Button { j.command(["op": "listen"]) } label: {
                    Image(systemName: j.state == "listening" ? "mic.circle.fill" : "mic.circle").font(.title2)
                }
                .buttonStyle(.borderless).foregroundColor(j.state == "listening" ? .red : .accentColor)
                .help(j.state == "listening" ? "Done talking" : "Talk")
            }
            .padding(12)
        }
        .frame(width: 380, height: 540)
    }

    func send() {
        let t = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        j.command(["op": "ask", "text": t, "voice": false])
        input = ""
    }
}

final class JarvisBar: NSObject, NSPopoverDelegate {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let popover = NSPopover()
    let jarvis = Jarvis()
    var state = "idle"
    var anim: Timer?
    var fps = 0.0

    func setUp() {
        let view = JarvisView(j: jarvis, openDashboard: { [weak self] in
            self?.popover.performClose(nil)
            NSWorkspace.shared.open(chatURL)
        })
        popover.contentViewController = NSHostingController(rootView: view)
        popover.behavior = .transient
        popover.animates = true
        popover.delegate = self
        if let b = item.button {
            b.target = self
            b.action = #selector(toggle)
            b.toolTip = jarvis.name
        }
        jarvis.onState = { [weak self] s in self?.show(state: s) }
        jarvis.onName = { [weak self] n in self?.item.button?.toolTip = n }
        show(state: "idle")
        jarvis.start()
    }

    // the icon shows what Jarvis is doing even with the window closed
    func show(state: String) {
        self.state = state
        retime()
        draw()
        // "hey Jarvis" heard: open the window so you can see it listening
        if state == "wake" && !popover.isShown { open(activate: false) }
    }

    func draw() {
        let st = jarvis.connected ? state : "off"
        let layered = st == "idle" && !reduceMotion()
        idleLayers(layered)
        item.button?.image = orbImage(state: layered ? "idle-track" : st, level: jarvis.level, t: reduceMotion() ? 0 : Date().timeIntervalSinceReferenceDate)
    }

    // Idle animation runs in Core Animation (the system renders it), so it costs pcmon almost no CPU:
    // a glowing arc circles the ring every 4 s and the center dot breathes.
    let sweep = CALayer(), core = CALayer()
    var layersOn = false
    var appearanceWatch: NSKeyValueObservation?

    func idleLayers(_ on: Bool) {
        guard on != layersOn, let b = item.button else { return }
        layersOn = on
        b.wantsLayer = true
        guard let host = b.layer else { return }
        if sweep.superlayer == nil {
            host.addSublayer(sweep); host.addSublayer(core)
            // menu bar switched light/dark (or a different display): redraw the layers
            appearanceWatch = b.observe(\.effectiveAppearance) { [weak self] _, _ in
                DispatchQueue.main.async { guard let self, self.layersOn else { return }; self.layersOn = false; self.draw() }
            }
        }
        sweep.removeAllAnimations(); core.removeAllAnimations()
        sweep.isHidden = !on; core.isHidden = !on
        guard on else { return }
        let scale = b.window?.backingScaleFactor ?? 2
        let frame = CGRect(x: (b.bounds.width - 18) / 2, y: (b.bounds.height - 18) / 2, width: 18, height: 18)
        CATransaction.begin(); CATransaction.setDisableActions(true)
        for (l, part) in [(sweep, "idle-sweep"), (core, "idle-core")] {
            l.frame = frame
            l.contentsScale = scale
            l.contents = bitmap(orbImage(state: part, level: 0, t: 0), scale: scale, appearance: b.effectiveAppearance)
        }
        CATransaction.commit()
        let spin = CABasicAnimation(keyPath: "transform.rotation.z")
        spin.fromValue = 0; spin.toValue = -2 * Double.pi
        spin.duration = 4; spin.repeatCount = .infinity
        sweep.add(spin, forKey: "spin")
        let breathe = CABasicAnimation(keyPath: "transform.scale")
        breathe.fromValue = 0.8; breathe.toValue = 1.12
        breathe.duration = 1.6; breathe.autoreverses = true; breathe.repeatCount = .infinity
        breathe.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        core.add(breathe, forKey: "breathe")
    }

    func bitmap(_ img: NSImage, scale: CGFloat, appearance: NSAppearance) -> CGImage? {
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(img.size.width * scale), pixelsHigh: Int(img.size.height * scale),
                                         bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
        rep.size = img.size
        appearance.performAsCurrentDrawingAppearance {
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
            img.draw(in: NSRect(origin: .zero, size: img.size))
            NSGraphicsContext.restoreGraphicsState()
        }
        return rep.cgImage
    }

    // 30 fps redraws while hearing/listening/thinking/speaking; idle animates in Core Animation instead (see idleLayers)
    func retime() {
        let want = (!jarvis.connected || reduceMotion() || state == "idle") ? 0 : 30.0
        guard want != fps else { return }
        anim?.invalidate(); anim = nil; fps = want
        guard want > 0 else { return }
        let tm = Timer(timeInterval: 1 / want, repeats: true) { [weak self] _ in self?.draw() }
        tm.tolerance = 0.2 / want
        RunLoop.main.add(tm, forMode: .common)
        anim = tm
    }

    func open(activate: Bool) {
        guard let b = item.button else { return }
        popover.show(relativeTo: b.bounds, of: b, preferredEdge: .minY)
        jarvis.command(["op": "warm"])
        if activate { NSApp.activate(ignoringOtherApps: true) }
    }

    func popoverDidShow(_ n: Notification) { jarvis.visible = true }
    func popoverDidClose(_ n: Notification) { jarvis.visible = false }

    @objc func toggle() {
        if popover.isShown { popover.performClose(nil) } else { open(activate: true) }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
