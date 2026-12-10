import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/sdk/soduwork_brand.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/compact_filter_tabs.dart';
import 'package:soduwork_mobile/ui/conversation_drawer.dart';
import 'package:soduwork_mobile/ui/mobile_catalog_toolbar.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';
import 'package:soduwork_mobile/ui/mobile_navigation_art.dart';
import 'package:soduwork_mobile/ui/mobile_surface_palette.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

const _hostBrand = SoduWorkBrandTheme(primary: Color(0xff9260b4));

Widget _host({
  required MobileDisplayPreferences? preferences,
  required Brightness brightness,
  required Widget child,
}) {
  Widget app() => MaterialApp(
    theme: SoduWorkTheme.light(
      preferences?.apply(_hostBrand, brightness) ??
          _hostBrand.copyWith(brightness: brightness),
    ),
    home: Scaffold(body: child),
  );
  return preferences == null
      ? app()
      : MobileDisplayScope(
          preferences: preferences,
          child: AnimatedBuilder(
            animation: preferences,
            builder: (_, _) => app(),
          ),
        );
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  for (final accent in <String?>[null, 'neutral', 'blue', 'green', 'brand']) {
    for (final brightness in Brightness.values) {
      testWidgets('tabs and creation colors preserve $accent in $brightness', (
        tester,
      ) async {
        final preferences = accent == null
            ? null
            : (MobileDisplayPreferences(persist: false)..accent = accent);
        if (preferences != null) addTearDown(preferences.dispose);
        final controller = TextEditingController(text: 'Unchanged search');
        addTearDown(controller.dispose);
        await tester.pumpWidget(
          _host(
            preferences: preferences,
            brightness: brightness,
            child: Column(
              children: [
                CompactFilterTabs<String>(
                  options: const [('all', 'All'), ('mine', 'Mine')],
                  selected: 'all',
                  onSelected: (_) {},
                ),
                MobileCatalogToolbar(
                  search: TextField(controller: controller),
                  createLabel: 'Create',
                  onCreate: null,
                ),
              ],
            ),
          ),
        );
        final context = tester.element(find.byType(MobileCatalogToolbar));
        final palette = MobileSurfacePalette.of(context);
        final theme = context.soduWorkTheme;
        final colors = Theme.of(context).colorScheme;
        expect(palette.enabled, accent == 'neutral');
        final chip = tester.widget<ChoiceChip>(
          find.widgetWithText(ChoiceChip, 'All'),
        );
        expect(
          chip.color!.resolve({WidgetState.selected}),
          accent == 'neutral' ? palette.quietSurface : colors.primaryContainer,
        );
        expect(
          (chip.label as Text).style!.color,
          accent == 'neutral' ? palette.ink : colors.onPrimaryContainer,
        );
        expect(chip.color!.resolve({}), Colors.transparent);
        final create = tester.widget<IconButton>(
          find.widgetWithIcon(IconButton, CupertinoIcons.plus),
        );
        expect(
          create.style!.backgroundColor!.resolve({}),
          accent == 'neutral' ? palette.quietSurface : theme.primary,
        );
        expect(
          create.style!.foregroundColor!.resolve({}),
          accent == 'neutral'
              ? palette.quiet
              : SoduWorkTheme.readableOn(theme.primary),
        );
        expect(create.onPressed, isNull);
        expect(tester.getSize(find.byTooltip('Create')), const Size(44, 44));
        expect(controller.text, 'Unchanged search');
        expect(tester.takeException(), isNull);
      });
    }
  }

  testWidgets(
    'palette and filter updates keep the original search editor focus and content',
    (tester) async {
      final preferences = MobileDisplayPreferences(persist: false);
      final controller = TextEditingController();
      final focus = FocusNode();
      addTearDown(preferences.dispose);
      addTearDown(controller.dispose);
      addTearDown(focus.dispose);
      final search = TextField(
        key: const Key('palette-search'),
        controller: controller,
        focusNode: focus,
      );
      var selected = 'all';
      var creates = 0;
      var enabled = true;
      late StateSetter update;
      await tester.pumpWidget(
        _host(
          preferences: preferences,
          brightness: Brightness.light,
          child: StatefulBuilder(
            builder: (context, setState) {
              update = setState;
              return Column(
                children: [
                  CompactFilterTabs<String>(
                    options: const [('all', 'All'), ('mine', 'Mine')],
                    selected: selected,
                    onSelected: (value) => setState(() => selected = value),
                  ),
                  MobileCatalogToolbar(
                    search: search,
                    createLabel: 'Create',
                    onCreate: enabled ? () => creates++ : null,
                  ),
                ],
              );
            },
          ),
        ),
      );
      final field = find.byKey(const Key('palette-search'));
      await tester.enterText(field, 'Keep this exact draft');
      focus.requestFocus();
      await tester.pump();
      final editor = tester.state<EditableTextState>(find.byType(EditableText));
      tester
          .widget<ChoiceChip>(find.widgetWithText(ChoiceChip, 'Mine'))
          .onSelected!(true);
      await tester.pump();
      expect(selected, 'mine');
      for (final accent in ['blue', 'green', 'brand', 'neutral']) {
        await preferences.update(accent: accent);
        await tester.pump();
        expect(identical(tester.widget<TextField>(field), search), isTrue);
        expect(
          identical(
            tester.state<EditableTextState>(find.byType(EditableText)),
            editor,
          ),
          isTrue,
        );
        expect(focus.hasFocus, isTrue);
        expect(controller.text, 'Keep this exact draft');
      }
      tester
          .widget<IconButton>(
            find.widgetWithIcon(IconButton, CupertinoIcons.plus),
          )
          .onPressed!();
      expect(creates, 1);
      update(() => enabled = false);
      await tester.pump();
      expect(
        tester
            .widget<IconButton>(
              find.widgetWithIcon(IconButton, CupertinoIcons.plus),
            )
            .onPressed,
        isNull,
      );
      expect(identical(tester.widget<TextField>(field), search), isTrue);
      expect(focus.hasFocus, isTrue);
      expect(controller.text, 'Keep this exact draft');
      expect(tester.takeException(), isNull);
    },
  );

  for (final accent in <String?>[null, 'neutral', 'blue', 'green', 'brand']) {
    testWidgets(
      'drawer surface colors retain navigation and $accent fallback',
      (tester) async {
        final preferences = accent == null
            ? null
            : (MobileDisplayPreferences(persist: false)..accent = accent);
        if (preferences != null) addTearDown(preferences.dispose);
        final state = MobileState();
        final client = MockClient(
          (request) async =>
              throw StateError('Unexpected HTTP: ${request.url}'),
        );
        state.api = SoduWorkApi(
          store: DeviceStore(),
          endpoint: const EndpointSettings(
            environment: SoduWorkEnvironment.development,
            baseUrl: 'https://palette-fixture.test',
          ),
          client: client,
        );
        state.endpoint = state.api.endpoint;
        addTearDown(state.dispose);
        addTearDown(client.close);
        var destination = -1, creates = 0;
        await tester.pumpWidget(
          _host(
            preferences: preferences,
            brightness: Brightness.light,
            child: ConversationDrawer(
              state: state,
              preview: true,
              dark: false,
              onNew: () => creates++,
              onTheme: () {},
              onDestination: (value) => destination = value,
              onEntry: (_) {},
              onResource: (_) {},
            ),
          ),
        );
        await tester.pumpAndSettle();
        final context = tester.element(find.byType(ConversationDrawer));
        final theme = context.soduWorkTheme;
        final palette = MobileSurfacePalette.of(context);
        expect(
          tester.widget<Drawer>(find.byType(Drawer)).backgroundColor,
          theme.surface,
        );
        final homeInk = find
            .ancestor(of: find.text('主页'), matching: find.byType(InkWell))
            .first;
        final homeMaterial = tester.widget<Material>(
          find.ancestor(of: homeInk, matching: find.byType(Material)).first,
        );
        final homeArt = tester.widget<MobileNavigationArt>(
          find.descendant(
            of: homeInk,
            matching: find.byType(MobileNavigationArt),
          ),
        );
        expect(homeArt.name, 'home');
        expect(homeArt.selected, isTrue);
        expect(homeMaterial.color, theme.primarySoft);
        expect(
          (homeMaterial.shape! as RoundedRectangleBorder).side,
          BorderSide.none,
        );
        final inactiveArt = tester.widget<MobileNavigationArt>(
          find.byWidgetPredicate(
            (w) => w is MobileNavigationArt && w.name == 'library',
          ),
        );
        expect(inactiveArt.selected, isFalse);
        expect(tester.widget<InkWell>(homeInk).enableFeedback, isTrue);
        expect(tester.widget<InkWell>(homeInk).onTap, isNotNull);
        for (final label in ['新对话', '搜索会话']) {
          final action = tester.widget<IconButton>(find.byWidgetPredicate(
            (widget) => widget is IconButton && widget.tooltip == label,
          ));
          expect(action.style!.foregroundColor!.resolve({}), palette.enabled ? palette.ink : theme.ink);
          expect(action.style!.backgroundColor!.resolve({}), Colors.transparent);
          expect(tester.getSize(find.byTooltip(label)), const Size.square(44));
        }
        await tester.tap(find.text('主页'));
        expect(destination, 0);
        await tester.tap(find.byTooltip('新对话'));
        expect(creates, 1);
        await tester.tap(find.text('更多'));
        await tester.pumpAndSettle();
        final quietIcon = tester.widget<Icon>(
          find.byIcon(CupertinoIcons.slider_horizontal_3),
        );
        expect(quietIcon.color, theme.inkSecondary);
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox.shrink());
      },
    );
  }
}
