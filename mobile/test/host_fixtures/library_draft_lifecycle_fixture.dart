// Host-boundary fixture: run with --dart-define=SODUWORK_SHARED_CONVERSATION=true.
import 'dart:typed_data';
import 'package:flutter/material.dart';
import 'ready_conversation_webview.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/core/artifact_download.dart';
import 'package:soduwork_mobile/core/cloud_conversation_request.dart';
import 'package:soduwork_mobile/screens/app_shell.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'package:soduwork_mobile/ui/conversation_drawer.dart';
import 'package:soduwork_mobile/ui/shared_conversation_native.dart';
import 'package:soduwork_mobile/ui/workspace_resource_pane.dart';
// ignore: depend_on_referenced_packages
import 'package:webview_flutter_platform_interface/webview_flutter_platform_interface.dart';

void main() {
  testWidgets(
    'restored attachment-only drafts require confirmation and removal clears it',
    (tester) async {
      expect(sharedConversationAvailable, isTrue);
      SharedPreferences.setMockInitialValues({});
      final previous = WebViewPlatform.instance;
      WebViewPlatform.instance = ReadyConversationWebView();
      if (previous != null) {
        addTearDown(() => WebViewPlatform.instance = previous);
      }
      final state = _State();
      addTearDown(state.api.client.close);
      addTearDown(state.dispose);
      await tester.pumpWidget(
        MobileScope(
          state: state,
          child: MaterialApp(
            theme: SoduWorkTheme.light(),
            home: const AppShell(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      SharedConversationView view() =>
          tester.widget(find.byType(SharedConversationView));
      // Restored browser files do not come from the shell's library seed.
      await view().onRequest('draft', {'text': '', 'hasAttachments': true});
      await tester.tap(find.byTooltip('新对话'));
      await tester.pumpAndSettle();
      expect(find.text('开始新对话？'), findsOneWidget);
      await tester.tap(find.text('保留草稿'));
      await tester.pumpAndSettle();
      await view().onRequest('draft', {'text': '', 'hasAttachments': false});
      await tester.tap(find.byTooltip('新对话'));
      await tester.pumpAndSettle();
      expect(find.text('开始新对话？'), findsNothing);
      expect(state.sends, 0);
      await view().onRequest('draft', {'text': '', 'hasAttachments': true});
      await tester.tap(find.byTooltip('新对话'));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(TextButton, '新建对话'));
      await tester.pumpAndSettle();
      final ready = await view().onRequest('ready', {}) as Map;
      expect(ready['clearNewDraft'], true);
      expect(ready['discardDraftId'], 'new');
      await tester.tap(find.byTooltip('新对话'));
      await tester.pumpAndSettle();
      expect(find.text('开始新对话？'), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
      expect(tester.takeException(), isNull);
    },
  );
  testWidgets(
    'accepted library attachment stops protecting an empty composer',
    (tester) async {
      expect(sharedConversationAvailable, isTrue);
      SharedPreferences.setMockInitialValues({});
      final previous = WebViewPlatform.instance;
      WebViewPlatform.instance = ReadyConversationWebView();
    if (previous != null) {
        addTearDown(() => WebViewPlatform.instance = previous);
    }
      final state = _State();
      addTearDown(state.api.client.close);
      addTearDown(state.dispose);
      await tester.pumpWidget(
        MobileScope(
          state: state,
          child: MaterialApp(
            theme: SoduWorkTheme.light(),
            home: const AppShell(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      SharedConversationView view() =>
          tester.widget(find.byType(SharedConversationView));
      tester
          .widget<ConversationDrawer>(
            find.byType(ConversationDrawer, skipOffstage: false),
          )
          .onResource!('library');
      await tester.pumpAndSettle();
      final resource = tester.widget<WorkspaceResourcePane>(
        find.byType(WorkspaceResourcePane),
      );
      await resource.onDiscuss!([
        DownloadedArtifact(
          bytes: Uint8List.fromList([65, 66]),
          filename: 'note.txt',
          contentType: 'text/plain',
        ),
      ], 'Read the file');
      await tester.pumpAndSettle();
      final composer = view();
      // Empty text with an unsent library attachment still needs protection.
      await composer.onRequest('draft', {'text': ''});
      await tester.tap(find.byTooltip('新对话'));
      await tester.pumpAndSettle();
      expect(find.text('开始新对话？'), findsOneWidget);
      await tester.tap(find.text('保留草稿'));
      await tester.pumpAndSettle();
      final file =
          await composer.onRequest('initialLibraryFile', {'index': 0}) as Map;
      expect(file['data'], 'QUI=');
      // Exercise the real host receipt and shell callback; no real model runs.
      final result =
          await composer.onRequest('send', {
                'messageId': 'library-send',
                'text': 'Read the file',
                'agentId': 'pi',
                'files': [file],
              })
              as Map;
      expect(result['taskId'], 'accepted-task');
      await composer.onRequest('created', {'taskId': 'accepted-task'});
      await composer.onRequest('draft', {'text': ''});
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('新对话'));
      await tester.pumpAndSettle();
      expect(find.text('开始新对话？'), findsNothing);
      expect(state.sends, 1);
      // Genuine edits made in the new composer still ask before discarding.
      await view().onRequest('draft', {'text': 'Keep this unsent edit'});
      await tester.tap(find.byTooltip('新对话'));
      await tester.pumpAndSettle();
      expect(find.text('开始新对话？'), findsOneWidget);
      await tester.tap(find.text('保留草稿'));
      await tester.pumpAndSettle();
      await tester.pumpWidget(const SizedBox.shrink());
      expect(tester.takeException(), isNull);
    },
  );
}

class _State extends MobileState {
  int sends = 0;
  _State() {
    phase = MobilePhase.ready;
    api = SoduWorkApi(
      store: store,
      endpoint: endpoint,
      client: MockClient((_) async => http.Response('{}', 200)),
    );
  }
  @override
  Future<void> restorePendingBranch() async {}
  @override
  Future<void> rememberCloudRequest(CloudConversationRequest request) async {
    pendingCloudRequest = request;
  }

  @override
  Future<Map<String, dynamic>> cloudConversationTargets() async => {
    'targets': [
      {
        'type': 'agent',
        'agentId': 'pi',
        'online': true,
        'remote': true,
        'runnerId': 'fixture-runner',
        'modelPick': true,
      },
    ],
  };
  @override
  Future<Map<String, dynamic>> startCloudConversation({
    required String text,
    String agentId = '',
    String model = '',
    String title = '',
    List files = const [],
    CloudConversationRequest? request,
  }) async {
    sends++;
    pendingCloudRequest = null;
    return {'ok': true, 'taskId': 'accepted-task'};
  }
}
