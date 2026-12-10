import 'package:flutter/material.dart';

/// Shared outer treatment for moving pages and modal surfaces. Content and
/// input themes remain owned by each page.
abstract final class MobileSurfaceGeometry {
  static const overlayRadius = 28.0;

  static BoxShadow shadow(
    Brightness brightness, {
    Offset offset = const Offset(0, -4),
  }) => BoxShadow(
    color: Colors.black.withValues(
      alpha: brightness == Brightness.dark ? .28 : .10,
    ),
    blurRadius: 28,
    spreadRadius: -2,
    offset: offset,
  );
}
