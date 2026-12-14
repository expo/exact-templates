#if os(iOS)
import UIKit

// The Duo's secondary controller fills the window. Anchor to the transcript
// inside its safe area so the sheet clears both the sidebar and the side strip.
private final class ConversationPane: UIView {
    weak var sheet: SheetPlacement?

    override func layoutSubviews() {
        super.layoutSubviews()
        sheet?.place()
    }
}

// Exact moves the dialog's child controllers into the sheet before calling
// present. UIKit needs the anchor and width then to choose the starting frame.
private final class SheetPlacement: UIViewController {
    weak var module: ChatModule?
    var position = "auto"
    var headerFill: ExactFormaToken?

    private var sheetOwner: UINavigationController? {
        guard let owner = parent?.navigationController, owner.modalPresentationStyle == .pageSheet,
              owner.parent == nil else { return nil }
        return owner
    }

    override func didMove(toParent parent: UIViewController?) {
        super.didMove(toParent: parent)
        guard let owner = sheetOwner else {
            if module?.pane?.sheet === self { module?.pane?.sheet = nil }
            return
        }
        place()
        guard let headerFill else { return }
        // Let the full-height list take UIKit's adjusted insets. Insetting the
        // sheet's overflow view too would clip the list at the safe area.
        let viewport = parent?.contentScrollView(for: .bottom)
        viewport?.contentInsetAdjustmentBehavior = .never
        // Let rows show through the tint without blurring them away at the scroll edge
        viewport?.topEdgeEffect.isHidden = true
        let bar = owner.navigationBar
        let appearance = UINavigationBarAppearance()
        appearance.configureWithTransparentBackground()
        let fill = ExactForma(view).color(headerFill)
        appearance.backgroundColor = UIAccessibility.isReduceTransparencyEnabled ? fill : fill.withAlphaComponent(0.82)
        appearance.shadowColor = .clear
        bar.standardAppearance = appearance
        bar.scrollEdgeAppearance = appearance
        bar.compactAppearance = appearance
        bar.compactScrollEdgeAppearance = appearance
    }

    func place() {
        guard let owner = sheetOwner, let sheet = owner.sheetPresentationController else { return }
        if position == "conversation", let pane = module?.pane, pane.window != nil,
           pane.bounds.width > 16, pane.enclosingController?.splitViewController?.isCollapsed == false {
            // Leave the same eight points on each side that UIKit leaves at the window edge
            let width = min(pane.bounds.width - 16, 640)
            let height = owner.view.bounds.height
            pane.sheet = self
            if sheet.sourceView !== pane { sheet.sourceView = pane }
            if sheet.prefersPageSizing { sheet.prefersPageSizing = false }
            if owner.preferredContentSize.width != width {
                owner.preferredContentSize = CGSize(width: width, height: height)
            }
            owner.view.backgroundColor = .systemBackground
        } else {
            if sheet.sourceView is ConversationPane {
                owner.view.backgroundColor = nil
                sheet.sourceView = nil
                owner.preferredContentSize = .zero
                sheet.prefersPageSizing = true
            }
            // In a book fold UIKit chooses the leading screen for a source
            // view in the secondary controller. Name the trailing screen instead.
            if #available(iOS 27.0, *) {
                let placement: UISheetPresentationController.Placement = position == "trailing" ? .trailing : .automatic
                if sheet.preferredPlacement != placement { sheet.preferredPlacement = placement }
            }
        }
    }
}

private final class NativeSheet: ExactNativeScreen {
    private let placement = SheetPlacement()

    init(_ module: ChatModule, props: [String: String], events: ExactNativeEvents) {
        placement.module = module
        placement.position = props["placement"] ?? "auto"
        switch props["sheet"] {
        case "examples": placement.headerFill = .pillExamples
        case "memory": placement.headerFill = .pillMemory
        default: break
        }
        super.init(screen: placement, events: events)
    }

    override func setProps(_ props: [String: String]) throws {
        placement.position = props["placement"] ?? "auto"
        placement.place()
    }
}

// A background snapshot can collapse the large title of an expanded split
// while its list is still at the top. Restore only the lost height and
// leave a scrolled list or a different column width alone.
private final class InboxPosition: NSObject {
    weak var list: UIScrollView? {
        didSet { if list !== oldValue { saved = nil } }
    }
    private var saved: (width: CGFloat, height: CGFloat)?

