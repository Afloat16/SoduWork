import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/mobile_app.dart';
import 'package:soduwork_mobile/screens/account_sign_in_form.dart';
import 'package:soduwork_mobile/screens/app_shell.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'memory_device_auth.dart';

void main() {
  testWidgets('configured service opens sign-in without a connection gate', (
    tester,
  ) async {
    final state = _State(locked: false)..phase = MobilePhase.disconnected;
    addTearDown(state.api.client.close);
    addTearDown(state.dispose);
    await tester.pumpWidget(SoduWorkMobileApp(state: state));
    await tester.pump();
    expect(find.text('连接到你的企业'), findsNothing);
    final signIn = find.byKey(const Key('welcome-sign-in'));
    final context = tester.element(signIn);
    final palette = Theme.of(context).colorScheme;
    expect(palette.primary, const Color(0xff315fd1));
    final paint = tester.widget<Material>(
      find.descendant(of: signIn, matching: find.byType(Material)).first,
    );
    expect(paint.color, palette.primary);
    expect(paint.textStyle?.color, palette.onPrimary);
    await tester.tap(find.byTooltip('连接选项'));
    await tester.pump();
    expect(find.text('连接到你的企业'), findsOneWidget);
    await tester.tap(find.byTooltip('返回'));
    await tester.pump();
    expect(find.byKey(const Key('welcome-sign-in')), findsOneWidget);
    expect(find.text('连接到你的企业'), findsNothing);
  });

  testWidgets(
    'signed-out account can switch the remembered Hub from the login form',
    (tester) async {
      final state = _State(locked: false)
        ..signOutNotice = '已退出此设备，请重新登录。'
        ..enrollment = const EnrollmentState(
          active: false,
          deviceId: 'signed-out-device',
          deviceName: 'Phone',
          authState: 'pending',
          ownerUserId: '',
        );
      if (EndpointSettings.productionUrl.isNotEmpty) {
        state.endpoint = EndpointSettings(
          environment: SoduWorkEnvironment.production,
          baseUrl: EndpointSettings.normalize(EndpointSettings.productionUrl),
        );
        state.api.setEndpoint(state.endpoint);
      }
      addTearDown(state.api.client.close);
      addTearDown(state.dispose);
      await tester.pumpWidget(SoduWorkMobileApp(state: state));
      await tester.pump();
      await tester.tap(find.byKey(const Key('welcome-sign-in')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('administrator-activation')), findsNothing);
      final change = find.text('更换服务地址');
      await tester.ensureVisible(change);
      await tester.tap(change);
      await tester.pumpAndSettle();
      final address = find.widgetWithText(TextField, '服务地址');
      expect(
        tester.widget<TextField>(address).controller!.text,
        state.endpoint.baseUrl,
      );
      await tester.enterText(address, 'https://other.example.test/api/v1/');
      final connect = find.widgetWithText(FilledButton, '连接企业 SoduWork');
      await tester.ensureVisible(connect);
      await tester.tap(connect);
      await tester.pump();
      expect(state.endpoint.baseUrl, 'https://other.example.test');
      expect(
        (state.store as _Store).savedEndpoint?.baseUrl,
        state.endpoint.baseUrl,
      );
      expect(state.api.endpoint.baseUrl, state.endpoint.baseUrl);
      expect(state.signOutNotice, isEmpty);
      expect(state.enrollment, isNull);
      state.testApi.enrollment.complete(
        const EnrollmentState(
          active: false,
          deviceId: 'new-hub-device',
          deviceName: 'Phone',
          authState: 'pending',
          ownerUserId: '',
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.byKey(const Key('welcome-sign-in')), findsOneWidget);
      await tester.tap(find.byKey(const Key('welcome-sign-in')));
      await tester.pumpAndSettle();
      expect(find.textContaining('other.example.test'), findsOneWidget);
      expect(find.byKey(const Key('administrator-activation')), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'restoring an enrolled account retains the launch surface until authorized',
    (tester) async {
      final state = _State(locked: false)
        ..phase = MobilePhase.connecting
        ..enrollment = const EnrollmentState(
          active: true,
          deviceId: 'existing',
          deviceName: 'Phone',
          authState: 'active',
          ownerUserId: 'owner',
        );
      addTearDown(state.api.client.close);
      addTearDown(state.dispose);
      await tester.pumpWidget(SoduWorkMobileApp(state: state));
      await tester.pump();
      expect(find.byType(AppShell), findsNothing);
      expect(find.byType(CircularProgressIndicator), findsNothing);
      expect(find.byKey(const Key('welcome-sign-in')), findsNothing);
      expect(find.text('连接到你的企业'), findsNothing);
      state.phase = MobilePhase.ready;
      state.notifyListeners();
      await tester.pump();
      expect(find.byType(AppShell), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  for (final locked in [true, false]) {
    for (final failure in <Object>[
      const ApiFailure('账号或密码不正确', status: 401),
      const ApiFailure('登录服务暂时不可用', status: 503),
      StateError('Connection interrupted'),
    ]) {
      testWidgets('first login keeps its form after $failure, locked=$locked', (
        tester,
      ) async {
        tester.view.physicalSize = const Size(390, 1000);
        tester.view.devicePixelRatio = 1;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);
        final state = _State(locked: locked);
        addTearDown(state.api.client.close);
        addTearDown(state.dispose);
        await tester.pumpWidget(SoduWorkMobileApp(state: state));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.tap(find.byKey(const Key('welcome-sign-in')));
        await tester.pumpAndSettle();
        final form = tester.state(find.byType(AccountSignInForm));
        expect(find.text('更换服务地址'), locked ? findsNothing : findsOneWidget);
        await tester.enterText(
          find.widgetWithText(TextField, '账号'),
          'test-user',
        );
        await tester.enterText(
          find.widgetWithText(TextField, '密码'),
          'test-password',
        );
        await tester.ensureVisible(find.text('登录并继续'));
        await tester.tap(find.text('登录并继续'));
        await tester.pump();
        expect(state.authenticatingAccount, isTrue);
        final stayedDuringRequest = find
            .byType(AccountSignInForm)
            .evaluate()
            .isNotEmpty;
        state.testApi.requests.single.completeError(failure);
        // A regressed return to the animated welcome page must fail the form
        // assertion rather than timing out while waiting for its loop to settle.
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 400));

        expect(stayedDuringRequest, isTrue);
        expect(find.byType(AccountSignInForm), findsOneWidget);
        expect(tester.state(find.byType(AccountSignInForm)), same(form));
        expect(state.phase, MobilePhase.pendingActivation);
        expect(state.authenticatingAccount, isFalse);
        expect(state.enrollment, isNull);
        expect(
          tester
              .widget<TextField>(find.widgetWithText(TextField, '账号'))
              .controller!
              .text,
          'test-user',
        );
        expect(
          tester
              .widget<TextField>(find.widgetWithText(TextField, '密码'))
              .controller!
              .text,
          'test-password',
        );
        expect(
          find.text(
            failure is ApiFailure ? failure.message : '登录暂时没有完成，请检查网络后重试。',
          ),
          findsOneWidget,
        );
        expect(find.byType(AppShell), findsNothing);

        await tester.ensureVisible(find.text('登录并继续'));
        await tester.tap(find.text('登录并继续'));
        await tester.pump();
        expect(state.testApi.requests, hasLength(2));
        state.testApi.requests.last.complete(
          const EnrollmentState(
            active: true,
            deviceId: 'test-device',
            deviceName: 'Test',
            authState: 'active',
            ownerUserId: '',
          ),
        );
        await tester.pumpAndSettle();
        expect(state.phase, MobilePhase.ready);
        expect(state.authenticatingAccount, isFalse);
        expect(find.byType(AccountSignInForm), findsNothing);
        expect(find.byType(AppShell), findsOneWidget);
        expect(tester.takeException(), isNull);
      });
    }
  }
  testWidgets('session restoration still shows startup until it completes', (
    tester,
  ) async {
    final state = _State()..phase = MobilePhase.connecting;
    addTearDown(state.api.client.close);
    addTearDown(state.dispose);
    await tester.pumpWidget(SoduWorkMobileApp(state: state));
    await tester.pump();
    expect(state.authenticatingAccount, isFalse);
    expect(find.byKey(const Key('welcome-sign-in')), findsNothing);
    expect(find.byType(AccountSignInForm), findsNothing);
  });

  testWidgets('connection failure remains visible when opening sign in', (
    tester,
  ) async {
    final state = _State();
    addTearDown(state.api.client.close);
    addTearDown(state.dispose);
    await tester.pumpWidget(SoduWorkMobileApp(state: state));
    final connecting = state.connect();
    await tester.pump();
    const failure = ApiFailure('连接服务暂时不可用', status: 503);
    state.testApi.enrollment.completeError(failure);
    await connecting;
    await tester.pump();
    expect(state.phase, MobilePhase.failed);
    await tester.tap(find.byKey(const Key('welcome-sign-in')));
    await tester.pumpAndSettle();
    expect(find.text(failure.message), findsOneWidget);
    expect(state.testApi.requests, isEmpty);
  });

  for (final scenario in ['reopen', 'switch login method', 'late response']) {
    testWidgets('login error belongs to the submitting form: $scenario', (
      tester,
    ) async {
      tester.view.physicalSize = const Size(390, 1000);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final state = _State(
        policy: const ClientAuthPolicy(supportsEmail: true, mailReady: true),
      );
      addTearDown(state.api.client.close);
      addTearDown(state.dispose);
      await tester.pumpWidget(SoduWorkMobileApp(state: state));

      final account = find.byKey(const Key('auth-account'));
      final password = find.byKey(const Key('auth-password'));
      final submit = find.byKey(const Key('auth-submit'));
      final signIn = find.byKey(const Key('welcome-sign-in'));
      const failure = ApiFailure('账号或密码不正确', status: 401);

      Future<void> tapControl(Finder control) async {
        await tester.ensureVisible(control);
        await tester.tap(control);
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 400));
        await tester.pump();
      }

      await tapControl(signIn);
      await tester.enterText(account, 'test-user');
      await tester.enterText(password, 'wrong-password');
      await tapControl(submit);
      expect(state.testApi.requests, hasLength(1));
      if (scenario != 'late response') {
        state.testApi.requests.single.completeError(failure);
        await tester.pumpAndSettle();
        expect(find.text(failure.message), findsOneWidget);
      }

      if (scenario == 'switch login method') {
        await tapControl(find.text('验证码登录'));
        expect(find.byKey(const Key('auth-code')), findsOneWidget);
        expect(find.text(failure.message), findsNothing);
        await tapControl(submit);
        expect(find.text('请获取并输入有效的 6 位验证码。'), findsOneWidget);
        await tapControl(find.text('密码登录'));
        expect(find.text('请获取并输入有效的 6 位验证码。'), findsNothing);
      } else {
        await tapControl(find.byKey(const Key('close-account-form')));
        expect(find.byType(AccountSignInForm), findsNothing);
        await tapControl(signIn);
        expect(tester.widget<TextField>(account).controller!.text, isEmpty);
        if (scenario == 'late response') {
          state.testApi.requests.single.completeError(failure);
          await tester.pumpAndSettle();
        }
      }
      expect(find.text(failure.message), findsNothing);
      expect(tester.widget<TextField>(password).controller!.text, isEmpty);
      expect(state.testApi.requests, hasLength(1));

      await tester.enterText(account, 'test-user');
      await tester.enterText(password, 'correct-password');
      await tapControl(submit);
      expect(state.testApi.credentials.last, ('test-user', 'correct-password'));
      expect(state.testApi.requests, hasLength(2));
      state.testApi.requests.last.complete(
        const EnrollmentState(
          active: true,
          deviceId: 'test-device',
          deviceName: 'Test',
          authState: 'active',
          ownerUserId: '',
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byType(AppShell), findsOneWidget);
      expect(find.byType(AccountSignInForm), findsNothing);
      expect(tester.takeException(), isNull);
    });
  }
}

class _Store extends DeviceStore with MemoryDeviceAuthentication {
  EndpointSettings? savedEndpoint;

  @override
  Future<void> saveEndpoint(EndpointSettings endpoint) async {
    savedEndpoint = endpoint;
  }
}

class _State extends MobileState {
  late final _Api testApi;
  final ClientAuthPolicy policy;
  _State({bool locked = true, this.policy = const ClientAuthPolicy()})
    : super(endpointLocked: locked, store: _Store()) {
    endpoint = const EndpointSettings(
      environment: SoduWorkEnvironment.development,
      baseUrl: 'https://fixture.invalid',
    );
    testApi = _Api(store, endpoint);
    api = testApi;
    phase = locked ? MobilePhase.disconnected : MobilePhase.pendingActivation;
  }

  @override
  Future<void> refreshAll() async {}

  @override
  Future<ClientAuthPolicy> authenticationPolicy() async => policy;
}

class _Api extends SoduWorkApi {
  final enrollment = Completer<EnrollmentState>();
  final requests = <Completer<EnrollmentState>>[];
  final credentials = <(String, String)>[];
  _Api(DeviceStore store, EndpointSettings endpoint)
    : super(store: store, endpoint: endpoint);

  @override
  Future<EnrollmentState> enroll() => enrollment.future;

  @override
  Future<EnrollmentState> loginWithAccount({
    required String account,
    required String password,
  }) {
    credentials.add((account, password));
    final request = Completer<EnrollmentState>();
    requests.add(request);
    return request.future;
  }
}
