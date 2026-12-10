import 'package:soduwork_mobile/state/session_feed.dart';
import 'dart:convert';
import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/core/conversation_projects.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/screens/projects_screen.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/conversation_drawer.dart';
import 'package:soduwork_mobile/ui/mobile_sidebar_surface.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'account_conversation_screen_test.dart' as fixture;

class _Pc {
  final projects = <Map<String, dynamic>>[];
  final projectWrites = <Map<String, dynamic>>[];
  final calls = <Map<String, dynamic>>[];
  int revision = 1;
  int projectReads = 0;
  bool directoryUnavailable = false;
  Future<void> Function()? beforeProjectRead;
  bool archived = false, deleted = false;
  late MobileState state;
  Future<void> init() async {
    state = await fixture.ready(
      MockClient((request) async {
        if (request.url.path.endsWith('/conversation-projects')) {
          projectReads++;
          await beforeProjectRead?.call();
          return fixture.json({'items': projects});
        }
        if (request.url.path.contains('/conversation-projects/')) {
          final body = jsonDecode(request.body) as Map<String, dynamic>;
          projectWrites.add(body);
          final index = projects.indexWhere(
            (p) => p['id'] == request.url.pathSegments.last,
          );
          final saved = <String, dynamic>{
            if (index >= 0) ...projects[index],
            'id': request.url.pathSegments.last,
            if (index < 0) 'chatIds': <String>[],
            ...body,
            'revision': (body['revision'] as int) + 1,
          };
          if (index >= 0) {
            projects[index] = saved;
          } else {
            projects.add(saved);
          }
          return fixture.json(saved);
        }
        if (request.url.path.endsWith('/account-conversations')) {
          if (directoryUnavailable) throw const ApiFailure('目录暂不可用');
          return fixture.json({'items': [], 'cursor': 0, 'hasMore': false});
        }
        if (request.url.path.endsWith('/cloud-conversations')) {
          return fixture.json({
            'chats': [
              for (final task in state.tasks.where(
                (t) => t.origin == 'cloud-conversation',
              ))
                {
                  'id': 'cloud-task:${task.id}',
                  'taskId': task.id,
                  'title': task.title,
                  'state': 'done',
                },
            ],
            'hasMore': false,
          });
        }
        final body = jsonDecode(request.body) as Map<String, dynamic>;
        final args = Map<String, dynamic>.from(body['args'] as Map);
        if (args['action'] != 'list') {
          calls.add(args);
          return fixture.json({'ok': true});
        }
        return fixture.json({
          'workspace': 'one',
          'items': (args['after'] as int) >= revision
              ? []
              : [
                  {
                    'id': 'copy',
                    'taskProjectionId': 'task',
                    'title': 'PC record',
                    'archived': archived,
                    'deleted': deleted,
                    'revision': revision,
                  },
                ],
          'cursor': revision,
          'hasMore': false,
        });
      }),
    );
    state.api.selectHistoryDesktop('pc-a');
    await state.loadAccountConversations();
    expect(state.accountConversations.error, isEmpty);
    expect(state.accountConversations.conversations, hasLength(1));
  }

