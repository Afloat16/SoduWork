import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/mobile_library.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/screens/library_item_screen.dart';
import 'package:soduwork_mobile/screens/library_screen.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/file_preview.dart';
import 'package:soduwork_mobile/ui/library_entry_tile.dart';
import 'package:soduwork_mobile/ui/library_feedback.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

const libraryLongName = '跨部门协作项目交付与验收资料汇总_包含原始需求和每轮评审结论_完整文件名称.md';
const libraryLongError =
    '资料暂时无法读取，请稍后重试。当前服务没有及时返回结果，请核对存储连接和账号后重试。'
    '原有资料仍然保留，这次失败不表示文件被删除。不要重复上传同一份文件。'
    '详细原因：远程存储服务返回了超时，项目资料目录和文件内容本次均未完成同步。'
    '请保留此错误说明，待连接恢复后刷新并核对最新状态。';
const libraryLongFolder = '产品设计与研发交付联合评审_跨团队阶段验收资料归档文件夹';
const libraryChildFolder = '第二轮审查与补充证据_需要完整保留的子目录名称';
const libraryFixtureLocation = LibraryLocation(storage: 'nfs', label: '远程存储');

class LibraryPresentationApi extends SoduWorkApi {
  LibraryPresentationApi()
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'https://fixture.invalid',
        ),
        client: MockClient((request) async {
          throw StateError('Unexpected HTTP: ${request.method} ${request.url}');
        }),
      );

  int lists = 0;
  int reads = 0;
  bool empty = false;
  bool failList = false;
  bool failRead = false;
  bool folders = false;
  bool longNotice = false;
  Completer<Map<String, dynamic>>? pending;
  final listCalls = <String>[];
  final item = <String, dynamic>{
    'id': 'fixture-file',
    'filename': libraryLongName,
    'contentType': 'text/markdown',
    'sourceType': 'library',
    'size': 4096,
    'updatedAt': '2026-11-13T03:00:00Z',
  };

  @override
  Future<Map<String, dynamic>> library({
    String scope = 'recommended',
    String query = '',
    String folderId = '',
    String storage = '',
  }) async {
    lists++;
    listCalls.add('$scope:$query:$folderId:$storage');
    if (pending != null) return pending!.future;
    if (failList) throw const ApiFailure(libraryLongError);
    return {
      'ok': true,
      'items': empty || folders ? [] : [item],
      'folders': !folders
          ? []
          : folderId.isEmpty
          ? [
              {'id': 'parent', 'name': libraryLongFolder, 'itemCount': 0, 'childCount': 1},
            ]
          : folderId == 'parent'
          ? [
              {'id': 'child', 'name': libraryChildFolder, 'itemCount': 0},
            ]
          : [],
    };
  }

  @override
  Future<Map<String, dynamic>> libraryContent(String id) async {
    reads++;
    if (failRead) throw const ApiFailure(libraryLongError);
    return {
      'ok': true,
      'item': item,
      'content': '# 原始资料预览\n\n完整内容仍由原预览组件展示。',
      if (longNotice) 'preview': {'notice': libraryLongError},
    };
  }
}

class _PresentationState extends MobileState {
  int _revision = 0;

  @override
  int get identityRevision => _revision;

  void changeIdentity() {
    _revision++;
    notifyListeners();
  }
}

Future<_PresentationState> _show(
  WidgetTester tester,
  LibraryPresentationApi api,
  Widget page, {
  double scale = 1.8,
}) async {
  tester.view.physicalSize = const Size(320, 740);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final state = _PresentationState()..api = api;
  addTearDown(state.dispose);
  addTearDown(api.client.close);
  await tester.pumpWidget(
    MobileScope(
      state: state,
      child: MaterialApp(
        theme: SoduWorkTheme.light(),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(scale)),
          child: child!,
        ),
        home: Scaffold(body: page),
      ),
    ),
  );
  await tester.pump();
  return state;
}

Future<void> _reveal(WidgetTester tester, Finder target) async {
  await tester.ensureVisible(target);
  await tester.pumpAndSettle();
}

class _CountedLabel {
  final String value;
  int reads = 0;

  _CountedLabel(this.value);

  @override
  String toString() {
    reads++;
    return value;
  }
}

