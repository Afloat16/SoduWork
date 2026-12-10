import Flutter
import UIKit
import Photos
import UniformTypeIdentifiers

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "SoduWorkRecentPhotos") {
      RecentPhotos.register(with: registrar)
    }
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "SoduWorkFormChoice") {
      NativeFormChoice.register(with: registrar)
    }
  }
}

private final class NativeFormChoice: NSObject, UIPopoverPresentationControllerDelegate {
  private weak var registrar: FlutterPluginRegistrar?
  private var pending: FlutterResult?

  static func register(with registrar: FlutterPluginRegistrar) {
    let choices = NativeFormChoice()
    choices.registrar = registrar
    let channel = FlutterMethodChannel(
      name: "com.soduwork.mobile/form_choice", binaryMessenger: registrar.messenger())
    channel.setMethodCallHandler { call, result in
      guard call.method == "choose" else {
        result(FlutterMethodNotImplemented)
        return
      }
      choices.present(call.arguments, result: result)
    }
  }

  private func finish(_ selection: Int?) {
    let result = pending
    pending = nil
    result?(selection)
  }

  private func present(_ args: Any?, result: @escaping FlutterResult) {
    guard pending == nil else { result(nil); return }
    guard let data = args as? [String: Any], let labels = data["labels"] as? [String],
          let enabled = data["enabled"] as? [Bool], !labels.isEmpty, labels.count == enabled.count,
          let host = registrar?.viewController, let view = host.viewIfLoaded, view.window != nil else {
      result(FlutterError(code: "unavailable", message: nil, details: nil))
      return
    }
    guard host.presentedViewController == nil else { result(nil); return }
    let title = data["title"] as? String
    let sheet = UIAlertController(title: title?.isEmpty == false ? title : nil, message: nil, preferredStyle: .actionSheet)
    sheet.overrideUserInterfaceStyle = (data["dark"] as? Bool == true) ? .dark : .light
    if let accent = data["accent"] as? NSNumber {
      let rgb = accent.uint32Value
      sheet.view.tintColor = UIColor(
        red: CGFloat((rgb >> 16) & 255) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
        blue: CGFloat(rgb & 255) / 255, alpha: 1)
    }
    let selected = data["selected"] as? Int
    for (index, label) in labels.enumerated() {
      let action = UIAlertAction(title: selected == index ? "✓  " + label : label, style: .default) { [weak self] _ in
        self?.finish(index)
      }
      action.isEnabled = enabled[index]
      sheet.addAction(action)
    }
    sheet.addAction(UIAlertAction(title: data["cancel"] as? String, style: .cancel) { [weak self] _ in
      self?.finish(nil)
    })
    if let popover = sheet.popoverPresentationController {
      popover.sourceView = view
      var target = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
      if let coords = data["anchor"] as? [NSNumber], coords.count == 4 {
        let frame = CGRect(x: CGFloat(coords[0].doubleValue), y: CGFloat(coords[1].doubleValue),
                           width: CGFloat(coords[2].doubleValue), height: CGFloat(coords[3].doubleValue))
        let visible = frame.intersection(view.bounds)
        if !visible.isEmpty { target = visible }
      }
      popover.sourceRect = target
      popover.delegate = self
    }
    pending = result
    sheet.presentationController?.delegate = self
    host.present(sheet, animated: true)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish(nil)
  }
}

private final class RecentPhotos {
  static func register(with registrar: FlutterPluginRegistrar) {
    let channel = FlutterMethodChannel(name: "com.soduwork.mobile/recent_photos", binaryMessenger: registrar.messenger())
    channel.setMethodCallHandler { call, result in
      let args = call.arguments as? [String: Any]
      switch call.method {
      case "list":
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        if status == .notDetermined && args?["request"] as? Bool == true {
          PHPhotoLibrary.requestAuthorization(for: .readWrite) { status in list(status, result) }
        } else { list(status, result) }
      case "read":
        guard let id = args?["id"] as? String,
              let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject,
              asset.mediaType == .image else {
          result(FlutterError(code: "unavailable", message: nil, details: nil)); return
        }
        let options = PHImageRequestOptions()
        options.isNetworkAccessAllowed = true
        options.deliveryMode = .highQualityFormat
        PHImageManager.default().requestImageDataAndOrientation(for: asset, options: options) { data, uti, _, _ in
          DispatchQueue.main.async {
            guard let bytes = data, !bytes.isEmpty, bytes.count <= 90 * 1024 * 1024 else {
              result(FlutterError(code: "unavailable", message: nil, details: nil)); return
            }
            let type = uti.flatMap { UTType($0) }
            let original = PHAssetResource.assetResources(for: asset).first?.originalFilename ?? "Photo"
            let base = (original as NSString).deletingPathExtension
            let ext = type?.preferredFilenameExtension
            let name = ext.map { base + "." + $0 } ?? original
            result(["name": name, "type": type?.preferredMIMEType ?? "application/octet-stream", "bytes": FlutterStandardTypedData(bytes: bytes)])
          }
        }
      default: result(FlutterMethodNotImplemented)
      }
    }
  }

  private static func list(_ status: PHAuthorizationStatus, _ result: @escaping FlutterResult) {
    guard status == .limited || status == .authorized else {
      DispatchQueue.main.async { result(["items": [], "canRequest": status == .notDetermined]) }
      return
    }
    DispatchQueue.global(qos: .userInitiated).async {
      let fetch = PHFetchOptions()
      fetch.fetchLimit = 8
      fetch.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
      let assets = PHAsset.fetchAssets(with: .image, options: fetch)
      let options = PHImageRequestOptions()
      options.isSynchronous = true
      options.deliveryMode = .fastFormat
      var rows = [[String: Any]]()
      assets.enumerateObjects { asset, _, _ in
        PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: 144, height: 144), contentMode: .aspectFill, options: options) { image, _ in
          guard let bytes = image?.jpegData(compressionQuality: 0.75) else { return }
          rows.append(["id": asset.localIdentifier, "name": PHAssetResource.assetResources(for: asset).first?.originalFilename ?? "Photo", "thumbnail": FlutterStandardTypedData(bytes: bytes)])
        }
      }
      let items = rows
      DispatchQueue.main.async { result(["items": items, "canRequest": false]) }
    }
  }
}
