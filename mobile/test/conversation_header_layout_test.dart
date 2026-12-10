import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/sdk/soduwork_brand.dart';
import 'package:soduwork_mobile/ui/conversation_chrome.dart';
import 'package:soduwork_mobile/ui/conversation_header.dart';
import 'package:soduwork_mobile/ui/conversation_landing.dart';
import 'package:soduwork_mobile/ui/mobile_appearance.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

void main() {
  for (final width in [320.0, 390.0]) {
    for (final scale in [1.0, 1.8]) {
      for (final dark in [false, true]) {
        testWidgets('compact home/header at $width, text $scale, dark=$dark', (
          tester,
        ) async {
          tester.view.physicalSize = Size(width, 844);
          tester.view.devicePixelRatio = 1;
          addTearDown(tester.view.resetPhysicalSize);
          addTearDown(tester.view.resetDevicePixelRatio);
          var menu = 0, newChat = 0;
          final brand = mobileAppearance(
            const SoduWorkBrandTheme(),
            dark ? Brightness.dark : Brightness.light,
          );
          await tester.pumpWidget(
            MaterialApp(
              theme: SoduWorkTheme.light(brand),
              home: MediaQuery(
                data: MediaQueryData(
                  size: Size(width, 844),
                  padding: const EdgeInsets.only(top: 47, bottom: 34),
                  textScaler: TextScaler.linear(scale),
                ),
                child: Scaffold(
                  body: SafeArea(
                    child: Column(
                      children: [
                        ConversationHeader(
                          title: '一个很长的会话标题：整理本周工作进展和交付材料',
                          onMenu: () => menu++,
                          onNew: () => newChat++,
                        ),
                        Expanded(
                          child: ConversationLanding(
                            workMode: true,
                            onSend: (_) async => false,
                            onWork: () {},
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          );
          final header = tester.getRect(find.byType(ConversationHeader));
          expect(header.top, 47);
          expect(header.height, 48);
          final title = tester.getRect(
            find.byKey(const Key('conversation-page-title')),
          );
          final menuRect = tester.getRect(
            find.byKey(const Key('open-sidebar')),
          );
          final newRect = tester.getRect(find.byTooltip('新对话'));
          expect(title.center.dx, closeTo(header.center.dx, .01));
          expect(tester.widget<Text>(find.byKey(const Key('conversation-page-title'))).textAlign, TextAlign.center);
          expect(menuRect.size, const Size(44, 44));
          expect(newRect.size, const Size(44, 44));
          expect(title.left, greaterThan(menuRect.right));
          expect(title.right, lessThan(newRect.left));
          final greeting = tester.getRect(
            find.byKey(const Key('conversation-home-greeting')),
          );
          expect(greeting.top - header.bottom, lessThanOrEqualTo(28));
          await tester.tap(find.byKey(const Key('open-sidebar')));
          await tester.tap(find.byTooltip('新对话'));
          expect(menu, 1);
          expect(newChat, 1);
          final surface = tester.widget<DecoratedBox>(
            find
                .descendant(
                  of: find.byType(ConversationInputSurface),
                  matching: find.byType(DecoratedBox),
                )
                .first,
          );
          expect((surface.decoration as BoxDecoration).border, isNull);
          await tester.enterText(
            find.byKey(const Key('home-composer')),
            '保留输入内容',
          );
          await tester.pump();
          expect(find.text('保留输入内容'), findsOneWidget);
          expect(tester.takeException(), isNull);
        });
      }
    }
  }
}
