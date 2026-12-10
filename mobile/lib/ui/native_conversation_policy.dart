bool usePackagedConversation(String hostOS) =>
    const bool.hasEnvironment('SODUWORK_SHARED_CONVERSATION')
    ? const bool.fromEnvironment('SODUWORK_SHARED_CONVERSATION')
    : hostOS == 'android' || hostOS == 'ios';

/// Only the app's packaged main document can own the privileged bridge.
/// Android and WKWebView have different sandbox prefixes; after first load the
/// complete URL is pinned, including the app's sandbox directory on iOS.
bool isPackagedConversation(String value, {String? pinnedUrl}) {
  final uri = Uri.tryParse(value);
  return uri != null &&
      uri.scheme == 'file' &&
      uri.host.isEmpty &&
      !uri.hasQuery &&
      !uri.hasFragment &&
      !uri.pathSegments.any((part) => part == '..' || part == '.') &&
      uri.path.endsWith(
        '/flutter_assets/assets/shared-conversation/native-index.html',
      ) &&
      (pinnedUrl == null || value == pinnedUrl);
}
