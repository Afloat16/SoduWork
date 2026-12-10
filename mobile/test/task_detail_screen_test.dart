import 'dart:async';

import 'package:archive/archive.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/screens/library_screen.dart';
import 'package:soduwork_mobile/models/conversation_models.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/screens/task_detail_screen.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'package:soduwork_mobile/ui/task_detail_sections.dart';
import 'package:soduwork_mobile/ui/work_widgets.dart';

class _ArchiveApi extends SoduWorkApi {
  _ArchiveApi(http.Client client)
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'https://hub.test',
        ),
        client: client,
      );

  @override
  Future<Map<String, String>> authorizationHeaders() async => {
    'Authorization': 'Device current',
  };
}

class TaskFixture extends MobileState {
  TaskFixture({
    this.cloudOrigin = false,
    this.ai = false,
    this.allowView = true,
    this.rework = false,
  }) {
    phase = MobilePhase.ready;
  }

  final bool cloudOrigin;
  final bool ai;
  bool allowView;
  final bool rework;
  bool mayContinue = true;
  String sessionRef = 'original-ref';
  String status = 'todo';
  final statuses = <String>[];
  int loads = 0;
  final changes = StreamController<Set<String>?>.broadcast();
  int scope = 0;
  ApiFailure? taskFailure;
  ApiFailure? traceFailure;
  Completer<void>? pendingTrace;
  Completer<void>? pendingTask;
  List<Map<String, dynamic>> outputArtifacts = [
    {'id': 'output', 'name': '交付记录.txt', 'role': 'output'},
  ];

  @override
  Stream<Set<String>?> get requirementChanges => changes.stream;

  @override
  int get identityRevision => scope;

  void switchAccount() {
    scope++;
    notifyListeners();
  }

  @override
  void dispose() {
    changes.close();
    super.dispose();
  }

  @override
  Future<WorkTask> loadTask(String id) async {
    loads++;
    if (pendingTask != null) await pendingTask!.future;
    if (taskFailure != null) throw taskFailure!;
    return WorkTask.fromJson({
      'id': id,
      'title': '核对交付材料',
      'status': status,
      'handler': 'me',
      'origin': cloudOrigin ? 'cloud-conversation' : '',
      'canViewExecution': allowView,
      'canContinueExecution': mayContinue,
      if (rework)
        'workRouting': {
          'reworkPending': {'ref': 'original-ref', 'feedback': '补齐会话和附件模块'},
        },
      if (ai) 'ai': {'state': 'done', 'name': 'Pi'},
      'progress': [
        {'text': '已核对资料', 'at': 1780000000000},
      ],
    });
  }

  @override
  Future<AiExecutionStatus> loadAiStatus(String id) async =>
      AiExecutionStatus.fromJson({'dispatched': true, 'done': true});

  @override
  Future<Map<String, dynamic>> loadTaskTrace(String taskId) async {
    await pendingTrace?.future;
    if (traceFailure != null) throw traceFailure!;
    return {
      'artifacts': outputArtifacts,
      'attachments': [
        {'id': 'input', 'name': '参考资料.txt', 'role': 'input'},
      ],
    };
  }

  @override
  Future<void> setTaskStatus(WorkTask task, String next) async {
    statuses.add(next);
    status = next;
  }

  @override
  Future<Map<String, dynamic>> loadConversationSession(
    String taskId, {
    String ref = '',
    int since = 0,
    int limit = 400,
  }) async => {
    'ok': true,
    'canSend': true,
    'ref': sessionRef,
    'status': 'done',
    'last': 1,
    'items': [
      {'seq': 1, 'kind': 'say', 'text': '来自原任务的会话'},
    ],
  };

  @override
  Future<List<ConversationAttachment>> loadConversationAttachments(
    String taskId,
  ) async => const [];
}

