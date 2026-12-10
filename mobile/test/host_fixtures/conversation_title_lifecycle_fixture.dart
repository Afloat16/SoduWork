// Run with --dart-define=SODUWORK_SHARED_CONVERSATION=true.
import 'dart:typed_data';
import 'package:flutter/material.dart';
import 'ready_conversation_webview.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:soduwork_mobile/core/cloud_conversation_request.dart';
import 'package:soduwork_mobile/core/artifact_download.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/screens/app_shell.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/state/session_feed.dart';
import 'package:soduwork_mobile/ui/conversation_drawer.dart';
import 'package:soduwork_mobile/ui/conversation_header.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'package:soduwork_mobile/ui/shared_conversation_native.dart';
import 'package:soduwork_mobile/ui/workspace_resource_pane.dart';
// ignore: depend_on_referenced_packages
import 'package:webview_flutter_platform_interface/webview_flutter_platform_interface.dart';

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    WebViewPlatform.instance = ReadyConversationWebView();
  });

  for (final destination in [
    'cloud',
    'work-computer',
    'plugin-cloud',
    'library-cloud',
    'uncached-cloud',
  ]) {
    testWidgets(
      'new $destination conversation never inherits the previous title',
      (tester) async {
        expect(sharedConversationAvailable, isTrue);
        final state = _TitleState(destination);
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
        String header() => tester
            .widget<ConversationHeader>(find.byType(ConversationHeader))
            .title;

        final previous = state.tasks.single;
        tester
            .widget<ConversationDrawer>(
              find.byType(ConversationDrawer, skipOffstage: false),
            )
            .onEntry(SessionFeedEntry(previous));
        await tester.pumpAndSettle();
        expect(header(), previous.title);
        final oldView = view();

        if (destination == 'work-computer') {
          tester
              .widget<ConversationDrawer>(
                find.byType(ConversationDrawer, skipOffstage: false),
              )
              .onNew();
        } else if (destination == 'plugin-cloud') {
          expect(
            await oldView.onRequest('workAction', {
              'actionId': 'work.plugin.create',
              'text': 'Prepare a text method',
            }),
            {'ok': true, 'newSession': true},
          );
        } else if (destination == 'library-cloud') {
          tester
              .widget<ConversationDrawer>(
                find.byType(ConversationDrawer, skipOffstage: false),
              )
              .onResource!('library');
          await tester.pumpAndSettle();
          await tester
              .widget<WorkspaceResourcePane>(find.byType(WorkspaceResourcePane))
              .onDiscuss!([
            DownloadedArtifact(
              bytes: Uint8List.fromList([65, 66]),
              filename: 'fixture.txt',
              contentType: 'text/plain',
            ),
          ], 'Read the fixture');
        } else {
          await tester.tap(find.byTooltip('新对话'));
        }
        await tester.pumpAndSettle();
        final fresh = view();
        final ready = await fresh.onRequest('ready', {}) as Map;
        expect(ready['taskId'], '');
        expect(ready['title'], '');
        expect(header(), 'SoduWork');

        final files = destination == 'library-cloud'
            ? [
                await fresh.onRequest('initialLibraryFile', {'index': 0}),
              ]
            : const [];
        final receipt =
            await fresh.onRequest('send', {
                  'messageId': 'new-title-$destination',
                  'text': state.newTitle,
                  'agentId': 'pi',
                  'targetRunnerId': state.runnerId,
                  'targetRunnerKind': state.runnerKind,
                  'model': 'fixture-model',
                  'files': files,
                })
                as Map;
        expect(receipt['taskId'], state.newId);
        await fresh.onRequest('created', {'taskId': state.newId});
        await tester.pumpAndSettle();
        expect(header(), state.cacheAcceptedTask ? state.newTitle : 'SoduWork');
        expect(header(), isNot(previous.title));
        expect(state.sends, 1);
        expect(state.acceptedOptions!['targetRunnerId'], state.runnerId);
        expect(state.acceptedOptions!['targetRunnerKind'], state.runnerKind);
        expect(state.findTask(previous.id), same(previous));
        expect(state.stopCalls, 0);

        // A late event from the disposed previous route cannot restore its title.
        await oldView.onRequest('created', {'taskId': previous.id});
        await tester.pumpAndSettle();
        expect(header(), state.cacheAcceptedTask ? state.newTitle : 'SoduWork');
        await tester.pumpWidget(const SizedBox.shrink());
        await tester.pump();
        expect(tester.takeException(), isNull);
      },
    );
  }
}

class _TitleState extends MobileState {
  final String destination;
  _TitleState(this.destination) {
    phase = MobilePhase.ready;
    api = SoduWorkApi(
      store: store,
      endpoint: endpoint,
      client: MockClient((_) async => http.Response('{}', 200)),
    );
    tasks = [
      WorkTask.fromJson({
        'id': 'previous-$destination',
        'title': destination == 'work-computer'
            ? 'Previous cloud title'
            : 'Previous PC title',
        'status': 'todo',
        'origin': 'cloud-conversation',
        'ai': {
          'state': 'stopped',
          'runnerKind': destination == 'work-computer'
              ? 'cloud'
              : 'work-computer',
        },
      }),
    ];
  }
  String get runnerKind =>
      destination == 'work-computer' ? 'work-computer' : 'cloud';
  String get runnerId => 'fixture-$runnerKind';
  String get newId => 'new-$destination';
  String get newTitle => 'New $destination title';
  bool get cacheAcceptedTask => destination != 'uncached-cloud';
  int sends = 0;
  int stopCalls = 0;
  Map<String, dynamic>? acceptedOptions;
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
        'runnerId': runnerId,
        'runnerKind': runnerKind,
        'modelPick': true,
        if (runnerKind == 'work-computer') 'clientId': 'fixture-pc',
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
    acceptedOptions = Map.of(request!.options);
    pendingCloudRequest = null;
    if (cacheAcceptedTask) {
      tasks = [
        ...tasks,
        WorkTask.fromJson({
          'id': newId,
          'title': newTitle,
          'status': 'todo',
          'origin': 'cloud-conversation',
          'ai': {'state': 'running', 'runnerKind': runnerKind},
        }),
      ];
    }
    return {'ok': true, 'taskId': newId};
  }

  @override
  Future<Map<String, dynamic>> stopConversation(String taskId) async {
    stopCalls++;
    return {'ok': true};
  }
}