    override init() {
        super.init()
        for name in [UIScene.didEnterBackgroundNotification, UIScene.willEnterForegroundNotification, UIScene.didActivateNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(sceneMoved), name: name, object: nil)
        }
    }

    @objc private func sceneMoved(_ note: Notification) {
        guard let list, let scene = note.object as? UIWindowScene, list.window?.windowScene === scene else { return }
        let previous = saved
        // Keep the height until the list is attached at activation. A Duo can enter the
        // foreground at its old width, then detach the list to show the cover display.
        if note.name != UIScene.willEnterForegroundNotification { saved = nil }
        guard !list.isDragging, !list.isDecelerating,
              abs(list.contentOffset.y + list.adjustedContentInset.top) < 0.5,
              let route = list.enclosingController, route.splitViewController?.isCollapsed == false,
              let navigation = route.navigationController, navigation.topViewController === route,
              route.navigationItem.searchController?.isActive != true else { return }
        let bar = navigation.navigationBar
        if note.name == UIScene.didEnterBackgroundNotification {
            saved = (bar.bounds.width, bar.bounds.height)
        } else if let previous, previous.width == bar.bounds.width, previous.height > bar.bounds.height {
            // Pull the title open as a drag would, then rest at the new inset
            UIView.performWithoutAnimation {
                list.contentOffset.y = -list.adjustedContentInset.top - (previous.height - bar.bounds.height)
                bar.setNeedsLayout()
                navigation.view.setNeedsLayout()
                bar.layoutIfNeeded()
                navigation.view.layoutIfNeeded()
                list.contentOffset.y = -list.adjustedContentInset.top
            }
        }
    }
}

// A software keyboard can have its own scene. UIKit announces its window
// before the local keyboard appears. Keep no window alive between edits.
private final class KeyboardWindow: NSObject {
    private weak var appearing: UIWindow?
    private weak var keyboard: UIWindow?

    override init() {
        super.init()
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(visible), name: UIWindow.didBecomeVisibleNotification, object: nil)
        center.addObserver(self, selector: #selector(willShow), name: UIResponder.keyboardWillShowNotification, object: nil)
    }

    @objc private func visible(_ note: Notification) {
        guard let window = note.object as? UIWindow, let scene = window.windowScene,
              scene.session.role != .windowApplication, window.windowLevel > .alert else { return }
        appearing = window
    }

    @objc private func willShow(_ note: Notification) {
        defer { appearing = nil }
        guard let appearing, !appearing.isHidden, note.userInfo?[UIResponder.keyboardIsLocalUserInfoKey] as? Bool == true else { return }
        keyboard = appearing
    }

    func host(for app: UIWindow) -> UIWindow? {
        guard let keyboard, !keyboard.isHidden, keyboard.windowScene != nil,
              keyboard.windowScene !== app.windowScene, keyboard.bounds == app.bounds else { return nil }
        return keyboard
    }
}

// On the keyboard's own surface the same glass can cover both the button and
// the keys. The editor stays first responder and keeps its selection.
private final class ConversationActions: UIView {
    private weak var source: ExactElement?
    private let shade = UIButton()
    private let glass = UIVisualEffectView(effect: UIGlassEffect())
    private let stack = UIStackView()
    private let typing = UIButton()
    private let aboveKeys: Bool
    private var showing = false

    init(host: UIWindow, source: ExactElement, receive: ExactElement, indicator: ExactElement) {
        self.source = source
        aboveKeys = host === source.view?.window
        super.init(frame: host.bounds)
        autoresizingMask = [.flexibleWidth, .flexibleHeight]
        accessibilityViewIsModal = true
        shade.accessibilityLabel = "Close menu"
        shade.backgroundColor = UIColor.black.withAlphaComponent(0.16)
        shade.addAction(UIAction { [weak source] _ in source?.click() }, for: .primaryActionTriggered)
        addSubview(shade)
        addSubview(glass)
        glass.clipsToBounds = true
        glass.layer.cornerCurve = .continuous
        glass.layer.cornerRadius = 22
        stack.axis = .vertical
        glass.contentView.addSubview(stack)
        add(UIButton(), action: receive, symbol: "bubble.left.and.bubble.right")
        add(typing, action: indicator, symbol: "ellipsis.bubble")
        host.addSubview(self)
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(keyboardHiding), name: UIResponder.keyboardWillHideNotification, object: nil)
        center.addObserver(self, selector: #selector(end), name: UIWindow.didBecomeHiddenNotification, object: host)
        center.addObserver(self, selector: #selector(end), name: UIScene.willDeactivateNotification, object: source.view?.window?.windowScene)
    }

    required init?(coder: NSCoder) { nil }

    @objc private func keyboardHiding(_ note: Notification) {
        if note.userInfo?[UIResponder.keyboardIsLocalUserInfoKey] as? Bool == true { end() }
    }

    @objc private func end() {
        removeFromSuperview()
        guard showing else { return }
        showing = false
        if let source, source.isLive, source.data[.menuOpen] == "yes" { source.click() }
    }

    private func add(_ button: UIButton, action: ExactElement, symbol: String) {
        var config = UIButton.Configuration.plain()
        config.title = action.data[.actionTitle]
        config.image = UIImage(systemName: symbol)
        config.imagePadding = 12
        config.baseForegroundColor = .label
        config.contentInsets = .init(top: 13, leading: 16, bottom: 13, trailing: 16)
        button.configuration = config
        button.contentHorizontalAlignment = .leading
        button.addAction(UIAction { [weak action] _ in action?.click() }, for: .primaryActionTriggered)
        stack.addArrangedSubview(button)
    }

    func updateTyping(_ title: String?) {
        typing.configuration?.title = title
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let button = source?.view, let app = button.window else { return }
        let anchor = button.convert(button.bounds, to: app)
        let safe = bounds.inset(by: app.safeAreaInsets).insetBy(dx: 8, dy: 8)
        let width = min(safe.width, max(242, stack.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize).width + 12))
        let size = stack.systemLayoutSizeFitting(CGSize(width: width - 12, height: 0), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel)
        let height = size.height + 12
        shade.frame = bounds
        let top = aboveKeys ? anchor.maxY - height : anchor.minY
        let frame = CGRect(x: min(safe.maxX - width, max(safe.minX, anchor.minX)),
                           y: min(safe.maxY - height, max(safe.minY, top)),
                           width: width, height: height)
        glass.frame = showing ? frame : anchor
        stack.frame = CGRect(origin: CGPoint(x: 6, y: 6), size: size)
    }

