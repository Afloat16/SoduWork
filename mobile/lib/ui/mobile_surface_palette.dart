import 'package:flutter/material.dart';

import '../sdk/soduwork_brand.dart';
import 'mobile_display_preferences.dart';
import 'mobile_theme.dart';

/// Presentation colors for non-input surfaces. The original brand and input
/// theme remain unchanged, including translucent controls and selection colors.
class MobileSurfacePalette {
  final bool enabled;
  final Color canvas;
  final Color ink;
  final Color muted;
  final Color line;
  final Color action;
  final Color onAction;
  final Color quiet;
  final Color quietSurface;

  const MobileSurfacePalette._({
    required this.enabled,
    required this.canvas,
    required this.ink,
    required this.muted,
    required this.line,
    required this.action,
    required this.onAction,
    required this.quiet,
    required this.quietSurface,
  });

  factory MobileSurfacePalette.fromBrand(
    SoduWorkBrandTheme brand, {
    required bool neutral,
  }) {
    if (!neutral) {
      return MobileSurfacePalette._(
        enabled: false,
        canvas: brand.canvas,
        ink: brand.ink,
        muted: brand.inkMuted,
        line: brand.line,
        action: brand.primary,
        onAction: SoduWorkTheme.readableOn(brand.primary),
        quiet: brand.inkSecondary,
        quietSurface: brand.surfaceMuted,
      );
    }
    final action = brand.ink;
    return MobileSurfacePalette._(
      enabled: true,
      canvas: brand.surface,
      ink: brand.ink,
      muted: brand.inkMuted,
      line: brand.line,
      action: action,
      onAction: brand.surface,
      quiet: brand.inkSecondary,
      quietSurface: brand.surfaceMuted,
    );
  }

  static MobileSurfacePalette of(BuildContext context) =>
      MobileSurfacePalette.fromBrand(
        context.soduWorkTheme,
        neutral: MobileDisplayScope.maybeOf(context)?.accent == 'neutral',
      );
}

/// Preserve every inherited input color and host-brand contract. Only enabled
/// primary actions get the softer graphite tone; disabled states stay native.
ThemeData withMobileSurfacePalette(ThemeData base, {required bool neutral}) {
  if (!neutral) return base;
  final brand =
      base.extension<SoduWorkBrandTheme>() ?? const SoduWorkBrandTheme();
  final palette = MobileSurfacePalette.fromBrand(brand, neutral: true);
  final original = base.filledButtonTheme.style;
  return base.copyWith(
    filledButtonTheme: FilledButtonThemeData(
      style: (original ?? const ButtonStyle()).copyWith(
        backgroundColor: WidgetStateProperty.resolveWith<Color?>(
          (states) => states.contains(WidgetState.disabled)
              ? original?.backgroundColor?.resolve(states)
              : palette.action,
        ),
        foregroundColor: WidgetStateProperty.resolveWith<Color?>(
          (states) => states.contains(WidgetState.disabled)
              ? original?.foregroundColor?.resolve(states)
              : palette.onAction,
        ),
      ),
    ),
  );
}
