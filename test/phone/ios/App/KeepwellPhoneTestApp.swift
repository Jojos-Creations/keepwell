import SwiftUI
import WebKit

/// Runs the keepwell test page in a web view and keeps its report where a script can collect it.
@main
struct KeepwellPhoneTestApp: App {
    var body: some Scene {
        WindowGroup {
            // Launch with `custom-scheme` to load the page from the app's own scheme instead of a file URL: the two
            // origins can differ in whether the web view counts them as a secure context.
            TestPage(customScheme: ProcessInfo.processInfo.arguments.contains("custom-scheme"))
                .ignoresSafeArea(edges: .bottom)
        }
    }
}

struct TestPage: UIViewRepresentable {
    let customScheme: Bool

    func makeCoordinator() -> Receiver { Receiver() }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.add(context.coordinator, name: "keepwellTest")
        configuration.setURLSchemeHandler(context.coordinator, forURLScheme: "keepwell")
        let view = WKWebView(frame: .zero, configuration: configuration)
        guard let page = Bundle.main.url(forResource: "index", withExtension: "html") else {
            fatalError("index.html is not in the app: run `node test/phone/build.mjs` before building")
        }
        if customScheme {
            view.load(URLRequest(url: URL(string: "keepwell://app/index.html")!))
        } else {
            view.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
        }
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}
}

final class Receiver: NSObject, WKScriptMessageHandler, WKURLSchemeHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let report = message.body as? String else { return }
        let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("report.json")
        try? report.write(to: file, atomically: true, encoding: .utf8)
        // One line marks the end, so a script reading the log knows the report file is complete.
        print("KEEPWELL-PHONE-TEST report written to \(file.path)")
        // Stdout sent to a file is block-buffered, and a script stops the app once the report appears, so the line
        // would otherwise never reach the log.
        fflush(stdout)
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let page = Bundle.main.url(forResource: "index", withExtension: "html"), let data = try? Data(contentsOf: page), let url = task.request.url else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        task.didReceive(URLResponse(url: url, mimeType: "text/html", expectedContentLength: data.count, textEncodingName: "utf-8"))
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}
