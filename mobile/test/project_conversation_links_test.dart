import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/core/conversation_projects.dart';
import 'package:soduwork_mobile/core/project_conversation_links.dart';
import 'package:soduwork_mobile/models/account_conversation.dart';
import 'account_conversation_screen_test.dart' as fixture;

AccountConversation row(
  String id, {
  String task = '',
  String pc = 'pc-a',
  String session = 'native',
  String projectSource = '',
  bool local = false,
  bool deleted = false,
}) => AccountConversation.fromJson({
  'id': id,
  'taskProjectionId': task,
  'sourceClientId': pc,
  'sourceSessionId': session,
  'projectSourceSessionId': projectSource,
  'localReplica': local,
  'deleted': deleted,
  'title': 'Same title',
});

void main() {
  test(
    'PC project cloud projection matches its phone task through the verified copy alias',
    () {
      String member(String pc, String session) =>
          'member:${base64Url.encode(utf8.encode(jsonEncode({'client': pc, 'session': session})))}';
      final original = member('pc-a', 'cloud-sync-original');
      final otherPc = member('pc-b', 'cloud-sync-original');
      final otherSession = member('pc-a', 'cloud-sync-other');
      final projects = [
        ConversationProject('project-one', 'One', [
          original,
          otherPc,
          otherSession,
        ]),
      ];
      final links = ProjectConversationLinks(
        [
          row(
            'pc-copy',
            local: true,
            task: 'task',
            session: 'copy-hash',
            projectSource: 'cloud-sync-original',
          ),
        ],
        [],
        projects,
      );
      expect(links.aliases(taskId: 'task'), contains(original));
      expect(links.aliases(accountId: 'pc-copy'), contains(original));
      expect(links.aliases(taskId: 'task'), isNot(contains(otherPc)));
      expect(links.aliases(taskId: 'task'), isNot(contains(otherSession)));
      expect(links.aliases(taskId: 'other-task'), isNot(contains(original)));
      expect(links.writableId(taskId: 'task'), 'cloud-task:task');
      for (final copy in [
        row('pc-copy', local: true, task: 'task', session: 'copy-hash'),
        row(
          'pc-copy',
          local: true,
          session: 'copy-hash',
          projectSource: 'cloud-sync-original',
        ),
        row(
          'pc-copy',
          task: 'task',
          session: 'copy-hash',
          projectSource: 'cloud-sync-original',
        ),
      ]) {
        expect(
          ProjectConversationLinks(
            [copy],
            [],
            projects,
          ).aliases(accountId: 'pc-copy'),
          isNot(contains(original)),
        );
      }
    },
  );

  test(
    'Hub identity lookup consumes all pages without using local transport IDs',
    () async {
      final cursors = <String?>[];
      final state = await fixture.ready(
        MockClient((request) async {
          expect(request.method, 'GET');
          expect(request.url.path, '/api/v1/account-conversations');
          cursors.add(request.url.queryParameters['after']);
          final first = cursors.length == 1;
          return fixture.json({
            'items': [
              {
                'id': first ? 'wrong-pc' : 'acct-native',
                'sourceClientId': first ? 'pc-b' : 'pc-a',
                'sourceSessionId': 'native',
                'revision': first ? 3 : 5,
              },
            ],
            'cursor': first ? 3 : 5,
            'hasMore': first,
          });
        }),
      );
      addTearDown(state.dispose);
      state.api.selectHistoryDesktop('pc-a');
      await state.accountConversations.refresh(
        isCurrent: () => true,
        load: ({required after, required limit}) async => {
          'items': [
            {
              'id': 'pc-transport',
              'localReplica': true,
              'sourceClientId': 'pc-a',
              'sourceSessionId': 'native',
              'revision': 1,
            },
          ],
          'cursor': 1,
          'hasMore': false,
        },
      );
      final links = await ProjectConversationLinks.load(state, []);
      expect(cursors, ['0', '3']);
      expect(
        links.writableId(accountId: 'pc-transport'),
        'account:acct-native',
      );
    },
  );
  test('late Hub identity mapping is rejected after changing PC', () async {
    late void Function() switchPc;
    final state = await fixture.ready(
      MockClient((request) async {
        switchPc();
        return fixture.json({'items': [], 'cursor': 0, 'hasMore': false});
      }),
    );
    addTearDown(state.dispose);
    state.api.selectHistoryDesktop('pc-a');
    switchPc = () => state.api.selectHistoryDesktop('pc-b');
    await expectLater(
      ProjectConversationLinks.load(state, [
        const ConversationProject('project-one', 'One', ['account:remote']),
      ]),
      throwsA(isA<ApiFailure>()),
    );
  });
  test('native references resolve only the exact PC and source session', () {
    final links = ProjectConversationLinks(
      [row('pc-transport', local: true)],
      [
        row('wrong-pc', pc: 'pc-b'),
        row('wrong-session', session: 'other'),
        row('acct-real'),
      ],
      [],
    );
    expect(links.writableId(accountId: 'pc-transport'), 'account:acct-real');
    expect(
      links.aliases(accountId: 'pc-transport'),
      contains('account:acct-real'),
    );
    expect(
      links.aliases(accountId: 'pc-transport'),
      isNot(contains('account:wrong-pc')),
    );
  });
  test(
    'task and local transcript collapse to one canonical project identity',
    () {
      final links = ProjectConversationLinks(
        [row('pc-copy', local: true, task: 'task')],
        [row('acct-copy', task: 'task')],
        [],
      );
      expect(links.writableId(taskId: 'task'), 'cloud-task:task');
      expect(links.writableId(accountId: 'pc-copy'), 'cloud-task:task');
      expect(
        links.aliases(taskId: 'task'),
        containsAll(['task:task', 'cloud-task:task', 'account:acct-copy']),
      );
    },
  );
  test(
    'unregistered, deleted and ambiguous native copies cannot be assigned',
    () {
      final local = [row('pc-copy', local: true)];
      expect(
        ProjectConversationLinks(
          local,
          [],
          [],
        ).writableId(accountId: 'pc-copy'),
        isNull,
      );
      expect(
        ProjectConversationLinks(local, [
          row('deleted', deleted: true),
        ], []).writableId(accountId: 'pc-copy'),
        isNull,
      );
      expect(
        ProjectConversationLinks(local, [
          row('one'),
          row('two'),
        ], []).writableId(accountId: 'pc-copy'),
        isNull,
      );
    },
  );
  test(
    'existing opaque membership can be matched but never fabricated for writes',
    () {
      final id =
          'member:${base64Url.encode(utf8.encode(jsonEncode({'client': 'pc-a', 'session': 'native'})))}';
      final links = ProjectConversationLinks(
        [row('pc-copy', local: true)],
        [],
        [
          ConversationProject('project-one', 'One', [id, 'member:invalid']),
        ],
      );
      expect(links.aliases(accountId: 'pc-copy'), contains(id));
      expect(
        links.aliases(accountId: 'pc-copy'),
        isNot(contains('member:invalid')),
      );
      expect(links.writableId(accountId: 'pc-copy'), isNull);
    },
  );
}
