import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/mobile_library.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/screens/automations_screen.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/library_actions.dart';
import 'package:soduwork_mobile/ui/mobile_page_header.dart';
import 'package:soduwork_mobile/ui/mobile_sheet.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

import 'memory_device_auth.dart';

final modalLongTitle = '${'季度交付核对计划与跨团队材料整理 ' * 16}计划末尾标记';
final modalLongError = '${'分享暂时未完成，请保留原文件、选择和附言，再核对连接。\n' * 12}错误末尾标记';

class ModalFixture {
  late final MockClient client = MockClient(_respond);
  late final MobileState state = MobileState()
    ..phase = MobilePhase.ready
    ..api = SoduWorkApi(
      store: _Store(),
      endpoint: const EndpointSettings(
        environment: SoduWorkEnvironment.development,
        baseUrl: 'https://modal-fixture.test',
      ),
      client: client,
    );
  final shareBodies = <Map<String, dynamic>>[];
  final unexpected = <String>[];
  int deletes = 0;

  Future<http.Response> _respond(http.Request request) async {
    final route = '${request.method} ${request.url.path}';
    if (request.url.host == 'modal-fixture.test') {
      switch (route) {
        case 'GET /api/v1/library/share-members':
          return _json({
            'members': [
              for (var i = 0; i < 12; i++)
                {'id': 'member-$i', 'name': '测试同事 $i'},
            ],
          });
        case 'POST /api/v1/library/items/batch-share':
          shareBodies.add(jsonDecode(request.body) as Map<String, dynamic>);
          return _json({'detail': modalLongError}, 503);
        case 'GET /api/v1/schedules/templates':
          return _json([]);
        case 'GET /api/v1/schedules':
          return _json(
            deletes > 0
                ? []
                : [
                    {
                      'id': 'plan',
                      'title': modalLongTitle,
                      'enabled': false,
                      'every': 'daily',
                      'timeZone': 'Asia/Shanghai',
                    },
                  ],
          );
        case 'DELETE /api/v1/schedules/plan':
          deletes++;
          return _json({'ok': true});
      }
    }
    unexpected.add(route);
    throw StateError('Unexpected fixture request: $route');
  }

  Widget shareLauncher() => Builder(
    builder: (context) => TextButton(
      onPressed: () => shareLibrarySelection(
        context,
        MobileLibrary(state.api, const LibraryLocation(storage: 'nfs')),
        [],
        [],
      ),
      child: const Text('Open share fixture'),
    ),
  );

  void dispose() {
    state.dispose();
    client.close();
  }
}

http.Response _json(Object body, [int status = 200]) => http.Response(
  jsonEncode(body),
  status,
  headers: {'content-type': 'application/json; charset=utf-8'},
);

class _Store extends DeviceStore with MemoryDeviceAuthentication {
  @override
  Future<String?> readSession(String endpoint) async => 'fixture-session';
}

Future<void> openModalDelete(WidgetTester tester) async {
  await tester.ensureVisible(find.byTooltip('管理自动化'));
  await tester.tap(find.byTooltip('管理自动化'));
  await tester.pumpAndSettle();
  await tester.tap(find.text('删除计划'));
  await tester.pumpAndSettle();
}

Future<void> openModalShareFailure(WidgetTester tester) async {
  await tester.tap(find.text('Open share fixture'));
  await tester.pumpAndSettle();
  await tester.tap(find.text('测试同事 0'));
  await tester.enterText(find.byType(TextField), 'Keep the original note');
  tester.view.viewInsets = const FakeViewPadding(bottom: 300);
  await tester.pumpAndSettle();
  await tester.tap(find.text('确认发送'));
  await tester.pumpAndSettle();
}

double modalTextBottom(WidgetTester tester, Finder finder) {
  final text = tester.widget<Text>(finder).data!;
  final paragraph = tester.renderObject<RenderParagraph>(finder);
  final boxes = paragraph.getBoxesForSelection(
    TextSelection(baseOffset: text.length - 1, extentOffset: text.length),
  );
  return paragraph.localToGlobal(Offset(0, boxes.last.bottom)).dy;
}

