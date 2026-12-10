import 'dart:async';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/state/account_history_directory.dart';

class _Api extends SoduWorkApi {
  _Api()
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'http://localhost',
        ),
      );
  final cursors = <String>[];
  final firstPage = Completer<Map<String, dynamic>>();
  int titleReads = 0;
  @override
  Future<Map<String, dynamic>> conversationSession(
    String taskId, {
    String ref = '',
    int since = 0,
    int limit = 400,
  }) {
    titleReads++;
    return firstPage.future;
  }

  Future<Map<String, dynamic>> Function(String) cloud = (cursor) async => {
    'chats': [
      {
        'id': 'remote',
        'taskId': 'task',
        'title': 'Same title',
        'state': 'done',
      },
    ],
    'hasMore': false,
  };
  @override
  Future<Map<String, dynamic>> projectConversationDirectory(int after) async =>
      {
        'items': after == 0
            ? [
                {
                  'id': 'account',
                  'sourceSessionId': 'native',
                  'title': 'Same title',
                  'revision': 1,
                },
              ]
            : [],
        'cursor': 1,
        'hasMore': false,
      };
  @override
  Future<Map<String, dynamic>> accountCloudDirectory(String cursor) {
    cursors.add(cursor);
    return cloud(cursor);
  }
}

void main() {
  test(
    'private directory titles resolve by task and ref without blocking or overwriting explicit names',
    () async {
      final api = _Api(), directory = AccountHistoryDirectory();
      api.cloud = (_) async => {
        'chats': [
          {
            'taskId': 'task',
            'ref': 'ref',
            'title': '云端会话',
            'titleFromContent': true,
          },
          {'taskId': 'other', 'title': '自己改的标题'},
        ],
        'hasMore': false,
      };
      final changed = Completer<void>();
      await directory.refresh(
        api,
        () => true,
        onTitlesChanged: changed.complete,
      );
      expect(directory.clouds.first.task.title, '云端会话');
      api.firstPage.complete({
        'taskId': 'task',
        'ref': 'ref',
        'items': [
          {'kind': 'step', 'text': '不应成为标题'},
          {
            'kind': 'user',
            'full':
                '请读附件。\n谢谢\n\n<soduwork-input-attachments>{"files":[{}]}</soduwork-input-attachments>',
          },
        ],
      });
      await changed.future;
      expect(directory.clouds.map((r) => r.task.title), ['请读附件。 谢谢', '自己改的标题']);
      await directory.refresh(api, () => true);
      expect(api.titleReads, 1);
      expect(directory.clouds.first.task.title, '请读附件。 谢谢');
    },
  );

  test(
    'a prior account cannot publish a pending private title after clear',
    () async {
      final api = _Api(), directory = AccountHistoryDirectory();
      api.cloud = (_) async => {
        'chats': [
          {'taskId': 'old', 'titleFromContent': true},
        ],
        'hasMore': false,
      };
      await directory.refresh(api, () => true);
      directory.clear();
      api.firstPage.complete({
        'taskId': 'old',
        'items': [
          {'kind': 'user', 'text': 'private'},
        ],
      });
      await Future<void>.delayed(Duration.zero);
      expect(directory.clouds, isEmpty);
    },
  );
  test(
    'account history works without a connected PC and preserves namesakes',
    () async {
      final api = _Api(), directory = AccountHistoryDirectory();
      await directory.refresh(api, () => true);
      expect(api.historyDesktopId, isEmpty);
      expect(directory.error, isEmpty);
      expect(directory.originals.conversations.single.id, 'account');
      expect(directory.clouds.single.task.id, 'task');
      expect(directory.clouds.single.task.title, 'Same title');
    },
  );

  test(
    'cloud directory reads every page and ignores task-board visibility',
    () async {
      final api = _Api(), directory = AccountHistoryDirectory();
      api.cloud = (cursor) async => {
        'chats': [
          {'taskId': cursor.isEmpty ? 'one' : 'two', 'title': 'Same title'},
        ],
        'hasMore': cursor.isEmpty,
        'nextCursor': cursor.isEmpty ? 'next' : '',
      };
      await directory.refresh(api, () => true);
      expect(api.cursors, ['', 'next']);
      expect(directory.clouds.map((r) => r.task.id), ['one', 'two']);
    },
  );

  test(
    'a partial directory cannot replace a complete previous snapshot',
    () async {
      final api = _Api(), directory = AccountHistoryDirectory();
      await directory.refresh(api, () => true);
      api.cloud = (cursor) async => {
        'chats': [
          {'taskId': 'partial'},
        ],
        'hasMore': true,
        'nextCursor': '',
      };
      await directory.refresh(api, () => true);
      expect(directory.error, isNotEmpty);
      expect(directory.clouds.single.task.id, 'task');
    },
  );

  test(
    'a late old-account reply cannot overwrite the new account directory',
    () async {
      final api = _Api(), directory = AccountHistoryDirectory();
      final delayed = Completer<Map<String, dynamic>>();
      api.cloud = (_) => delayed.future;
      final first = directory.refresh(api, () => true);
      await Future<void>.delayed(Duration.zero);
      directory.clear();
      api.cloud = (_) async => {
        'chats': [
          {'taskId': 'new-account'},
        ],
        'hasMore': false,
      };
      await directory.refresh(api, () => true);
      delayed.complete({
        'chats': [
          {'taskId': 'old-account'},
        ],
        'hasMore': false,
      });
      await first;
      expect(directory.clouds.single.task.id, 'new-account');
      expect(directory.loading, isFalse);
    },
  );

  test(
    'revocation clears account history instead of retaining private rows',
    () async {
      final api = _Api(), directory = AccountHistoryDirectory();
      await directory.refresh(api, () => true);
      api.cloud = (_) async => throw const ApiFailure('revoked', status: 403);
      await directory.refresh(api, () => true);
      expect(directory.originals.conversations, isEmpty);
      expect(directory.clouds, isEmpty);
      expect(directory.error, 'revoked');
      expect(directory.loading, isFalse);
    },
  );
}
