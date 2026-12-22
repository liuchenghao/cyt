import Cocoa
import WebKit

// Runs only in a disposable test bundle; never changes the installed app or system trust.
func finish(_ values: [String: Any]) -> Never {
    var reply = values
    reply["transportPolicy"] = Bundle.main.object(forInfoDictionaryKey: "NSAppTransportSecurity") ?? [:]
    let data = try! JSONSerialization.data(withJSONObject: reply, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([10]))
    exit(0)
}

final class Navigation: NSObject, WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.evaluateJavaScript("document.body.textContent") { value, error in
            if let error = error as NSError? { finish(["ok": false, "code": error.code, "domain": error.domain, "error": error.localizedDescription]) }
            finish(["ok": true, "text": value as? String ?? ""])
        }
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { fail(error) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { fail(error) }
    private func fail(_ error: Error) {
        let value = error as NSError
        finish(["ok": false, "code": value.code, "domain": value.domain, "error": value.localizedDescription])
    }
}

let application = NSApplication.shared
application.setActivationPolicy(.prohibited)
let url = URL(string: CommandLine.arguments[1])!
let delegate = Navigation()
let configuration = WKWebViewConfiguration()
configuration.websiteDataStore = .nonPersistent()
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 640, height: 480), configuration: configuration)
view.navigationDelegate = delegate
if CommandLine.arguments.dropFirst(2).contains("--session") {
    URLSession.shared.dataTask(with: url) { data, _, error in
        if let error = error as NSError? { finish(["ok": false, "code": error.code, "domain": error.domain, "error": error.localizedDescription]) }
        finish(["ok": true, "text": String(data: data ?? Data(), encoding: .utf8) ?? ""])
    }.resume()
} else { view.load(URLRequest(url: url)) }
DispatchQueue.main.asyncAfter(deadline: .now() + 15) { finish(["ok": false, "code": 0, "error": "probe timeout"]) }
application.run()