void main() {
  Future<void> mount(
    WidgetTester tester,
    ModalFixture fixture,
    Widget child, {
    double scale = 2,
  }) async {
    tester.view.physicalSize = const Size(320, 740);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    addTearDown(tester.view.resetViewInsets);
    addTearDown(fixture.dispose);
    await tester.pumpWidget(
      MobileScope(
        state: fixture.state,
        child: MaterialApp(
          theme: SoduWorkTheme.light(),
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(
              context,
            ).copyWith(textScaler: TextScaler.linear(scale)),
            child: child!,
          ),
          home: Scaffold(body: child),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets(
    'share long failure stays reachable above keyboard and keeps original selection and note',
    (tester) async {
      final fixture = ModalFixture();
      await mount(tester, fixture, fixture.shareLauncher());
      await openModalShareFailure(tester);
      expect(tester.takeException(), isNull);
      expect(fixture.shareBodies, hasLength(1));
      expect(fixture.shareBodies.single['recipientUserIds'], ['member-0']);
      expect(fixture.shareBodies.single['note'], 'Keep the original note');
      final error = find.text(modalLongError);
      expect(error, findsOneWidget);
      await Scrollable.ensureVisible(tester.element(error), alignment: 1);
      await tester.pumpAndSettle();
      expect(
        modalTextBottom(tester, error),
        lessThan(tester.getRect(find.text('取消')).top),
      );
      expect(find.text('取消').hitTestable(), findsOneWidget);
      await tester.ensureVisible(find.byType(TextField));
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        'Keep the original note',
      );
      expect(
        tester
            .widget<CheckboxListTile>(find.byType(CheckboxListTile).first)
            .value,
        isTrue,
      );
      expect(fixture.unexpected, isEmpty);
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
      expect(fixture.shareBodies, hasLength(1));
    },
  );

  testWidgets(
    'long automation deletion confirmation can reach full explanation before deciding',
    (tester) async {
      final fixture = ModalFixture();
      await mount(tester, fixture, const AutomationsScreen());
      await openModalDelete(tester);
      expect(tester.takeException(), isNull);
      final explanation = find.textContaining('已经开始的工作不会因此停止。');
      expect(explanation, findsOneWidget);
      await Scrollable.ensureVisible(tester.element(explanation), alignment: 1);
      await tester.pumpAndSettle();
      expect(
        modalTextBottom(tester, explanation),
        lessThan(tester.getRect(find.text('取消')).top),
      );
      expect(find.text('取消').hitTestable(), findsOneWidget);
      expect(fixture.deletes, 0);
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
      expect(fixture.deletes, 0);
      await openModalDelete(tester);
      await tester.tap(find.text('删除').last);
      await tester.pumpAndSettle();
      expect(fixture.deletes, 1);
      expect(fixture.unexpected, isEmpty);
    },
  );

  for (final scale in [1.0, 2.0]) {
    testWidgets(
      'header exposes full title while retaining action targets at scale $scale',
      (tester) async {
        final fixture = ModalFixture();
        var backs = 0, actions = 0;
        await mount(
          tester,
          fixture,
          Column(
            children: [
              MobilePageHeader(
                title: modalLongTitle,
                onBack: () => backs++,
                actions: [
                  IconButton(
                    tooltip: 'Fixture action',
                    onPressed: () => actions++,
                    icon: const Icon(Icons.add),
                  ),
                ],
              ),
            ],
          ),
          scale: scale,
        );
        expect(tester.getSize(find.byType(MobilePageHeader)).height, 48);
        expect(tester.getSize(find.byTooltip('返回')), const Size(44, 44));
        await tester.longPress(find.byTooltip(modalLongTitle));
        await tester.pump();
        expect(find.text(modalLongTitle), findsNWidgets(2));
        expect(backs, 0);
        expect(actions, 0);
        await tester.pump(const Duration(seconds: 3));
        await tester.tap(find.byTooltip('返回'));
        await tester.tap(find.byTooltip('Fixture action'));
        expect(backs, 1);
        expect(actions, 1);
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets('nested sheet title retains full tooltip and back destination', (
    tester,
  ) async {
    final fixture = ModalFixture();
    await mount(
      tester,
      fixture,
      Builder(
        builder: (context) => TextButton(
          onPressed: () => showMobileSheet(
            context,
            title: 'Parent',
            builder: (context, scroll) => ListView(
              controller: scroll,
              children: [
                TextButton(
                  onPressed: () => showMobileSheet(
                    context,
                    title: modalLongTitle,
                    builder: (_, scroll) => ListView(
                      controller: scroll,
                      children: const [Text('Child content')],
                    ),
                  ),
                  child: const Text('Open child'),
                ),
              ],
            ),
          ),
          child: const Text('Open parent'),
        ),
      ),
    );
    await tester.tap(find.text('Open parent'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Open child'));
    await tester.pumpAndSettle();
    expect(find.byTooltip(modalLongTitle), findsOneWidget);
    await tester.tap(find.byTooltip('返回'));
    await tester.pumpAndSettle();
    expect(find.text('Open child'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
