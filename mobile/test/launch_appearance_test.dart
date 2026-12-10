import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
// Use the platform store to hold back the first preference read.
// ignore: depend_on_referenced_packages
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';
import 'package:soduwork_mobile/mobile_app.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';

class _DelayedStore extends InMemorySharedPreferencesStore {
  _DelayedStore() : super.empty();
  final result = Completer<Map<String, Object>>();

  @override
  Future<Map<String, Object>> getAll() => result.future;
}

void main() {
  for (final (mode, system, expected) in [
    ('dark', Brightness.light, Brightness.dark),
    ('light', Brightness.dark, Brightness.light),
    ('system', Brightness.dark, Brightness.dark),
  ]) {
    testWidgets('first frame restores $mode on a ${system.name} device', (
      tester,
    ) async {
      tester.platformDispatcher.platformBrightnessTestValue = system;
      addTearDown(tester.platformDispatcher.clearPlatformBrightnessTestValue);
      SharedPreferences.resetStatic();
      final previous = SharedPreferencesStorePlatform.instance;
      final store = _DelayedStore();
      SharedPreferencesStorePlatform.instance = store;
      addTearDown(() {
        SharedPreferencesStorePlatform.instance = previous;
        SharedPreferences.resetStatic();
      });
      const launch = MethodChannel('soduwork/launch-theme');
      final calls = <Object?>[];
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(launch, (
        call,
      ) async {
        calls.add(call.arguments);
        return null;
      });
      addTearDown(
        () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          launch,
          null,
        ),
      );
      final state = MobileState();
      addTearDown(state.dispose);
      await tester.pumpWidget(SoduWorkMobileApp(state: state));
      expect(tester.binding.sendFramesToEngine, isFalse);
      store.result.complete({'flutter.soduwork_mobile.appearance': mode});
      await tester.pumpAndSettle();
      expect(tester.binding.sendFramesToEngine, isTrue);
      expect(
        tester.widget<MaterialApp>(find.byType(MaterialApp)).theme?.brightness,
        expected,
      );
      expect(calls, [mode]);
    }, variant: TargetPlatformVariant.only(TargetPlatform.android));
  }
}
