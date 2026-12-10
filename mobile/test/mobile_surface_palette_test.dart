import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/sdk/soduwork_brand.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';
import 'package:soduwork_mobile/ui/mobile_surface_palette.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

double _contrast(Color foreground, Color background) {
  final a = foreground.computeLuminance();
  final b = background.computeLuminance();
  return ((a > b ? a : b) + .05) / ((a < b ? a : b) + .05);
}

void main() {
  for (final brightness in Brightness.values) {
    testWidgets(
      'surface palette preserves every input dependency in ${brightness.name}',
      (tester) async {
        final preferences = MobileDisplayPreferences(persist: false)
          ..accent = 'neutral';
        addTearDown(preferences.dispose);
        final brand = preferences.apply(const SoduWorkBrandTheme(), brightness);
        final before = SoduWorkTheme.light(brand);
        final after = withMobileSurfacePalette(before, neutral: true);

        expect(after.colorScheme, before.colorScheme);
        expect(after.inputDecorationTheme, before.inputDecorationTheme);
        expect(after.textTheme, before.textTheme);
        expect(after.primaryTextTheme, before.primaryTextTheme);
        expect(after.textSelectionTheme, before.textSelectionTheme);
        expect(after.extension<SoduWorkBrandTheme>(), same(brand));
        expect(after.checkboxTheme, before.checkboxTheme);
        expect(after.switchTheme, before.switchTheme);
        expect(after.iconTheme, before.iconTheme);
        expect(after.iconButtonTheme, before.iconButtonTheme);
        expect(after.scaffoldBackgroundColor, before.scaffoldBackgroundColor);
        expect(after.cardTheme, before.cardTheme);
        expect(after.dialogTheme, before.dialogTheme);
        expect(after.bottomSheetTheme, before.bottomSheetTheme);

        final oldButton = before.filledButtonTheme.style!;
        final newButton = after.filledButtonTheme.style!;
        for (final states in <Set<WidgetState>>[
          {WidgetState.disabled},
          {WidgetState.disabled, WidgetState.hovered},
          {WidgetState.disabled, WidgetState.focused},
        ]) {
          expect(
            newButton.backgroundColor?.resolve(states),
            oldButton.backgroundColor?.resolve(states),
          );
          expect(
            newButton.foregroundColor?.resolve(states),
            oldButton.foregroundColor?.resolve(states),
          );
        }
        expect(newButton.minimumSize, oldButton.minimumSize);
        expect(newButton.padding, oldButton.padding);
        expect(newButton.shape, oldButton.shape);
        expect(newButton.textStyle, oldButton.textStyle);

        late MobileSurfacePalette palette;
        await tester.pumpWidget(
          MobileDisplayScope(
            preferences: preferences,
            child: MaterialApp(
              theme: after,
              home: Builder(
                builder: (context) {
                  palette = MobileSurfacePalette.of(context);
                  return const SizedBox.shrink();
                },
              ),
            ),
          ),
        );
        expect(palette.enabled, isTrue);
        // Navigation selections must share the library's neutral gray surface,
        // not introduce a second, tinted palette in black-and-white mode.
        expect(palette.quietSurface, brand.surfaceMuted);
        for (final color in [
          palette.canvas,
          palette.ink,
          palette.muted,
          palette.line,
          palette.action,
          palette.onAction,
          palette.quiet,
          palette.quietSurface,
        ]) {
          expect(
            color.r,
            color.g,
            reason: 'Neutral surfaces must be achromatic',
          );
          expect(
            color.g,
            color.b,
            reason: 'Neutral surfaces must be achromatic',
          );
        }
        // The v15 surface contract uses the existing white/dark surface,
        // without replacing the brand or the inherited input theme.
        expect(palette.canvas, brand.surface);
        expect(
          palette.canvas,
          brightness == Brightness.dark
              ? const Color(0xff202020)
              : Colors.white,
        );
        expect(
          _contrast(palette.ink, palette.canvas),
          greaterThanOrEqualTo(4.5),
        );
        expect(
          _contrast(palette.muted, palette.canvas),
          greaterThanOrEqualTo(4.5),
        );
        expect(
          _contrast(palette.onAction, palette.action),
          greaterThanOrEqualTo(4.5),
        );
        expect(
          _contrast(palette.quiet, palette.quietSurface),
          greaterThanOrEqualTo(3),
        );
        expect(newButton.backgroundColor?.resolve({}), palette.action);
        expect(newButton.foregroundColor?.resolve({}), palette.onAction);
        expect(tester.takeException(), isNull);
      },
    );
  }

  test(
    'selection colors stay readable for all display accents and host colors',
    () {
      for (final accent in ['blue', 'green', 'neutral', 'brand']) {
        final prefs = MobileDisplayPreferences(persist: false)..accent = accent;
        addTearDown(prefs.dispose);
        for (final hostColor in [
          const Color(0xff775299),
          const Color(0xffffee77),
        ]) {
          for (final brightness in Brightness.values) {
            final brand = prefs.apply(
              SoduWorkBrandTheme(primary: hostColor),
              brightness,
            );
            final colors = SoduWorkTheme.light(brand).colorScheme;
            expect(colors.primary, brand.primary);
            expect(colors.primaryContainer, brand.primarySoft);
            expect(
              _contrast(colors.onPrimaryContainer, colors.primaryContainer),
              greaterThanOrEqualTo(4.5),
            );
            if (accent == 'blue' || accent == 'green') {
              expect(colors.onPrimaryContainer, colors.primary);
            }
          }
        }
      }
    },
  );

  test(
    'brand, blue and green accents retain their complete original themes',
    () {
      final preferences = MobileDisplayPreferences(persist: false);
      addTearDown(preferences.dispose);
      for (final accent in ['brand', 'blue', 'green']) {
        preferences.accent = accent;
        for (final brightness in Brightness.values) {
          final before = SoduWorkTheme.light(
            preferences.apply(const SoduWorkBrandTheme(), brightness),
          );
          expect(withMobileSurfacePalette(before, neutral: false), before);
        }
      }
    },
  );
}
