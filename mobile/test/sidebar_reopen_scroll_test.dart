import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:soduwork_mobile/core/conversation_projects.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/ui/conversation_drawer.dart';
import 'package:soduwork_mobile/ui/mobile_sidebar_surface.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

import 'plugin_surface_polish_test.dart' as fixture;

class _Harness extends StatefulWidget {
  final fixture.PluginSurfaceState state;
  final GlobalKey<MobileSidebarSurfaceState> sidebar;
  const _Harness({super.key, required this.state, required this.sidebar});

  @override
  State<_Harness> createState() => _HarnessState();
}

class _HarnessState extends State<_Harness> {
  int opened = 0;

  void refresh() => setState(() {
    widget.state.tasks = [
      WorkTask.fromJson({'id': 'new', 'title': '新增会话', 'createdAt': 200}),
      ...widget.state.tasks,
    ];
  });

  @override
  Widget build(BuildContext context) => MaterialApp(
    theme: SoduWorkTheme.light(),
    home: MobileScope(
      state: widget.state,
      child: MobileSidebarSurface(
        key: widget.sidebar,
        surface: Colors.white,
        onOpened: () => opened++,
        sidebar: ConversationDrawer(
          state: widget.state,
          preview: true,
          dark: false,
          onNew: () {},
          onTheme: () {},
          onDestination: (_) {},
          onEntry: (_) {},
          onResource: (_) {},
        ),
        child: const Scaffold(body: Center(child: Text('Main content'))),
      ),
    ),
  );
}

Future<
  ({
    GlobalKey<_HarnessState> harness,
    GlobalKey<MobileSidebarSurfaceState> sidebar,
  })
>
_mount(WidgetTester tester) async {
  tester.view.physicalSize = const Size(390, 700);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final unexpected = <String>[];
  final api = fixture.PluginSurfaceApi(unexpected);
  final state = fixture.PluginSurfaceState(api)
    ..tasks = [
      for (var i = 0; i < 40; i++)
        WorkTask.fromJson({
          'id': 'history-$i',
          'title': '历史会话 $i',
          'status': 'done',
          'createdAt': 100 - i,
        }),
    ];
  final projects = ConversationProjects(
    state.endpoint.baseUrl,
    'offline-preview',
  );
  // ignore: invalid_use_of_visible_for_testing_member
  SharedPreferences.setMockInitialValues({
    projects.storageKey: jsonEncode({
      'version': 1,
      'projects': [
        {'id': 'one', 'name': '项目甲', 'chatIds': <String>[]},
      ],
    }),
  });
  addTearDown(() {
    expect(unexpected, isEmpty);
    state.dispose();
    api.client.close();
  });
  final harness = GlobalKey<_HarnessState>();
  final sidebar = GlobalKey<MobileSidebarSurfaceState>();
  await tester.pumpWidget(
    _Harness(key: harness, state: state, sidebar: sidebar),
  );
  await tester.pumpAndSettle();
  return (harness: harness, sidebar: sidebar);
}

ScrollPosition _position(WidgetTester tester) => tester
    .state<ScrollableState>(
      find.descendant(
        of: find.byType(ConversationDrawer, skipOffstage: false),
        matching: find.byType(Scrollable, skipOffstage: false),
      ),
    )
    .position;

void main() {
  testWidgets(
    'reopening starts at the top and retains collapsed project state',
    (tester) async {
      final view = await _mount(tester);
      view.sidebar.currentState!.open();
      await tester.pumpAndSettle();
      await tester.tap(find.text('项目甲'));
      await tester.pumpAndSettle();
      expect(find.text('暂无会话'), findsNothing);
      _position(tester).jumpTo(700);
      await tester.pumpAndSettle();
      expect(_position(tester).pixels, greaterThan(0));
      view.sidebar.currentState!.close();
      await tester.pumpAndSettle();
      view.sidebar.currentState!.open();
      await tester.pumpAndSettle();
      expect(_position(tester).pixels, _position(tester).minScrollExtent);
      expect(view.harness.currentState!.opened, 2);
      expect(find.text('暂无会话'), findsNothing);
      await tester.tap(find.text('项目甲'));
      await tester.pumpAndSettle();
      expect(find.text('暂无会话'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'completed edge opening resets while cancelled closing preserves scroll',
    (tester) async {
      final view = await _mount(tester);
      view.sidebar.currentState!.open();
      await tester.pumpAndSettle();
      _position(tester).jumpTo(650);
      await tester.pumpAndSettle();
      final closing = await tester.startGesture(const Offset(370, 200));
      await closing.moveBy(const Offset(-90, 0));
      await tester.pump();
      await closing.cancel();
      await tester.pumpAndSettle();
      expect(_position(tester).pixels, 650);
      expect(view.harness.currentState!.opened, 1);
      view.sidebar.currentState!.close();
      await tester.pumpAndSettle();
      final opening = await tester.startGesture(const Offset(5, 200));
      await opening.moveBy(const Offset(250, 0));
      await tester.pump(const Duration(milliseconds: 300));
      await opening.up();
      await tester.pumpAndSettle();
      expect(_position(tester).pixels, _position(tester).minScrollExtent);
      expect(view.harness.currentState!.opened, 2);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'refresh resize repeated open and cancelled opening do not reset',
    (tester) async {
      final view = await _mount(tester);
      view.sidebar.currentState!.open();
      await tester.pumpAndSettle();
      _position(tester).jumpTo(600);
      await tester.pumpAndSettle();
      view.sidebar.currentState!.open();
      view.harness.currentState!.refresh();
      await tester.pumpAndSettle();
      expect(_position(tester).pixels, 600);
      tester.view.physicalSize = const Size(320, 700);
      await tester.pumpAndSettle();
      expect(_position(tester).pixels, 600);
      expect(view.harness.currentState!.opened, 1);
      view.sidebar.currentState!.close();
      await tester.pumpAndSettle();
      final opening = await tester.startGesture(const Offset(5, 200));
      await opening.moveBy(const Offset(70, 0));
      await tester.pump();
      await opening.cancel();
      await tester.pumpAndSettle();
      expect(_position(tester).pixels, 600);
      expect(view.harness.currentState!.opened, 1);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
