import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:soduwork_mobile/screens/account_welcome.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';
import 'package:soduwork_mobile/ui/mobile_haptics.dart';
import 'package:soduwork_mobile/ui/mobile_sidebar_surface.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final pulses = <MethodCall>[];
  setUp(() {
    pulses.clear();
    TestWidgetsFlutterBinding.ensureInitialized()
        .handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, (call) async {
          if (call.method == 'HapticFeedback.vibrate') pulses.add(call);
          return null;
        });
  });
  tearDown(() {
    debugDefaultTargetPlatformOverride = null;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, null);
  });

  testWidgets('native feedback obeys preferences, motion and platform', (
    tester,
  ) async {
    final prefs = MobileDisplayPreferences(persist: false);
    addTearDown(prefs.dispose);
    Future<void> mount({bool reduced = false}) => tester.pumpWidget(
      MaterialApp(
        home: MobileDisplayScope(
          preferences: prefs,
          child: MediaQuery(
            data: MediaQueryData(disableAnimations: reduced),
            child: Builder(
              builder: (context) => TextButton(
                onPressed: () => MobileHaptics.selection(context),
                child: const Text('feedback'),
              ),
            ),
          ),
        ),
      ),
    );
    await mount();
    await tester.tap(find.text('feedback'));
    expect(pulses.length, 1);
    await prefs.update(haptics: false);
    await tester.pump();
    await tester.tap(find.text('feedback'));
    expect(pulses.length, 1);
    await prefs.update(haptics: true);
    await mount(reduced: true);
    await tester.tap(find.text('feedback'));
    expect(pulses.length, 1);
    debugDefaultTargetPlatformOverride = TargetPlatform.windows;
    await mount();
    await tester.tap(find.text('feedback'));
    expect(pulses.length, 1);
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
  }, variant: TargetPlatformVariant.only(TargetPlatform.iOS));

  test(
    'haptic choice persists without overwriting existing preferences',
    () async {
      SharedPreferences.setMockInitialValues({
        'soduwork_mobile.appearance': 'dark',
        'soduwork_mobile.language': 'english',
        'soduwork_mobile.accent': 'green',
      });
      final prefs = MobileDisplayPreferences();
      final restored = MobileDisplayPreferences();
      addTearDown(prefs.dispose);
      addTearDown(restored.dispose);
      await prefs.restore();
      expect(prefs.haptics, isTrue);
      await prefs.update(haptics: false);
      await restored.restore();
      expect(restored.haptics, isFalse);
      expect(restored.appearance, MobileAppearanceMode.dark);
      expect(restored.language, MobileLanguage.english);
      expect(restored.accent, 'green');
    },
  );

  testWidgets(
    'welcome pulses on revealed characters, not hold or erase, and pauses',
    (tester) async {
      Future<void> mount(bool active) => tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: AccountWelcomeStory(active: active)),
        ),
      );
      await mount(true);
      for (var i = 0; i < 4; i++) {
        await tester.pump(const Duration(milliseconds: 170));
      }
      expect(pulses.length, 4);
      final count = pulses.length;
      await tester.pump(const Duration(milliseconds: 900));
      await tester.pump(const Duration(milliseconds: 900));
      expect(pulses.length, count);
      await mount(false);
      await tester.pump(const Duration(seconds: 4));
      expect(pulses.length, count);
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump(const Duration(seconds: 4));
      expect(pulses.length, count);
    },
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
  );

  testWidgets(
    'edge drag dismisses keyboard; cancellation restores the surface',
    (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final focus = FocusNode();
      final text = TextEditingController(text: 'keep my draft');
      addTearDown(focus.dispose);
      addTearDown(text.dispose);
      final key = GlobalKey<MobileSidebarSurfaceState>();
      await tester.pumpWidget(
        MaterialApp(
          home: MobileSidebarSurface(
            key: key,
            surface: Colors.white,
            sidebar: const Center(child: Text('menu')),
            child: Scaffold(
              body: TextField(focusNode: focus, controller: text),
            ),
          ),
        ),
      );
      await tester.tap(find.byType(TextField));
      await tester.pump();
      expect(focus.hasFocus, isTrue);
      final drag = await tester.startGesture(const Offset(22, 300));
      await drag.moveBy(const Offset(60, 0));
      await tester.pump();
      await drag.moveBy(const Offset(110, 0));
      await tester.pump();
      expect(focus.hasFocus, isFalse);
      final card = find.byKey(const Key('sidebar-main-card'));
      expect(tester.getTopLeft(card).dx, greaterThan(0));
      await drag.cancel();
      await tester.pumpAndSettle();
      expect(tester.getTopLeft(card).dx, 0);
      expect(pulses, isEmpty);
      expect(text.text, 'keep my draft');
      key.currentState!.open();
      await tester.pumpAndSettle();
      expect(pulses.length, 1);
      key.currentState!.open();
      await tester.pumpAndSettle();
      expect(pulses.length, 1);
      key.currentState!.close();
      await tester.pumpAndSettle();
      expect(pulses.length, 2);
      expect(text.text, 'keep my draft');
    },
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
  );
}
