import 'package:flutter/material.dart';

import 'mobile_icon_painter.dart';
import 'mobile_icon_symbols.dart';

/// An opt-in outline renderer for non-input UI. Icon identity and geometry stay
/// compatible with Icon; unmapped or specially styled glyphs use Flutter's Icon.
class MobileOutlineIcon extends Icon {
  const MobileOutlineIcon(
    super.icon, {
    super.key,
    super.size,
    super.color,
    super.semanticLabel,
    super.textDirection,
    super.fill,
    super.weight,
    super.grade,
    super.opticalSize,
    super.shadows,
    super.applyTextScaling,
    super.blendMode,
    super.fontWeight,
  });

  @override
  Widget build(BuildContext context) {
    final theme = IconTheme.of(context);
    final symbol = mobileIconSymbol(icon);
    const defaults = IconThemeData.fallback();
    // Preserve fill/weight-driven selection and any explicit special styling.
    if (symbol == null ||
        (fill ?? theme.fill ?? 0) != 0 ||
        weight != null ||
        (theme.weight ?? defaults.weight) != defaults.weight ||
        grade != null ||
        (theme.grade ?? defaults.grade) != defaults.grade ||
        opticalSize != null ||
        (theme.opticalSize ?? defaults.opticalSize) != defaults.opticalSize ||
        (shadows ?? theme.shadows ?? const <Shadow>[]).isNotEmpty ||
        blendMode != null ||
        fontWeight != null) {
      return super.build(context);
    }
    final baseSize = size ?? theme.size ?? 24;
    final extent = (applyTextScaling ?? theme.applyTextScaling ?? false)
        ? MediaQuery.textScalerOf(context).scale(baseSize)
        : baseSize;
    final foreground = color ?? theme.color ?? const Color(0xFF000000);
    final opacity = theme.opacity ?? 1;
    final resolvedColor = opacity == 1
        ? foreground
        : foreground.withAlpha((foreground.a * opacity * 255).round());
    final direction = textDirection ?? Directionality.of(context);
    return Semantics(
      label: semanticLabel,
      child: ExcludeSemantics(
        child: SizedBox.square(
          dimension: extent,
          child: Center(
            child: SizedBox.square(
              dimension: extent,
              child: CustomPaint(
                painter: MobileIconPainter(
                  symbol: symbol,
                  color: resolvedColor,
                  mirror:
                      icon!.matchTextDirection &&
                      direction == TextDirection.rtl,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
