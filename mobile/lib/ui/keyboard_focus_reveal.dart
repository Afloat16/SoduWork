import 'package:flutter/material.dart';

/// Keeps a form's focused field visible when a mobile keyboard resizes late.
/// Only focus/metric changes reveal the field; manual scrolling stays free.
class KeyboardFocusReveal extends StatefulWidget {
  const KeyboardFocusReveal({super.key, required this.child});
  final Widget child;

  @override
  State<KeyboardFocusReveal> createState() => _KeyboardFocusRevealState();
}

class _KeyboardFocusRevealState extends State<KeyboardFocusReveal>
    with WidgetsBindingObserver {
  final _scope = FocusNode(canRequestFocus: false);
  bool _queued = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    FocusManager.instance.addListener(_reveal);
  }

  @override
  void didChangeMetrics() => _reveal();

  void _reveal() {
    if (_queued || !_scope.hasFocus) return;
    _queued = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _queued = false;
      if (!mounted || !_scope.hasFocus) return;
      final target = FocusManager.instance.primaryFocus?.context;
      if (target == null || !target.mounted) return;
      // Use the newly laid-out scroll viewport, not the pre-keyboard bounds.
      // No scroll animation competes with the keyboard's own transition.
      Scrollable.ensureVisible(target, alignment: .5);
    });
    WidgetsBinding.instance.ensureVisualUpdate();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    FocusManager.instance.removeListener(_reveal);
    _scope.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) =>
      Focus(focusNode: _scope, child: widget.child);
}
