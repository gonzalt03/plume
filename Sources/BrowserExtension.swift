import Cocoa

// MARK: - Hôte « native messaging » : Chrome lance Plume pour chaque lot de blocs à traduire

enum NativeHost {
    static let name = "local.plume"
    static let extensionID = "ennajllkpcffpdgjfokbmobgdpblpchk"

    /// Chrome passe l'origine de l'extension en premier argument.
    static var isLaunchedByBrowser: Bool {
        CommandLine.arguments.dropFirst().contains { $0.hasPrefix("chrome-extension://") }
    }

    static func run() -> Never {
        guard let request = readMessage() else { exit(1) }
        let segments = request["segments"] as? [String] ?? []
        if segments.isEmpty { reply(["translations": []]) }

        MainActor.assumeIsolated {
            let client = ClaudeClient()
            self.client = client
            client.run(prompt: PageTranslation.prompt(segments), system: PageTranslation.system) { result in
                switch result {
                case .success(let text):
                    if let list = PageTranslation.parse(text, count: segments.count) {
                        reply(["translations": list])
                    }
                    plumeLog("Traduction de page : réponse illisible (\(segments.count) blocs) : \(text.prefix(300))")
                    reply(["error": L.t("réponse de Claude illisible, réessaie.", "unreadable answer from Claude, try again.")])
                case .failure(let error):
                    reply(["error": error.localizedDescription])
                }
            }
        }
        dispatchMain()
    }

    @MainActor private static var client: ClaudeClient?

    private static func readMessage() -> [String: Any]? {
        let input = FileHandle.standardInput
        let header = input.readData(ofLength: 4)
        guard header.count == 4 else { return nil }
        let length = header.withUnsafeBytes { Int(UInt32(littleEndian: $0.loadUnaligned(as: UInt32.self))) }
        let body = input.readData(ofLength: length)
        return (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
    }

    private static func reply(_ message: [String: Any]) -> Never {
        let body = (try? JSONSerialization.data(withJSONObject: message)) ?? Data("{}".utf8)
        var length = UInt32(body.count).littleEndian
        let out = FileHandle.standardOutput
        out.write(Data(bytes: &length, count: 4))
        out.write(body)
        exit(0)
    }
}

enum PageTranslation {
    static var system: String {
        let target = Settings.translateTarget
        return """
        You translate the text blocks of a web page into \(target).
        You receive a JSON array of strings. Reply ONLY with a JSON array of strings of exactly the same length, in the same order: item i is the translation of item i.
        If an item is already in \(target), or has nothing to translate (code, numbers, a proper name alone), use an empty string for it.
        Keep the meaning, tone and punctuation. Never merge, split, skip or comment items. No Markdown, no code fence.
        """
    }

    static func prompt(_ segments: [String]) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: segments)) ?? Data("[]".utf8)
        return String(decoding: data, as: UTF8.self)
    }

    static func parse(_ text: String, count: Int) -> [String]? {
        guard let start = text.firstIndex(of: "["), let end = text.lastIndex(of: "]"), start < end,
              let json = try? JSONSerialization.jsonObject(with: Data(text[start...end].utf8)) as? [Any],
              json.count == count else { return nil }
        return json.map { $0 as? String ?? "" }
    }
}

// MARK: - Installation de l'extension et déclaration de l'hôte auprès des navigateurs

enum BrowserExtension {
    /// Dossier stable chargé par le navigateur (« Charger l'extension non empaquetée ») :
    /// il ne bouge pas quand l'app est mise à jour ou déplacée.
    static var folder: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Plume/Extension")
    }

    private static let browserDirs = [
        "Google/Chrome", "Google/Chrome Beta", "Google/Chrome Canary", "Chromium",
        "BraveSoftware/Brave-Browser", "Microsoft Edge", "Vivaldi", "Arc/User Data",
    ]

    static func install() {
        let fm = FileManager.default
        if let bundled = Bundle.main.resourceURL?.appendingPathComponent("Extension"), fm.fileExists(atPath: bundled.path) {
            try? fm.createDirectory(at: folder.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? fm.removeItem(at: folder)
            do { try fm.copyItem(at: bundled, to: folder) } catch { plumeLog("Copie de l'extension impossible : \(error)") }
        }

        guard let exe = Bundle.main.executablePath else { return }
        let manifest: [String: Any] = [
            "name": NativeHost.name,
            "description": "Plume",
            "path": exe,
            "type": "stdio",
            "allowed_origins": ["chrome-extension://\(NativeHost.extensionID)/"],
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted, .withoutEscapingSlashes]) else { return }
        let support = fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support")
        for dir in browserDirs {
            let base = support.appendingPathComponent(dir)
            guard fm.fileExists(atPath: base.path) else { continue }
            let hosts = base.appendingPathComponent("NativeMessagingHosts")
            try? fm.createDirectory(at: hosts, withIntermediateDirectories: true)
            try? data.write(to: hosts.appendingPathComponent("\(NativeHost.name).json"))
        }
    }

    @MainActor
    static func showInstructions() {
        let alert = NSAlert()
        alert.messageText = L.t("Traduire des pages web dans Chrome", "Translate web pages in Chrome")
        alert.informativeText = L.t(
            """
            L'extension Plume ajoute « Traduire la page avec Plume » au clic droit : la traduction s'affiche sous chaque paragraphe, vers la langue choisie dans les réglages.

            Installation (une seule fois) :
            1. Dans Chrome, ouvre chrome://extensions (adresse copiée dans le presse-papiers).
            2. Active le « Mode développeur » en haut à droite.
            3. Clique sur « Charger l'extension non empaquetée » et choisis le dossier Extension affiché dans le Finder.
            """,
            """
            The Plume extension adds "Translate page with Plume" to the right-click menu: the translation appears under each paragraph, into the language chosen in Settings.

            Setup (once):
            1. In Chrome, open chrome://extensions (address copied to the clipboard).
            2. Turn on "Developer mode" at the top right.
            3. Click "Load unpacked" and choose the Extension folder shown in Finder.
            """)
        alert.addButton(withTitle: L.t("Afficher le dossier", "Show Folder"))
        alert.addButton(withTitle: L.t("Annuler", "Cancel"))
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        install()
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString("chrome://extensions", forType: .string)
        NSWorkspace.shared.activateFileViewerSelecting([folder])
    }
}
