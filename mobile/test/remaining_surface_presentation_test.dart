import 'dart:convert';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/artifact_download.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/account_conversation.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/models/conversation_models.dart';
import 'package:soduwork_mobile/screens/account_conversation_screen.dart';
import 'package:soduwork_mobile/screens/approval_detail_screen.dart';
import 'package:soduwork_mobile/screens/task_detail_screen.dart';
import 'package:soduwork_mobile/screens/cloud_conversation_screen.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/artifact_actions.dart';
import 'package:soduwork_mobile/ui/file_preview.dart';
import 'package:soduwork_mobile/ui/library_file_menu.dart';
import 'package:soduwork_mobile/ui/material_actions_menu.dart';
import 'package:soduwork_mobile/ui/mobile_feedback_card.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'package:soduwork_mobile/ui/cloud_conversation_deliverables.dart';
import 'package:soduwork_mobile/ui/work_widgets.dart';

import 'account_conversation_screen_test.dart' as account;
import 'account_conversation_sync_test.dart' as transcript;
import 'cloud_conversation_screen_test.dart' as cloud;

const remainingLongError =
    '连接暂时中断，请保留当前资料并稍后重试。文件与会话仍然保留。'
    'RequestReference_without_breaks_abcdefghijklmnopqrstuvwxyz0123456789'
    'abcdefghijklmnopqrstuvwxyz0123456789';

class RemainingCloudFixture extends cloud.ConversationFixture {
  bool fail = true;

  @override
  Future<Map<String, dynamic>> loadConversationSession(
    String taskId, {
    String ref = '',
    int since = 0,
    int limit = 400,
  }) async {
    if (fail) throw const ApiFailure(remainingLongError, status: 503);
    return super.loadConversationSession(
      taskId,
      ref: ref,
      since: since,
      limit: limit,
    );
  }
}

DownloadedArtifact remainingFile(String name, List<int> bytes) =>
    DownloadedArtifact(
      bytes: Uint8List.fromList(bytes),
      filename: name,
      contentType: 'application/octet-stream',
    );

Widget remainingHost(Widget page, {MobileState? state, double scale = 2}) {
  final app = MaterialApp(
    theme: SoduWorkTheme.light(),
    builder: (context, child) => MediaQuery(
      data: MediaQuery.of(
        context,
      ).copyWith(textScaler: TextScaler.linear(scale)),
      child: child!,
    ),
    home: page,
  );
  return state == null ? app : MobileScope(state: state, child: app);
}

