#if os(iOS)
import CryptoKit
import Security
import UIKit
import WebKit

// The peer lives in a private web view. A generated interface never shares
// its script environment, device credential, or microphone permission.
final class LiveVoice: ExactNativeInstance {
    private let call: VoiceCall
    override var view: UIView { call.web }

    init(props: [String: String], events: ExactNativeEvents) {
        call = VoiceCall(persona: props["persona"] ?? "", events: events)
        super.init(events: events)
        call.start()
    }

    override func setProps(_ props: [String: String]) throws { call.update(props) }
    override func destroy() { call.end() }
}

private final class VoiceCall: NSObject, WKScriptMessageHandlerWithReply, WKUIDelegate, WKNavigationDelegate, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
    let web: WKWebView
    private let persona: String
    private let events: ExactNativeEvents
    private var session = ""
    private var muted = false
    private var camera = ""
    private var revision = ""
    private var ended = false
    private var ready = false
    private var cameraOffered = false
    private let http = URLSession(configuration: .ephemeral)
    private let origin = URL(string: "https://voice.invalid/")!

    init(persona: String, events: ExactNativeEvents) {
        self.persona = persona
        self.events = events
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsInlineMediaPlayback = true
        web = WKWebView(frame: .zero, configuration: config)
        super.init()
        web.isOpaque = false
        web.uiDelegate = self
        web.navigationDelegate = self
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "voice")
        NotificationCenter.default.addObserver(self, selector: #selector(background), name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    func start() {
        guard let url = Bundle.main.url(forResource: "voice", withExtension: "js", subdirectory: "assets"),
              let script = try? String(contentsOf: url, encoding: .utf8) else {
            DispatchQueue.main.async { [weak self] in self?.fail() }
            return
        }
        let policy = "default-src 'none'; script-src 'unsafe-inline'; media-src blob:; connect-src 'none'"
        web.loadHTMLString("<meta http-equiv=\"Content-Security-Policy\" content=\"\(policy)\"><body><script type=module>\(script)\nstartVoice()</script>", baseURL: origin)
        DispatchQueue.main.asyncAfter(deadline: .now() + 25) { [weak self] in
            if let self, !self.ready { self.fail() }
        }
    }

    func update(_ props: [String: String]) {
        guard !ended else { return }
        let mute = props["silenced"] == "yes"
        if mute != muted {
            muted = mute
            web.callAsyncJavaScript("window.voice?.mute(on)", arguments: ["on": mute], in: nil, in: .page, completionHandler: nil)
        }
        if let next = props["revision"], next != revision {
            revision = next
            if ready, let key = props["control"], let value = props["selection"], !key.isEmpty {
                web.callAsyncJavaScript("window.voice.interaction(key, value)", arguments: ["key": key, "value": value], in: nil, in: .page, completionHandler: nil)
            }
        }
        if let next = props["shutter"], next != camera {
            camera = next
            if cameraOffered, next != "0" { takePhoto() }
        }
    }

    func end() {
        guard !ended else { return }
        ended = true
        NotificationCenter.default.removeObserver(self)
        web.configuration.userContentController.removeScriptMessageHandler(forName: "voice", contentWorld: .page)
        web.evaluateJavaScript("window.voice?.end()")
        web.setMicrophoneCaptureState(.none)
        web.stopLoading()
        http.finishTasksAndInvalidate()
    }

    @objc private func background() { fail("ended") }

    private func fail(_ state: String = "failed") {
        if !ended {
            events.message(state)
            end()
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail() }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(!ended && frame.isMainFrame && origin.host == self.origin.host && type == .microphone ? .grant : .deny)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        guard !ended, message.frameInfo.isMainFrame, message.webView === web,
              let body = message.body as? [String: Any] else { replyHandler(nil, "Closed"); return }
        if let state = body["state"] as? String {
            replyHandler(true, nil)
            if state == "failed" || state == "denied" { fail(state); return }
            if state == "listening" { ready = true }
            if state == "camera" { cameraOffered = true }
            events.message(state)
            return
        }
        Task { @MainActor in
            do {
                if let offer = body["offer"] as? String, session.isEmpty {
                    let response = try await post("call", ["sdp": offer])
                    guard let id = response["session"] as? String, let answer = response["sdp"] as? String, !ended else {
                        throw URLError(.badServerResponse)
                    }
                    session = id
                    replyHandler(answer, nil)
                } else if let item = body["item"] as? [String: Any], !session.isEmpty {
                    _ = try await post("item", item)
                    replyHandler(true, nil)
                } else {
                    replyHandler(nil, "Unsupported event")
                }
            } catch {
                replyHandler(nil, "Voice request failed")
            }
        }
    }

    // Only the bundled app can choose where the proof of pairing goes.
    private func post(_ path: String, _ fields: [String: Any]) async throws -> [String: Any] {
        struct Receipt: Decodable { let backendOrigin: URL }
        let url = Bundle.main.bundleURL.appendingPathComponent("typescript/app.module.json")
        let base = try JSONDecoder().decode(Receipt.self, from: Data(contentsOf: url)).backendOrigin
        guard base.scheme == "https" || base.host == "127.0.0.1" else { throw URLError(.badURL) }
        let proof = try Self.credential()
        var request = URLRequest(url: base.appendingPathComponent("voice/" + path))
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        request.setValue("Bearer " + proof, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body = fields
        body["persona"] = persona
        body["session"] = session
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await http.data(for: request)
        guard let status = (response as? HTTPURLResponse)?.statusCode, status == 200 else {
            if (response as? HTTPURLResponse)?.statusCode == 403 {
                let fingerprint = SHA256.hash(data: Data(proof.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
                fail("pair:" + fingerprint)
            }
            throw URLError(.badServerResponse)
        }
        return try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
    }

    private static func credential() throws -> String {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: "Chat.LiveVoice",
                                    kSecAttrAccount as String: "device"]
        var found: CFTypeRef?
        let result = SecItemCopyMatching(query.merging([kSecReturnData as String: true]) { _, value in value } as CFDictionary, &found)
        if let data = found as? Data, result == errSecSuccess {
            return String(decoding: data, as: UTF8.self)
        }
        guard result == errSecItemNotFound else { throw URLError(.userAuthenticationRequired) }
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw URLError(.unknown) }
        let proof = bytes.map { String(format: "%02x", $0) }.joined()
        var record = query
        record[kSecValueData as String] = Data(proof.utf8)
        record[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard SecItemAdd(record as CFDictionary, nil) == errSecSuccess else { throw URLError(.userAuthenticationRequired) }
        return proof
    }

    // Only a tap on the app's camera control reaches the picker. UIKit
    // asks for confirmation before returning the photo to this delegate.
    private func takePhoto() {
        guard UIImagePickerController.isSourceTypeAvailable(.camera),
              var owner = web.window?.rootViewController else { events.message("noCamera"); return }
        while let presented = owner.presentedViewController { owner = presented }
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.mediaTypes = ["public.image"]
        picker.delegate = self
        owner.present(picker, animated: true)
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
        picker.dismiss(animated: true)
    }

    func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
        picker.dismiss(animated: true)
        guard !ended, cameraOffered, let image = info[.originalImage] as? UIImage else { return }
        let scale = min(1, 960 / max(image.size.width, image.size.height))
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let jpeg = UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.76) { _ in
            image.draw(in: CGRect(origin: .zero, size: size))
        }
        cameraOffered = false
        events.message("shared")
        web.callAsyncJavaScript("window.voice.photo(image)", arguments: ["image": "data:image/jpeg;base64," + jpeg.base64EncodedString()], in: nil, in: .page, completionHandler: nil)
    }
}
#endif
