import 'dart:js_interop';
import 'package:flutter/widgets.dart';
import 'package:web/web.dart' as web;

/// Opens the browser's own select on the original tap. A browser that blocks
/// showPicker falls through to the Flutter picker without consuming a choice.
class BrowserFormChoice {
  VoidCallback? _remove;

  bool open({
    required Rect anchor,
    required String title,
    required List<String> labels,
    required List<bool> enabled,
    required int selectedIndex,
    required Brightness brightness,
    required ValueChanged<int> onSelected,
  }) {
    dispose();
    final body = web.document.body;
    if (body == null || anchor.isEmpty) return false;
    final picker = web.HTMLSelectElement()
      ..tabIndex = -1
      ..setAttribute('aria-label', title);
    picker.style
      ..position = 'fixed'
      ..left = '${anchor.left}px'
      ..top = '${anchor.top}px'
      ..width = '${anchor.width}px'
      ..height = '${anchor.height}px'
      ..opacity = '0'
      ..pointerEvents = 'none'
      ..setProperty(
        'color-scheme',
        brightness == Brightness.dark ? 'dark' : 'light',
      );
    for (var i = 0; i < labels.length; i++) {
      picker.add(
        web.HTMLOptionElement()
          ..text = labels[i]
          ..disabled = !enabled[i],
      );
    }
    picker.selectedIndex = selectedIndex;
    final change = ((web.Event _) {
      final index = picker.selectedIndex;
      dispose();
      if (index >= 0 && index < enabled.length && enabled[index]) {
        onSelected(index);
      }
    }).toJS;
    // A cancelled select need not emit change, or even blur on mobile. Remove
    // the noninteractive anchor on the user's next interaction or route exit.
    final nextPointer = ((web.Event event) {
      if (!picker.contains(event.target as web.Node?)) dispose();
    }).toJS;
    final keyDown = ((web.KeyboardEvent event) {
      if (event.key == 'Escape' || event.key == 'Tab') dispose();
    }).toJS;
    body.append(picker);
    picker.addEventListener('change', change);
    web.document.addEventListener('pointerdown', nextPointer, true.toJS);
    web.document.addEventListener('keydown', keyDown, true.toJS);
    _remove = () {
      picker.removeEventListener('change', change);
      web.document.removeEventListener('pointerdown', nextPointer, true.toJS);
      web.document.removeEventListener('keydown', keyDown, true.toJS);
      picker.remove();
    };
    try {
      picker.showPicker();
      return true;
    } catch (_) {
      dispose();
      return false;
    }
  }

  void dispose() {
    _remove?.call();
    _remove = null;
  }
}
