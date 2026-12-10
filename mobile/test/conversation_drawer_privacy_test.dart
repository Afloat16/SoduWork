import 'dart:convert';
import 'package:soduwork_mobile/state/session_feed.dart';
import 'package:soduwork_mobile/core/conversation_projects.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/conversation_drawer.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));
  testWidgets(
    'PC requirement deletion removes its row without reviving a draft',
    (tester) async {
      tester.view.physicalSize = const Size(393, 1400);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final state = MobileState();
      state.api = _ProjectsApi(state);
      addTearDown(state.dispose);
      state.enrollment = const EnrollmentState(
        active: true,
        deviceId: 'phone',
        deviceName: 'Phone',
        authState: 'active',
        ownerUserId: 'alice',
      );
      final task = WorkTask.fromJson({
        'id': 'requirement',
        'title': 'Requirement execution',
        'origin': 'local',
        'createdBy': 'alice',
        'hasExecutionHistory': true,
        'canViewExecution': true,
        'workRouting': {
          'executionContext': {
            'runner': {'clientId': 'pc'},
          },
        },
      });
      state.tasks = [task];
      Future<void> render() async {
        state.accountHistory.clouds = buildPersonalConversationFeed(
          state.tasks,
          ownerUserId: state.enrollment?.ownerUserId ?? '',
        ).where((r) => r.isCloudConversation).toList();
        await tester.pumpWidget(
          MaterialApp(
            theme: SoduWorkTheme.light(),
            home: Scaffold(
              body: ConversationDrawer(
                state: state,
                dark: false,
                onNew: () {},
                onTheme: () {},
                onDestination: (_) {},
                onEntry: (_) {},
                workCards: const [
                  {
                    'id': 'linked',
                    'taskId': 'requirement',
                    'title': 'Old work card',
                  },
                  {'id': 'draft', 'title': 'AUTO-PAUSE draft'},
                ],
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
      }

      Future<void> update(
        int revision, {
        bool deleted = false,
        bool archived = false,
      }) => state.accountConversations.refresh(
        isCurrent: () => true,
        load: ({required after, required limit}) async => {
          'items': [
            {
              'id': 'copy',
              'taskProjectionId': 'requirement',
              'localReplica': true,
              'title': 'PC copy',
              'revision': revision,
              'deleted': deleted,
              'archived': archived,
            },
          ],
          'cursor': revision,
          'hasMore': false,
        },
      );
      await render();
      expect(find.text('Requirement execution'), findsNothing);
      expect(find.text('Old work card'), findsNothing);
      expect(find.text('AUTO-PAUSE draft'), findsOneWidget);
      await update(1);
      await render();
      expect(find.text('Requirement execution'), findsNothing);
      expect(find.text('PC copy'), findsNothing);
      await tester.tap(find.byTooltip('会话选项'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('本地历史记录'));
      await tester.pumpAndSettle();
      expect(find.text('PC copy'), findsOneWidget);
      await update(2, archived: true);
      await render();
      expect(find.text('Requirement execution'), findsNothing);
      await tester.tap(find.byTooltip('会话选项'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('已归档').last);
      await tester.pumpAndSettle();
      expect(find.text('PC copy'), findsOneWidget);
      await update(3, deleted: true);
      await render();
      expect(find.text('PC copy'), findsNothing);
      await tester.tap(find.byTooltip('会话选项'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('返回最近会话').last);
      await tester.pumpAndSettle();
      expect(find.text('Requirement execution'), findsNothing);
      expect(find.text('Old work card'), findsNothing);
      expect(find.text('AUTO-PAUSE draft'), findsOneWidget);
      expect(state.tasks.single, same(task));
      expect(state.requirementTasks.single, same(task));
      expect(tester.takeException(), isNull);
    },
  );
  testWidgets('PC archive and restore preserve the accessible cloud original', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(393, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final state = MobileState();
    state.api = _ProjectsApi(state);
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
        'id': 'pc-task',
        'title': 'PC-1109',
        'origin': 'cloud-conversation',
        'createdBy': 'alice',
      }),
    ];
    Future<void> update(bool archived, int revision) =>
        state.accountConversations.refresh(
          isCurrent: () => true,
          load: ({required after, required limit}) async => {
            'items': [
              {
                'id': 'copy',
                'sourceSessionId': 'copy-local',
                'taskProjectionId': 'pc-task',
                'localReplica': true,
                'archived': archived,
                'title': 'PC-1109',
                'revision': revision,
              },
            ],
            'cursor': revision,
            'hasMore': false,
          },
        );
    Widget drawer() => MaterialApp(
      theme: SoduWorkTheme.light(),
      home: Scaffold(
        body: ConversationDrawer(
          state: state,
          dark: false,
          onNew: () {},
          onTheme: () {},
          onDestination: (_) {},
          onEntry: (_) {},
        ),
      ),
    );
    Future<void> toggle(String label) async {
      await tester.tap(find.byTooltip('会话选项'));
      await tester.pumpAndSettle();
      await tester.tap(find.text(label).last);
      await tester.pumpAndSettle();
    }

    await update(false, 1);
    state.accountHistory.clouds = buildPersonalConversationFeed(
      state.tasks,
      ownerUserId: state.enrollment?.ownerUserId ?? '',
    ).where((r) => r.isCloudConversation).toList();
    await tester.pumpWidget(drawer());
    await tester.pumpAndSettle();
    expect(find.text('PC-1109'), findsOneWidget);
    await update(true, 2);
    state.accountHistory.clouds = buildPersonalConversationFeed(
      state.tasks,
      ownerUserId: state.enrollment?.ownerUserId ?? '',
    ).where((r) => r.isCloudConversation).toList();
    await tester.pumpWidget(drawer());
    await tester.pumpAndSettle();
    // Main's device-local contract keeps the remote original in recent chats.
    expect(find.text('PC-1109'), findsOneWidget);
    await toggle('本地历史记录');
    await toggle('已归档');
    expect(find.text('PC-1109'), findsOneWidget);
    await update(false, 3);
    state.accountHistory.clouds = buildPersonalConversationFeed(
      state.tasks,
      ownerUserId: state.enrollment?.ownerUserId ?? '',
    ).where((r) => r.isCloudConversation).toList();
    await tester.pumpWidget(drawer());
    await tester.pumpAndSettle();
    expect(find.text('PC-1109'), findsNothing);
    await toggle('返回最近会话');
    expect(find.text('PC-1109'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
  testWidgets('recent conversations follow directory activity timestamps', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(393, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final state = MobileState();
    state.api = _ProjectsApi(state);
    addTearDown(state.dispose);
    state.enrollment = const EnrollmentState(
      active: true,
      deviceId: 'phone',
      deviceName: 'Phone',
      authState: 'active',
      ownerUserId: 'alice',
    );
    Future<void> update(int revision) => state.accountConversations.refresh(
      isCurrent: () => true,
      load: ({required after, required limit}) async => {
        'items': [
          for (var i = 0; i < 2; i++)
            {
              'id': 'account-$i',
              'title': i == 0 ? '较早会话' : '较新会话',
              'sourceSessionId': 'native-$i',
              'messageCount': 2,
              'createdAt': '2026-11-0${i + 1}T00:00:00Z',
              'updatedAt': i == 0 && revision > 0
                  ? '2026-11-06T00:00:00Z'
                  : '2026-11-0${i + 1}T00:00:00Z',
              'revision': revision + i + 1,
            },
        ],
        'cursor': revision + 2,
        'hasMore': false,
      },
    );
    Widget drawer() => MaterialApp(
      theme: SoduWorkTheme.light(),
      home: Scaffold(
        body: ConversationDrawer(
          state: state,
          dark: false,
          onNew: () {},
          onTheme: () {},
          onDestination: (_) {},
          onEntry: (_) {},
        ),
      ),
    );
    await update(0);
    state.accountHistory.clouds = buildPersonalConversationFeed(
      state.tasks,
      ownerUserId: state.enrollment?.ownerUserId ?? '',
    ).where((r) => r.isCloudConversation).toList();
    await tester.pumpWidget(drawer());
    await tester.pumpAndSettle();
    expect(
      tester.getTopLeft(find.text('较新会话')).dy,
      lessThan(tester.getTopLeft(find.text('较早会话')).dy),
    );
    await update(2);
    state.accountHistory.clouds = buildPersonalConversationFeed(
      state.tasks,
      ownerUserId: state.enrollment?.ownerUserId ?? '',
    ).where((r) => r.isCloudConversation).toList();
    await tester.pumpWidget(drawer());
    await tester.pumpAndSettle();
    expect(
      tester.getTopLeft(find.text('较新会话')).dy,
      greaterThan(tester.getTopLeft(find.text('较早会话')).dy),
    );
  });
  testWidgets(
    'local task records and empty records retain their own identities',
    (tester) async {
      tester.view.physicalSize = const Size(393, 1400);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final state = MobileState();
      state.api = _ProjectsApi(state);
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
          'id': 'requirement',
          'title': '交付验收',
          'origin': 'local',
          'createdBy': 'alice',
          'hasExecutionHistory': true,
          'canViewExecution': true,
          'workRouting': {
            'executionContext': {
              'runner': {'clientId': 'pc'},
            },
          },
        }),
      ];
      await state.accountConversations.refresh(
        isCurrent: () => true,
        load: ({required after, required limit}) async => {
          'items': [
            {
              'id': 'projection',
              'sourceSessionId': 'native-task',
              'taskProjectionId': 'requirement',
              'localReplica': true,
              'title': '投影',
              'messageCount': 0,
              'state': 'idle',
              'revision': 1,
            },
            {
              'id': 'empty',
              'sourceSessionId': 'native-empty',
              'title': '空占位',
              'messageCount': 0,
              'state': 'idle',
              'revision': 2,
            },
            {
              'id': 'namesake',
              'sourceSessionId': 'native-chat',
              'title': '交付验收',
              'messageCount': 2,
              'revision': 3,
            },
            {'id': 'unknown', 'title': '旧版本记录', 'state': 'idle', 'revision': 4},
            {
              'id': 'running',
              'title': '仍在生成',
              'messageCount': 0,
              'state': 'responding',
              'revision': 5,
            },
          ],
          'cursor': 5,
          'hasMore': false,
        },
      );
      final store = ConversationProjects(state.endpoint.baseUrl, 'alice');
      await store.save('交付项目');
      await store.assign((await store.read()).single.id, [
        'account:projection',
      ]);
      String opened = '';
      state.accountHistory.clouds = buildPersonalConversationFeed(
        state.tasks,
        ownerUserId: state.enrollment?.ownerUserId ?? '',
      ).where((r) => r.isCloudConversation).toList();
      await tester.pumpWidget(
        MaterialApp(
          theme: SoduWorkTheme.light(),
          home: Scaffold(
            body: ConversationDrawer(
              state: state,
              dark: false,
              onNew: () {},
              onTheme: () {},
              onDestination: (_) {},
              onEntry: (entry) => opened = entry.task.id,
              onAccountEntry: (entry) => opened = entry.id,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('投影'), findsNothing);
      expect(find.text('空占位'), findsNothing);
      expect(find.text('交付验收'), findsOneWidget);
      expect(find.text('旧版本记录'), findsOneWidget);
      expect(find.text('仍在生成'), findsOneWidget);
      await tester.tap(find.text('交付验收').last);
      expect(opened, 'namesake');
      await tester.tap(find.byTooltip('会话选项'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('本地历史记录'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('投影'));
      expect(opened, 'projection');
      expect(tester.takeException(), isNull);
    },
  );
  for (final copiedProjection in [false, true]) {
    testWidgets(
      'projects expand exact conversations without duplicate recent rows and update live (copy: $copiedProjection)',
      (tester) async {
        tester.view.physicalSize = const Size(320, 1100);
        tester.view.devicePixelRatio = 1;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);
        final state = MobileState();
        state.api = _ProjectsApi(state);
        state.phase = MobilePhase.ready;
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
            'id': 'one',
            'title': '项目里的对话',
            'origin': 'cloud-conversation',
            'createdBy': 'alice',
            'createdAt': 100,
          }),
        ];
        final store = ConversationProjects(state.endpoint.baseUrl, 'alice');
        await store.save('项目一');
        final project = (await store.read()).single;
        await store.assign(project.id, [
          copiedProjection
              ? 'member:${base64Url.encode(utf8.encode(jsonEncode({'client': 'pc-a', 'session': 'cloud-sync-original'})))}'
              : 'account:mirror',
        ]);
        await state.accountConversations.refresh(
          isCurrent: () => true,
          load: ({required after, required limit}) async => {
            'items': [
              {
                'id': 'mirror',
                'sourceSessionId': copiedProjection
                    ? 'copy-hash'
                    : 'cloud-task:one',
                if (copiedProjection) ...{
                  'sourceClientId': 'pc-a',
                  'taskProjectionId': 'one',
                  'localReplica': true,
                  'canContinue': false,
                  'projectSourceSessionId': 'cloud-sync-original',
                },
                'title': '重复投影',
                'revision': 1,
              },
            ],
            'cursor': 1,
            'hasMore': false,
          },
        );
        String opened = '';
        Widget drawer() => MaterialApp(
          theme: SoduWorkTheme.light(),
          home: Scaffold(
            body: ConversationDrawer(
              state: state,
              dark: false,
              onNew: () {},
              onTheme: () {},
              onDestination: (_) {},
              onResource: (_) {},
              onEntry: (entry) => opened = entry.task.id,
              workCards: const [
                {
                  'id': 'receipt',
                  'title': '保存的需求',
                  'saved': true,
                  'updatedAt': 200,
                },
              ],
            ),
          ),
        );
        state.accountHistory.clouds = buildPersonalConversationFeed(
          state.tasks,
          ownerUserId: state.enrollment?.ownerUserId ?? '',
        ).where((r) => r.isCloudConversation).toList();
        await tester.pumpWidget(drawer());
        await tester.pumpAndSettle();
        await tester.ensureVisible(find.text('项目一'));
        expect(find.text('项目里的对话'), findsOneWidget);
        expect(find.byTooltip('操作会话'), findsNothing);
        await tester.longPress(find.text('项目里的对话'));
        await tester.pumpAndSettle();
        expect(find.text('移动到…'), findsNothing);
        expect(find.text('归档会话'), findsNothing);
        expect(
          tester.getTopLeft(find.text('项目里的对话')).dy,
          lessThan(tester.getTopLeft(find.text('最近会话')).dy),
        );
        expect(find.text('重复投影'), findsNothing);
        expect(find.text('本机工作记录'), findsNothing);
        await tester.tap(find.text('项目里的对话'));
        expect(opened, 'one');
        await tester.tap(find.text('项目一'));
        await tester.pumpAndSettle();
        expect(find.text('项目里的对话'), findsNothing);
        await tester.tap(find.text('项目一'));
        await tester.pumpAndSettle();
        expect(find.text('项目里的对话'), findsOneWidget);
        await store.assign(project.id, []);
        await tester.pumpAndSettle();
        expect(find.text('保存的需求'), findsNothing);
        await tester.ensureVisible(find.text('项目里的对话'));
        expect(find.text('项目里的对话'), findsOneWidget);
        expect(find.byTooltip('操作会话'), findsNothing);
        expect(tester.takeException(), isNull);
        state.enrollment = const EnrollmentState(
          active: true,
          deviceId: 'other',
          deviceName: 'Other',
          authState: 'active',
          ownerUserId: 'bob',
        );
        state.tasks = [];
        state.accountHistory.clouds = buildPersonalConversationFeed(
          state.tasks,
          ownerUserId: state.enrollment?.ownerUserId ?? '',
        ).where((r) => r.isCloudConversation).toList();
        await tester.pumpWidget(drawer());
        await tester.pumpAndSettle();
        expect(find.text('项目一'), findsNothing);
      },
    );
  }

  testWidgets(
    'history keeps distinct namesakes and opens the live cloud entry',
    (tester) async {
      tester.view.physicalSize = const Size(393, 852);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final state = MobileState();
      state.api = _ProjectsApi(state);
      addTearDown(state.dispose);
      state.enrollment = EnrollmentState(
        active: true,
        deviceId: 'phone',
        deviceName: 'Phone',
        authState: 'active',
        ownerUserId: 'alice',
      );
      state.tasks = [
        WorkTask.fromJson({
          'id': 'one',
          'title': '验收会话。完整指令',
          'origin': 'cloud-conversation',
          'createdBy': 'alice',
          'workRouting': {
            'cloudConversation': {'sessionId': 'cloud-pc-one'},
          },
        }),
      ];
      await state.accountConversations.refresh(
        isCurrent: () => true,
        load: ({required after, required limit}) async => {
          'items': [
            {
              'id': 'mirror',
              'sourceSessionId': 'cloud-task:one',
              'title': '重复投影',
              'revision': 1,
            },
            {
              'id': 'other',
              'sourceSessionId': 'another-session',
              'title': '验收会话。完整指令',
              'sourceDeviceName': '测试电脑',
              'revision': 2,
            },
            {
              'id': 'pc-mirror',
              'sourceSessionId': 'cloud-pc-one',
              'title': 'PC mirror',
              'revision': 3,
            },
            {
              'id': 'downloaded-copy',
              'sourceSessionId': 'copy-local-id',
              'taskProjectionId': 'one',
              'title': 'Downloaded mirror',
              'localReplica': true,
              'revision': 4,
            },
            {
              'id': 'orphan-copy',
              'sourceSessionId': 'copy-orphan-id',
              'taskProjectionId': 'missing-original',
              'title': 'Retained local history',
              'localReplica': true,
              'revision': 5,
            },
          ],
          'cursor': 5,
          'hasMore': false,
        },
      );
      String opened = '';
      state.accountHistory.clouds = buildPersonalConversationFeed(
        state.tasks,
        ownerUserId: state.enrollment?.ownerUserId ?? '',
      ).where((r) => r.isCloudConversation).toList();
      await tester.pumpWidget(
        MaterialApp(
          theme: SoduWorkTheme.light(),
          home: Scaffold(
            body: ConversationDrawer(
              state: state,
              dark: false,
              onNew: () {},
              onDestination: (_) {},
              onTheme: () {},
              onEntry: (entry) => opened = entry.task.id,
              onAccountEntry: (entry) => opened = entry.id,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('重复投影'), findsNothing);
      expect(find.text('PC mirror'), findsNothing);
      expect(find.text('Downloaded mirror'), findsNothing);
      expect(find.text('Retained local history'), findsNothing);
      expect(find.text('验收会话'), findsNWidgets(2));
      await tester.tap(find.text('验收会话').first);
      expect(opened, 'one');
      await tester.tap(find.text('验收会话').last);
      expect(opened, 'other');
      expect(find.text('测试电脑'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'personal sidebar never uses visible team tasks as chat history and changes with account',
    (tester) async {
      final state = MobileState();
      state.api = _ProjectsApi(state);
      addTearDown(state.dispose);
      state.tasks = [
        WorkTask.fromJson({
          'id': 'alice-chat',
          'title': 'Alice个人工作会话',
          'origin': 'cloud-conversation',
          'createdBy': 'alice',
          'ownerClientId': 'alice-pc',
        }),
        WorkTask.fromJson({
          'id': 'bob-chat',
          'title': 'Bob私有工作会话',
          'origin': 'cloud-conversation',
          'createdBy': 'bob',
          'ownerClientId': 'bob-pc',
        }),
        WorkTask.fromJson({
          'id': 'public',
          'title': '组织公开的工作需求',
          'origin': 'team-inbox',
          'createdBy': 'alice',
        }),
        WorkTask.fromJson({
          'id': 'unknown',
          'title': '无归属的旧会话',
          'origin': 'cloud-conversation',
        }),
      ];
      Future<void> show(String owner) async {
        state.enrollment = EnrollmentState(
          active: true,
          deviceId: 'phone',
          deviceName: 'Phone',
          authState: 'active',
          ownerUserId: owner,
        );
        state.accountHistory.clouds = buildPersonalConversationFeed(
          state.tasks,
          ownerUserId: state.enrollment?.ownerUserId ?? '',
        ).where((r) => r.isCloudConversation).toList();
        await tester.pumpWidget(
          MaterialApp(
            theme: SoduWorkTheme.light(),
            home: Scaffold(
              body: ConversationDrawer(
                state: state,
                dark: false,
                onNew: () {},
                onDestination: (_) {},
                onEntry: (_) {},
                onTheme: () {},
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
      }

      await show('alice');
      expect(find.text('Alice个人工作会话'), findsOneWidget);
      expect(find.text('Bob私有工作会话'), findsNothing);
      expect(find.text('组织公开的工作需求'), findsNothing);
      expect(find.text('无归属的旧会话'), findsNothing);
      await show('bob');
      expect(find.text('Alice个人工作会话'), findsNothing);
      expect(find.text('Bob私有工作会话'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );
}

class _ProjectsApi extends SoduWorkApi {
  final MobileState state;
  _ProjectsApi(this.state)
    : super(store: DeviceStore(), endpoint: state.endpoint);
  @override
  Future<Map<String, dynamic>> conversationProjects() async => {
    'items': [
      for (final row in await ConversationProjects(
        state.endpoint.baseUrl,
        state.enrollment?.ownerUserId ?? '',
      ).read())
        {...row.toJson(), 'revision': 1},
    ],
  };
}
