#if os(iOS)
import UIKit

// Exact moves the same dialog into a new sheet controller for each presentation.
// Apply its placement when it enters that window and when the phone folds.
private final class SheetPlacement: UIView {
    var overConversation = false

    override func didMoveToWindow() {
        super.didMoveToWindow()
        place()
    }

    func place() {
        guard #available(iOS 27.0, *), window != nil, let controller = enclosingController else { return }
        let owner = controller.navigationController ?? controller
        guard owner.presentingViewController != nil, let sheet = owner.sheetPresentationController else { return }
        let placement: UISheetPresentationController.Placement = overConversation ? .trailing : .automatic
        if sheet.preferredPlacement != placement {
            sheet.preferredPlacement = placement
        }
    }
}

// A background snapshot can collapse the large title of an expanded split
// while its list is still at the top. Restore only the lost height, before
// the scene is visible, and leave a scrolled list and a changed split alone.
private final class InboxPosition: NSObject {
    weak var list: UIScrollView? {
        didSet { if list !== oldValue { saved = nil } }
    }
    private var saved: (width: CGFloat, height: CGFloat)?

    override init() {
        super.init()
        for name in [UIScene.didEnterBackgroundNotification, UIScene.willEnterForegroundNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(sceneMoved), name: name, object: nil)
        }
    }

    @objc private func sceneMoved(_ note: Notification) {
        guard let list, let scene = note.object as? UIWindowScene, list.window?.windowScene === scene else { return }
        let previous = saved
        saved = nil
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

// Keep the text view first responder so its selection, draft and the
// transcript above the keyboard stay in place while the menu is open.
private final class ConversationActions: UIInputView {
    private let stack = UIStackView()
    private let receive = UIButton()
    private let typing = UIButton()

    init(height: CGFloat, receiveAction: ExactElement, typingAction: ExactElement) {
        super.init(frame: CGRect(x: 0, y: 0, width: 0, height: height), inputViewStyle: .keyboard)
        // UIKit's default input view omits the prediction row and changes the transcript's height
        autoresizingMask = [.flexibleWidth]
        allowsSelfSizing = true
        heightAnchor.constraint(equalToConstant: height).isActive = true
        stack.axis = .vertical
        stack.spacing = 10
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        let guide = safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: guide.topAnchor, constant: 16),
            stack.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 16),
            stack.widthAnchor.constraint(lessThanOrEqualToConstant: 420),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: guide.trailingAnchor, constant: -16),
        ])
        add(receive, action: receiveAction, symbol: "bubble.left.and.bubble.right")
        add(typing, action: typingAction, symbol: "ellipsis.bubble")
    }

    required init?(coder: NSCoder) { nil }

    private func add(_ button: UIButton, action: ExactElement, symbol: String) {
        var config = UIButton.Configuration.glass()
        config.title = action.data[.actionTitle]
        config.image = UIImage(systemName: symbol)
        config.imagePadding = 12
        config.baseForegroundColor = .label
        config.contentInsets = .init(top: 14, leading: 20, bottom: 14, trailing: 20)
        button.configuration = config
        button.contentHorizontalAlignment = .leading
        button.addAction(UIAction { [weak action] _ in action?.click() }, for: .primaryActionTriggered)
        stack.addArrangedSubview(button)
    }

    func updateTyping(_ title: String?) {
        typing.configuration?.title = title
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard window != nil, !UIAccessibility.isReduceMotionEnabled else { return }
        layoutIfNeeded()
        stack.transform = CGAffineTransform(translationX: -stack.bounds.midX + 20, y: -stack.bounds.midY - 35)
            .scaledBy(x: 0.12, y: 0.12)
        stack.alpha = 0
        UIView.animate(springDuration: 0.32, bounce: 0.06) {
            self.stack.transform = .identity
            self.stack.alpha = 1
        }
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
    private let inbox = InboxPosition()
    private weak var receive: ExactElement?
    private weak var typing: ExactElement?
    private weak var panel: ConversationActions?

    private func updateKeyboard(_ editor: ExactElement) {
        guard let field = editor.textView else { return }
        if let height = Double(editor.data[.panelHeight] ?? ""), height > 0 {
            guard field.isFirstResponder, field.inputView == nil, let receive, let typing else { return }
            let actions = ConversationActions(height: height, receiveAction: receive, typingAction: typing)
            panel = actions
            field.inputView = actions
        } else if field.inputView is ConversationActions {
            field.inputView = nil
        } else {
            return
        }
        if field.isFirstResponder { field.reloadInputViews() }
    }

    override func element(_ element: ExactElement) {
        if element.hatch == .receiveMessage { receive = element }
        if element.hatch == .typingIndicator {
            typing = element
            panel?.updateTyping(element.data[.actionTitle])
        }
        if element.hatch == .composerEditor {
            // Let Exact finish applying the whole edit before UIKit resizes the keyboard
            DispatchQueue.main.async { [weak self, weak element] in
                if let element, element.isLive { self?.updateKeyboard(element) }
            }
        }
        if element.hatch == .inboxList { inbox.list = element.scrollView }
        guard element.hatch == .novaSheet, let view = element.view else { return }
        if let placement = view.subviews.compactMap({ $0 as? SheetPlacement }).first {
            placement.overConversation = element.data[.overConversation] == "true"
            placement.place()
        } else {
            let placement = SheetPlacement()
            placement.isUserInteractionEnabled = false
            placement.overConversation = element.data[.overConversation] == "true"
            view.addSubview(placement)
        }
    }

    override func elementEnded(_ element: ExactElement) {
        if element.hatch == .composerEditor, let field = element.textView, field.inputView is ConversationActions {
            field.inputView = nil
        }
        if element.hatch == .inboxList, inbox.list === element.scrollView { inbox.list = nil }
        if element.hatch == .novaSheet {
            element.view?.subviews.compactMap { $0 as? SheetPlacement }.first?.removeFromSuperview()
        }
    }
    #endif
}

let exactModule: ExactModule.Type = ChatModule.self