void main() {
  testWidgets(
    'large libraries format visible entries and sort each response once',
    (tester) async {
      final labels = List.generate(500, (i) => _CountedLabel('archive-$i.txt'));
      final timestamp = _CountedLabel('2026-11-13T03:00:00Z');
      final api = LibraryPresentationApi()
        ..pending = Completer<Map<String, dynamic>>();
      api.pending!.complete({
        'ok': true,
        'items': [
          for (var i = 0; i < labels.length; i++)
            {
              'id': 'file-$i',
              'filename': 'file-$i.txt',
              'title': labels[i],
              'createdAt': timestamp,
            },
        ],
        'folders': [],
      });
      await _show(
        tester,
        api,
        const LibraryScreen(initialLocation: libraryFixtureLocation),
        scale: 1,
      );
      await tester.pumpAndSettle();
      final scope = find.widgetWithText(ChoiceChip, '推荐');
      final chip = tester.widget<ChoiceChip>(scope);
      final colors = Theme.of(tester.element(scope)).colorScheme;
      expect(chip.selected, isTrue);
      expect(chip.selectedColor, colors.primaryContainer);
      expect(chip.labelStyle?.color, colors.onPrimaryContainer);
      expect(find.text('archive-0.txt'), findsOneWidget);
      expect(timestamp.reads, labels.length);
      expect(labels.last.reads, 0);
      final firstScreen = labels.where((label) => label.reads > 0).length;
      expect(firstScreen, lessThan(50));

      await tester.tap(find.byTooltip('切换为网格视图'));
      await tester.pumpAndSettle();
      final results = find.byType(ListView);
      final scroll = tester
          .state<ScrollableState>(
            find
                .descendant(of: results, matching: find.byType(Scrollable))
                .first,
          )
          .position;
      scroll.jumpTo(2400);
      await tester.pumpAndSettle();
      expect(
        labels.where((label) => label.reads > 0).length,
        greaterThan(firstScreen),
      );
      expect(labels.last.reads, 0);
      expect(timestamp.reads, labels.length);
      expect(api.lists, 1);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'grid cards align within each responsive row with different title heights',
    (tester) async {
      final api = LibraryPresentationApi()
        ..pending = Completer<Map<String, dynamic>>();
      api.pending!.complete({
        'ok': true,
        'items': [
          for (final name in [libraryLongName, 'A.txt', 'B.txt'])
            {'id': name, 'filename': name},
        ],
        'folders': [],
      });
      await _show(
        tester,
        api,
        const LibraryScreen(initialLocation: libraryFixtureLocation),
        scale: 1.25,
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('切换为网格视图'));
      await tester.pumpAndSettle();
      Rect card(String name) => tester.getRect(
        find
            .descendant(
              of: find.widgetWithText(LibraryEntryTile, name),
              matching: find.byType(Material),
            )
            .first,
      );
      for (final width in [320.0, 700.0]) {
        tester.view.physicalSize = Size(width, 740);
        await tester.pumpAndSettle();
        final long = card(libraryLongName);
        final short = card('A.txt');
        expect(
          tester.getSize(find.text(libraryLongName)).height,
          greaterThan(tester.getSize(find.text('A.txt')).height),
        );
        expect(short.top, long.top);
        expect(short.bottom, long.bottom);
        expect(short.left - long.right, 8);
        final third = card('B.txt');
        if (width == 320) {
          expect(third.top - long.bottom, 8);
          expect(third.height, lessThan(long.height));
        } else {
          expect(third.top, long.top);
          expect(third.bottom, long.bottom);
          expect(third.left - short.right, 8);
        }
        expect(tester.takeException(), isNull);
      }
    },
  );

  testWidgets(
    'long list and grid names retain full-name access and row actions',
    (tester) async {
      var opens = 0;
      var menus = 0;
      for (final grid in [false, true]) {
        await _show(
          tester,
          LibraryPresentationApi(),
          ListView(
            padding: const EdgeInsets.all(16),
            children: [
              LibraryEntryTile(
                grid: grid,
                leading: const Icon(Icons.description_outlined),
                trailing: IconButton(
                  tooltip: '文件菜单',
                  onPressed: () => menus++,
                  icon: const Icon(Icons.more_horiz),
                ),
                name: libraryLongName,
                info: '任务交付资料与原始来源 · 123456.7 MB',
                date: '2026年11月13日 15:30',
                onTap: () => opens++,
              ),
            ],
          ),
        );
        await tester.pumpAndSettle();
        expect(find.byTooltip(libraryLongName), findsOneWidget);
        await tester.longPress(find.text(libraryLongName));
        await tester.pumpAndSettle();
        expect(find.text(libraryLongName), findsNWidgets(2));
        await tester.tapAt(const Offset(8, 720));
        await tester.pumpAndSettle();
        await tester.tap(find.byTooltip('文件菜单'));
        await tester.pumpAndSettle();
        await tester.tap(find.text(libraryLongName));
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull);
      }
      expect(opens, 2);
      expect(menus, 2);
    },
  );

  testWidgets(
    'loading, failure and empty search stay distinct with reachable refresh',
    (tester) async {
      final api = LibraryPresentationApi()
        ..pending = Completer<Map<String, dynamic>>();
      await _show(
        tester,
        api,
        const LibraryScreen(initialLocation: libraryFixtureLocation),
      );
      expect(find.text('正在加载资料…'), findsOneWidget);
      expect(find.text('这里还没有资料'), findsNothing);
      api.pending!.completeError(const ApiFailure(libraryLongError));
      api.pending = null;
      await tester.pumpAndSettle();
      expect(find.text('这里还没有资料'), findsNothing);
      await _reveal(tester, find.text('查看详情'));
      await tester.tap(find.text('查看详情'));
      await tester.pumpAndSettle();
      expect(
        tester.widget<SelectableText>(find.byType(SelectableText)).data,
        libraryLongError,
      );
      expect(api.lists, 1);
      await tester.tap(find.text('关闭'));
      await tester.pumpAndSettle();
      api.empty = true;
      await _reveal(tester, find.text('刷新'));
      await tester.tap(find.text('刷新'));
      await tester.pumpAndSettle();
      expect(find.text('这里还没有资料'), findsOneWidget);
      expect(api.lists, 2);
      await tester.enterText(find.byType(TextField), '无匹配关键词');
      await tester.pump(const Duration(milliseconds: 400));
      await tester.pumpAndSettle();
      expect(find.text('没有匹配的资料'), findsOneWidget);
      expect(find.text('这里还没有资料'), findsNothing);
      expect(api.lists, 3);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'nested folder path remains complete and back navigation keeps its destination',
    (tester) async {
      final api = LibraryPresentationApi()..folders = true;
      await _show(
        tester,
        api,
        const LibraryScreen(initialLocation: libraryFixtureLocation),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(ChoiceChip, '文件夹'));
      await tester.pumpAndSettle();
      await _reveal(tester, find.text(libraryLongFolder));
      await tester.tap(find.byTooltip('文件夹操作').first);
      await tester.pumpAndSettle();
      expect(tester.widget<PopupMenuItem<String>>(
        find.widgetWithText(PopupMenuItem<String>, '仅空文件夹可删除')).enabled, isFalse);
      await tester.tapAt(const Offset(4, 4));
      await tester.pumpAndSettle();
      await tester.tap(find.text(libraryLongFolder));
      await tester.pumpAndSettle();
      await _reveal(tester, find.text(libraryChildFolder));
      await tester.tap(find.text(libraryChildFolder));
      await tester.pumpAndSettle();
      expect(
        find.byTooltip('$libraryLongFolder / $libraryChildFolder'),
        findsOneWidget,
      );
      final back = find.text('返回上一级');
      await _reveal(tester, back);
      await tester.tap(back);
      await tester.pumpAndSettle();
      expect(api.listCalls.last, 'all::parent:nfs');
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'long preview failure preserves the full reason, file name and retry action',
    (tester) async {
      final api = LibraryPresentationApi()..failRead = true;
      await _show(
        tester,
        api,
        LibraryItemScreen(item: api.item, location: libraryFixtureLocation),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('查看详情'));
      await tester.pumpAndSettle();
      expect(
        tester.widget<SelectableText>(find.byType(SelectableText)).data,
        libraryLongError,
      );
      await tester.tap(find.text('关闭'));
      await tester.pumpAndSettle();
      await tester.tap(find.text(libraryLongName));
      await tester.pumpAndSettle();
      expect(
        tester.widget<SelectableText>(find.byType(SelectableText)).data,
        libraryLongName,
      );
      await tester.tap(find.text('关闭'));
      await tester.pumpAndSettle();
      expect(api.reads, 1);
      expect(find.byTooltip('下载文件').hitTestable(), findsOneWidget);
      expect(find.byTooltip('更多操作').hitTestable(), findsOneWidget);
      api.failRead = false;
      await _reveal(tester, find.text('重新加载预览'));
      await tester.tap(find.text('重新加载预览'));
      await tester.pumpAndSettle();
      expect(api.reads, 2);
      expect(find.byType(FilePreview), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('long preview notice cannot consume the file preview region', (
    tester,
  ) async {
    final api = LibraryPresentationApi()..longNotice = true;
    await _show(
      tester,
      api,
      LibraryItemScreen(item: api.item, location: libraryFixtureLocation),
    );
    await tester.pumpAndSettle();
    expect(tester.getSize(find.byType(FilePreview)).height, greaterThan(350));
    await _reveal(tester, find.text('查看详情'));
    await tester.tap(find.text('查看详情'));
    await tester.pumpAndSettle();
    expect(
      tester.widget<SelectableText>(find.byType(SelectableText)).data,
      libraryLongError,
    );
    expect(api.reads, 1);
    await tester.tap(find.text('关闭'));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'open file names and full errors clear when their account changes',
    (tester) async {
      for (final openError in [false, true]) {
        await tester.pumpWidget(const SizedBox.shrink());
        final api = LibraryPresentationApi()..failRead = true;
        final state = await _show(
          tester,
          api,
          LibraryItemScreen(item: api.item, location: libraryFixtureLocation),
        );
        await tester.pumpAndSettle();
        await tester.tap(find.text(openError ? '查看详情' : libraryLongName));
        await tester.pumpAndSettle();
        expect(
          tester.widget<SelectableText>(find.byType(SelectableText)).data,
          openError ? libraryLongError : libraryLongName,
        );
        state.changeIdentity();
        await tester.pumpAndSettle();
        final dialog = find.byType(AlertDialog);
        expect(dialog, findsOneWidget);
        expect(find.byType(SelectableText), findsNothing);
        expect(
          find.descendant(of: dialog, matching: find.text(libraryLongName)),
          findsNothing,
        );
        expect(
          find.descendant(of: dialog, matching: find.text(libraryLongError)),
          findsNothing,
        );
        expect(
          find.descendant(
            of: dialog,
            matching: find.text('账号或服务已切换，请关闭后重新打开。'),
          ),
          findsOneWidget,
        );
        expect(find.text('关闭').hitTestable(), findsOneWidget);
        expect(api.reads, 1);
        await tester.tap(find.text('关闭'));
        await tester.pumpAndSettle();
        expect(find.byType(LibraryItemScreen), findsOneWidget);
        expect(find.byType(AlertDialog), findsNothing);
        expect(tester.takeException(), isNull);
      }
    },
  );

  testWidgets(
    'full-text dialog rejects a replacement owner with the same revision',
    (tester) async {
      final original = _PresentationState();
      final replacement = _PresentationState();
      final scope = ValueNotifier<MobileState>(original);
      addTearDown(original.dispose);
      addTearDown(replacement.dispose);
      addTearDown(scope.dispose);
      await tester.pumpWidget(
        ValueListenableBuilder<MobileState>(
          valueListenable: scope,
          builder: (context, owner, child) => MobileScope(
            state: owner,
            child: MaterialApp(
              home: Builder(
                builder: (context) => Scaffold(
                  body: TextButton(
                    onPressed: () =>
                        showLibraryText(context, '文件名', libraryLongName),
                    child: const Text('打开全文'),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('打开全文'));
      await tester.pumpAndSettle();
      expect(find.byType(SelectableText), findsOneWidget);
      expect(original.identityRevision, replacement.identityRevision);
      scope.value = replacement;
      await tester.pumpAndSettle();
      expect(find.byType(AlertDialog), findsOneWidget);
      expect(find.byType(SelectableText), findsNothing);
      expect(find.text(libraryLongName), findsNothing);
      expect(find.text('账号或服务已切换，请关闭后重新打开。'), findsOneWidget);
      await tester.tap(find.text('关闭'));
      await tester.pumpAndSettle();
      expect(find.text('打开全文'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'dialog listens to its captured owner above the caller scope and permits unscoped fixtures',
    (tester) async {
      for (final scoped in [true, false]) {
        await tester.pumpWidget(const SizedBox.shrink());
        final owner = _PresentationState();
        addTearDown(owner.dispose);
        final page = Builder(
          builder: (context) => Scaffold(
            body: TextButton(
              onPressed: () => showLibraryText(context, '文件名', libraryLongName),
              child: const Text('打开全文'),
            ),
          ),
        );
        await tester.pumpWidget(
          MaterialApp(
            home: scoped ? MobileScope(state: owner, child: page) : page,
          ),
        );
        await tester.tap(find.text('打开全文'));
        await tester.pumpAndSettle();
        expect(find.byType(SelectableText), findsOneWidget);
        owner.changeIdentity();
        await tester.pumpAndSettle();
        if (scoped) {
          expect(find.byType(SelectableText), findsNothing);
          expect(find.text(libraryLongName), findsNothing);
          expect(find.text('账号或服务已切换，请关闭后重新打开。'), findsOneWidget);
        } else {
          expect(
            tester.widget<SelectableText>(find.byType(SelectableText)).data,
            libraryLongName,
          );
        }
        expect(find.byType(AlertDialog), findsOneWidget);
        await tester.tap(find.text('关闭'));
        await tester.pumpAndSettle();
        expect(find.text('打开全文'), findsOneWidget);
        expect(tester.takeException(), isNull);
      }
    },
  );
}
