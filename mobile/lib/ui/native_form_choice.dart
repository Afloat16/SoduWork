import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../core/platform_label.dart';
import 'mobile_display_preferences.dart';

const _channel = MethodChannel('com.soduwork.mobile/form_choice');

/// A handled null means the user dismissed the picker. An unavailable host
/// lets the field open its Flutter menu instead.
Future<({bool handled, int? index})> tryNativeFormChoice(
  BuildContext context, {
  required Rect? anchor,
  required String title,
  required List<String> labels,
  required List<bool> enabled,
  required int selectedIndex,
}) async {
  if (!hasMobilePlatformHost || labels.isEmpty || labels.length != enabled.length) {
    return (handled: false, index: null);
  }
  final overlay = Overlay.maybeOf(context)?.context.findRenderObject();
  final origin = overlay is RenderBox && overlay.attached
      ? overlay.localToGlobal(Offset.zero)
      : Offset.zero;
  final frame = anchor?.shift(origin);
  final colors = Theme.of(context).colorScheme;
  return requestNativeFormChoice({
    'title': title,
    'cancel': mobileText(context, '取消'),
    'labels': labels,
    'enabled': enabled,
    'selected': selectedIndex,
    'dark': colors.brightness == Brightness.dark,
    'accent': colors.primary.toARGB32(),
    if (frame != null) 'anchor': [frame.left, frame.top, frame.width, frame.height],
  });
}

@visibleForTesting
Future<({bool handled, int? index})> requestNativeFormChoice(
  Map<String, Object> args,
) async {
  final enabled = args['enabled']! as List<bool>;
  try {
    final index = await _channel.invokeMethod<int>('choose', args);
    final allowed = index != null && index >= 0 && index < enabled.length && enabled[index];
    return (handled: true, index: allowed ? index : null);
  } on MissingPluginException {
    return (handled: false, index: null);
  } on PlatformException catch (e) {
    if (e.code == 'unavailable') return (handled: false, index: null);
    rethrow;
  }
}
