import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/screens/connect_screen.dart';
import 'package:soduwork_mobile/screens/conversation_search.dart';
import 'package:soduwork_mobile/screens/legal_review_screen.dart';
import 'package:soduwork_mobile/screens/profile_screen.dart';
import 'package:soduwork_mobile/screens/remote_screen_screen.dart';
import 'package:soduwork_mobile/sdk/soduwork_brand.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/state/remote_screen_controller.dart';
import 'package:soduwork_mobile/ui/legal_document_content.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

import 'memory_device_auth.dart';

const accountLongDevice = '跨团队项目交付与体验验收专用移动设备 — Managed collaboration phone';
const accountLongBrand = 'SoduWork 企业项目协作与交付工作空间';
const accountLongTitle = '项目验收与长周期跨团队协作讨论 — Project delivery review';
const accountLongError =
    '当前目录暂时无法完成同步，请保留已有记录并稍后重试。\n'
    '服务器未返回完整的读取结果，这并不表示原始会话已经删除。\n'
    '请核对当前账号和服务地址，不要重复提交原来的工作请求。\n'
    '完整错误说明保留到这里，便于复制和核对。';
const accountLegalText =
    '用户协议展示测试正文。\n\n'
    '本内容仅为隔离 fixture，不记录真实用户同意。\n'
    'published bytes: **literal text**, revision fixture-terms-v12.\n\n'
    '阅读区域与确认区域分别滚动，用户必须主动选择并确认。';

class AccountSurfaceApi extends SoduWorkApi {
  final List<String> unexpected;
  int legalReads = 0;
  int accepts = 0;
  Object? legalFailure;
  ApiFailure? acceptanceFailure;

  factory AccountSurfaceApi(List<String> unexpected) {
    late AccountSurfaceApi api;
    final client = MockClient((request) async {
      if (request.method == 'GET' &&
          request.url.path == '/api/v1/client-auth/me/legal-status') {
        api.legalReads++;
        return http.Response(
          jsonEncode(
            api.legalFailure == null
                ? api.legalDocument()
                : {'detail': api.legalFailure.toString()},
          ),
          api.legalFailure == null ? 200 : 503,
          headers: {'content-type': 'application/json; charset=utf-8'},
        );
      }
      if (request.url.path == '/api/v1/client-auth/me/legal-response') {
        api.accepts++;
        if (api.acceptanceFailure case final failure?) {
          return http.Response(
            jsonEncode({'detail': failure.message}),
            failure.status,
            headers: {'content-type': 'application/json; charset=utf-8'},
          );
        }
      }
      unexpected.add('${request.method} ${request.url.path}');
      throw StateError('Unexpected HTTP in account presentation fixture');
    });
    api = AccountSurfaceApi._(unexpected, client);
    return api;
  }

  AccountSurfaceApi._(this.unexpected, http.Client fixtureClient)
    : super(
        store: _AccountSurfaceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'https://fixture.invalid',
        ),
        client: fixtureClient,
      );

  Map<String, dynamic> legalDocument() {
    return {
      'acceptanceRequired': true,
      'documents': [
        {
          'key': 'terms',
          'revisionId': 'fixture-terms-v12',
          'locale': 'zh-CN',
          'format': 'text',
          'title': '用户协议',
          'content': accountLegalText,
        },
      ],
    };
  }
}

class _AccountSurfaceStore extends DeviceStore with MemoryDeviceAuthentication {
  @override
  Future<String?> readSession(String endpoint) async => 'fixture-session';
}

class AccountSurfaceState extends MobileState {
  int refreshes = 0;
  int searchRefreshes = 0;
  int connections = 0;
  final List<String> unexpected;

  AccountSurfaceState(AccountSurfaceApi fixtureApi, this.unexpected) {
    api = fixtureApi;
    endpoint = fixtureApi.endpoint;
    phase = MobilePhase.ready;
    enrollment = const EnrollmentState(
      active: true,
      authState: 'active',
      deviceId: 'fixture-phone',
      deviceName: accountLongDevice,
      ownerUserId: 'fixture-owner',
    );
    tasks = [
      WorkTask.fromJson({
        'id': 'fixture-search-task',
        'title': accountLongTitle,
        'note': '核对原始资料、验收依据与后续安排。',
      }),
    ];
  }

  @override
  Future<void> refreshAll() async {
    refreshes++;
  }

  @override
  Future<void> loadAccountConversations() async {
    searchRefreshes++;
  }

  @override
  Future<void> connect() async {
    connections++;
    unexpected.add('connect');
  }

  @override
  Future<void> signOut() async {
    unexpected.add('signOut');
  }
}

RemoteScreenController accountRemoteController(
  List<String> unexpected, {
  bool ended = false,
}) =>
    RemoteScreenController(
        baseUrl: Uri.parse('https://fixture.invalid'),
        request: (method, path, {body}) async {
          unexpected.add('remote:$method:$path');
          throw StateError(
            'Presentation fixture must not request remote consent',
          );
        },
        connect: (_) async {
          unexpected.add('remote:media');
          throw StateError(
            'Presentation fixture must not connect to remote media',
          );
        },
      )
      ..status = accountLongError
      ..ended = ended;

