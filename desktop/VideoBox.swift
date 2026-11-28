// VidéoBox pour Mac : petite application native de la barre des menus (AppKit).
// - lance le serveur (server/server.js) avec le Node embarqué, et le relance s'il s'arrête ;
// - fournit ffmpeg, ffprobe et caddy embarqués ;
// - ouvre l'administration dans une fenêtre, l'appli dans le navigateur, et installe l'appli sur la TV
//   (outils webOS embarqués, fenêtre tv.html).
// Réglages et visuels : ~/Library/Application Support/VidéoBox/.
import AppKit
import WebKit
import ServiceManagement

let PORT = 8765

/// Élément de menu qui exécute une fonction.
final class ActionItem: NSMenuItem {
    private let handler: () -> Void
    init(_ title: String, key: String = "", enabled: Bool = true, _ handler: @escaping () -> Void) {
        self.handler = handler
        super.init(title: title, action: #selector(run), keyEquivalent: key)
        self.target = self
        self.isEnabled = enabled
    }
    required init(coder: NSCoder) { fatalError() }
    @objc private func run() { handler() }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply {
    let res = Bundle.main.resourceURL!
    lazy var vendor = res.appendingPathComponent("vendor")
    lazy var node = vendor.appendingPathComponent("bin/node")
    lazy var serverJs = res.appendingPathComponent("server/server.js")
    lazy var aresBin = vendor.appendingPathComponent("webos/node_modules/@webos-tools/cli/bin")
    lazy var ipk = vendor.appendingPathComponent("videobox.ipk")
    lazy var data = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("VidéoBox")
    lazy var logFile = data.appendingPathComponent("serveur.log")
    let devicesFile = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".webos/tv/novacom-devices.json")

    var statusItem: NSStatusItem!
    var server: Process?
    var state = "starting" // starting | running | port | error | stopped
    var detail = ""
    var videos: Int?
    var restarts = 0
    var quitting = false
    var adminWin: NSWindow?
    var tvWin: NSWindow?
    var tvWeb: WKWebView?
    var tvBusy = false

    // MARK: Démarrage

    func applicationDidFinishLaunching(_ note: Notification) {
        NSApp.setActivationPolicy(.accessory)
        setupMainMenu()
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let img = Bundle.main.image(forResource: "trayTemplate") {
            img.isTemplate = true
            img.size = NSSize(width: 18, height: 18)
            statusItem.button?.image = img
        } else {
            statusItem.button?.title = "▶︎"
        }
        updateMenu()
        try? FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
        startServer()
        Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in self?.refreshStatus() }
    }

    /// Menu d'application : indispensable pour copier-coller (⌘C, ⌘V) et fermer (⌘W) dans les fenêtres.
    func setupMainMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Fermer la fenêtre", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        appMenu.addItem(withTitle: "Quitter VidéoBox", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)
        let editItem = NSMenuItem()
        let edit = NSMenu(title: "Édition")
        edit.addItem(withTitle: "Annuler", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Couper", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copier", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Coller", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Tout sélectionner", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        main.addItem(editItem)
        NSApp.mainMenu = main
    }

    // MARK: Serveur

