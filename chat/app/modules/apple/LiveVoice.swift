#if os(iOS)
import UIKit
import WebKit

// The peer lives in a private web view. A generated interface never shares
// its script environment or microphone permission. The app sends the peer's
// offer through its own server, which answers with OpenAI's answer (`answer`):
// the API key never reaches the device, and audio runs directly to OpenAI.
final class LiveVoice: ExactNativeInstance {
    private let call: VoiceCall
    override var view: UIView { call.web }

    init(props: [String: String], events: ExactNativeEvents) {
        call = VoiceCall(events: events, reduced: props["motion"] == "reduce")
        super.init(events: events)
        call.start()
    }

    override func setProps(_ props: [String: String]) throws { call.update(props) }
    override func destroy() { call.end() }
}

private final class VoiceCall: NSObject, WKScriptMessageHandlerWithReply, WKUIDelegate, WKNavigationDelegate, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
    let web: WKWebView
    private let events: ExactNativeEvents
    // The script's wait for the answer to its offer
    private var answering: ((Any?, String?) -> Void)?
    private var offered = false
    private var muted = false
    private var camera = ""
    private var revision = ""
    private var ended = false
    private var ready = false
    private var cameraOffered = false
    private var interrupts = "0"
    private let reduced: Bool
    private let origin = URL(string: "https://voice.invalid/")!

    init(events: ExactNativeEvents, reduced: Bool) {
        self.events = events
        self.reduced = reduced
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsInlineMediaPlayback = true
        web = WKWebView(frame: .zero, configuration: config)
        super.init()
        // The page draws the call's sound waves on the field's own glass
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        web.scrollView.isScrollEnabled = false
        web.isUserInteractionEnabled = false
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
        web.loadHTMLString("<meta http-equiv=\"Content-Security-Policy\" content=\"\(policy)\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><body><script type=module>\(script)\nstartVoice(window, { reduced: \(reduced) })</script>", baseURL: origin)
        DispatchQueue.main.asyncAfter(deadline: .now() + 25) { [weak self] in
            if let self, !self.ready { self.fail() }
        }
    }

    func update(_ props: [String: String]) {
        guard !ended else { return }
        if let answer = props["answer"], !answer.isEmpty, let reply = answering {
            answering = nil
            reply(answer, nil)
        }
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
        if let next = props["interrupt"], next != interrupts {
            interrupts = next
            if ready { web.callAsyncJavaScript("window.voice?.interrupt()", arguments: [:], in: nil, in: .page, completionHandler: nil) }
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
        answering?(nil, "Closed")
        answering = nil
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
        if let offer = body["offer"] as? String, !offered {
            offered = true
            answering = replyHandler
            events.message("offer:" + offer)
        } else {
            replyHandler(nil, "Unsupported event")
        }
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
