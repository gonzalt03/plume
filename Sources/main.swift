import Cocoa

if NativeHost.isLaunchedByBrowser { NativeHost.run() }

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let controller = AppController()
    app.delegate = controller
    app.setActivationPolicy(.accessory)
    app.run()
}
