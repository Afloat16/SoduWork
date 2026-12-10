import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/screens/profile_screen.dart';
import 'package:soduwork_mobile/screens/settings_sheet.dart';
import 'package:soduwork_mobile/sdk/soduwork_brand.dart';
import 'package:soduwork_mobile/sdk/soduwork_sdk_config.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';
import 'package:soduwork_mobile/ui/mobile_sheet.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

const surfaceAccount = 'mobile.visual.review@collaboration.example.invalid';
const surfaceDevice =
    '移动工作空间展示检查设备 — Design review phone with a long managed name';
const surfaceService = '跨团队产品研发与项目交付协作服务 — Product delivery workspace';
const surfaceVariants = [
  (name: 'light-393', width: 393.0, scale: 1.0, dark: false, english: false),
  (name: 'dark-393', width: 393.0, scale: 1.0, dark: true, english: false),
  (name: 'large-320', width: 320.0, scale: 1.5, dark: false, english: false),
  (
    name: 'english-large-320',
    width: 320.0,
    scale: 2.0,
    dark: false,
    english: true,
  ),
];

class SettingsProfileApi extends SoduWorkApi {
  final List<String> unexpected;
  int accountReads = 0;

  SettingsProfileApi(this.unexpected)
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'https://fixture.invalid',
        ),
        client: MockClient((request) async {
          unexpected.add('${request.method} ${request.url}');
          throw StateError('Unexpected fixture HTTP');
        }),
      );

  @override
  Future<Map<String, dynamic>> currentAccount() async {
    accountReads++;
    return {
      'user': {
        'id': 'surface-owner',
        'username': surfaceAccount,
        'displayName': '项目交付与产品体验负责人',
      },
      'quota': {'enabled': true, 'limit': 1000, 'used': 20},
    };
  }
}

class SettingsProfileState extends MobileState {
  final List<String> unexpected;

  SettingsProfileState(SettingsProfileApi fixtureApi, this.unexpected) {
    api = fixtureApi;
    endpoint = fixtureApi.endpoint;
    phase = MobilePhase.ready;
    enrollment = const EnrollmentState(
      active: true,
      deviceId: 'surface-phone',
      deviceName: surfaceDevice,
      authState: 'active',
      ownerUserId: 'surface-owner',
    );
  }

  @override
  Future<void> refreshAll() async {
    unexpected.add('refreshAll');
    throw StateError('This presentation fixture must not refresh');
  }

  @override
  Future<void> signOut() async {
    unexpected.add('signOut');
    throw StateError('This presentation fixture must not sign out');
  }
}

Widget settingsProfileHarness({
  required SettingsProfileState state,
  required MobileDisplayPreferences preferences,
  required Widget page,
  required double scale,
  required bool dark,
  Widget Function(BuildContext, Widget?)? captureBuilder,
}) {
  final brand = preferences.apply(
    const SoduWorkBrandTheme(),
    dark ? Brightness.dark : Brightness.light,
  );
  return SoduWorkSdkScope(
    configuration: const SoduWorkSdkConfiguration(
      autoConnect: false,
      restoreSavedSession: false,
      serviceBaseUrl: 'https://fixture.invalid',
      serviceDisplayName: surfaceService,
      integrationId: 'isolated-v16-settings-profile',
    ),
    child: MobileScope(
      state: state,
      child: MobileDisplayScope(
        preferences: preferences,
        child: MaterialApp(
          theme: SoduWorkTheme.light(brand),
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(
              context,
            ).copyWith(textScaler: TextScaler.linear(scale)),
            child: captureBuilder?.call(context, child) ?? child!,
          ),
          home: page,
        ),
      ),
    ),
  );
}

Widget settingsEntry(
  MobileDisplayPreferences preferences,
  List<String> unexpected,
) => Builder(
  builder: (context) => Scaffold(
    body: TextButton(
      onPressed: () => showMobileSheet<void>(
        context,
        title: '设置',
        builder: (_, scroll) => SettingsSheet(
          scrollController: scroll,
          preferences: preferences,
          onResource: (resource) => unexpected.add('resource:$resource'),
        ),
      ),
      child: const Text('open settings'),
    ),
  ),
);

