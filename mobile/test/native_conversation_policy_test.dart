import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/native_conversation_policy.dart';

void main() {
  test('Android and iOS use the packaged conversation by default', () {
    const overrideProvided = bool.hasEnvironment(
      'SODUWORK_SHARED_CONVERSATION',
    );
    const override = bool.fromEnvironment('SODUWORK_SHARED_CONVERSATION');
    for (final host in ['android', 'ios', 'windows', 'linux', 'macos']) {
      expect(
        usePackagedConversation(host),
        overrideProvided ? override : ['android', 'ios'].contains(host),
        reason: host,
      );
    }
  });

  test('native bridge pins the packaged main document on iOS and Android', () {
    const android =
        'file:///android_asset/flutter_assets/assets/shared-conversation/native-index.html';
    const ios =
        'file:///private/app/Frameworks/App.framework/flutter_assets/assets/shared-conversation/native-index.html';
    for (final url in [android, ios]) {
      expect(isPackagedConversation(url), isTrue);
      expect(isPackagedConversation(url, pinnedUrl: url), isTrue);
      for (final other in [
        '$url?redirect=x',
        '$url#x',
        url.replaceFirst('file:', 'https:'),
        url.replaceFirst('file:///', 'file://evil/'),
        url.replaceFirst('native-index', 'index'),
        'data:text/html,anything',
        'about:blank',
        'https://hub.test',
      ]) {
        expect(
          isPackagedConversation(other, pinnedUrl: url),
          isFalse,
          reason: other,
        );
      }
    }
    expect(isPackagedConversation(ios, pinnedUrl: android), isFalse);
  });
}