  Widget harness({GlobalKey<MobileSidebarSurfaceState>? sidebar}) =>
      MobileScope(
        state: state,
        child: MaterialApp(
          theme: SoduWorkTheme.light(),
          home: Scaffold(
            body: Builder(
              builder: (context) {
                MobileScope.of(context);
                final drawer = ConversationDrawer(
                  state: state,
                  dark: false,
                  onNew: () {},
                  onTheme: () {},
                  onDestination: (_) {},
                  onEntry: (_) {},
                  onResource: (_) {},
                );
                if (sidebar == null) return drawer;
                return MobileSidebarSurface(
                  key: sidebar,
                  surface: Colors.white,
                  sidebar: drawer,
                  child: const SizedBox.expand(),
                );
              },
            ),
          ),
        ),
      );
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('sidebar retains Hub groups when a legacy member lookup fails', (
    tester,
  ) async {
    final pc = _Pc();
    await pc.init();
    addTearDown(pc.state.dispose);
    pc.projects.add({
      'id': 'project-recent',
      'name': '跨端项目',
      'revision': 1,
      'chatIds': ['account:legacy'],
    });
    pc.directoryUnavailable = true;
    await tester.pumpWidget(pc.harness());
    await tester.pumpAndSettle();
    expect(find.text('跨端项目'), findsOneWidget);
    expect(find.text('项目列表未完全更新，点此重试'), findsOneWidget);
    pc.directoryUnavailable = false;
    await tester.tap(find.text('项目列表未完全更新，点此重试'));
    await tester.pumpAndSettle();
    expect(find.text('跨端项目'), findsOneWidget);
    expect(find.text('项目列表未完全更新，点此重试'), findsNothing);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('sidebar refreshes projects only while open', (tester) async {
    final pc = _Pc();
    await pc.init();
    addTearDown(pc.state.dispose);
    final sidebar = GlobalKey<MobileSidebarSurfaceState>();
    await tester.pumpWidget(pc.harness(sidebar: sidebar));
    await tester.pump(const Duration(seconds: 25));
    expect(pc.projectReads, 0);

    sidebar.currentState!.open();
    await tester.pumpAndSettle();
    expect(pc.projectReads, 1);
    await tester.pump(const Duration(seconds: 10));
    await tester.pumpAndSettle();
    expect(pc.projectReads, 2);

    sidebar.currentState!.close();
    await tester.pumpAndSettle();
    ConversationProjects.changes.value++;
    await tester.pump(const Duration(seconds: 25));
    expect(pc.projectReads, 2);
    pc.projects.add({
      'id': 'from-other-device',
      'name': 'Updated while hidden',
      'revision': 1,
      'chatIds': <String>[],
    });
    sidebar.currentState!.open();
    await tester.pumpAndSettle();
    expect(pc.projectReads, 3);
    expect(find.text('Updated while hidden'), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });
  Future<_Pc> setup(WidgetTester tester) async {
    final pc = _Pc();
    await pc.init();
    addTearDown(pc.state.dispose);
    pc.state.accountHistory.clouds = buildPersonalConversationFeed(
      pc.state.tasks,
      ownerUserId: pc.state.enrollment?.ownerUserId ?? '',
    ).where((r) => r.isCloudConversation).toList();
    await tester.pumpWidget(pc.harness());
    await tester.pumpAndSettle();
    return pc;
  }

  testWidgets(
    'creating a project after server reset ignores stale cache and confirms success',
    (tester) async {
      final pc = _Pc();
      await pc.init();
      addTearDown(pc.state.dispose);
      final cache = ConversationProjects(
        pc.state.endpoint.baseUrl,
        pc.state.enrollment!.ownerUserId,
      );
      await cache.save('Old project');
      await cache.assign((await cache.read()).single.id, ['member:obsolete']);
      await tester.pumpWidget(
        MobileScope(
          state: pc.state,
          child: MaterialApp(
            theme: SoduWorkTheme.light(),
            home: Scaffold(
              body: ProjectsScreen(onAccount: (_) {}, onEntry: (_) {}),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('开始你的第一个项目'), findsOneWidget);
      expect(pc.projectWrites, isEmpty);
      final newProject = find.byTooltip('新建项目');
      final button = tester.widget<IconButton>(
        find.ancestor(of: newProject, matching: find.byType(IconButton)),
      );
      final colors = Theme.of(tester.element(newProject)).colorScheme;
      expect(button.style!.backgroundColor!.resolve({}), colors.primary);
      expect(button.style!.foregroundColor!.resolve({}), colors.onPrimary);
      await tester.tap(newProject);
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), '移动回归-1112');
      await tester.tap(find.text('保存'));
      await tester.pumpAndSettle();
      expect(find.text('移动回归-1112'), findsOneWidget);
      expect(find.text('项目已创建'), findsOneWidget);
      expect(pc.projects, hasLength(1));
      expect(pc.projects.single['chatIds'], isEmpty);
      expect(pc.projectWrites, hasLength(1));
    },
  );

  testWidgets(
    'drawer waits for authentication and loads immediately when ready',
    (tester) async {
      final pc = _Pc();
      await pc.init();
      addTearDown(pc.state.dispose);
      pc.state.phase = MobilePhase.connecting;
      await tester.pumpWidget(pc.harness());
      await tester.pumpAndSettle();
      expect(pc.projectReads, 0);
      expect(find.text('项目加载失败，点此重试'), findsNothing);
      pc.state.phase = MobilePhase.ready;
      pc.projects.add({
        'id': 'project-one',
        'name': 'Ready project',
        'revision': 1,
        'chatIds': <String>[],
      });
      await tester.pumpWidget(pc.harness());
      await tester.pumpAndSettle();
      expect(pc.projectReads, 1);
      expect(find.text('Ready project'), findsOneWidget);
    },
  );

  testWidgets(
    'desktop selection immediately reloads projects and ignores the previous failure',
    (tester) async {
      final pc = _Pc();
      await pc.init();
      addTearDown(pc.state.dispose);
      final first = Completer<void>();
      pc.beforeProjectRead = () => first.future;
      await tester.pumpWidget(pc.harness());
      await tester.pump();
      expect(pc.projectReads, 1);
      pc.beforeProjectRead = null;
      pc.projects.add({
        'id': 'project-one',
        'name': 'Current project',
        'revision': 1,
        'chatIds': <String>[],
      });
      pc.state.api.selectHistoryDesktop('pc-b');
      await tester.pumpWidget(pc.harness());
      await tester.pumpAndSettle();
      expect(pc.projectReads, 2);
      first.completeError(const ApiFailure('Old desktop unavailable'));
      await tester.pumpAndSettle();
      expect(find.text('Current project'), findsOneWidget);
      expect(find.text('项目加载失败，点此重试'), findsNothing);
    },
  );

  testWidgets(
    'project manager deduplicates copies, preserves opaque members and keeps conversations on removal',
    (tester) async {
      final pc = await setup(tester);
      tester.view.physicalSize = const Size(393, 1100);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      pc.projects.add({
        'id': 'project-one',
        'name': 'Project one',
        'revision': 1,
        'chatIds': ['member:opaque'],
      });
      pc.state.tasks = [
        WorkTask.fromJson({
          'id': 'task',
          'title': 'Task entry',
          'origin': 'cloud-conversation',
          'createdBy': 'test-user',
        }),
      ];
      pc.state.accountHistory.clouds = buildPersonalConversationFeed(
        pc.state.tasks,
        ownerUserId: pc.state.enrollment?.ownerUserId ?? '',
      ).where((r) => r.isCloudConversation).toList();
      await tester.pumpWidget(
        MobileScope(
          state: pc.state,
          child: MaterialApp(
            theme: SoduWorkTheme.light(),
            home: Scaffold(
              body: ProjectsScreen(onAccount: (_) {}, onEntry: (_) {}),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Project one'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('整理会话'));
      await tester.pumpAndSettle();
      expect(find.byType(CheckboxListTile), findsOneWidget);
      await tester.tap(find.byType(CheckboxListTile));
      await tester.tap(find.text('保存分组'));
      await tester.pumpAndSettle();
      expect(
        pc.projects.single['chatIds'],
        containsAll(['member:opaque', 'cloud-task:task']),
      );
      expect(find.text('Task entry'), findsOneWidget);
      await tester.tap(find.text('重命名'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'Renamed on phone');
      await tester.tap(find.text('保存'));
      await tester.pumpAndSettle();
      expect(pc.projects.single['name'], 'Renamed on phone');
      expect(pc.projects.single['chatIds'], contains('member:opaque'));
      await tester.tap(find.text('移除分组'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('移除分组').last);
      await tester.pumpAndSettle();
      expect(pc.projects.single['deleted'], isTrue);
      expect(pc.state.tasks.single.id, 'task');
      expect(pc.calls, isEmpty);
    },
  );

  testWidgets(
    'drawer has no conversation actions and refreshes PC project edits',
    (tester) async {
      final pc = await setup(tester);
      tester.view.physicalSize = const Size(393, 1400);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      pc.projects.add({
        'id': 'project-one',
        'name': 'Project one',
        'revision': 1,
        'chatIds': <String>[],
      });
      pc.state.tasks = [
        WorkTask.fromJson({
          'id': 'task',
          'title': 'Task entry',
          'origin': 'cloud-conversation',
          'createdBy': 'test-user',
        }),
      ];
      pc.state.accountHistory.clouds = buildPersonalConversationFeed(
        pc.state.tasks,
        ownerUserId: pc.state.enrollment?.ownerUserId ?? '',
      ).where((r) => r.isCloudConversation).toList();
      await tester.pumpWidget(pc.harness());
      await tester.pumpAndSettle();
      await tester.longPress(find.text('Task entry'));
      await tester.pumpAndSettle();
      expect(find.byTooltip('操作会话'), findsNothing);
      expect(find.text('移动到…'), findsNothing);
      expect(pc.projectWrites, isEmpty);
      pc.projects.single['chatIds'] = ['cloud-task:task'];
      await tester.pump(const Duration(seconds: 11));
      await tester.pumpAndSettle();
      expect(find.text('Task entry'), findsOneWidget);
      await tester.tap(find.text('Project one'));
      await tester.pumpAndSettle();
      expect(find.text('Task entry'), findsNothing);
      await tester.tap(find.text('Project one'));
      await tester.pumpAndSettle();
      await tester.longPress(find.text('Task entry'));
      await tester.pumpAndSettle();
      expect(find.byTooltip('操作会话'), findsNothing);
      expect(find.text('移动到…'), findsNothing);
      expect(pc.projectWrites, isEmpty);
      pc.projects.single['chatIds'] = <String>[];
      await tester.pump(const Duration(seconds: 11));
      await tester.pumpAndSettle();
      expect(find.text('Task entry'), findsOneWidget);
      pc.projects.single['name'] = 'PC renamed';
      await tester.pump(const Duration(seconds: 11));
      await tester.pumpAndSettle();
      expect(find.text('PC renamed'), findsOneWidget);
      expect(pc.calls, isEmpty);
    },
  );

  testWidgets(
    'saving unchanged project selection preserves its original reference',
    (tester) async {
      final pc = await setup(tester);
      pc.projects.add({
        'id': 'project-one',
        'name': 'Original references',
        'revision': 1,
        'chatIds': ['task:task'],
      });
      pc.state.tasks = [
        WorkTask.fromJson({
          'id': 'task',
          'title': 'Task entry',
          'origin': 'cloud-conversation',
          'createdBy': 'test-user',
        }),
      ];
      await tester.pumpWidget(
        MobileScope(
          state: pc.state,
          child: MaterialApp(
            theme: SoduWorkTheme.light(),
            home: Scaffold(
              body: ProjectsScreen(onAccount: (_) {}, onEntry: (_) {}),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Original references'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('整理会话'));
      await tester.pumpAndSettle();
      expect(
        tester.widget<CheckboxListTile>(find.byType(CheckboxListTile)).value,
        isTrue,
      );
      await tester.tap(find.text('保存分组'));
      await tester.pumpAndSettle();
      expect(pc.projectWrites, isEmpty);
      expect(pc.projects.single['chatIds'], ['task:task']);
    },
  );

  testWidgets('local history is view-only and refreshes PC lifecycle changes', (
    tester,
  ) async {
    final pc = await setup(tester);
    tester.view.physicalSize = const Size(393, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    pc.state.tasks = [
      WorkTask.fromJson({
        'id': 'task',
        'title': 'Task entry',
        'origin': 'cloud-conversation',
        'createdBy': 'test-user',
      }),
    ];
    pc.state.accountHistory.clouds = buildPersonalConversationFeed(
      pc.state.tasks,
      ownerUserId: pc.state.enrollment?.ownerUserId ?? '',
    ).where((r) => r.isCloudConversation).toList();
    await tester.pumpWidget(pc.harness());
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('会话选项'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('本地历史记录'));
    await tester.pumpAndSettle();
    await tester.longPress(find.text('PC record'));
    await tester.pumpAndSettle();
    expect(find.byTooltip('操作会话'), findsNothing);
    expect(find.text('归档会话'), findsNothing);
    expect(find.text('删除本地会话'), findsNothing);
    expect(pc.calls, isEmpty);
    pc.archived = true;
    pc.revision++;
    await pc.state.loadAccountConversations();
    await tester.pumpAndSettle();
    expect(find.text('Task entry'), findsNothing);
    await tester.tap(find.byTooltip('会话选项'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('已归档'));
    await tester.pumpAndSettle();
    expect(find.text('PC record'), findsOneWidget);
    pc.archived = false;
    pc.revision++;
    await pc.state.loadAccountConversations();
    await tester.pumpAndSettle();
    expect(find.text('PC record'), findsNothing);
    await tester.tap(find.byTooltip('会话选项'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('未归档记录'));
    await tester.pumpAndSettle();
    expect(find.text('Task entry'), findsNothing);
    await tester.longPress(find.text('PC record'));
    await tester.pumpAndSettle();
    expect(find.text('删除本地会话'), findsNothing);
    expect(pc.calls, isEmpty);
    pc.deleted = true;
    pc.revision++;
    await pc.state.loadAccountConversations();
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('会话选项'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('返回最近会话'));
    await tester.pumpAndSettle();
    expect(find.text('Task entry'), findsOneWidget);
    expect(pc.state.tasks.single.id, 'task');
    await pc.state.loadAccountConversations();
    await tester.pumpAndSettle();
    expect(find.text('Task entry'), findsOneWidget);
    // A fresh directory retains the cloud original but never revives its copy.
    pc.state.accountConversations.clear();
    await pc.state.loadAccountConversations();
    await tester.pumpAndSettle();
    expect(find.text('Task entry'), findsOneWidget);
    expect(pc.state.accountConversations.conversations, isEmpty);
  });
}
