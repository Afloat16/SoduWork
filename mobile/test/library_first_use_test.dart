import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:soduwork_mobile/screens/library_screen.dart';
import 'package:soduwork_mobile/ui/library_feedback.dart';

import 'library_screen_test.dart' as fixture;

class _EmptyLibrary {
  int targetReads = 0;
  int listReads = 0;
  bool failTargets = false;
  bool failCreate = false;
  bool parentExists = false;
  Completer<http.Response>? pendingCreate;
  final lists = <Map<String, dynamic>>[];
  final creates = <Map<String, dynamic>>[];
  final folders = <Map<String, dynamic>>[];

  Future<http.Response> handle(http.Request request) async {
    if (request.url.path.endsWith('/targets')) {
      targetReads++;
      if (failTargets) return fixture.reply({'detail': '电脑目录暂时无法读取'}, 503);
      return fixture.reply({
        'items': [
          {
            'id': 'first-use-pc',
            'name': '测试电脑',
            'ready': true,
            'libraryReady': true,
          },
        ],
      });
    }
    if (request.url.path.endsWith('/storage/status')) {
      return fixture.reply({
        'remote': {'available': false, 'connected': false},
      });
    }
    expect(
      request.url.path,
      '/api/v1/desktop-capabilities/first-use-pc/requests',
    );
    expect(request.method, 'POST');
    final payload = jsonDecode(request.body) as Map<String, dynamic>;
    expect(payload['operation'], 'library.call');
    final args = payload['args'] as Map<String, dynamic>;
    final body = Map<String, dynamic>.from(args['body'] as Map);
    switch (args['action']) {
      case 'list':
        listReads++;
        lists.add(body);
        final showFolders = {'all', 'folders'}.contains(body['scope']);
        return fixture.reply({
          'ok': true,
          'items': [],
          'folders': [
            if (showFolders && parentExists && body['folderId'] == '')
              {'id': 'parent', 'name': '已有目录'},
            if (showFolders)
              ...folders.where((row) => row['parentId'] == body['folderId']),
          ],
        });
      case 'createFolder':
        creates.add(body);
        if (pendingCreate != null) return pendingCreate!.future;
        if (failCreate) return fixture.reply({'detail': '文件夹未创建'}, 409);
        final folder = {
          'id': 'created-folder',
          'name': body['name'],
          'parentId': body['parentId'],
        };
        folders.add(folder);
        return fixture.reply({'ok': true, 'folder': folder});
      default:
        throw StateError('Unexpected library action: ${args['action']}');
    }
  }
}

Future<void> _createFolder(WidgetTester tester) async {
  await tester.tap(find.byTooltip('新建'));
  await tester.pumpAndSettle();
  await tester.tap(find.widgetWithText(MenuItemButton, '文件夹'));
  await tester.pumpAndSettle();
  await tester.enterText(
    find.descendant(
      of: find.byType(BottomSheet),
      matching: find.byType(TextField),
    ),
    '第一份资料文件夹',
  );
  await tester.pump();
  await tester.tap(find.widgetWithText(FilledButton, '确认'));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'first folder is visible after creation from an empty recommendation',
    (tester) async {
      final api = _EmptyLibrary();
      await fixture.showPage(
        tester,
        const LibraryScreen(),
        fixture.apiFor(api.handle),
      );
      expect(find.text('这里还没有资料'), findsOneWidget);
      await _createFolder(tester);
      expect(api.creates, [
        {'name': '第一份资料文件夹', 'parentId': ''},
      ]);
      expect(api.lists.last['scope'], 'folders');
      expect(find.text('第一份资料文件夹'), findsOneWidget);
      expect(find.text('资料已保存'), findsOneWidget);
      expect(find.text('这里还没有资料'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'initial target failure has a direct retry that discovers the empty library',
    (tester) async {
      final api = _EmptyLibrary()..failTargets = true;
      await fixture.showPage(
        tester,
        const LibraryScreen(),
        fixture.apiFor(api.handle),
      );
      tester.view.physicalSize = const Size(320, 740);
      await tester.pumpAndSettle();
      final retry = find.descendant(
        of: find.byType(LibraryFeedback),
        matching: find.widgetWithText(TextButton, '刷新'),
      );
      expect(retry, findsOneWidget);
      api.failTargets = false;
      await tester.ensureVisible(retry);
      await tester.tap(retry);
      await tester.pumpAndSettle();
      expect(api.targetReads, 2);
      expect(api.listReads, 1);
      expect(find.text('这里还没有资料'), findsOneWidget);
      expect(find.byTooltip('新建'), findsOneWidget);
      expect(api.creates, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'failed folder creation preserves its current view and does not pretend success',
    (tester) async {
      final api = _EmptyLibrary()..failCreate = true;
      await fixture.showPage(
        tester,
        const LibraryScreen(),
        fixture.apiFor(api.handle),
      );
      await _createFolder(tester);
      expect(api.creates, hasLength(1));
      expect(api.listReads, 1);
      expect(
        tester
            .widget<ChoiceChip>(find.widgetWithText(ChoiceChip, '推荐'))
            .selected,
        isTrue,
      );
      expect(find.text('文件夹未创建'), findsOneWidget);
      expect(find.text('第一份资料文件夹'), findsNothing);
      expect(find.text('资料已保存'), findsNothing);
    },
  );

  testWidgets('creating a child folder preserves the parent destination', (
    tester,
  ) async {
    final api = _EmptyLibrary()..parentExists = true;
    await fixture.showPage(
      tester,
      const LibraryScreen(),
      fixture.apiFor(api.handle),
    );
    await tester.tap(find.widgetWithText(ChoiceChip, '文件夹'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('已有目录'));
    await tester.pumpAndSettle();
    await _createFolder(tester);
    expect(api.creates, [
      {'name': '第一份资料文件夹', 'parentId': 'parent'},
    ]);
    expect(api.lists.last['scope'], 'all');
    expect(api.lists.last['folderId'], 'parent');
    expect(find.text('已有目录'), findsOneWidget);
    expect(find.text('第一份资料文件夹'), findsOneWidget);
  });

  testWidgets('late folder creation cannot refill a changed account', (
    tester,
  ) async {
    final api = _EmptyLibrary()..pendingCreate = Completer<http.Response>();
    final state = await fixture.showPage(
      tester,
      const LibraryScreen(),
      fixture.apiFor(api.handle),
    );
    await tester.tap(find.byTooltip('新建'));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(MenuItemButton, '文件夹'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.descendant(
        of: find.byType(BottomSheet),
        matching: find.byType(TextField),
      ),
      '第一份资料文件夹',
    );
    await tester.pump();
    await tester.tap(find.widgetWithText(FilledButton, '确认'));
    await tester.pump();
    await tester.pump();
    state.change();
    api.pendingCreate!.complete(fixture.reply({'ok': true}));
    await tester.pumpAndSettle();
    expect(api.creates, hasLength(1));
    expect(api.listReads, 1);
    expect(find.text('账号或服务已切换，请关闭后重新打开。'), findsOneWidget);
    expect(find.text('第一份资料文件夹'), findsNothing);
  });
}
