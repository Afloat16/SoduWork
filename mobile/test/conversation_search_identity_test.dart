import 'package:soduwork_mobile/state/session_feed.dart';
import 'package:flutter/cupertino.dart' show CupertinoIcons;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/screens/conversation_search.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'package:soduwork_mobile/ui/conversation_source_icon.dart';

class _SearchState extends MobileState {
  int taskReads = 0;
  int retries = 0;

  @override
  List<WorkTask> get tasks {
    taskReads++;
    return super.tasks;
  }

  void updateDirectory({
    List<SessionFeedEntry> clouds = const [],
    String error = '',
    bool loading = false,
  }) {
    accountHistory.clouds = clouds;
    accountHistory.error = error;
    accountHistory.loading = loading;
    notifyListeners();
  }

  @override
  Future<void> loadAccountConversations() async {
    retries++;
    updateDirectory(
      clouds: [
        SessionFeedEntry(
          WorkTask.fromJson({
            'id': 'cloud',
            'title': '云端报价',
            'origin': 'cloud-conversation',
          }),
        ),
      ],
    );
  }
}

Future<void> _showSearch(WidgetTester tester, _SearchState state) async {
  addTearDown(state.dispose);
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = const Size(320, 568);
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(
    MaterialApp(
      theme: SoduWorkTheme.light(),
      home: MobileScope(state: state, child: const ConversationSearch()),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'narrow search rows retain distinct sources and the full accessible title',
    (tester) async {
      const title = '报价单第九次修订的完整说明以及所有需要核对的附件文件名称与结算要求';
      final state = _SearchState();
      state.tasks = [
        WorkTask.fromJson({'id': 'work', 'title': '报价任务'}),
      ];
      await state.accountConversations.refresh(
        isCurrent: () => true,
        load: ({required after, required limit}) async => {
          'items': [
            {
              'id': 'copy',
              'sourceClientId': 'pc',
              'sourceDeviceName': 'Desk A',
              'title': title,
              'localReplica': true,
              'canContinue': false,
              'revision': 1,
            },
          ],
          'cursor': 1,
          'hasMore': false,
        },
      );
      state.updateDirectory(
        clouds: [
          for (final entry in [
            ('电脑报价', 'work-computer'),
            ('云端报价', 'cloud'),
            ('未知来源报价', ''),
          ])
            SessionFeedEntry(
              WorkTask.fromJson({
                'id': entry.$1,
                'title': entry.$1,
                'origin': 'cloud-conversation',
                'ai': {'runnerKind': entry.$2},
              }),
            ),
        ],
      );
      await _showSearch(tester, state);
      await tester.enterText(
        find.byKey(const Key('conversation-search-input')),
        '报价',
      );
      await tester.pumpAndSettle();
      for (final (name, icon) in [
        (title, CupertinoIcons.desktopcomputer),
        ('电脑报价', CupertinoIcons.desktopcomputer),
        ('云端报价', CupertinoIcons.cloud),
        ('未知来源报价', CupertinoIcons.chat_bubble_text),
        ('报价任务', CupertinoIcons.folder),
      ]) {
        final row = find.widgetWithText(ListTile, name);
        final source = find.descendant(
          of: row,
          matching: find.byType(ConversationSourceIcon),
        );
        expect(tester.widget<ConversationSourceIcon>(source).sourceIcon, icon);
        expect(tester.getSize(row).height, greaterThanOrEqualTo(48));
      }
      expect(find.text('本地记录（只读） · Desk A'), findsOneWidget);
      expect(tester.widget<Text>(find.text(title)).maxLines, 1);
      expect(find.byTooltip(title), findsOneWidget);
      expect(
        find.bySemanticsLabel(RegExp(RegExp.escape(title))),
        findsOneWidget,
      );
    },
  );

  testWidgets(
    'an account directory failure stays retryable while the PC directory is healthy',
    (tester) async {
      final state = _SearchState();
      state.updateDirectory(loading: true);
      await _showSearch(tester, state);
      await tester.enterText(
        find.byKey(const Key('conversation-search-input')),
        '报价',
      );
      await tester.pumpAndSettle();
      expect(find.text('正在同步会话…'), findsOneWidget);
      expect(find.text('无结果'), findsNothing);
      expect(find.text('新对话'), findsNothing);
      state.accountHistory.originals.hasMore = true;
      state.updateDirectory();
      await tester.pumpAndSettle();
      expect(find.text('加载更多会话'), findsOneWidget);
      expect(find.text('无结果'), findsNothing);
      state.accountHistory.originals.hasMore = false;
      state.updateDirectory(error: '账号历史暂时不可用');
      await tester.pumpAndSettle();
      expect(find.text('账号历史暂时不可用'), findsOneWidget);
      expect(find.text('无结果'), findsNothing);
      expect(find.text('新对话'), findsNothing);
      await tester.tap(find.widgetWithText(TextButton, '重试'));
      await tester.pumpAndSettle();
      expect(state.retries, 1);
      expect(find.text('云端报价'), findsOneWidget);
      expect(find.text('账号历史暂时不可用'), findsNothing);
    },
  );

  testWidgets('typing reuses the search catalog until a directory update', (
    tester,
  ) async {
    final state = _SearchState();
    state.tasks = [
      WorkTask.fromJson({'id': 'work', 'title': '历史报价'}),
    ];
    await _showSearch(tester, state);
    expect(state.taskReads, 0);
    final input = find.byKey(const Key('conversation-search-input'));
    await tester.enterText(input, '报');
    await tester.pumpAndSettle();
    expect(find.text('历史报价'), findsOneWidget);
    final firstReads = state.taskReads;
    expect(firstReads, greaterThan(0));
    await tester.enterText(input, '报价');
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(TextButton, '会话'));
    await tester.pumpAndSettle();
    expect(find.text('历史报价'), findsNothing);
    expect(state.taskReads, firstReads);
    state.updateDirectory(
      clouds: [
        SessionFeedEntry(
          WorkTask.fromJson({
            'id': 'fresh',
            'title': '新的报价',
            'origin': 'cloud-conversation',
          }),
        ),
      ],
    );
    await tester.pumpAndSettle();
    expect(find.text('新的报价'), findsOneWidget);
    expect(state.taskReads, greaterThan(firstReads));
  });

  testWidgets('search opens the canonical cloud task and preserves namesakes', (
    tester,
  ) async {
    final state = MobileState();
    addTearDown(state.dispose);
    state.enrollment = const EnrollmentState(
      active: true,
      deviceId: 'phone',
      deviceName: 'Phone',
      authState: 'active',
      ownerUserId: 'alice',
    );
    state.tasks = [
      WorkTask.fromJson({
        'id': 'task-n2',
        'title': 'N2 shared title',
        'note': 'Live cloud conversation',
        'origin': 'cloud-conversation',
        'createdBy': 'alice',
        'workRouting': {
          'cloudConversation': {'sessionId': 'cloud-pc-session'},
        },
      }),
      WorkTask.fromJson({
        'id': 'foreign',
        'title': 'N2 private task',
        'origin': 'cloud-conversation',
        'createdBy': 'bob',
        'workRouting': {
          'cloudConversation': {'sessionId': 'different-visible-session'},
        },
      }),
    ];
    await state.accountConversations.refresh(
      isCurrent: () => true,
      load: ({required after, required limit}) async => {
        'items': [
          {
            'id': 'pc-copy',
            'sourceSessionId': 'cloud-pc-session',
            'title': 'N2 PC mirror',
            'revision': 1,
          },
          {
            'id': 'legacy-copy',
            'sourceSessionId': 'cloud-task:task-n2',
            'title': 'N2 legacy mirror',
            'revision': 2,
          },
          {
            'id': 'namesake',
            'sourceSessionId': 'different-visible-session',
            'title': 'N2 shared title',
            'sourceDeviceName': 'Other PC',
            'revision': 3,
          },
          {
            'id': 'archive',
            'sourceSessionId': 'cloud-pc-session',
            'title': 'N2 archived copy',
            'archived': true,
            'revision': 4,
          },
          {
            'id': 'downloaded-copy',
            'sourceSessionId': 'copy-local-id',
            'taskProjectionId': 'task-n2',
            'title': 'N2 downloaded mirror',
            'localReplica': true,
            'revision': 5,
          },
          {
            'id': 'orphan-copy',
            'sourceSessionId': 'copy-orphan-id',
            'taskProjectionId': 'missing-original',
            'title': 'N2 retained history',
            'localReplica': true,
            'revision': 6,
          },
          {
            'id': 'unsent-review',
            'sourceSessionId': 'native-review-draft',
            'title': 'N2 unsent review',
            'localReplica': true,
            'messageCount': 0,
            'state': 'idle',
            'revision': 7,
          },
        ],
        'cursor': 7,
        'hasMore': false,
      },
    );
    ConversationSearchSelection? selected;
    state.accountHistory.clouds = buildPersonalConversationFeed(
      state.tasks,
      ownerUserId: state.enrollment?.ownerUserId ?? '',
    ).where((r) => r.isCloudConversation).toList();
    await tester.pumpWidget(
      MaterialApp(
        theme: SoduWorkTheme.light(),
        home: MobileScope(
          state: state,
          child: Builder(
            builder: (context) => TextButton(
              onPressed: () async {
                selected = await showConversationSearch(context);
              },
              child: const Text('open'),
            ),
          ),
        ),
      ),
    );
    Future<void> search() async {
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const Key('conversation-search-input')),
        'N2',
      );
      await tester.pumpAndSettle();
    }

    await search();
    expect(find.text('N2 PC mirror'), findsNothing);
    expect(find.text('N2 unsent review'), findsOneWidget);
    expect(find.text('N2 legacy mirror'), findsNothing);
    expect(find.text('N2 downloaded mirror'), findsNothing);
    expect(find.text('N2 retained history'), findsOneWidget);
    expect(find.text('N2 private task'), findsNothing);
    expect(find.text('N2 archived copy'), findsNothing);
    expect(find.text('N2 shared title'), findsNWidgets(2));
    await tester.tap(find.text('云端 · Live cloud conversation'));
    await tester.pumpAndSettle();
    expect(selected?.task?.task.id, 'task-n2');
    expect(selected?.account, isNull);
    await search();
    await tester.tap(find.text('本人 PC · Other PC'));
    await tester.pumpAndSettle();
    expect(selected?.account?.id, 'namesake');
    expect(selected?.task, isNull);
    await state.accountConversations.refresh(
      isCurrent: () => true,
      load: ({required after, required limit}) async => {
        'items': [
          {
            'id': 'downloaded-copy',
            'sourceSessionId': 'copy-local-id',
            'taskProjectionId': 'task-n2',
            'title': 'N2 downloaded mirror',
            'localReplica': true,
            'archived': true,
            'revision': 8,
          },
        ],
        'cursor': 8,
        'hasMore': false,
      },
    );
    await search();
    // Archiving a downloaded copy cannot hide its independently accessible original.
    expect(find.text('云端 · Live cloud conversation'), findsOneWidget);
    expect(find.text('N2 PC mirror'), findsNothing);
    expect(find.text('N2 legacy mirror'), findsNothing);
    expect(find.text('N2 downloaded mirror'), findsNothing);
    await tester.tap(find.text('N2 retained history'));
    await tester.pumpAndSettle();
    expect(selected?.account?.id, 'orphan-copy');
    expect(tester.takeException(), isNull);
  });
}
