import 'package:flutter/widgets.dart';

class BrowserFormChoice {
  bool open({
    required Rect anchor,
    required String title,
    required List<String> labels,
    required List<bool> enabled,
    required int selectedIndex,
    required Brightness brightness,
    required ValueChanged<int> onSelected,
  }) => false;

  void dispose() {}
}
