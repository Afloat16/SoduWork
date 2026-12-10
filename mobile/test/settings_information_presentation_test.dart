import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/screens/settings_sheet.dart';
import 'package:soduwork_mobile/sdk/soduwork_sdk_config.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';
import 'package:soduwork_mobile/ui/mobile_sheet.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

const _account =
    'long.account.with.multiple.project.and.department.names.for.mobile.presentation@example.invalid';
const _service = '企业研发协作服务与跨区域项目交付支持中心，保留用于识别完整服务范围的名称';
const _device = '移动端样式回归专用设备名称，包含团队、项目、环境和设备用途的完整说明';

void main() {
  for (final variant in [(1.0, false), (1.8, true)]) {
    testWidgets(
      '320px account values remain complete at scale ${variant.$1} dark=${variant.$2}',
      (tester) async {
        final state = _State();
        final prefs = MobileDisplayPreferences(persist: false);
        if (variant.$2) prefs.appearance = MobileAppearanceMode.dark;
        await _show(tester, state, prefs, textScale: variant.$1);

        for (final value in [_account, _service, _device]) {
          final field = _value(value);
          await _reveal(tester, field);
          final text = tester.widget<SelectableText>(field);
          expect(text.data, value);
          expect(text.maxLines, isNull);
          expect(text.enableInteractiveSelection, isTrue);
          expect(
            tester.getRect(field).height,
            greaterThan(13 * 1.4 * variant.$1 * 2),
          );
          expect(tester.getRect(field).right, lessThanOrEqualTo(320));
          expect(tester.getRect(field).bottom, lessThanOrEqualTo(740));
          expect(tester.takeException(), isNull);
        }
        expect(state.fake.profileReads, 1);
        expect(state.fake.unexpectedRequests, isEmpty);
        expect(find.byTooltip('关闭').hitTestable(), findsOneWidget);
      },
    );
  }

  testWidgets(
    'a complete device name can be selected and copied without a request',
    (tester) async {
      String copied = '';
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        (call) async {
          if (call.method == 'Clipboard.setData') {
            copied = (call.arguments as Map)['text'] as String;
          }
          if (call.method == 'Clipboard.getData') return {'text': copied};
          if (call.method == 'Clipboard.hasStrings') {
            return {'value': copied.isNotEmpty};
          }
          return null;
        },
      );
      addTearDown(
        () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          SystemChannels.platform,
          null,
        ),
      );
      final state = _State();
      final prefs = MobileDisplayPreferences(persist: false);
      await _show(tester, state, prefs);

      final field = _value(_device);
      await _reveal(tester, field);
      await tester.tap(field);
      await tester.pumpAndSettle();
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyA);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyC);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pumpAndSettle();
      expect(copied, _device);
      expect(state.fake.profileReads, 1);
      expect(state.fake.unexpectedRequests, isEmpty);
      expect(tester.takeException(), isNull);
    },
    variant: TargetPlatformVariant.only(TargetPlatform.windows),
  );

  testWidgets(
    'desktop preference rows keep their compact choices and original callbacks',
    (tester) async {
      final state = _State();
      final prefs = MobileDisplayPreferences(persist: false);
      await _show(tester, state, prefs);

      for (final label in ['外观', '语言', '强调色']) {
        await _reveal(tester, find.text(label));
        final row = find.ancestor(
          of: find.text(label),
          matching: find.byType(ListTile),
        );
        expect(
          find.descendant(of: row, matching: find.byType(SelectableText)),
          findsNothing,
        );
        expect(tester.widget<ListTile>(row).onTap, isNotNull);
      }

      await _reveal(tester, find.text('外观'));
      await tester.tap(find.text('外观'));
      await tester.pumpAndSettle();
      expect(
        find.byType(PopupMenuItem<MobileAppearanceMode>),
        findsNWidgets(3),
      );
      await tester.tap(find.text('深色'));
      await tester.pumpAndSettle();
      expect(prefs.appearance, MobileAppearanceMode.dark);

      await _reveal(tester, find.text('强调色'));
      await tester.tap(find.text('强调色'));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(PopupMenuItem<String>, '绿色'));
      await tester.pumpAndSettle();
      expect(prefs.accent, 'green');

      await _reveal(tester, find.text('语言'));
      await tester.tap(find.text('语言'));
      await tester.pumpAndSettle();
      expect(find.byType(PopupMenuItem<MobileLanguage>), findsNWidgets(2));
      await tester.tap(find.text('English'));
      await tester.pumpAndSettle();
      expect(prefs.language, MobileLanguage.english);
      expect(state.fake.profileReads, 1);
      expect(state.fake.unexpectedRequests, isEmpty);
      await tester.tap(find.byTooltip('Close'));
      await tester.pumpAndSettle();
      expect(find.byType(SettingsSheet), findsNothing);
      expect(tester.takeException(), isNull);
    },
    variant: TargetPlatformVariant.only(TargetPlatform.windows),
  );

  for (final platform in [TargetPlatform.iOS, TargetPlatform.android]) {
    testWidgets(
      '$platform settings preserve the selected appearance until confirmed',
      (tester) async {
        final state = _State();
        final prefs = MobileDisplayPreferences(persist: false);
        await _show(tester, state, prefs);
        await _reveal(tester, find.text('外观'));
        await tester.tap(find.text('外观'));
        await tester.pumpAndSettle();
        if (platform == TargetPlatform.iOS) {
          expect(find.byType(CupertinoActionSheet), findsOneWidget);
          await tester.tap(find.text('取消'));
        } else {
          expect(find.byType(CheckedPopupMenuItem<int>), findsNWidgets(3));
          await tester.binding.handlePopRoute();
        }
        await tester.pumpAndSettle();
        expect(prefs.appearance, MobileAppearanceMode.system);
        await tester.tap(find.text('外观'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('深色'));
        await tester.pumpAndSettle();
        expect(prefs.appearance, MobileAppearanceMode.dark);
        expect(state.fake.unexpectedRequests, isEmpty);
      },
      variant: TargetPlatformVariant.only(platform),
    );
  }
}

