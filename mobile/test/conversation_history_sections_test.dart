import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/conversation_drawer.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

void main() {
  testWidgets(
    'one recent list opens originals; local history retains exact copies',
    (tester) async {
      SharedPreferences.setMockInitialValues({});
      tester.view.physicalSize = const Size(393, 1200);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final state = MobileState();
      addTearDown(state.dispose);
      for (final local in [true, false]) {
        await (local
                ? state.accountConversations
                : state.accountHistory.originals)
            .refresh(
              isCurrent: () => true,
              load: ({required after, required limit}) async => {
                'items': [
                  {
                    'id': local ? 'copy' : 'original',
                    'title': 'Same title',
                    'localReplica': local,
                    'messageCount': local ? 0 : 2,
                    'canContinue': !local,
                    'sourceClientId': 'pc',
                    'continuationId': local ? 'original' : '',
                    'state': 'idle',
                    'revision': 1,
                  },
                  if (!local)
                    {
                      'id': 'namesake',
                      'title': 'Same title',
                      'messageCount': 2,
                      'sourceClientId': 'pc',
                      'sourceSessionId': 'unrelated',
                      'revision': 2,
                    },
                ],
                'cursor': local ? 1 : 2,
                'hasMore': false,
              },
            );
      }
      String opened = '';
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
              onAccountEntry: (row) => opened = row.id,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('最近会话'), findsOneWidget);
      expect(find.text('账号会话'), findsNothing);
      expect(find.text('来自当前电脑'), findsNothing);
      expect(find.text('Same title'), findsNWidgets(2));
      await tester.tap(find.text('Same title').first);
      expect(opened, 'namesake');
      await tester.tap(find.text('Same title').last);
      expect(opened, 'original');
      await tester.tap(find.byTooltip('会话选项'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('本地历史记录'));
      await tester.pumpAndSettle();
      expect(find.text('Same title'), findsOneWidget);
      expect(find.text('本地记录（只读）'), findsOneWidget);
      await tester.tap(find.text('Same title'));
      expect(opened, 'copy');
      await tester.tap(find.byTooltip('会话选项'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('返回最近会话'));
      await tester.pumpAndSettle();
      expect(find.text('Same title'), findsNWidgets(2));
      expect(state.accountConversations.conversations.single.id, 'copy');
      expect(tester.takeException(), isNull);
    },
  );
}