void main() {
  setUp(() {
    TestWidgetsFlutterBinding.ensureInitialized();
  });

  Future<void> narrow(WidgetTester tester, {double height = 568}) async {
    tester.view.physicalSize = Size(320, height);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
  }

  for (final page in [
    const TaskDetailScreen(taskId: 'task'),
    const ApprovalDetailScreen(approvalId: 'approval'),
  ]) {
    testWidgets(
      '${page.runtimeType} keeps a long load error and retry reachable',
      (tester) async {
        await narrow(tester);
        final state = await account.ready(
          MockClient((request) async {
            expect(request.method, 'GET');
            return http.Response(
              jsonEncode({'detail': remainingLongError}),
              503,
              headers: {'content-type': 'application/json; charset=utf-8'},
            );
          }),
        );
        addTearDown(state.dispose);
        await tester.pumpWidget(remainingHost(page, state: state));
        await tester.pumpAndSettle();
        expect(find.text(remainingLongError), findsOneWidget);
        await tester.ensureVisible(find.text('重试'));
        expect(find.text('重试').hitTestable(), findsOneWidget);
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox.shrink());
      },
    );
  }

  testWidgets(
    'large file sizes and long names remain readable without growing past the card',
    (tester) async {
      await narrow(tester);
      final attachment = ConversationAttachment.fromJson({
        'id': 'file',
        'filename': '需要保留全文的原始交付文件' * 12,
        'size': 10737418240,
        'role': 'output',
      });
      await tester.pumpWidget(
        remainingHost(
          Scaffold(
            body: CloudConversationDeliverables(
              attachments: [attachment],
              onOpen: (_) => fail('No open was requested'),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byTooltip(attachment.filename), findsOneWidget);
      expect(find.byTooltip(formatBytes(attachment.size)), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'keyboard keeps composer and scrollable recovery and acceptance reachable',
    (tester) async {
      await narrow(tester, height: 740);
      tester.view.viewInsets = const FakeViewPadding(bottom: 300);
      addTearDown(tester.view.resetViewInsets);
      final state = cloud.ConversationFixture()
        ..artifactSyncFails = true
        ..pendingApprovals = [
          ApprovalItem.fromJson({
            'id': 'approval',
            'action': 'uat',
            'status': 'pending',
            'task': {'id': 'task', 'title': '核对交付'},
          }),
        ];
      addTearDown(state.dispose);
      await tester.pumpWidget(
        remainingHost(
          const CloudConversationScreen(
            taskId: 'task',
            title: '核对交付',
            agentLabel: 'Pi',
          ),
          state: state,
        ),
      );
      await tester.pumpAndSettle();
      expect(tester.widget<TextField>(find.byType(TextField)).enabled, isTrue);
      expect(
        tester.getRect(find.byType(TextField)).bottom,
        lessThanOrEqualTo(440),
      );
      expect(state.artifactSyncs, 0);
      final timeline = find.byKey(const Key('conversation-timeline'));
      final messages = tester.state<ScrollableState>(
        find.descendant(of: timeline, matching: find.byType(Scrollable)),
      );
      // History opens at the latest message. Pull to refresh from its top edge.
      if (messages.position.extentBefore > 0) {
        await tester.drag(
          timeline,
          Offset(0, messages.position.extentBefore + 24),
        );
        await tester.pumpAndSettle();
      }
      await tester.drag(timeline, const Offset(0, 320));
      await tester.pumpAndSettle();
      expect(state.artifactSyncs, 1);
      await tester.ensureVisible(find.text('重试'));
      expect(find.text('重试').hitTestable(), findsOneWidget);
      state.artifactSyncFails = false;
      await tester.tap(find.text('重试'));
      await tester.pumpAndSettle();
      expect(state.artifactSyncs, 2);
      expect(find.text('重试'), findsNothing);
      await tester.ensureVisible(find.text('通过验收'));
      expect(find.text('通过验收').hitTestable(), findsOneWidget);
      expect(state.decisions, isEmpty);
      expect(state.sent, isEmpty);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets('empty and unsupported files keep readable scrollable notices', (
    tester,
  ) async {
    await narrow(tester, height: 320);
    for (final item in [
      (remainingFile('empty.txt', []), '空文件'),
      (remainingFile('empty.md', utf8.encode('  \n')), '空文件'),
      (
        remainingFile('empty.zip', ZipEncoder().encodeBytes(Archive())),
        '压缩包为空',
      ),
      (remainingFile('document.unknown', [1, 2]), '此格式可保存到设备，或选择其他应用打开。'),
      (remainingFile('broken.docx', [1, 2]), '无法预览此文件，可保存原件或用其他应用打开。'),
    ]) {
      await tester.pumpWidget(
        remainingHost(
          Scaffold(
            body: FilePreview(
              key: ValueKey(item.$1.filename),
              file: item.$1,
              openMember: (_, {entry, resources}) async =>
                  fail('No file open was requested'),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text(item.$2), findsOneWidget);
      expect(find.byType(MobileFeedbackCard), findsOneWidget);
      expect(tester.takeException(), isNull);
    }
  });

  testWidgets(
    'archive long paths keep their full tooltip and original open target',
    (tester) async {
      await narrow(tester);
      final path = '${'资料原始路径很长/' * 10}原件.txt';
      final archive = Archive()
        ..addFile(ArchiveFile(path, 3, utf8.encode('abc')))
        ..addFile(ArchiveFile('second.txt', 3, utf8.encode('def')));
      DownloadedArtifact? opened;
      await tester.pumpWidget(
        remainingHost(
          Scaffold(
            body: FilePreview(
              file: remainingFile(
                'archive.zip',
                ZipEncoder().encodeBytes(archive),
              ),
              openMember: (file, {entry, resources}) async => opened = file,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byTooltip(path), findsOneWidget);
      await tester.tap(find.byTooltip(path));
      await tester.pump();
      expect(opened?.filename, '原件.txt');
      expect(utf8.decode(opened!.bytes), 'abc');
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'device file sheet keeps long name and export actions reachable',
    (tester) async {
      await narrow(tester);
      final state = await account.ready(
        MockClient((_) async => throw StateError('Unexpected HTTP')),
      );
      addTearDown(state.dispose);
      final file = remainingFile('${'完整资料名称' * 16}.bin', [1, 2]);
      await tester.pumpWidget(
        remainingHost(
          Builder(
            builder: (context) => Scaffold(
              body: TextButton(
                onPressed: () =>
                    exportMobileFile(context, file, openOnDevice: true),
                child: const Text('打开'),
              ),
            ),
          ),
          state: state,
        ),
      );
      await tester.tap(find.text('打开'));
      await tester.pumpAndSettle();
      expect(find.byTooltip(file.filename), findsOneWidget);
      await tester.ensureVisible(find.text('保存到设备'));
      expect(find.text('保存到设备').hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.tap(find.byTooltip('关闭'));
      await tester.pumpAndSettle();
      expect(find.text('打开'), findsOneWidget);
    },
  );

  testWidgets(
    'name dialog scrolls a long title without changing the input value',
    (tester) async {
      await narrow(tester, height: 480);
      String? result;
      await tester.pumpWidget(
        remainingHost(
          Builder(
            builder: (context) => Scaffold(
              body: TextButton(
                onPressed: () async {
                  result = await libraryTextDialog(
                    context,
                    title: '请确认这份资料的完整名称' * 5,
                    initial: '原始名称',
                  );
                },
                child: const Text('打开'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('打开'));
      await tester.pumpAndSettle();
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        '原始名称',
      );
      expect(find.text('确认').hitTestable(), findsOneWidget);
      await tester.tap(find.text('确认'));
      await tester.pumpAndSettle();
      expect(result, '原始名称');
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'cloud load error stays scrollable and retries the same conversation',
    (tester) async {
      await narrow(tester);
      final state = RemainingCloudFixture();
      addTearDown(state.dispose);
      await tester.pumpWidget(
        remainingHost(
          const CloudConversationScreen(
            taskId: 'task',
            title: '核对资料',
            agentLabel: 'Pi',
          ),
          state: state,
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.text(remainingLongError), findsOneWidget);
      await tester.ensureVisible(find.text('重新加载'));
      expect(find.text('重新加载').hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
      state.fail = false;
      await tester.tap(find.text('重新加载'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.text('计划已核对'), findsOneWidget);
      expect(state.sent, isEmpty);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'account transcript failure is not rendered as a successful empty list',
    (tester) async {
      await narrow(tester);
      var reads = 0;
      final state = await account.ready(
        MockClient((_) async {
          reads++;
          return http.Response(
            jsonEncode({'detail': remainingLongError}),
            503,
            headers: {'content-type': 'application/json; charset=utf-8'},
          );
        }),
      );
      addTearDown(state.dispose);
      final row = AccountConversation.fromJson({
        ...transcript.row('conversation-one', 1),
        'title': '需要完整保留的会话标题' * 12,
        'sourceDeviceName': '设备来源名称' * 18,
      });
      await tester.pumpWidget(
        remainingHost(
          AccountConversationScreen(conversation: row),
          state: state,
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byTooltip(row.displayTitle), findsOneWidget);
      expect(find.text('尚无已同步的聊天内容'), findsNothing);
      expect(find.text('会话暂时无法读取'), findsOneWidget);
      await tester.ensureVisible(find.text('重试'));
      expect(find.text('重试').hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
      expect(reads, 1);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets('material menu keeps every action reachable at large text size', (
    tester,
  ) async {
    await narrow(tester);
    String? action;
    await tester.pumpWidget(
      remainingHost(
        Builder(
          builder: (context) => Scaffold(
            body: TextButton(
              onPressed: () async {
                action = await showMaterialActions(
                  context,
                  anchor: const Rect.fromLTWH(24, 520, 40, 40),
                );
              },
              child: const Text('材料'),
            ),
          ),
        ),
        scale: 2.5,
      ),
    );
    await tester.tap(find.text('材料'));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('插件与工具'));
    expect(find.text('插件与工具').hitTestable(), findsOneWidget);
    expect(tester.takeException(), isNull);
    await tester.tap(find.text('插件与工具'));
    await tester.pumpAndSettle();
    expect(action, 'plugins');
  });
}