Future<void> showTask(
  WidgetTester tester,
  TaskFixture state, {
  bool settle = true,
  int? listIdentity,
}) async {
  await tester.pumpWidget(
    MobileScope(
      state: state,
      child: MaterialApp(
        theme: SoduWorkTheme.light(),
        home: TaskDetailScreen(taskId: 'task', listIdentity: listIdentity),
      ),
    ),
  );
  if (settle) await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'explicit delivery links are retained and code versions remain links only',
    (tester) async {
      final state = TaskFixture()
        ..outputArtifacts = [
          {
            'id': 'v2',
            'kind': 'files',
            'url': '',
            'downloadUrl': '/api/v1/deliveries/d/download',
            'title': 'Supplied archive',
          },
          {
            'id': 'v3',
            'kind': 'code',
            'url': '',
            'title': 'Repository revision',
          },
        ];
      addTearDown(state.dispose);
      await showTask(tester, state);
      await tester.drag(find.byType(ListView).first, const Offset(0, -400));
      await tester.pumpAndSettle();
      final rows = tester
          .widget<TaskArtifactList>(find.byType(TaskArtifactList))
          .artifacts;
      expect(rows[0]['url'], '/api/v1/deliveries/d/download');
      expect(rows[1]['url'], isEmpty);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'a linkless file version opens and saves the same authorized archive',
    (tester) async {
      final archive = Archive()
        ..addFile(ArchiveFile.string('proof.txt', 'fixed version data'));
      final zipBytes = ZipEncoder().encodeBytes(archive);
      var requests = 0;
      final api = _ArchiveApi(
        MockClient((r) async {
          if (!r.url.path.endsWith('artifacts.zip')) {
            return http.Response(
              '{}',
              200,
              headers: {'content-type': 'application/json'},
            );
          }
          expect(
            r.url.toString(),
            'https://hub.test/api/v1/tasks/task/artifacts.zip?artifactVersionId=version-one',
          );
          expect(r.headers['Authorization'], 'Device current');
          requests++;
          return http.Response.bytes(
            zipBytes,
            200,
            headers: {
              'content-disposition': 'attachment; filename="delivery.zip"',
              'content-type': 'application/zip',
              'x-artifact-version': 'version-one',
            },
          );
        }),
      );
      final state = TaskFixture()
        ..api = api
        ..outputArtifacts = [
          {'id': 'version-one', 'kind': 'files', 'url': '', 'title': '已交付版本'},
        ];
      addTearDown(api.client.close);
      addTearDown(state.dispose);
      await showTask(tester, state);
      final row = find.widgetWithText(ListTile, '已交付版本');
      await tester.ensureVisible(row);
      await tester.runAsync(() async {
        await tester.tap(row);
        await Future<void>.delayed(Duration.zero);
      });
      await tester.pumpAndSettle();
      expect(find.text('delivery.zip'), findsOneWidget);
      expect(
        find.text('fixed version data', findRichText: true),
        findsAtLeastNWidgets(1),
      );
      await tester.tap(find.byTooltip('关闭'));
      await tester.pumpAndSettle();
      await tester.tap(
        find.descendant(
          of: row,
          matching: find.byType(PopupMenuButton<String>),
        ),
      );
      await tester.pumpAndSettle();
      await tester.runAsync(() async {
        await tester.tap(find.text('保存到资料库'));
        await Future<void>.delayed(Duration.zero);
      });
      await tester.pumpAndSettle();
      await tester.runAsync(() => Future<void>.delayed(Duration.zero));
      await tester.pumpAndSettle();
      expect(find.byType(LibraryScreen), findsOneWidget);
      final selected = tester
          .widget<LibraryScreen>(find.byType(LibraryScreen))
          .saveFile!;
      expect(selected.filename, 'delivery.zip');
      expect(selected.bytes, zipBytes);
      expect(requests, 2);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'list detail shows only the account heading until authorization',
    (tester) async {
      final state = TaskFixture()..pendingTask = Completer<void>();
      addTearDown(state.dispose);
      state.tasks = [
        WorkTask.fromJson({'id': 'task', 'title': '列表中可见', 'note': '旧内容'}),
      ];
      await showTask(
        tester,
        state,
        listIdentity: state.identityRevision,
        settle: false,
      );
      await tester.pump();
      expect(find.text('列表中可见'), findsOneWidget);
      expect(find.text('旧内容'), findsNothing);
      expect(find.text('记录进展'), findsNothing);
      state.taskFailure = const ApiFailure('无法访问', status: 403);
      state.pendingTask!.complete();
      await tester.pumpAndSettle();
      expect(find.text('列表中可见'), findsNothing);
      expect(find.text('无法访问'), findsOneWidget);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets('a list heading never crosses account revisions', (tester) async {
    final state = TaskFixture()..pendingTask = Completer<void>();
    addTearDown(state.dispose);
    state.tasks = [
      WorkTask.fromJson({'id': 'task', 'title': '先前账号'}),
    ];
    await showTask(
      tester,
      state,
      listIdentity: state.identityRevision + 1,
      settle: false,
    );
    await tester.pump();
    expect(find.text('先前账号'), findsNothing);
    expect(find.byType(LoadingPane), findsOneWidget);
    state.pendingTask!.complete();
    await tester.pumpAndSettle();
    expect(find.text('核对交付材料'), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('a visible unfocused detail loads once across focus changes', (
    tester,
  ) async {
    final state = TaskFixture();
    addTearDown(state.dispose);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    try {
      await showTask(tester, state, settle: false);
      await tester.pump();
      expect(find.text('核对交付材料'), findsOneWidget);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await tester.pump();
      expect(state.loads, 1);
    } finally {
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpWidget(const SizedBox.shrink());
    }
  });

  testWidgets('task content stays readable while trace is pending or fails', (
    tester,
  ) async {
    final state = TaskFixture()..pendingTrace = Completer<void>();
    addTearDown(state.dispose);
    await showTask(tester, state, settle: false);
    await tester.pump();
    expect(find.text('核对交付材料'), findsOneWidget);
    expect(find.byType(LoadingPane), findsNothing);
    state.traceFailure = const ApiFailure('轨迹暂时不可用', status: 503);
    state.pendingTrace!.complete();
    await tester.pumpAndSettle();
    expect(find.text('核对交付材料'), findsOneWidget);
    expect(find.text('轨迹暂时不可用'), findsOneWidget);
    state.traceFailure = null;
    await tester.tap(find.text('重试'));
    await tester.pumpAndSettle();
    expect(state.loads, 2);
    expect(find.text('轨迹暂时不可用'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('losing execution access removes previously loaded output', (
    tester,
  ) async {
    final state = TaskFixture();
    addTearDown(state.dispose);
    await showTask(tester, state);
    await tester.drag(find.byType(ListView).first, const Offset(0, -400));
    await tester.pumpAndSettle();
    expect(find.text('交付记录.txt'), findsOneWidget);
    state.allowView = false;
    state.changes.add({'task'});
    await tester.pumpAndSettle();
    expect(find.text('交付记录.txt'), findsNothing);
    expect(find.text('成果与证据'), findsNothing);
    expect(find.text('任务加载失败'), findsNothing);
  });

  testWidgets(
    'an open manual requirement follows remote status and revoked access',
    (tester) async {
      final state = TaskFixture();
      addTearDown(state.dispose);
      await showTask(tester, state);
      expect(find.text('待开始'), findsWidgets);
      state.changes.add({'other'});
      await tester.pump();
      expect(state.loads, 1);
      state.status = 'doing';
      state.changes.add({'task'});
      await tester.pumpAndSettle();
      expect(find.text('进行中'), findsWidgets);
      expect(find.text('我来处理'), findsNothing);
      state.taskFailure = const ApiFailure('需求已不可见', status: 404);
      state.changes.add({'task'});
      await tester.pumpAndSettle();
      expect(find.text('需求已不可见'), findsOneWidget);
      expect(find.text('核对交付材料'), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'updates missed in background catch up and a late read cannot cross accounts',
    (tester) async {
      final state = TaskFixture();
      addTearDown(state.dispose);
      await showTask(tester, state);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      state.status = 'doing';
      state.changes.add(null);
      await tester.pump();
      expect(state.loads, 1);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(find.text('进行中'), findsWidgets);
      state.pendingTrace = Completer<void>();
      state.changes.add({'task'});
      await tester.pump();
      state.switchAccount();
      await tester.pump();
      state.pendingTrace!.complete();
      await tester.pumpAndSettle();
      expect(find.text('核对交付材料'), findsNothing);
      state.changes.add(null);
      final before = state.loads;
      await tester.pumpAndSettle();
      expect(state.loads, before);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'a covered detail catches up once on return and keeps changes received during a read',
    (tester) async {
      final state = TaskFixture();
      addTearDown(state.dispose);
      await showTask(tester, state);
      final navigator = tester.state<NavigatorState>(find.byType(Navigator));
      unawaited(
        navigator.push<void>(
          MaterialPageRoute(builder: (_) => const Scaffold()),
        ),
      );
      await tester.pumpAndSettle();
      state.status = 'doing';
      state.changes.add({'task'});
      state.changes.add(null);
      await tester.pump();
      expect(state.loads, 1);
      navigator.pop();
      await tester.pumpAndSettle();
      expect(state.loads, 2);
      expect(find.text('进行中'), findsWidgets);
      state.pendingTrace = Completer<void>();
      state.changes.add({'task'});
      await tester.pump();
      expect(state.loads, 3);
      state.status = 'todo';
      state.changes.add({'task'});
      await tester.pump();
      state.pendingTrace!.complete();
      await tester.pumpAndSettle();
      expect(state.loads, 4);
      expect(find.text('我来处理'), findsOneWidget);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'rework opens the original task with feedback but does not execute',
    (tester) async {
      final state = TaskFixture(ai: true, rework: true)..status = 'doing';
      addTearDown(state.dispose);
      state.workConversationNavigation.addListener(() {});
      await showTask(tester, state);
      await tester.ensureVisible(find.text('继续修正'));
      await tester.tap(find.text('继续修正'));
      await tester.pumpAndSettle();
      final destination = state.workConversationNavigation.destination!;
      expect(destination.taskId, 'task');
      expect(destination.ref, 'original-ref');
      expect(destination.suggestedDraft, contains('补齐会话和附件模块'));
      expect(destination.review, isNull);
      expect(state.statuses, isEmpty);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  for (final change in ['permission', 'ref', 'complete']) {
    testWidgets('rework rechecks $change before opening', (tester) async {
      final state = TaskFixture(ai: true, rework: true)..status = 'doing';
      addTearDown(state.dispose);
      state.workConversationNavigation.addListener(() {});
      await showTask(tester, state);
      if (change == 'permission') state.mayContinue = false;
      if (change == 'ref') state.sessionRef = 'another-ref';
      if (change == 'complete') state.status = 'done';
      await tester.ensureVisible(find.text('继续修正'));
      await tester.tap(find.text('继续修正'));
      await tester.pumpAndSettle();
      expect(state.workConversationNavigation.destination, isNull);
      expect(find.textContaining('重试'), findsWidgets);
      expect(state.statuses, isEmpty);
      await tester.pumpWidget(const SizedBox.shrink());
    });
  }

  testWidgets('viewer sees feedback without an execution action', (
    tester,
  ) async {
    final state = TaskFixture(ai: true, rework: true)
      ..status = 'doing'
      ..mayContinue = false;
    addTearDown(state.dispose);
    await showTask(tester, state);
    expect(find.text('返修待处理'), findsOneWidget);
    expect(find.text('继续修正'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });
  testWidgets('direct AI requirement opens original execution in workspace', (
    tester,
  ) async {
    final state = TaskFixture(ai: true);
    addTearDown(state.dispose);
    var opened = 0;
    state.workConversationNavigation.addListener(() => opened++);
    await showTask(tester, state);
    await tester.tap(find.text('打开执行会话'));
    await tester.pumpAndSettle();
    expect(opened, 1);
    expect(state.workConversationNavigation.destination?.taskId, 'task');
    expect(state.statuses, isEmpty);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
    'execution link respects explicit denial and hides on manual tasks',
    (tester) async {
      for (final state in [
        TaskFixture(ai: true, allowView: false),
        TaskFixture(),
      ]) {
        await showTask(tester, state);
        expect(find.text('打开执行会话'), findsNothing);
        await tester.pumpWidget(const SizedBox.shrink());
        state.dispose();
      }
    },
  );
  testWidgets('task sections keep progress and output evidence together', (
    tester,
  ) async {
    final state = TaskFixture();
    addTearDown(state.dispose);
    await showTask(tester, state);

    expect(find.text('核对交付材料'), findsWidgets);
    expect(find.text('已核对资料'), findsOneWidget);
    await tester.drag(find.byType(ListView).first, const Offset(0, -400));
    await tester.pumpAndSettle();
    expect(find.text('交付记录.txt'), findsOneWidget);
    expect(find.text('参考资料.txt'), findsNothing);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('task action callbacks still update and reload the same task', (
    tester,
  ) async {
    final state = TaskFixture();
    addTearDown(state.dispose);
    await showTask(tester, state);

    await tester.tap(find.text('我来处理'));
    // The running action has a continuous progress indicator. Advance frames
    // rather than waiting for that intentional animation to settle.
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 250));
    expect(state.statuses, ['doing']);
    expect(state.loads, 2);
    expect(find.text('我来处理'), findsNothing);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
    'cloud-origin banner opens the transcript for the original task',
    (tester) async {
      final state = TaskFixture(cloudOrigin: true);
      addTearDown(state.dispose);
      await showTask(tester, state);

      await tester.tap(find.text('这个任务来自一次云端会话'));
      await tester.pumpAndSettle();
      expect(find.text('来自原任务的会话'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
