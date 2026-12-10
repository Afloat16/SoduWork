import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:soduwork_mobile/core/conversation_projects.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/sdk/soduwork_brand.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/ui/conversation_drawer.dart';
import 'package:soduwork_mobile/ui/conversation_history_tile.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

import 'plugin_surface_polish_test.dart' as fixture;

const _projectName = '年度重点项目与跨团队交付协作资料';
const _conversationName = '跨团队项目交付验收资料与关键变更说明整理';

Future<void> _drawer(
  WidgetTester tester, {
  required ValueChanged<String> onEntry,
  List<WorkTask>? tasks,
  List<String> projectMembers = const [],
  double textScale = 2,
  int requirementCount = 0,
}) async {
  tester.view.physicalSize = const Size(320, 568);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final unexpected = <String>[];
  final api = fixture.PluginSurfaceApi(unexpected);
  final state = fixture.PluginSurfaceState(api)
    ..tasks =
        tasks ??
        [
          WorkTask.fromJson({
            'id': 'long-conversation',
            'title': _conversationName,
            'status': 'doing',
          }),
        ];
  state.pendingApprovals = List.generate(
    requirementCount,
    (i) => ApprovalItem.fromJson({
      'id': 'review-$i',
      'task': {'id': 'requirement-$i'},
    }),
  );
  final projects = ConversationProjects(
    state.endpoint.baseUrl,
    'offline-preview',
  );
  // ignore: invalid_use_of_visible_for_testing_member
  SharedPreferences.setMockInitialValues({
    projects.storageKey: jsonEncode({
      'version': 1,
      'projects': [
        {'id': 'long-project', 'name': _projectName, 'chatIds': projectMembers},
      ],
    }),
  });
  final preferences = MobileDisplayPreferences(persist: false);
  addTearDown(() {
    expect(unexpected, isEmpty);
    state.dispose();
    api.client.close();
    preferences.dispose();
  });
  await tester.pumpWidget(
    MobileDisplayScope(
      preferences: preferences,
      child: MobileScope(
        state: state,
        child: MaterialApp(
          theme: SoduWorkTheme.light(
            preferences.apply(const SoduWorkBrandTheme(), Brightness.light),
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
              preview: true,
              dark: false,
              onNew: () {},
              onTheme: () {},
              onDestination: (_) {},
              onEntry: (entry) => onEntry(entry.task.id),
              onResource: (_) {},
              onSettings: () {},
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  for (final count in [0, 103]) {
    testWidgets(
      'a compact phone keeps two sidebar columns with $count approvals',
      (tester) async {
        await _drawer(
          tester,
          onEntry: (_) {},
          textScale: 1,
          requirementCount: count,
        );
        final home = tester.getTopLeft(find.text('主页'));
        final pool = tester.getTopLeft(find.text('需求池'));
        final plugins = tester.getTopLeft(find.text('插件'));
        expect(pool.dx, greaterThan(home.dx));
        expect(plugins.dy, greaterThan(pool.dy));
        if (count > 0) expect(find.text('99+'), findsOneWidget);
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets('large text keeps enough width for each sidebar destination', (
    tester,
  ) async {
    await _drawer(tester, onEntry: (_) {}, requirementCount: 103);
    final home = tester.getTopLeft(find.text('主页'));
    final pool = tester.getTopLeft(find.text('需求池'));
    expect(pool.dx, home.dx);
    expect(pool.dy, greaterThan(home.dy));
    expect(find.text('99+'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('an expanded project lays out only nearby conversation rows', (
    tester,
  ) async {
    final opened = <String>[];
    final tasks = List.generate(
      240,
      (i) => WorkTask.fromJson({
        'id': 'row-$i',
        'title': '项目会话 $i',
        'status': 'done',
        'createdAt': 1000 - i,
      }),
    );
    await _drawer(
      tester,
      onEntry: opened.add,
      tasks: tasks,
      projectMembers: [for (final task in tasks) 'task:${task.id}'],
    );
    final scroll = find.byType(Scrollable).first;
    await tester.scrollUntilVisible(
      find.text('项目会话 0'),
      180,
      scrollable: scroll,
    );
    expect(
      find.byType(ConversationHistoryTile).evaluate().length,
      lessThan(40),
    );
    expect(find.text('项目会话 239'), findsNothing);
    await tester.scrollUntilVisible(
      find.text('项目会话 80'),
      320,
      scrollable: scroll,
    );
    await tester.tap(find.text('项目会话 80'));
    expect(opened, ['row-80']);
    expect(
      find.byType(ConversationHistoryTile).evaluate().length,
      lessThan(40),
    );
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
    'long project remains readable and collapsible in a narrow drawer',
    (tester) async {
      await _drawer(tester, onEntry: (_) {});
      final project = find.byKey(const ValueKey('project:long-project'));
      await tester.scrollUntilVisible(
        project,
        180,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.pumpAndSettle();
      expect(tester.widget<Text>(find.text(_projectName)).maxLines, 1);
      await tester.longPress(find.text(_projectName));
      await tester.pumpAndSettle();
      expect(find.text(_projectName), findsNWidgets(2));
      Tooltip.dismissAllToolTips();
      await tester.pumpAndSettle();
      await tester.tap(project);
      await tester.pumpAndSettle();
      expect(find.text('暂无会话'), findsNothing);
      await tester.tap(project);
      await tester.pumpAndSettle();
      expect(find.text('暂无会话'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'long recent title exposes full text and keeps the original entry',
    (tester) async {
      final opened = <String>[];
      await _drawer(tester, onEntry: opened.add);
      await tester.scrollUntilVisible(
        find.text(_conversationName),
        180,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.pumpAndSettle();
      final title = find.text(_conversationName);
      expect(tester.widget<Text>(title).maxLines, 1);
      expect(find.text('执行中'), findsOneWidget);
      await tester.longPress(title);
      await tester.pumpAndSettle();
      expect(find.text(_conversationName), findsNWidgets(2));
      expect(opened, isEmpty);
      Tooltip.dismissAllToolTips();
      await tester.pumpAndSettle();
      await tester.tap(title);
      await tester.pumpAndSettle();
      expect(opened, ['long-conversation']);
      final footer = tester.getRect(find.byTooltip('新对话'));
      expect(footer.bottom, lessThanOrEqualTo(568));
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
