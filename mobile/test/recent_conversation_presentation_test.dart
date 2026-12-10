import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/sdk/soduwork_brand.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/session_feed.dart';
import 'package:soduwork_mobile/ui/conversation_drawer.dart';
import 'package:soduwork_mobile/ui/conversation_history_tile.dart';
import 'package:soduwork_mobile/ui/conversation_source_icon.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';
import 'package:soduwork_mobile/ui/mobile_surface_palette.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

import 'plugin_surface_polish_test.dart' as fixture;

WorkTask _task(
  String id,
  String title, {
  String status = 'done',
  String aiState = '',
}) => WorkTask.fromJson({
  'id': id,
  'title': title,
  'status': status,
  'createdAt': 100,
  'ai': {'state': aiState, 'runnerKind': 'cloud'},
});

Future<List<String>> _mount(
  WidgetTester tester, {
  List<WorkTask> tasks = const [],
  List<Map<String, dynamic>> originals = const [],
  List<Map<String, dynamic>> copies = const [],
  List<Map<String, dynamic>> drafts = const [],
  Size size = const Size(393, 1200),
  double textScale = 1,
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  // ignore: invalid_use_of_visible_for_testing_member
  SharedPreferences.setMockInitialValues({});
  final unexpected = <String>[];
  final opened = <String>[];
  final api = fixture.PluginSurfaceApi(unexpected);
  final state = fixture.PluginSurfaceState(api)..tasks = tasks;
  state.accountHistory.clouds = buildSessionFeed(tasks);
  for (final directory in [
    (sync: state.accountHistory.originals, rows: originals),
    (sync: state.accountConversations, rows: copies),
  ]) {
    await directory.sync.refresh(
      isCurrent: () => true,
      load: ({required after, required limit}) async => {
        'items': directory.rows,
        'cursor': directory.rows.length,
        'hasMore': false,
      },
    );
  }
  final preferences = MobileDisplayPreferences(persist: false);
  addTearDown(() {
    expect(unexpected, isEmpty);
    preferences.dispose();
    state.dispose();
    api.client.close();
  });
  await tester.pumpWidget(
    MobileDisplayScope(
      preferences: preferences,
      child: MobileScope(
        state: state,
        child: MaterialApp(
          theme: withMobileSurfacePalette(
            SoduWorkTheme.light(
              preferences.apply(const SoduWorkBrandTheme(), Brightness.light),
            ),
            neutral: true,
          ),
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(
              context,
            ).copyWith(textScaler: TextScaler.linear(textScale)),
            child: child!,
          ),
          home: Scaffold(
            body: ConversationDrawer(
              state: state,
              dark: false,
              onNew: () {},
              onTheme: () {},
              onDestination: (_) {},
              onResource: (_) {},
              onEntry: (entry) => opened.add('task:${entry.task.id}'),
              onAccountEntry: (entry) => opened.add('account:${entry.id}'),
              workCards: drafts,
              onWorkCard: (card) => opened.add('draft:${card['id']}'),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
  return opened;
}

Finder _tile(String title) => find.byWidgetPredicate(
  (widget) => widget is ConversationHistoryTile && widget.title == title,
);

Finder _source(IconData sourceIcon) => find.byWidgetPredicate(
  (widget) =>
      widget is ConversationSourceIcon && widget.sourceIcon == sourceIcon,
);

Future<void> _show(WidgetTester tester, String title) async {
  await tester.scrollUntilVisible(
    _tile(title),
    180,
    scrollable: find.byType(Scrollable).first,
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('screen readers receive the full title behind a short preview', (
    tester,
  ) async {
    const title = '名称：交付评审。请核对第二阶段的完整材料';
    final opened = await _mount(tester, tasks: [_task('review', title)]);
    await _show(tester, title);
    final semantics = tester.ensureSemantics();
    try {
      await tester.pump();
      final node = tester.getSemantics(_tile(title));
      expect(node.label, contains(title));
      expect(node.value, contains('云端会话'));
    } finally {
      semantics.dispose();
    }
    expect(find.text('交付评审'), findsOneWidget);
    await tester.tap(find.text('交付评审'));
    expect(opened, ['task:review']);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
    'completed rows stay quiet while source and status remain accessible',
    (tester) async {
      final opened = await _mount(tester, tasks: [_task('done', '完成的会话')]);
      await _show(tester, '完成的会话');
      expect(find.text('已完成'), findsNothing);
      expect(
        find.descendant(
          of: _tile('完成的会话'),
          matching: _source(CupertinoIcons.cloud),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: _tile('完成的会话'),
          matching: _source(CupertinoIcons.desktopcomputer),
        ),
        findsNothing,
      );
      expect(tester.getSize(_tile('完成的会话')).height, 44);
      expect(tester.getSize(_source(CupertinoIcons.cloud)), const Size(18, 18));
      final title = tester.widget<Text>(find.text('完成的会话'));
      expect(title.maxLines, 1);
      expect(title.style!.fontSize, 14);
      expect(title.style!.fontWeight, FontWeight.w400);
      expect(
        find.descendant(of: _tile('完成的会话'), matching: find.byTooltip('完成的会话')),
        findsNothing,
      );
      final semantics = tester.ensureSemantics();
      try {
        await tester.pump();
        final semanticDetails = tester
            .getSemantics(_tile('完成的会话'))
            .toStringDeep();
        expect(semanticDetails, contains('已完成'));
        expect(semanticDetails, contains('云端会话'));
      } finally {
        semantics.dispose();
      }
      final metadata = find.descendant(
        of: _tile('完成的会话'),
        matching: find.byTooltip('云端会话 · 已完成'),
      );
      expect(metadata, findsOneWidget);
      await tester.longPress(metadata);
      await tester.pumpAndSettle();
      expect(find.text('云端会话 · 已完成'), findsOneWidget);
      expect(opened, isEmpty);
      Tooltip.dismissAllToolTips();
      await tester.pumpAndSettle();
      await tester.tap(find.text('完成的会话'));
      expect(opened, ['task:done']);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  for (final attention in ['blocked', 'stuck']) {
    testWidgets('done plus $attention keeps its existing visible status', (
      tester,
    ) async {
      final task = _task('attention', '需要处理的会话', aiState: attention);
      final opened = await _mount(tester, tasks: [task]);
      await _show(tester, '需要处理的会话');
      expect(task.needsAttention, isTrue);
      expect(
        find.descendant(
          of: _tile('需要处理的会话'),
          matching: find.text(SessionFeedEntry(task).statusLabel),
        ),
        findsOneWidget,
      );
      await tester.tap(find.text('需要处理的会话'));
      expect(opened, ['task:attention']);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    });
  }

  testWidgets(
    'a real device named completed is not mistaken for completion status',
    (tester) async {
      final opened = await _mount(
        tester,
        originals: [
          {
            'id': 'pc-original',
            'title': '电脑原始会话',
            'sourceDeviceName': '已完成',
            'sourceClientId': 'fixture-pc',
            'sourceSessionId': 'fixture-original',
            'messageCount': 2,
            'state': 'idle',
            'revision': 1,
          },
        ],
      );
      await _show(tester, '电脑原始会话');
      expect(
        find.descendant(
          of: _tile('电脑原始会话'),
          matching: _source(CupertinoIcons.desktopcomputer),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: _tile('电脑原始会话'),
          matching: _source(CupertinoIcons.cloud),
        ),
        findsNothing,
      );
      expect(
        find.descendant(of: _tile('电脑原始会话'), matching: find.text('已完成')),
        findsOneWidget,
      );
      expect(find.byTooltip('电脑会话 · 已完成'), findsOneWidget);
      await tester.tap(find.text('电脑原始会话'));
      expect(opened, ['account:pc-original']);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'active draft and read-only rows preserve visible meaning and routes',
    (tester) async {
      final opened = await _mount(
        tester,
        tasks: [
          _task('active', '正在执行的会话', status: 'doing', aiState: 'running'),
        ],
        drafts: [
          {
            'id': 'unsent',
            'title': '尚未发送的草稿',
            'updatedAt': 200,
            'saved': false,
          },
        ],
        copies: [
          {
            'id': 'readonly-copy',
            'title': '只读的本地副本',
            'sourceClientId': 'fixture-pc',
            'sourceSessionId': 'fixture-copy',
            'messageCount': 2,
            'localReplica': true,
            'canContinue': false,
            'state': 'done',
            'revision': 1,
          },
        ],
      );
      await _show(tester, '正在执行的会话');
      expect(find.text('执行中'), findsOneWidget);
      expect(find.text('草稿'), findsOneWidget);
      expect(find.text('只读的本地副本'), findsNothing);
      await tester.tap(find.text('正在执行的会话'));
      await tester.tap(find.text('尚未发送的草稿'));
      await tester.tap(find.byTooltip('会话选项'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('本地历史记录'));
      await tester.pumpAndSettle();
      await _show(tester, '只读的本地副本');
      expect(find.text('本地记录（只读）'), findsOneWidget);
      await tester.tap(find.text('只读的本地副本'));
      expect(opened, ['task:active', 'draft:unsent', 'account:readonly-copy']);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'a title between one and two lines exposes its full text without navigating',
    (tester) async {
      const title = '中等长度的项目讨论纪要与后续行动';
      final opened = await _mount(
        tester,
        tasks: [_task('medium', title)],
        size: const Size(320, 568),
      );
      await _show(tester, title);
      final titleFinder = find.text(title);
      final text = tester.widget<Text>(titleFinder);
      final context = tester.element(titleFinder);
      final width = tester.getSize(titleFinder).width;
      // This boundary used to fit the two-line display without a tooltip.
      for (final lines in [1, 2]) {
        final painter = TextPainter(
          text: TextSpan(text: title, style: text.style),
          maxLines: lines,
          ellipsis: '…',
          textDirection: Directionality.of(context),
          textScaler: MediaQuery.textScalerOf(context),
        )..layout(maxWidth: width);
        expect(painter.didExceedMaxLines, lines == 1);
        painter.dispose();
      }
      expect(text.maxLines, 1);
      expect(tester.getSize(_tile(title)).height, 44);
      await tester.longPress(titleFinder);
      await tester.pumpAndSettle();
      expect(find.text(title), findsNWidgets(2));
      expect(opened, isEmpty);
      Tooltip.dismissAllToolTips();
      await tester.pumpAndSettle();
      await tester.tap(find.text(title));
      expect(opened, ['task:medium']);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'narrow large text retains the complete title and reachable navigation',
    (tester) async {
      const title = '跨团队项目交付验收资料与关键变更说明整理，保留原始材料、讨论记录和后续行动安排';
      final opened = await _mount(
        tester,
        tasks: [_task('long', title)],
        size: const Size(320, 568),
        textScale: 2,
      );
      await _show(tester, title);
      await tester.longPress(find.text(title));
      await tester.pumpAndSettle();
      expect(find.text(title), findsNWidgets(2));
      expect(opened, isEmpty);
      Tooltip.dismissAllToolTips();
      await tester.pumpAndSettle();
      await tester.tap(find.text(title));
      expect(opened, ['task:long']);
      expect(
        tester.getRect(find.byTooltip('新对话')).bottom,
        lessThanOrEqualTo(568),
      );
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