Future<void> revealSettingsProfile(
  WidgetTester tester,
  Finder finder,
  Type page,
) async {
  final scroll = find
      .descendant(of: find.byType(page), matching: find.byType(Scrollable))
      .first;
  await tester.scrollUntilVisible(
    finder,
    160,
    scrollable: scroll,
    maxScrolls: 50,
  );
  await tester.ensureVisible(finder);
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('signed-in settings opens the editable current service address', (
    tester,
  ) async {
    final unexpected = <String>[];
    final api = SettingsProfileApi(unexpected);
    final state = SettingsProfileState(api, unexpected);
    final preferences = MobileDisplayPreferences(persist: false);
    addTearDown(state.dispose);
    addTearDown(api.client.close);
    addTearDown(preferences.dispose);
    await tester.pumpWidget(
      settingsProfileHarness(
        state: state,
        preferences: preferences,
        page: settingsEntry(preferences, unexpected),
        scale: 1,
        dark: false,
      ),
    );
    await tester.tap(find.text('open settings'));
    await tester.pumpAndSettle();
    final service = find.text('服务地址');
    await revealSettingsProfile(tester, service, SettingsSheet);
    await tester.tap(service);
    await tester.pumpAndSettle();
    final address = find.widgetWithText(TextField, '服务地址');
    expect(
      tester.widget<TextField>(address).controller!.text,
      state.endpoint.baseUrl,
    );
    await tester.tap(find.byTooltip('返回'));
    await tester.pumpAndSettle();
    expect(find.byType(SettingsSheet), findsOneWidget);
    expect(unexpected, isEmpty);
    expect(tester.takeException(), isNull);
  });

  for (final variant in surfaceVariants) {
    testWidgets(
      'settings and profile retain readable complete content ${variant.name}',
      (tester) async {
        tester.view.physicalSize = Size(variant.width, 852);
        tester.view.devicePixelRatio = 1;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);
        final unexpected = <String>[];
        final api = SettingsProfileApi(unexpected);
        final state = SettingsProfileState(api, unexpected);
        final preferences = MobileDisplayPreferences(persist: false);
        preferences.appearance = variant.dark
            ? MobileAppearanceMode.dark
            : MobileAppearanceMode.light;
        if (variant.english) preferences.language = MobileLanguage.english;
        addTearDown(state.dispose);
        addTearDown(api.client.close);
        addTearDown(preferences.dispose);

        Future<void> mount(Widget page) async {
          await tester.pumpWidget(
            settingsProfileHarness(
              state: state,
              preferences: preferences,
              page: page,
              scale: variant.scale,
              dark: variant.dark,
            ),
          );
          await tester.pumpAndSettle();
        }

        await mount(const Scaffold(body: ProfileScreen()));
        expect(find.byTooltip(surfaceDevice), findsOneWidget);
        final cloud = find.widgetWithText(
          ListTile,
          variant.english ? 'Cloud environments' : '云端环境',
        );
        await revealSettingsProfile(tester, cloud, ProfileScreen);
        expect(tester.widget<ListTile>(cloud).onTap, isNotNull);
        expect(
          find.descendant(
            of: cloud,
            matching: find.byIcon(Icons.chevron_right_rounded),
          ),
          findsOneWidget,
        );
        final exit = find.widgetWithText(
          OutlinedButton,
          variant.english ? 'Sign out' : '退出当前账号',
        );
        await revealSettingsProfile(tester, exit, ProfileScreen);
        expect(exit.hitTestable(), findsOneWidget);
        expect(tester.takeException(), isNull);

        await mount(settingsEntry(preferences, unexpected));
        await tester.tap(find.text('open settings'));
        await tester.pumpAndSettle();
        for (final value in [surfaceAccount, surfaceService, surfaceDevice]) {
          final text = find.byWidgetPredicate(
            (widget) => widget is SelectableText && widget.data == value,
          );
          await revealSettingsProfile(tester, text, SettingsSheet);
          expect(tester.widget<SelectableText>(text).maxLines, isNull);
          expect(
            tester.getRect(text).right,
            lessThanOrEqualTo(variant.width - 15),
          );
          expect(tester.takeException(), isNull);
        }
        final appearance = find.widgetWithText(
          ListTile,
          variant.english ? 'Appearance' : '外观',
        );
        await revealSettingsProfile(tester, appearance, SettingsSheet);
        final row = tester.widget<ListTile>(appearance);
        expect(row.minTileHeight, 52);
        expect(
          row.contentPadding,
          const EdgeInsets.symmetric(horizontal: 14, vertical: 2),
        );
        expect(row.onTap, isNotNull);
        expect(api.accountReads, 1);
        expect(preferences.persist, isFalse);
        expect(preferences.accent, 'blue');
        expect(unexpected, isEmpty);
        expect(tester.takeException(), isNull);
      },
    );
  }
}