    func startServer() {
        if server != nil { return }
        state = "starting"
        detail = ""
        updateMenu()
        FileManager.default.createFile(atPath: logFile.path, contents: nil)
        let log = try? FileHandle(forWritingTo: logFile)
        let p = Process()
        p.executableURL = node
        p.arguments = [serverJs.path]
        p.currentDirectoryURL = data
        var env = ProcessInfo.processInfo.environment
        env["PORT"] = String(PORT)
        env["VIDEOTHEQUE_CONFIG"] = data.appendingPathComponent("config.json").path
        env["VIDEOTHEQUE_VISUALS"] = data.appendingPathComponent("visuels").path
        env["FFMPEG"] = vendor.appendingPathComponent("bin/ffmpeg").path
        env["FFPROBE"] = vendor.appendingPathComponent("bin/ffprobe").path
        env["CADDY"] = vendor.appendingPathComponent("bin/caddy").path
        env["PATH"] = vendor.appendingPathComponent("bin").path + ":" + (env["PATH"] ?? "/usr/bin:/bin")
        // Le serveur surveille ce numéro : si l'application disparaît, il s'arrête aussi (avec Caddy).
        env["VIDEOBOX_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        p.environment = env
        p.standardOutput = log
        p.standardError = log
        p.standardInput = FileHandle.nullDevice
        p.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async { self?.serverExited(proc) }
        }
        do {
            try p.run()
        } catch {
            state = "error"
            detail = "Impossible de lancer le serveur : \(error.localizedDescription)"
            updateMenu()
            return
        }
        server = p
        waitReady(p, tries: 0)
    }

