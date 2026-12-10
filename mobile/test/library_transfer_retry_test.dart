import 'dart:async';
import 'dart:convert';

import 'package:crypto/crypto.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:soduwork_mobile/core/artifact_download.dart';
import 'package:soduwork_mobile/screens/library_screen.dart';
import 'package:soduwork_mobile/ui/library_actions.dart';

import 'library_screen_test.dart' as fixture;

class _TransferLibrary {
  static const firstName = '项目背景与验收说明_需要完整保留的材料.txt';
  static const secondName = '第二份补充计划.txt';
  final bytes = {
    'first': utf8.encode('first original bytes'),
    'second': utf8.encode('second original bytes'),
  };
  final reads = <String>[];
  int lists = 0;
  String failing = '';
  Completer<http.Response>? pending;

  Future<http.Response> handle(http.Request request) async {
    if (request.url.path.endsWith('/targets')) {
      return fixture.reply({
        'items': [
          {
            'id': 'transfer-pc',
            'name': '本次资料电脑',
            'ready': true,
            'libraryReady': true,
          },
        ],
      });
    }
    if (request.url.path.endsWith('/storage/status')) {
      return fixture.reply({
        'remote': {'available': false, 'connected': false},
      });
    }
    expect(
      request.url.path,
      '/api/v1/desktop-capabilities/transfer-pc/requests',
    );
    expect(request.method, 'POST');
    final payload = jsonDecode(request.body) as Map;
    expect(payload['operation'], 'library.call');
    final args = payload['args'] as Map;
    final body = args['body'] as Map;
    if (args['action'] == 'list') {
      lists++;
      return fixture.reply({
        'ok': true,
        'folders': [],
        'items': [
          {
            'id': 'first',
            'filename': firstName,
            'size': bytes['first']!.length,
          },
          {
            'id': 'second',
            'filename': secondName,
            'size': bytes['second']!.length,
          },
        ],
      });
    }
    expect(args['action'], 'readChunk');
    final id = args['id'] as String;
    expect(body['offset'], 0);
    reads.add(id);
    if (pending != null) return pending!.future;
    if (failing == id) return fixture.reply({'detail': '这份资料读取失败，请重试'}, 503);
    return chunk(id);
  }

  http.Response chunk(String id) => fixture.reply({
    'ok': true,
    'data': base64Encode(bytes[id]!),
    'offset': 0,
    'size': bytes[id]!.length,
    'revision': 'fixture-revision',
    'sha256': sha256.convert(bytes[id]!).toString(),
    'name': id == 'first' ? firstName : secondName,
    'contentType': 'text/plain',
  });
}

Future<fixture.StateFixture> _show(
  WidgetTester tester,
  _TransferLibrary api,
  Widget child,
) async {
  final state = await fixture.showPage(
    tester,
    Builder(
      builder: (context) => MediaQuery(
        data: MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(2)),
        child: child,
      ),
    ),
    fixture.apiFor(api.handle),
  );
  tester.view.physicalSize = const Size(320, 740);
  await tester.pumpAndSettle();
  return state;
}

Future<void> _selectAll(WidgetTester tester) async {
  await tester.ensureVisible(find.widgetWithText(TextButton, '选择'));
  await tester.tap(find.widgetWithText(TextButton, '选择'));
  await tester.pumpAndSettle();
  await tester.ensureVisible(find.widgetWithText(TextButton, '全选'));
  await tester.tap(find.widgetWithText(TextButton, '全选'));
  await tester.pumpAndSettle();
}

Future<void> _discuss(WidgetTester tester) async {
  final button = find.widgetWithText(TextButton, '对话');
  await tester.ensureVisible(button);
  await tester.pumpAndSettle();
  await tester.tap(button);
}

void main() {
  testWidgets(
    'declining the conversation transition keeps the selected materials on a narrow screen',
    (tester) async {
      final api = _TransferLibrary();
      var callbacks = 0;
      await _show(
        tester,
        api,
        LibraryScreen(
          onDiscuss: (files, _) async {
            callbacks++;
            expect(files.map((file) => file.filename), [
              _TransferLibrary.firstName,
              _TransferLibrary.secondName,
            ]);
            // The caller may return without leaving when an existing draft is kept.
          },
        ),
      );
      await _selectAll(tester);
      await _discuss(tester);
      await tester.pumpAndSettle();
      expect(callbacks, 1);
      expect(find.widgetWithText(TextButton, '取消选择'), findsOneWidget);
      expect(
        tester
            .widgetList<Checkbox>(find.byType(Checkbox))
            .map((box) => box.value),
        [true, true],
      );
      expect(api.lists, 1);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'partial batch read failure keeps selection and retries without handing off partial materials',
    (tester) async {
      final api = _TransferLibrary()..failing = 'second';
      final transfers = <List<DownloadedArtifact>>[];
      await _show(
        tester,
        api,
        LibraryScreen(onDiscuss: (files, _) async => transfers.add(files)),
      );
      await _selectAll(tester);
      await _discuss(tester);
      await tester.pumpAndSettle();
      expect(api.reads, ['first', 'second']);
      expect(transfers, isEmpty);
      expect(
        tester
            .widgetList<Checkbox>(find.byType(Checkbox))
            .map((box) => box.value),
        [true, true],
      );
      expect(
        tester
            .widget<TextButton>(find.widgetWithText(TextButton, '对话'))
            .onPressed,
        isNotNull,
      );
      api.failing = '';
      await _discuss(tester);
      await tester.pumpAndSettle();
      expect(transfers, hasLength(1));
      expect(transfers.single.map((file) => file.bytes), [
        api.bytes['first'],
        api.bytes['second'],
      ]);
      expect(api.reads, ['first', 'second', 'first', 'second']);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'single-file picker stays open after download failure and returns original bytes on retry',
    (tester) async {
      final api = _TransferLibrary()..failing = 'first';
      DownloadedArtifact? selected;
      await _show(
        tester,
        api,
        Builder(
          builder: (context) => TextButton(
            onPressed: () async => selected = await pickLibraryFile(context),
            child: const Text('打开资料选择'),
          ),
        ),
      );
      await tester.tap(find.text('打开资料选择'));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text(_TransferLibrary.firstName));
      await tester.tap(find.text(_TransferLibrary.firstName));
      await tester.pumpAndSettle();
      expect(selected, isNull);
      expect(find.byType(LibraryScreen), findsOneWidget);
      api.failing = '';
      await tester.ensureVisible(find.text(_TransferLibrary.firstName));
      await tester.tap(find.text(_TransferLibrary.firstName));
      await tester.pumpAndSettle();
      expect(selected?.filename, _TransferLibrary.firstName);
      expect(selected?.bytes, api.bytes['first']);
      expect(find.byType(LibraryScreen), findsNothing);
      expect(api.reads, ['first', 'first']);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'account change during a material read prevents the conversation callback',
    (tester) async {
      final api = _TransferLibrary()..pending = Completer<http.Response>();
      var transfers = 0;
      final state = await _show(
        tester,
        api,
        LibraryScreen(onDiscuss: (_, _) async => transfers++),
      );
      await _selectAll(tester);
      await _discuss(tester);
      await tester.pump();
      await tester.pump();
      expect(api.reads, ['first']);
      state.change();
      api.pending!.complete(api.chunk('first'));
      await tester.pumpAndSettle();
      expect(transfers, 0);
      expect(api.reads, ['first']);
      expect(find.text('账号或服务已切换，请关闭后重新打开。'), findsOneWidget);
      expect(find.byType(Checkbox), findsNothing);
    },
  );
}
