import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/screens/plugin_installation_screen.dart';
import 'package:soduwork_mobile/screens/skill_detail_screen.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/capability_editor_surface.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'package:soduwork_mobile/ui/plugin_workflow_node_editor.dart';

import 'capability_editor_presentation_test.dart' as fixture;

const followupSkillName =
    'company-project-delivery-and-review-supporting-evidence-helper';

class CapabilityFollowupApi extends fixture.CapabilityPresentationApi {
  @override
  Future<Map<String, dynamic>> skillDetails(String name) async => {
    'name': name,
    'description': '完整技能名称用于区分团队中的同类工作方法。',
    'files': [],
    'checksum': 'fixture-checksum',
  };
}

class CapabilityFollowupHarness {
  final api = CapabilityFollowupApi();
  late final state = MobileState()..api = api;
  final keyboard = ValueNotifier<double>(0);

  void dispose() {
    keyboard.dispose();
    state.dispose();
    api.client.close();
  }
}

Future<void> pumpCapabilityFollowup(
  WidgetTester tester,
  CapabilityFollowupHarness harness,
  Widget page, {
  bool consumedInset = false,
  bool keyboardOverlay = false,
  GlobalKey? boundaryKey,
}) async {
  tester.view.physicalSize = const Size(320, 568);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  addTearDown(harness.dispose);
  await tester.pumpWidget(
    MobileScope(
      state: harness.state,
      child: MaterialApp(
        theme: SoduWorkTheme.light(),
        builder: (context, child) => ValueListenableBuilder<double>(
          valueListenable: harness.keyboard,
          builder: (context, keyboard, _) {
            final body = Padding(
              padding: EdgeInsets.only(bottom: consumedInset ? keyboard : 0),
              child: MediaQuery(
                data: MediaQuery.of(context).copyWith(
                  textScaler: const TextScaler.linear(2),
                  viewInsets: EdgeInsets.only(
                    bottom: consumedInset ? 0 : keyboard,
                  ),
                  padding: EdgeInsets.only(bottom: keyboard == 0 ? 24 : 0),
                ),
                child: child!,
              ),
            );
            return RepaintBoundary(
              key: boundaryKey,
              child: Stack(
                children: [
                  Positioned.fill(child: body),
                  if (keyboardOverlay && keyboard > 0)
                    Positioned(
                      left: 0,
                      right: 0,
                      bottom: 0,
                      height: keyboard,
                      child: IgnorePointer(
                        child: ColoredBox(
                          color: const Color(0xffe5e7eb),
                          child: Center(
                            child: Text(
                              '模拟键盘 · ${keyboard.toInt()} px',
                              style: const TextStyle(
                                color: Colors.black54,
                                fontSize: 16,
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            );
          },
        ),
        home: page,
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'installation actions stay above a 300px keyboard on a 320x568 phone',
    (tester) async {
      final harness = CapabilityFollowupHarness();
      harness.api.fail = true;
      await pumpCapabilityFollowup(
        tester,
        harness,
        PluginInstallationScreen(item: fixture.capabilityInstallationItem()),
      );
      await tester.tap(find.text('测试连接'));
      await tester.pumpAndSettle();
      final saveButton = find.widgetWithText(FilledButton, '保存设置');
      final normalSaveRect = tester.getRect(saveButton);
      expect(normalSaveRect.bottom, 568 - 24 - 12);
      harness.keyboard.value = 300;
      await tester.pumpAndSettle();
      for (final text in ['测试连接', '保存设置']) {
        final action = find.text(text);
        expect(action.hitTestable(), findsOneWidget);
        expect(tester.getRect(action).bottom, lessThanOrEqualTo(268));
      }
      expect(
        tester.getSize(find.byType(ListView)).height,
        greaterThanOrEqualTo(40),
      );
      await fixture.capabilityReveal(tester, find.byType(TextField));
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        '保留我的原始主题',
      );
      expect(harness.api.probes, 1);
      expect(harness.api.saves, 0);
      final footerScroll = find.byWidgetPredicate(
        (widget) => widget is SingleChildScrollView && widget.reverse,
      );
      final footerPosition = tester
          .state<ScrollableState>(
            find
                .descendant(of: footerScroll, matching: find.byType(Scrollable))
                .first,
          )
          .position;
      expect(footerPosition.maxScrollExtent, greaterThan(0));
      footerPosition.jumpTo(footerPosition.maxScrollExtent);
      await tester.pumpAndSettle();
      expect(find.byType(CapabilityEditorNotice).hitTestable(), findsOneWidget);
      footerPosition.jumpTo(0);
      await tester.pumpAndSettle();
      expect(saveButton.hitTestable(), findsOneWidget);
      harness.keyboard.value = 0;
      await tester.pumpAndSettle();
      expect(tester.getRect(saveButton), normalSaveRect);
      expect(tester.takeException(), isNull);
    },
  );

  for (final consumed in [false, true]) {
    testWidgets(
      'configuration confirmation remains visible with consumedInset=$consumed',
      (tester) async {
        final harness = CapabilityFollowupHarness();
        await pumpCapabilityFollowup(
          tester,
          harness,
          const PluginWorkflowConfigDialog(value: {'original': true}),
          consumedInset: consumed,
        );
        final input = find.byKey(const ValueKey('workflow-config-json'));
        await tester.enterText(input, '{');
        await tester.tap(find.text('确认配置'));
        await tester.pumpAndSettle();
        harness.keyboard.value = 300;
        await tester.pumpAndSettle();
        final action = find.text('确认配置');
        expect(action.hitTestable(), findsOneWidget);
        expect(tester.getRect(action).bottom, lessThanOrEqualTo(268));
        expect(tester.getRect(input).height, greaterThanOrEqualTo(40));
        expect(tester.widget<TextField>(input).controller!.text, '{');
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets(
    'skill detail exposes the full long name without hiding refresh',
    (tester) async {
      await pumpCapabilityFollowup(
        tester,
        CapabilityFollowupHarness(),
        const SkillDetailScreen(name: followupSkillName),
      );
      expect(find.byTooltip(followupSkillName), findsOneWidget);
      expect(find.byTooltip('刷新').hitTestable(), findsOneWidget);
      await tester.longPress(find.text(followupSkillName));
      await tester.pumpAndSettle();
      expect(find.text(followupSkillName), findsNWidgets(2));
      expect(tester.takeException(), isNull);
    },
  );
}
