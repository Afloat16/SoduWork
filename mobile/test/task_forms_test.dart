import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/cupertino.dart' show CupertinoDatePicker;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:image_picker/image_picker.dart' show XFile;
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'package:soduwork_mobile/ui/task_forms.dart';

void main() {
  testWidgets(
    'confirming the iOS start date updates the due day while cancelling a later date keeps it',
    (tester) async {
      final state = _CreationState();
      addTearDown(state.dispose);
      await _open(tester, state, (_) {});
      await tester.enterText(find.byType(TextField).first, '日程核对');
      FocusManager.instance.primaryFocus?.unfocus();
      await tester.pumpAndSettle();
      Future<CupertinoDatePicker> openDate(String label) async {
        final field = find.text(label);
        await tester.ensureVisible(field);
        await tester.tap(field);
        await tester.pumpAndSettle();
        return tester.widget<CupertinoDatePicker>(
          find.byType(CupertinoDatePicker),
        );
      }

      final start = await openDate('开始日期');
      final today = start.initialDateTime;
      final next = DateTime(today.year, today.month, today.day + 2);
      start.onDateTimeChanged(next);
      await tester.tap(find.text('确定'));
      await tester.pumpAndSettle();
      final due = await openDate('期望完成');
      expect(due.initialDateTime, next);
      due.onDateTimeChanged(DateTime(next.year, next.month, next.day + 1));
      await tester.tap(find.text('取消').hitTestable().last);
      await tester.pumpAndSettle();
      await tester.tap(find.text('创建需求'));
      await tester.pumpAndSettle();
      expect(state.requests.single['start'], next);
      expect(
        state.requests.single['due'],
        DateTime(next.year, next.month, next.day, 23, 59, 59),
      );
    },
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
  );
  testWidgets(
    'writing, attachments, assignment and dates share their B-layout cards at 320px',
    (tester) async {
      final state = _CreationState();
      addTearDown(state.dispose);
      await _open(tester, state, (_) {});
      tester.view.physicalSize = const Size(320, 700);
      await tester.pumpAndSettle();
      final writing = find.byKey(const Key('requirement-writing-group'));
      final assignments = find.byKey(const Key('requirement-assignment-group'));
      final action = find.text('创建需求');
      final pinned = tester.getRect(action);
      expect(
        find.descendant(of: writing, matching: find.byType(TextField)),
        findsNWidgets(3),
      );
      expect(
        find.descendant(of: writing, matching: find.text('添加附件')),
        findsOneWidget,
      );
      await tester.enterText(find.byType(TextField).first, '保留需求标题');
      expect(
        tester
            .widget<TextField>(find.byType(TextField).first)
            .decoration!
            .labelText,
        '需求标题',
      );
      FocusManager.instance.primaryFocus?.unfocus();
      await tester.pumpAndSettle();
      await tester.ensureVisible(assignments);
      await tester.pumpAndSettle();
      expect(
        tester.getBottomLeft(find.text('负责人')).dy,
        lessThan(tester.getTopLeft(find.text('开始日期')).dy),
      );
      expect(
        tester.getBottomLeft(find.text('开始日期')).dy,
        lessThan(tester.getTopLeft(find.text('期望完成')).dy),
      );
      final more = find.text('更多设置');
      await Scrollable.ensureVisible(tester.element(more), alignment: .5);
      await tester.pumpAndSettle();
      expect(more.hitTestable(), findsOneWidget);
      await tester.tap(more);
      await tester.pumpAndSettle();
      expect(find.text('类型'), findsOneWidget);
      expect(tester.getRect(action), pinned);
      expect(action.hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );
  testWidgets(
    'attachment retry only uploads the unconfirmed file to the saved task',
    (tester) async {
      final state = _CreationState();
      final service = _RequirementApi()..failUploadOnce = 'review.md';
      state.api = service;
      addTearDown(state.dispose);
      WorkTask? returned;
      final files = ['brief.md', 'review.md'].map((name) {
        final bytes = Uint8List.fromList([1, 2, 3]);
        return XFile.fromData(
          bytes,
          name: name,
          path: name,
          length: bytes.length,
        );
      }).toList();
      await _open(
        tester,
        state,
        (value) => returned = value,
        pickFiles: () async => files,
      );
      await tester.enterText(find.byType(TextField).first, '核对两份材料');
      final add = find.text('添加附件');
      await tester.ensureVisible(add);
      await tester.tap(add);
      await tester.pumpAndSettle();
      expect(find.text('brief.md'), findsOneWidget);
      expect(find.text('review.md'), findsOneWidget);

      await tester.tap(find.text('创建需求'));
      await tester.pumpAndSettle();
      expect(find.textContaining('仅需补传剩余附件'), findsOneWidget);
      expect(returned, isNull);
      expect(state.requests, hasLength(1));
      expect(service.uploads, [
        ('created-requirement', 'brief.md'),
        ('created-requirement', 'review.md'),
      ]);

      await tester.tap(find.text('继续上传材料'));
      await tester.pumpAndSettle();
      expect(state.requests, hasLength(1));
      expect(service.uploads, [
        ('created-requirement', 'brief.md'),
        ('created-requirement', 'review.md'),
        ('created-requirement', 'review.md'),
      ]);
      expect(returned?.id, 'created-requirement');
      expect(find.byType(CreateTaskSheet), findsNothing);
      expect(state.dispatches, 0);
    },
  );

  testWidgets(
    'manual assignment submits the directory user ID and returns the authenticated receipt',
    (tester) async {
      final state = _CreationState();
      final service = _RequirementApi();
      state.api = service;
      addTearDown(state.dispose);
      WorkTask? returned;
      await _open(tester, state, (value) => returned = value);
      await tester.enterText(find.byType(TextField).first, '核对回访清单');
      await tester.enterText(
        find.byKey(const ValueKey('requirement-note')),
        '整理本周记录',
      );
      final owner = find.text('负责人');
      await tester.ensureVisible(owner);
      await tester.tap(owner);
      await tester.pumpAndSettle();
      expect(find.text('产品组'), findsOneWidget);
      await tester.tap(find.text('林青'));
      await tester.pumpAndSettle();
      expect(find.text('林青'), findsOneWidget);
      await tester.tap(find.text('创建需求'));
      await tester.pumpAndSettle();

      final body = service.assignments.single;
      expect(
        body['taskId'],
        isA<String>().having((s) => s.trim(), 'id', isNotEmpty),
      );
      expect(body['assigneeUserId'], 'user-linqing');
      expect(body['title'], '核对回访清单');
      expect(body['note'], '整理本周记录');
      expect(body['kind'], 'requirement');
      expect(body['handler'], 'me');
      expect(body['status'], 'todo');
      expect(returned?.id, body['taskId']);
      expect(returned?.title, 'Hub 回执中的需求');
      expect(state.tasks.single.id, body['taskId']);
      expect(state.tasks.single.title, returned?.title);
      expect(state.requests, isEmpty);
      expect(state.dispatches, 0);
    },
  );
  testWidgets(
    'creation registers a requirement and returns it without dispatch',
    (tester) async {
      final state = _CreationState();
      addTearDown(state.dispose);
      WorkTask? returned;
      await _open(tester, state, (value) => returned = value);
      expect(find.text('交给 AI'), findsNothing);
      expect(find.text('执行方式'), findsNothing);
      await tester.enterText(find.byType(TextField).first, '核对交付清单');
      await tester.enterText(
        find.byKey(const ValueKey('requirement-note')),
        '保留原需求上下文',
      );
      await tester.ensureVisible(find.text('创建需求'));
      await tester.tap(find.text('创建需求'));
      await tester.pumpAndSettle();
      expect(state.requests, hasLength(1));
      expect(state.requests.single['title'], '核对交付清单');
      expect(state.requests.single['note'], '保留原需求上下文');
      expect(state.requests.single['handler'], 'me');
      expect(state.dispatches, 0);
      expect(returned?.id, 'created-requirement');
      expect(find.byType(CreateTaskSheet), findsNothing);
    },
  );

  testWidgets('blank requirement is rejected before creating or dispatching', (
    tester,
  ) async {
    final state = _CreationState();
    addTearDown(state.dispose);
    await _open(tester, state, (_) {});
    await tester.enterText(find.byType(TextField).first, '   ');
    await tester.ensureVisible(find.text('创建需求'));
    await tester.tap(find.text('创建需求'));
    await tester.pumpAndSettle();
    expect(find.text('请写清楚需要完成什么。'), findsOneWidget);
    expect(state.requests, isEmpty);
    expect(state.dispatches, 0);
  });

  testWidgets('saving disables repeated submission until receipt arrives', (
    tester,
  ) async {
    final state = _CreationState()..pending = Completer<WorkTask>();
    addTearDown(state.dispose);
    await _open(tester, state, (_) {});
    await tester.enterText(find.byType(TextField).first, '等待登记回执');
    await tester.ensureVisible(find.text('创建需求'));
    await tester.tap(find.text('创建需求'));
    await tester.pump();
    expect(find.text('正在创建…'), findsOneWidget);
    expect(
      tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
      isNull,
    );
    expect(
      tester.widget<OutlinedButton>(find.byType(OutlinedButton)).onPressed,
      isNull,
    );
    await tester.tapAt(tester.getCenter(find.byType(FilledButton)));
    await tester.pump();
    expect(state.requests, hasLength(1));
    await tester.binding.handlePopRoute();
    await tester.pump();
    expect(find.byType(CreateTaskSheet), findsOneWidget);
    state.pending!.complete(_CreationState.task());
    await tester.pumpAndSettle();
    expect(state.dispatches, 0);
  });

  testWidgets(
    'failed registration retains text and permits an explicit retry',
    (tester) async {
      final state = _CreationState()..fail = true;
      addTearDown(state.dispose);
      await _open(tester, state, (_) {});
      await tester.enterText(find.byType(TextField).first, '失败后保留内容');
      await tester.ensureVisible(find.text('创建需求'));
      await tester.tap(find.text('创建需求'));
      await tester.pumpAndSettle();
      expect(find.text('登记未成功，请重试'), findsOneWidget);
      expect(
        tester.widget<TextField>(find.byType(TextField).first).controller!.text,
        '失败后保留内容',
      );
      state.fail = false;
      await tester.ensureVisible(find.text('创建需求'));
      await tester.tap(find.text('创建需求'));
      await tester.pumpAndSettle();
      expect(state.requests, hasLength(2));
      expect(state.dispatches, 0);
      expect(find.byType(CreateTaskSheet), findsNothing);
    },
  );

  testWidgets('a long error remains readable with the keyboard up at 320px', (
    tester,
  ) async {
    final message = '服务器拒绝当前内容，保留草稿。' * 70;
    final state = _CreationState()..failureMessage = message;
    addTearDown(state.dispose);
    await _open(tester, state, (_) {});
    tester.view.physicalSize = const Size(320, 640);
    tester.view.viewInsets = const FakeViewPadding(bottom: 290);
    addTearDown(tester.view.resetViewInsets);
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).first, '保留标题');
    await tester.tap(find.text('创建需求'));
    await tester.pumpAndSettle();
    expect(find.text(message), findsOneWidget);
    expect(find.text('创建需求').hitTestable(), findsOneWidget);
    expect(tester.getRect(find.text('创建需求')).bottom, lessThanOrEqualTo(350));
    expect(tester.takeException(), isNull);
  });

  testWidgets('cancelling creation does not register or execute anything', (
    tester,
  ) async {
    final state = _CreationState();
    addTearDown(state.dispose);
    await _open(tester, state, (_) {});
    await tester.ensureVisible(find.text('取消'));
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(state.requests, isEmpty);
    expect(state.dispatches, 0);
  });
  testWidgets('account switch invalidates an open requirement draft', (
    tester,
  ) async {
    final state = _CreationState();
    addTearDown(state.dispose);
    await _open(tester, state, (_) {});
    await tester.enterText(find.byType(TextField).first, '旧账号的需求');
    state.switchAccount();
    await tester.pumpAndSettle();
    expect(find.text('账号或会话已变化，请关闭后重新打开。'), findsOneWidget);
    expect(
      tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
      isNull,
    );
    expect(state.requests, isEmpty);
  });

  testWidgets(
    'unknown create result preserves draft and blocks duplicate creation',
    (tester) async {
      final state = _CreationState()..networkFailure = true;
      addTearDown(state.dispose);
      await _open(tester, state, (_) {});
      await tester.enterText(find.byType(TextField).first, '回执丢失');
      await tester.ensureVisible(find.text('创建需求'));
      await tester.tap(find.text('创建需求'));
      await tester.pumpAndSettle();
      expect(state.requests, hasLength(1));
      expect(find.textContaining('创建结果尚未确认'), findsOneWidget);
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      expect(
        tester.widget<TextField>(find.byType(TextField).first).controller!.text,
        '回执丢失',
      );
    },
  );

  testWidgets(
    'saved requirement refresh retry does not repeat the versioned patch',
    (tester) async {
      final state = _EditState();
      addTearDown(state.dispose);
      await tester.pumpWidget(
        MobileScope(
          state: state,
          child: MaterialApp(
            theme: SoduWorkTheme.light(),
            home: Scaffold(
              body: Builder(
                builder: (context) => TextButton(
                  child: const Text('编辑'),
                  onPressed: () => showModalBottomSheet<bool>(
                    context: context,
                    isScrollControlled: true,
                    builder: (_) => RequirementEditSheet(task: state.original),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('编辑'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField).first, '新标题');
      await tester.tap(find.text('保存修改'));
      await tester.pumpAndSettle();
      await tester.scrollUntilVisible(
        find.textContaining('修改已保存，最新内容暂未加载'),
        200,
        scrollable: find.byType(Scrollable).first,
      );
      expect(find.textContaining('修改已保存，最新内容暂未加载'), findsOneWidget);
      expect(state.taskApi.patches, hasLength(1));
      expect(state.taskApi.patches.single, {
        'requirementVersion': 3,
        'title': '新标题',
      });
      await tester.tap(find.text('刷新已保存的需求'));
      await tester.pumpAndSettle();
      expect(state.taskApi.patches, hasLength(1));
      expect(state.reads, 2);
      expect(find.byType(RequirementEditSheet), findsNothing);
    },
  );
}

Future<void> _open(
  WidgetTester tester,
  _CreationState state,
  ValueChanged<WorkTask?> onResult, {
  Future<List<XFile>> Function()? pickFiles,
}) async {
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(
    MobileScope(
      state: state,
      child: MaterialApp(
        theme: SoduWorkTheme.light(),
        home: Scaffold(
          body: Builder(
            builder: (context) => TextButton(
              onPressed: () async {
                onResult(
                  await showModalBottomSheet<WorkTask>(
                    context: context,
                    isScrollControlled: true,
                    builder: (_) => CreateTaskSheet(pickFiles: pickFiles),
                  ),
                );
              },
              child: const Text('打开登记表'),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.text('打开登记表'));
  await tester.pumpAndSettle();
}

class _CreationState extends MobileState {
  final requests = <Map<String, Object?>>[];
  int dispatches = 0;
  bool fail = false;
  String? failureMessage;
  bool networkFailure = false;
  int revision = 1;
  @override
  int get identityRevision => revision;
  void switchAccount() {
    revision++;
    notifyListeners();
  }

  Completer<WorkTask>? pending;
  _CreationState()
    : super(
        initialEndpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'http://unit.test',
        ),
      );

  static WorkTask task() => WorkTask.fromJson({
    'id': 'created-requirement',
    'title': '核对交付清单',
    'status': 'todo',
  });

  @override
  Future<WorkTask> createTask({
    required String title,
    String note = '',
    String priority = 'normal',
    String handler = 'me',
    String kind = 'requirement',
    String visibility = 'related',
    String triageStage = 'intake',
    List<String> acceptanceCriteria = const <String>[],
    List<String> tags = const <String>[],
    DateTime? start,
    DateTime? due,
  }) async {
    requests.add({
      'title': title,
      'start': start,
      'due': due,
      'note': note,
      'priority': priority,
      'handler': handler,
    });
    if (networkFailure) throw const ApiFailure('连接中断', isNetwork: true);
    if (failureMessage != null) throw ApiFailure(failureMessage!);
    if (fail) throw const ApiFailure('登记未成功，请重试');
    return pending == null ? task() : pending!.future;
  }

  @override
  Future<WorkTask> dispatchTaskToAi(
    WorkTask task, {
    required AiAssignee assignee,
    String brief = '',
  }) async {
    dispatches++;
    throw StateError('登记需求不得启动执行');
  }
}

class _RequirementApi extends SoduWorkApi {
  final uploads = <(String, String)>[];
  final assignments = <Map<String, dynamic>>[];
  String? failUploadOnce;
  _RequirementApi()
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'http://unit.test',
        ),
      );

  @override
  Future<List<Map<String, dynamic>>> teammates() async => [
    {
      'id': 'user-linqing',
      'name': '林青',
      'orgId': 'product',
      'org': '产品组',
      'hasBox': true,
      'canReceive': true,
      'deviceCount': 1,
    },
  ];

  @override
  Future<Map<String, dynamic>> uploadRequirementMaterial(
    String taskId,
    XFile file,
  ) async {
    uploads.add((taskId, file.name));
    if (failUploadOnce == file.name) {
      failUploadOnce = null;
      throw const ApiFailure('上传中断', isNetwork: true);
    }
    return {'ok': true, 'id': 'accepted-${file.name}'};
  }

  @override
  Future<Map<String, dynamic>> createAssignedRequirement(
    Map<String, dynamic> payload,
  ) async {
    assignments.add(Map.of(payload));
    return {
      'ok': true,
      'task': {
        'id': payload['taskId'],
        'title': 'Hub 回执中的需求',
        'status': 'todo',
      },
    };
  }
}

class _EditState extends MobileState {
  final original = WorkTask.fromJson({
    'id': 'requirement',
    'title': '旧标题',
    'status': 'todo',
    'kind': 'requirement',
    'canEditRequirement': true,
    'requirementVersion': 3,
  });
  late final _TaskApi taskApi;
  int reads = 0;
  _EditState() {
    taskApi = _TaskApi();
    api = taskApi;
  }
  @override
  Future<WorkTask> loadTask(String id) async {
    if (++reads == 1) throw const ApiFailure('读取失败', isNetwork: true);
    return original;
  }
}

class _TaskApi extends SoduWorkApi {
  final patches = <Map<String, dynamic>>[];
  _TaskApi()
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'http://unit.test',
        ),
      );
  @override
  Future<WorkTask> patchTask(String id, Map<String, dynamic> patch) async {
    patches.add(patch);
    return WorkTask.fromJson({'id': id, ...patch});
  }
}
