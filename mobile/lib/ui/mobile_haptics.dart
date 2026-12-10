import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'mobile_display_preferences.dart';

/// Native tactile feedback is optional and never blocks navigation.
class MobileHaptics {
  static bool get supported =>
      !kIsWeb &&
      (defaultTargetPlatform == TargetPlatform.iOS ||
          defaultTargetPlatform == TargetPlatform.android);

  static Future<void> selection(BuildContext context) async {
    if (!supported ||
        !context.mounted ||
        MediaQuery.disableAnimationsOf(context) ||
        WidgetsBinding.instance.lifecycleState != AppLifecycleState.resumed ||
        MobileDisplayScope.maybeOf(context)?.haptics == false) {
      return;
    }
    try {
      await HapticFeedback.selectionClick();
    } on PlatformException {
      // A missing actuator must not interrupt the interaction.
    } on MissingPluginException {
      // Embedded hosts may not provide the platform feedback channel.
    }
  }
}