Finder _value(String value) => find.byWidgetPredicate(
  (widget) => widget is SelectableText && widget.data == value,
);

Future<void> _reveal(WidgetTester tester, Finder finder) async {
  await tester.scrollUntilVisible(
    finder,
    180,
    scrollable: find
        .descendant(
          of: find.byType(SettingsSheet),
          matching: find.byType(Scrollable),
        )
        .first,
    maxScrolls: 40,
  );
  await tester.pumpAndSettle();
  await tester.ensureVisible(finder);
  await tester.pumpAndSettle();
}

Future<void> _show(
  WidgetTester tester,
  _State state,
  MobileDisplayPreferences prefs, {
  double textScale = 1,
}) async {
  tester.view.physicalSize = const Size(320, 740);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  addTearDown(state.dispose);
  addTearDown(state.fake.client.close);
  addTearDown(prefs.dispose);
  await tester.pumpWidget(
    SoduWorkSdkScope(
      configuration: const SoduWorkSdkConfiguration(
        serviceDisplayName: _service,
      ),
      child: MaterialApp(
        theme: SoduWorkTheme.light(),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(textScale)),
          child: child!,
        ),
        home: MobileScope(
          state: state,
          child: MobileDisplayScope(
            preferences: prefs,
            child: Builder(
              builder: (context) => Scaffold(
                body: TextButton(
                  onPressed: () => showMobileSheet<void>(
                    context,
                    title: '设置',
                    builder: (_, scroll) => SettingsSheet(
                      scrollController: scroll,
                      preferences: prefs,
                      onResource: (_) {},
                    ),
                  ),
                  child: const Text('open settings'),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.text('open settings'));
  await tester.pumpAndSettle();
}

class _State extends MobileState {
  final fake = _Api();

  _State() {
    api = fake;
    endpoint = fake.endpoint;
    phase = MobilePhase.ready;
    enrollment = const EnrollmentState(
      active: true,
      deviceId: 'presentation-phone',
      deviceName: _device,
      authState: 'active',
      ownerUserId: 'presentation-user',
    );
  }
}

class _Api extends SoduWorkApi {
  int profileReads = 0;
  final List<String> unexpectedRequests;

  factory _Api() => _Api._(<String>[]);

  _Api._(List<String> requests)
    : unexpectedRequests = requests,
      super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'https://settings-fixture.invalid',
        ),
        client: MockClient((request) async {
          requests.add('${request.method} ${request.url}');
          throw StateError(
            'Unexpected fixture HTTP request: ${request.method} ${request.url}',
          );
        }),
      );

  @override
  Future<Map<String, dynamic>> currentAccount() async {
    profileReads++;
    return {
      'user': {
        'id': 'presentation-user',
        'username': _account,
        'displayName': '展示回归账号',
      },
    };
  }
}
