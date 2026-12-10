import SwiftUI
import ShepLiveKit

@main
struct ShepLiveApp: App {
    @State private var model: AppModel
    @Environment(\.scenePhase) private var phase

    init() {
        let m = AppModel()
        m.bootBackground()   // start watching ActivityKit tokens even on headless push-to-start wakeups
        _model = State(initialValue: m)
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .preferredColorScheme(.dark)
                .task { await model.boot() }
                .onChange(of: phase) { _, p in model.phaseChanged(p) }
        }
    }
}
