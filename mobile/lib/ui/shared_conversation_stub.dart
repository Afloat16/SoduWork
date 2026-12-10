import 'package:flutter/widgets.dart';
import 'mobile_display_preferences.dart';

const sharedConversationAvailable = false;

class SharedConversationView extends StatelessWidget {
  final Future<Object?> Function(String, Map<String, dynamic>) onRequest;
  final Stream<void>? refreshEvents;
  final bool dark;
  final bool showBrandMark;
  final String accent;
  final String locale;
  const SharedConversationView({
    super.key,
    required this.onRequest,
    this.refreshEvents,
    this.dark = false,
    this.showBrandMark = true,
    this.accent = MobileDisplayPreferences.defaultAccent,
    this.locale = 'zh-CN',
  });

  @override
  Widget build(BuildContext context) => const SizedBox.shrink();
}