    func serverExited(_ proc: Process) {
        if server === proc { server = nil }
        if quitting { return }
        if proc.terminationStatus == 98 {
            state = "port"
            detail = "Le port \(PORT) est déjà utilisé (un serveur lancé avec « npm start » ?)"
        } else if state != "stopped" {
            state = "error"
            detail = "Le serveur s'est arrêté (code \(proc.terminationStatus))"
            // Arrêt inattendu : nouvel essai, de plus en plus espacé.
            if restarts < 5 {
                restarts += 1
                DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(3 * restarts)) { [weak self] in self?.startServer() }
            }
        }
        updateMenu()
    }

    func waitReady(_ proc: Process, tries: Int) {
        fetchStatus { [weak self] ok in
            guard let self = self, self.server === proc else { return }
            if ok {
                self.state = "running"
                self.restarts = 0
                self.updateMenu()
            } else if tries < 60 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.waitReady(proc, tries: tries + 1) }
            }
        }
    }

    func stopServer(_ done: @escaping () -> Void) {
        guard let p = server, p.isRunning else { server = nil; done(); return }
        server = nil
        p.terminationHandler = { _ in DispatchQueue.main.async(execute: done) }
        p.terminate() // SIGTERM : le serveur arrête Caddy puis se termine
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
            if p.isRunning { kill(p.processIdentifier, SIGKILL) }
        }
    }

    func restartServer() {
        state = "stopped"
        stopServer { [weak self] in
            self?.restarts = 0
            self?.startServer()
        }
    }

    /// Lit le nombre de vidéos ; ok = le serveur répond.
    func fetchStatus(_ done: @escaping (Bool) -> Void) {
        var req = URLRequest(url: URL(string: "http://127.0.0.1:\(PORT)/api/directories")!)
        req.timeoutInterval = 3
        URLSession.shared.dataTask(with: req) { body, _, err in
            var count: Int?
            if err == nil, let body = body,
               let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
               let dirs = json["directories"] as? [[String: Any]] {
                count = dirs.reduce(0) { $0 + (($1["videos"] as? Int) ?? 0) }
            }
            DispatchQueue.main.async {
                if let c = count { self.videos = c }
                done(count != nil)
            }
        }.resume()
    }

    func refreshStatus() {
        guard state == "running" else { return }
        let before = videos
        fetchStatus { [weak self] _ in
            if self?.videos != before { self?.updateMenu() }
        }
    }

    func lanUrls() -> [String] {
        var urls: [String] = []
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return urls }
        defer { freeifaddrs(ifaddr) }
        for ptr in sequence(first: first, next: { $0.pointee.ifa_next }) {
            let ifa = ptr.pointee
            guard let addr = ifa.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET),
                  (ifa.ifa_flags & UInt32(IFF_LOOPBACK)) == 0 else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            getnameinfo(addr, socklen_t(addr.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST)
            let ip = String(cString: host)
            if !ip.hasPrefix("169.254.") { urls.append("http://\(ip):\(PORT)") }
        }
        return urls
    }

    // MARK: Menu de la barre des menus

    func statusLabel() -> String {
        switch state {
        case "running":
            guard let v = videos else { return "En marche" }
            let f = NumberFormatter()
            f.numberStyle = .decimal
            f.locale = Locale(identifier: "fr_FR")
            return "En marche · \(f.string(from: NSNumber(value: v)) ?? String(v)) vidéo\(v > 1 ? "s" : "")"
        case "starting": return "Démarrage…"
        case "stopped": return "Arrêté"
        default: return detail.isEmpty ? "Erreur" : detail
        }
    }

    func loginEnabled() -> Bool { SMAppService.mainApp.status == .enabled }

    func updateMenu() {
        guard statusItem != nil else { return }
        let running = state == "running"
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.addItem(ActionItem("VidéoBox — " + statusLabel(), enabled: false) {})
        menu.addItem(.separator())
        menu.addItem(ActionItem("Administration…", enabled: running) { [weak self] in self?.openAdmin() })
        menu.addItem(ActionItem("Ouvrir VidéoBox dans le navigateur", enabled: running) {
            NSWorkspace.shared.open(URL(string: "http://localhost:\(PORT)/tv/")!)
        })
        let urls = lanUrls()
        let addr = NSMenuItem(title: "Adresse pour la TV", action: nil, keyEquivalent: "")
        addr.isEnabled = running && !urls.isEmpty
        let sub = NSMenu()
        for u in urls {
            sub.addItem(ActionItem(u + "  (copier)") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(u, forType: .string)
            })
        }
        addr.submenu = sub
        menu.addItem(addr)
        menu.addItem(.separator())
        menu.addItem(ActionItem("Installer l'appli sur la TV…") { [weak self] in self?.openTv() })
        menu.addItem(.separator())
        menu.addItem(ActionItem("Redémarrer le serveur") { [weak self] in self?.restartServer() })
        menu.addItem(ActionItem("Journal du serveur") { [weak self] in
            guard let self = self else { return }
            NSWorkspace.shared.open(self.logFile)
        })
        menu.addItem(ActionItem("Dossier des réglages et visuels") { [weak self] in
            guard let self = self else { return }
            NSWorkspace.shared.open(self.data)
        })
        let login = ActionItem("Ouvrir au démarrage du Mac") { [weak self] in
            guard let self = self else { return }
            do {
                if self.loginEnabled() { try SMAppService.mainApp.unregister() } else { try SMAppService.mainApp.register() }
            } catch {
                self.alert("Impossible de changer l'ouverture au démarrage", error.localizedDescription)
            }
            self.updateMenu()
        }
        login.state = loginEnabled() ? .on : .off
        menu.addItem(login)
        menu.addItem(.separator())
        menu.addItem(ActionItem("Quitter VidéoBox", key: "q") { NSApp.terminate(nil) })
        statusItem.menu = menu
        statusItem.button?.toolTip = "VidéoBox — " + statusLabel()
    }

    func alert(_ title: String, _ text: String) {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = text
        a.runModal()
    }

    // MARK: Fenêtres

    func showWindow(_ win: NSWindow) {
        NSApp.setActivationPolicy(.regular)
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func windowWillClose(_ note: Notification) {
        let win = note.object as? NSWindow
        if win === adminWin { adminWin = nil }
        if win === tvWin { tvWin = nil; tvWeb = nil }
        DispatchQueue.main.async {
            // Plus aucune fenêtre : l'application retourne dans la seule barre des menus.
            if self.adminWin == nil && self.tvWin == nil { NSApp.setActivationPolicy(.accessory) }
        }
    }

    func makeWindow(_ title: String, _ size: NSSize, resizable: Bool) -> NSWindow {
        var style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable]
        if resizable { style.insert(.resizable) }
        let w = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: style, backing: .buffered, defer: false)
        w.title = title
        w.isReleasedWhenClosed = false
        w.backgroundColor = NSColor(red: 0.08, green: 0.08, blue: 0.08, alpha: 1)
        w.delegate = self
        w.center()
        return w
    }

    func openAdmin() {
        if let w = adminWin { showWindow(w); return }
        let w = makeWindow("VidéoBox · Administration", NSSize(width: 1040, height: 820), resizable: true)
        w.minSize = NSSize(width: 720, height: 500)
        let web = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        web.uiDelegate = self
        web.setValue(false, forKey: "drawsBackground")
        web.load(URLRequest(url: URL(string: "http://localhost:\(PORT)/admin")!))
        w.contentView = web
        adminWin = w
        showWindow(w)
    }

    func openTv() {
        if let w = tvWin { showWindow(w); return }
        let w = makeWindow("Installer VidéoBox sur la TV", NSSize(width: 620, height: 720), resizable: false)
        let config = WKWebViewConfiguration()
        // Pont JavaScript : window.tv.info() / install() / launch() renvoient des promesses, onLog() reçoit le journal.
        let bridge = """
        (function () {
          var logCb = function () {};
          function call(cmd, args) { return window.webkit.messageHandlers.tv.postMessage({ cmd: cmd, args: args || {} }); }
          window.tv = {
            info: function () { return call('info'); },
            install: function (o) { return call('install', o); },
            launch: function () { return call('launch'); },
            onLog: function (cb) { logCb = cb; }
          };
          window.__tvLog = function (line) { logCb(line); };
        })();
        """
        config.userContentController.addUserScript(WKUserScript(source: bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "tv")
        let web = WKWebView(frame: .zero, configuration: config)
        web.uiDelegate = self
        web.setValue(false, forKey: "drawsBackground")
        let page = res.appendingPathComponent("tv.html")
        web.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
        w.contentView = web
        tvWin = w
        tvWeb = web
        showWindow(w)
    }

    // Liens externes (target="_blank") : navigateur par défaut.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url { NSWorkspace.shared.open(url) }
        return nil
    }

    // confirm() et alert() de l'administration (ex. confirmation avant d'effacer des fiches).
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.addButton(withTitle: "OK")
        a.addButton(withTitle: "Annuler")
        completionHandler(a.runModal() == .alertFirstButtonReturn)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.runModal()
        completionHandler()
    }

    // MARK: Installation sur la TV (outils webOS embarqués)

    struct AresError: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    func readDevice() -> [String: Any]? {
        guard let d = try? Data(contentsOf: devicesFile),
              let list = try? JSONSerialization.jsonObject(with: d) as? [[String: Any]],
              let tv = list.first(where: { ($0["name"] as? String) == "tv" }) else { return nil }
        let key = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".ssh/tv_webos").path
        return ["host": tv["host"] ?? "", "paired": tv["privateKeyName"] != nil || FileManager.default.fileExists(atPath: key)]
    }

    nonisolated func tvLog(_ line: String) {
        Task { @MainActor in
            guard let web = self.tvWeb,
                  let json = try? JSONSerialization.data(withJSONObject: [line]),
                  let arg = String(data: json, encoding: .utf8) else { return }
            web.evaluateJavaScript("window.__tvLog(\(arg)[0])")
        }
    }

    /// Lance un outil webOS (ares-…) avec le Node embarqué ; le journal s'affiche dans la fenêtre.
    func ares(_ tool: String, _ args: [String]) async throws {
        let shown = args.enumerated().map { $0.offset > 0 && args[$0.offset - 1] == "--passphrase" ? "••••••" : $0.element }
        tvLog("$ \(tool) \(shown.joined(separator: " "))")
        let p = Process()
        p.executableURL = node
        p.arguments = [aresBin.appendingPathComponent(tool + ".js").path] + args
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = pipe
        p.standardInput = FileHandle.nullDevice
        let collected = OutputBuffer()
        pipe.fileHandleForReading.readabilityHandler = { h in
            let chunk = String(decoding: h.availableData, as: UTF8.self)
            collected.append(chunk)
            chunk.split(separator: "\n").forEach { self.tvLog(String($0)) }
        }
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            p.terminationHandler = { proc in
                pipe.fileHandleForReading.readabilityHandler = nil
                let rest = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                collected.append(rest)
                let out = collected.text
                if proc.terminationStatus == 0 && !out.contains("ERR!") {
                    cont.resume()
                } else {
                    let line = out.split(separator: "\n").first(where: { $0.contains("ERR!") })
                        ?? out.split(separator: "\n").last ?? "échec (code \(proc.terminationStatus))"
                    cont.resume(throwing: AresError(message: String(line)))
                }
            }
            do { try p.run() } catch { cont.resume(throwing: error) }
        }
    }

    final class OutputBuffer: @unchecked Sendable {
        private let lock = NSLock()
        private var buffer = ""
        func append(_ s: String) { lock.lock(); buffer += s; lock.unlock() }
        var text: String { lock.lock(); defer { lock.unlock() }; return buffer }
    }

    func install(host rawHost: String, passphrase rawPass: String, launch: Bool) async throws {
        let host = rawHost.trimmingCharacters(in: .whitespaces)
        let pass = rawPass.trimmingCharacters(in: .whitespaces)
        guard host.range(of: #"^(\d{1,3}\.){3}\d{1,3}$"#, options: .regularExpression) != nil else {
            throw AresError(message: "Adresse IP de la TV invalide (ex. 192.168.1.21)")
        }
        if !pass.isEmpty && pass.range(of: #"^[A-Za-z0-9]{6}$"#, options: .regularExpression) == nil {
            throw AresError(message: "La passphrase fait 6 caractères (lettres et chiffres)")
        }
        let info = "{'host':'\(host)','port':'9922','username':'prisoner'}"
        let device = readDevice()
        if device == nil {
            try await ares("ares-setup-device", ["--add", "tv", "-i", info])
        } else if (device?["host"] as? String) != host {
            try await ares("ares-setup-device", ["--modify", "tv", "-i", info])
        }
        if !pass.isEmpty {
            try await ares("ares-novacom", ["--device", "tv", "--getkey", "--passphrase", pass])
        } else if (readDevice()?["paired"] as? Bool) != true {
            throw AresError(message: "Première installation sur cette TV : indique la passphrase affichée par Developer Mode")
        }
        try await ares("ares-install", ["--device", "tv", ipk.path])
        if launch { try await ares("ares-launch", ["--device", "tv", "com.local.videotheque"]) }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let body = message.body as? [String: Any], let cmd = body["cmd"] as? String else {
            replyHandler(nil, "commande invalide"); return
        }
        let args = body["args"] as? [String: Any] ?? [:]
        switch cmd {
        case "info":
            var result: [String: Any] = ["ipk": FileManager.default.fileExists(atPath: ipk.path)]
            if let d = readDevice() { result["device"] = d }
            replyHandler(result, nil)
        case "install", "launch":
            if tvBusy { replyHandler(nil, "Une opération est déjà en cours"); return }
            tvBusy = true
            Task {
                do {
                    if cmd == "install" {
                        try await install(host: args["host"] as? String ?? "", passphrase: args["passphrase"] as? String ?? "",
                                          launch: args["launch"] as? Bool ?? false)
                    } else {
                        try await ares("ares-launch", ["--device", "tv", "com.local.videotheque"])
                    }
                    await MainActor.run { self.tvBusy = false; replyHandler(true, nil) }
                } catch {
                    await MainActor.run { self.tvBusy = false; replyHandler(nil, error.localizedDescription) }
                }
            }
        default:
            replyHandler(nil, "commande inconnue")
        }
    }

    // MARK: Fin

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if quitting { return .terminateNow }
        quitting = true
        guard server != nil else { return .terminateNow }
        stopServer { NSApp.reply(toApplicationShouldTerminate: true) }
        return .terminateLater
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