    func show() {
        shade.alpha = 0
        stack.alpha = 0
        layoutIfNeeded()
        animate(open: true)
    }

    func close() {
        isUserInteractionEnabled = false
        animate(open: false)
    }

    private func animate(open: Bool) {
        showing = open
        setNeedsLayout()
        UIView.animate(withDuration: UIAccessibility.isReduceMotionEnabled ? 0 : 0.32, delay: 0,
                       usingSpringWithDamping: 0.88, initialSpringVelocity: 0,
                       options: [.beginFromCurrentState, .allowUserInteraction]) {
            self.layoutIfNeeded()
            self.stack.alpha = open ? 1 : 0
            self.shade.alpha = open ? 1 : 0
        } completion: { _ in
            if !open { self.removeFromSuperview() }
        }
    }

    override func accessibilityPerformEscape() -> Bool {
        source?.click()
        return true
    }
}

private extension UIView {
    var enclosingController: UIViewController? {
        var ancestor = next
        while let responder = ancestor {
            if let controller = responder as? UIViewController { return controller }
            ancestor = responder.next
        }
        return nil
    }
}
#endif

private final class ChatModule: ExactModule {
    #if os(iOS)
    override class var views: [String: ExactNativeFactory] {
        ["sheet-placement": ExactNativeFactory(for: ChatModule.self) { module, props, events in
            NativeSheet(module, props: props, events: events)
        }, "live-conversation": ExactNativeFactory(for: ChatModule.self) { _, props, events in
            LiveVoice(props: props, events: events)
        }]
    }

    private let inbox = InboxPosition()
    private let windows = KeyboardWindow()
    fileprivate weak var pane: ConversationPane?
    private weak var receive: ExactElement?
    private weak var typing: ExactElement?
    private weak var editor: ExactElement?
    private var menu: ConversationActions?

    private func updateMenu(_ source: ExactElement) {
        if source.data[.menuOpen] == "yes" {
            guard menu == nil, let app = source.view?.window, let field = editor?.textView,
                  field.window === app, field.isFirstResponder, let receive, let typing else { return }
            let actions = ConversationActions(host: windows.host(for: app) ?? app, source: source, receive: receive, indicator: typing)
            menu = actions
            actions.show()
        } else {
            menu?.close()
            menu = nil
        }
    }

    override func element(_ element: ExactElement) {
        if element.hatch == .composerEditor { editor = element }
        if element.hatch == .receiveMessage { receive = element }
        if element.hatch == .typingIndicator {
            typing = element
            menu?.updateTyping(element.data[.actionTitle])
        }
        if element.hatch == .composerAdd {
            // Read the button frame and action titles after the whole update
            DispatchQueue.main.async { [weak self, weak element] in
                if let element, element.isLive { self?.updateMenu(element) }
            }
        }
        if element.hatch == .inboxList { inbox.list = element.scrollView }
        if element.hatch == .conversationPane, let view = element.view, element.isNew {
            let anchor = ConversationPane()
            anchor.translatesAutoresizingMaskIntoConstraints = false
            anchor.isUserInteractionEnabled = false
            view.addSubview(anchor)
            let guide = view.safeAreaLayoutGuide
            NSLayoutConstraint.activate([
                anchor.topAnchor.constraint(equalTo: guide.topAnchor),
                anchor.bottomAnchor.constraint(equalTo: guide.bottomAnchor),
                anchor.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
                anchor.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
            ])
            pane = anchor
        }
    }

    override func elementEnded(_ element: ExactElement) {
        if element.hatch == .composerAdd {
            menu?.removeFromSuperview()
            menu = nil
        }
        if element.hatch == .inboxList, inbox.list === element.scrollView { inbox.list = nil }
        if element.hatch == .conversationPane {
            element.view?.subviews.compactMap { $0 as? ConversationPane }.first?.removeFromSuperview()
        }
    }
    #endif
}

let exactModule: ExactModule.Type = ChatModule.self
