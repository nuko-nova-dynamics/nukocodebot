import Intents
import UIKit
import UserNotifications

/// Shows a Bot's alert as a message from that Bot, with its avatar as the large image and the app
/// icon as the badge. Any alert it cannot read, draw or donate is shown as it arrived.
final class NotificationService: UNNotificationServiceExtension {
  private let lock = NSLock()
  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var original: UNNotificationContent?

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    lock.withLock {
      self.contentHandler = contentHandler
      original = request.content
    }
    guard let sender = BotSender(userInfo: request.content.userInfo),
      let avatar = BotAvatarImage.draw(shape: sender.shape, color: sender.color)
    else {
      deliver(request.content)
      return
    }
    let person = INPerson(
      personHandle: INPersonHandle(value: sender.threadId, type: .unknown),
      nameComponents: nil,
      displayName: sender.name,
      image: avatar,
      contactIdentifier: nil,
      customIdentifier: sender.threadId
    )
    let intent = INSendMessageIntent(
      recipients: nil,
      outgoingMessageType: .outgoingMessageText,
      content: request.content.body,
      speakableGroupName: nil,
      conversationIdentifier: sender.threadId,
      serviceName: nil,
      sender: person,
      attachments: nil
    )
    let interaction = INInteraction(intent: intent, response: nil)
    interaction.direction = .incoming
    interaction.donate { [weak self] error in
      guard let self else { return }
      guard error == nil, let updated = try? request.content.updating(from: intent) else {
        self.deliver(request.content)
        return
      }
      self.deliver(updated)
    }
  }

  override func serviceExtensionTimeWillExpire() {
    if let content = lock.withLock({ original }) { deliver(content) }
  }

  private func deliver(_ content: UNNotificationContent) {
    let handler = lock.withLock { () -> ((UNNotificationContent) -> Void)? in
      defer { contentHandler = nil }
      return contentHandler
    }
    handler?(content)
  }
}

/// The `sender` the Nuko server puts in an alert's `body`.
private struct BotSender {
  let threadId: String
  let name: String
  let shape: String
  let color: UIColor

  init?(userInfo: [AnyHashable: Any]) {
    guard let body = userInfo["body"] as? [String: Any],
      let sender = body["sender"] as? [String: Any],
      let threadId = sender["threadId"] as? String, !threadId.isEmpty,
      let name = sender["name"] as? String, !name.isEmpty,
      let avatar = sender["avatar"] as? [String: Any],
      let shape = avatar["shape"] as? String,
      let hex = avatar["color"] as? String,
      let color = UIColor(nukoHex: hex)
    else { return nil }
    self.threadId = threadId
    self.name = name
    self.shape = shape
    self.color = color
  }
}

/// Draws a Bot's avatar from the shape layers bundled with this extension: the white body tinted
/// with the Bot's color, then its eyes, on a circle light enough or dark enough to show it.
private enum BotAvatarImage {
  static let size = CGSize(width: 192, height: 192)

  static func draw(shape: String, color: UIColor) -> INImage? {
    guard shape.range(of: "^[a-z]+(-[a-z]+)*$", options: .regularExpression) != nil else {
      return nil
    }
    let bundle = Bundle(for: NotificationService.self)
    guard let body = UIImage(named: "\(shape)-body", in: bundle, with: nil),
      let eyes = UIImage(named: "\(shape)-eyes", in: bundle, with: nil)
    else { return nil }
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let image = UIGraphicsImageRenderer(size: size, format: format).image { _ in
      let bounds = CGRect(origin: .zero, size: size)
      background(for: color).setFill()
      UIBezierPath(ovalIn: bounds).fill()
      let inset = bounds.insetBy(dx: size.width * 0.15, dy: size.height * 0.15)
      body.withTintColor(color, renderingMode: .alwaysOriginal).draw(in: inset)
      eyes.draw(in: inset)
    }
    return image.pngData().map { INImage(imageData: $0) }
  }

  private static func background(for color: UIColor) -> UIColor {
    var red: CGFloat = 0
    var green: CGFloat = 0
    var blue: CGFloat = 0
    color.getRed(&red, green: &green, blue: &blue, alpha: nil)
    let luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue
    return luminance > 0.75
      ? UIColor(red: 0.17, green: 0.17, blue: 0.18, alpha: 1)
      : UIColor(red: 0.95, green: 0.95, blue: 0.97, alpha: 1)
  }
}

extension UIColor {
  fileprivate convenience init?(nukoHex hex: String) {
    guard hex.range(of: "^#[0-9a-fA-F]{6}$", options: .regularExpression) != nil,
      let value = UInt32(hex.dropFirst(), radix: 16)
    else { return nil }
    self.init(
      red: CGFloat((value >> 16) & 0xff) / 255,
      green: CGFloat((value >> 8) & 0xff) / 255,
      blue: CGFloat(value & 0xff) / 255,
      alpha: 1
    )
  }
}