Widget accountSurfaceHarness({
  required AccountSurfaceState state,
  required Widget page,
  double scale = 1,
  SoduWorkBrandTheme brand = const SoduWorkBrandTheme(),
  MobileDisplayPreferences? preferences,
  GlobalKey? boundary,
}) {
  final app = MobileScope(
    state: state,
    child: MaterialApp(
      theme: SoduWorkTheme.light(brand),
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(
          context,
        ).copyWith(textScaler: TextScaler.linear(scale)),
        child: boundary == null
            ? child!
            : RepaintBoundary(key: boundary, child: child!),
      ),
      home: Scaffold(body: page),
    ),
  );
  return preferences == null
      ? app
      : MobileDisplayScope(preferences: preferences, child: app);
}

Future<void> _show(
  WidgetTester tester,
  AccountSurfaceState state,
  Widget page, {
  bool english = true,
  double keyboard = 0,
}) async {
  tester.view.physicalSize = const Size(320, 740);
  tester.view.devicePixelRatio = 1;
  tester.view.viewInsets = FakeViewPadding(bottom: keyboard);
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  addTearDown(tester.view.resetViewInsets);
  addTearDown(state.dispose);
  final preferences = MobileDisplayPreferences(persist: false);
  if (english) preferences.language = MobileLanguage.english;
  addTearDown(preferences.dispose);
  await tester.pumpWidget(
    accountSurfaceHarness(
      state: state,
      page: page,
      scale: 2,
      brand: const SoduWorkBrandTheme().copyWith(brandName: accountLongBrand),
      preferences: preferences,
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('profile long device and translated status fit without actions', (
    tester,
  ) async {
    final unexpected = <String>[];
    final api = AccountSurfaceApi(unexpected);
    final state = AccountSurfaceState(api, unexpected)
      ..refreshError = accountLongError;
    await _show(tester, state, const ProfileScreen());
    expect(find.byTooltip(accountLongDevice), findsOneWidget);
    expect(tester.widget<Text>(find.text(accountLongDevice)).maxLines, 2);
    expect(state.refreshes, 0);
    expect(unexpected, isEmpty);
    expect(tester.takeException(), isNull);
  });

  testWidgets('connection header wraps a long brand without connecting', (
    tester,
  ) async {
    final unexpected = <String>[];
    final api = AccountSurfaceApi(unexpected);
    final state = AccountSurfaceState(api, unexpected);
    await _show(tester, state, const ConnectScreen());
    expect(find.text(accountLongBrand), findsOneWidget);
    expect(state.connections, 0);
    expect(unexpected, isEmpty);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'search long titles and complete errors scroll above an unchanged input',
    (tester) async {
      final unexpected = <String>[];
      final api = AccountSurfaceApi(unexpected);
      final state = AccountSurfaceState(api, unexpected);
      state.accountConversations.error = accountLongError;
      await _show(tester, state, const ConversationSearch(), keyboard: 280);
      await tester.enterText(
        find.byKey(const Key('conversation-search-input')),
        '项目',
      );
      await tester.pumpAndSettle();
      expect(find.byTooltip(accountLongTitle), findsOneWidget);
      expect(tester.widget<Text>(find.text(accountLongTitle)).maxLines, 2);
      final scrollable = find
          .descendant(
            of: find.byType(CustomScrollView),
            matching: find.byType(Scrollable),
          )
          .first;
      await tester.scrollUntilVisible(
        find.text('Retry'),
        180,
        scrollable: scrollable,
        maxScrolls: 30,
      );
      await tester.ensureVisible(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(
        find.byKey(const Key('conversation-search-input')).hitTestable(),
        findsOneWidget,
      );
      expect(find.text(accountLongError), findsOneWidget);
      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(state.searchRefreshes, 1);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('initial search failure stays visible before entering a query', (
    tester,
  ) async {
    final unexpected = <String>[];
    final api = AccountSurfaceApi(unexpected);
    final state = AccountSurfaceState(api, unexpected);
    state.accountConversations.error = 'Sync unavailable';
    await _show(tester, state, const ConversationSearch(), keyboard: 280);
    expect(find.text('Sync unavailable').hitTestable(), findsOneWidget);
    expect(find.text('Retry').hitTestable(), findsOneWidget);
    expect(state.searchRefreshes, 0);
    expect(unexpected, isEmpty);
    expect(tester.takeException(), isNull);
  });

  testWidgets('search empty results remain scrollable with a large keyboard', (
    tester,
  ) async {
    final unexpected = <String>[];
    final api = AccountSurfaceApi(unexpected);
    final state = AccountSurfaceState(api, unexpected);
    await _show(tester, state, const ConversationSearch(), keyboard: 300);
    await tester.enterText(
      find.byKey(const Key('conversation-search-input')),
      'unmatched-query',
    );
    await tester.pumpAndSettle();
    final scrollable = find
        .descendant(
          of: find.byType(CustomScrollView),
          matching: find.byType(Scrollable),
        )
        .first;
    final action = find.byType(FilledButton);
    await tester.scrollUntilVisible(action, 150, scrollable: scrollable);
    await tester.ensureVisible(action);
    await tester.pumpAndSettle();
    expect(action.hitTestable(), findsOneWidget);
    expect(
      find.byKey(const Key('conversation-search-input')).hitTestable(),
      findsOneWidget,
    );
    expect(state.searchRefreshes, 0);
    expect(unexpected, isEmpty);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'long legal error keeps explicit acceptance disabled and reachable',
    (tester) async {
      final unexpected = <String>[];
      final api = AccountSurfaceApi(unexpected)
        ..legalFailure = const ApiFailure(accountLongError);
      final state = AccountSurfaceState(api, unexpected);
      await _show(tester, state, const LegalReviewScreen(), english: false);
      final action = find.widgetWithText(FilledButton, '确认并继续');
      await tester.ensureVisible(action);
      await tester.pumpAndSettle();
      expect(tester.widget<FilledButton>(action).onPressed, isNull);
      expect(action.hitTestable(), findsOneWidget);
      expect(api.legalReads, 1);
      expect(api.accepts, 0);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('successful legal retry clears only the obsolete loading error', (
    tester,
  ) async {
    final unexpected = <String>[];
    final api = AccountSurfaceApi(unexpected)
      ..legalFailure = const ApiFailure(accountLongError);
    final state = AccountSurfaceState(api, unexpected);
    await _show(tester, state, const LegalReviewScreen(), english: false);
    expect(find.text(accountLongError), findsOneWidget);
    api.legalFailure = null;
    await tester.tap(find.widgetWithText(TextButton, '重试'));
    await tester.pumpAndSettle();
    expect(find.text(accountLongError), findsNothing);
    expect(find.byType(LegalDocumentContent), findsOneWidget);
    expect(api.legalReads, 2);
    expect(api.accepts, 0);
    expect(
      tester.widget<CheckboxListTile>(find.byType(CheckboxListTile)).value,
      isFalse,
    );
    expect(unexpected, isEmpty);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'legal revision conflict remains visible after a successful document reload',
    (tester) async {
      const conflict =
          'Displayed revision changed; review the current document.';
      final unexpected = <String>[];
      final api = AccountSurfaceApi(unexpected)
        ..acceptanceFailure = const ApiFailure(conflict, status: 409);
      final state = AccountSurfaceState(api, unexpected);
      await _show(tester, state, const LegalReviewScreen(), english: false);
      await tester.ensureVisible(find.byType(CheckboxListTile));
      await tester.pumpAndSettle();
      await tester.tap(find.byType(CheckboxListTile));
      await tester.pumpAndSettle();
      final action = find.widgetWithText(FilledButton, '确认并继续');
      await tester.ensureVisible(action);
      await tester.pumpAndSettle();
      await tester.tap(action);
      await tester.pumpAndSettle();
      expect(find.text(conflict), findsOneWidget);
      expect(api.legalReads, 2);
      expect(api.accepts, 1);
      expect(
        tester.widget<CheckboxListTile>(find.byType(CheckboxListTile)).value,
        isFalse,
      );
      expect(tester.widget<FilledButton>(action).onPressed, isNull);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'published legal text and revision remain intact before consent',
    (tester) async {
      final unexpected = <String>[];
      final api = AccountSurfaceApi(unexpected);
      final state = AccountSurfaceState(api, unexpected);
      await _show(tester, state, const LegalReviewScreen(), english: false);
      final content = tester.widget<LegalDocumentContent>(
        find.byType(LegalDocumentContent),
      );
      expect(content.document['content'], accountLegalText);
      expect(content.document['revisionId'], 'fixture-terms-v12');
      expect(
        tester.getSize(find.byType(LegalDocumentContent)).height,
        greaterThan(100),
      );
      expect(
        tester.widget<CheckboxListTile>(find.byType(CheckboxListTile)).value,
        isFalse,
      );
      expect(api.accepts, 0);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  for (final ended in [false, true]) {
    testWidgets(
      'remote ${ended ? 'ended' : 'unrequested'} status fits without consent or media',
      (tester) async {
        final unexpected = <String>[];
        final api = AccountSurfaceApi(unexpected);
        final state = AccountSurfaceState(api, unexpected);
        final controller = accountRemoteController(unexpected, ended: ended);
        await _show(
          tester,
          state,
          RemoteScreenScreen(
            sourceClientId: 'fixture-pc',
            sourceName: accountLongDevice,
            controller: controller,
          ),
        );
        expect(find.text(accountLongError), findsOneWidget);
        expect(find.byTooltip(accountLongDevice), findsOneWidget);
        final action = ended
            ? find.byType(OutlinedButton)
            : find.byType(FilledButton);
        expect(action.hitTestable(), findsOneWidget);
        if (ended) {
          expect(tester.widget<OutlinedButton>(action).onPressed, isNull);
        }
        expect(controller.grant, isNull);
        expect(controller.frame, isNull);
        expect(unexpected, isEmpty);
        expect(tester.takeException(), isNull);
      },
    );
  }
}
