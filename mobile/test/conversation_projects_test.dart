import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:soduwork_mobile/core/conversation_projects.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));
  test(
    'cloud-only Hub keeps empty projects on this device until the first cloud chat',
    () async {
      final api = _Api()..cloudOnly = true;
      ConversationProjects open(String account) =>
          ConversationProjects('https://hub.test', account, api: api);
      final id = await open('alice').create('空项目');
      expect((await open('alice').read()).last.id, id);
      expect((await open('bob').read()).any((row) => row.id == id), isFalse);
      await open('alice').save('新名称', id: id);
      expect((await open('alice').read()).last.name, '新名称');
      final discarded = await open('alice').create('临时项目');
      await open('alice').remove(discarded);
      expect(
        (await open('alice').read()).any((row) => row.id == discarded),
        isFalse,
      );
      await open('alice').moveChat(id, 'cloud-task:one', {});
      expect(api.rows.last['chatIds'], ['cloud-task:one']);
      await open('alice').moveChat(null, null, {'cloud-task:one'});
      expect((await open('alice').read()).last.name, '新名称');
      await open('alice').moveChat(id, 'cloud-task:two', {});
      expect(api.rows.last['chatIds'], ['cloud-task:two']);
      api.rows.last['deleted'] = true;
      expect((await open('alice').read()).any((row) => row.id == id), isFalse);
    },
  );
  test(
    'single-chat moves send one batch preserving unseen members and every alias',
    () async {
      final api = _Api()..directoryRevision = 'directory-1';
      api.rows.first['chatIds'] = ['member:opaque', 'task:one', 'account:copy'];
      api.rows.add({
        'id': 'project-two',
        'name': 'Two',
        'revision': 1,
        'chatIds': ['task:other'],
      });
      final store = ConversationProjects('https://hub.test', 'alice', api: api);
      await store.moveChat('project-two', 'cloud-task:one', {
        'task:one',
        'account:copy',
        'cloud-task:one',
      });
      expect(api.writes, isEmpty);
      expect(api.batches.single['directoryRevision'], 'directory-1');
      expect(
        (api.batches.single['edits'] as List)
            .map((edit) => [edit['id'], edit['revision']]),
        [
          ['project-one', 2],
          ['project-two', 1],
        ],
      );
      expect(api.rows.first['chatIds'], ['member:opaque']);
      expect(api.rows.last['chatIds'], ['task:other', 'cloud-task:one']);
      await store.moveChat(null, 'cloud-task:one', {'cloud-task:one'});
      expect(api.batches, hasLength(2));
      expect(api.batches.last['edits'], hasLength(1));
      expect(api.writes, isEmpty);
      expect(api.rows.last['chatIds'], ['task:other']);
      await expectLater(
        store.moveChat('project-two', 'account:pc-transport', {}),
        throwsFormatException,
      );
    },
  );
  test('a multi-project move requires Hub batch support before writing', () async {
    final api = _Api();
    api.rows.add({
      'id': 'project-two',
      'name': 'Two',
      'revision': 1,
      'chatIds': ['task:other'],
    });
    final store = ConversationProjects('https://hub.test', 'alice', api: api);

    await expectLater(
      store.moveChat('project-two', 'cloud-task:one', {'account:visible'}),
      throwsFormatException,
    );

    expect(api.writes, isEmpty);
    expect(api.batches, isEmpty);
    expect(api.rows.first['chatIds'], ['member:opaque', 'account:visible']);
    expect(api.rows.last['chatIds'], ['task:other']);
  });

  test('conflicting directory revisions never fall back to a project PUT', () async {
    final api = _Api()..directoryRevision = 'directory-1';
    api.rows.add({
      'id': 'project-two',
      'name': 'Two',
      'revision': 1,
      'chatIds': <String>[],
    });
    api.beforeBatch = () {
      api.rows.last['chatIds'] = ['cloud-task:one'];
      api.directoryRevision = 'directory-2';
    };
    final store = ConversationProjects('https://hub.test', 'alice', api: api);

    await expectLater(
      store.moveChat('project-one', 'cloud-task:one', {}),
      throwsA(isA<ApiFailure>().having((error) => error.status, 'status', 409)),
    );

    expect(api.batches.single['directoryRevision'], 'directory-1');
    expect(api.batches.single['edits'], hasLength(1));
    expect(api.writes, isEmpty);
    expect(api.rows.first['chatIds'], ['member:opaque', 'account:visible']);
    expect(api.rows.last['chatIds'], ['cloud-task:one']);
  });

  test('reading a local draft never sends a project write', () async {
    final api = _Api()..cloudOnly = true;
    final store = ConversationProjects('https://hub.test', 'alice', api: api);
    final draft = await store.create('Local empty project');
    final previousWrites = api.writes.length;
    api.directoryRevision = 'modern-hub';

    expect((await store.read()).last.id, draft);

    expect(api.writes, hasLength(previousWrites));
    expect(api.batches, isEmpty);
    expect(api.rows.map((row) => row['id']), ['project-one']);
  });

  test(
    'stale organize selection does not overwrite newer PC membership',
    () async {
      final api = _Api();
      final store = ConversationProjects('https://hub.test', 'alice', api: api);
      final old = (await store.read()).single.chatIds;
      api.rows.single['chatIds'] = [...old, 'task:pc-new'];
      await expectLater(
        store.assign('project-one', [], expectedChatIds: old),
        throwsFormatException,
      );
      expect(api.writes, isEmpty);
      expect(api.rows.single['chatIds'], contains('task:pc-new'));
    },
  );
  test('scope change blocks queued project edits', () async {
    final api = _Api();
    var current = true;
    final store = ConversationProjects(
      'https://hub.test',
      'alice',
      api: api,
      isCurrent: () => current,
    );
    await store.read();
    current = false;
    await expectLater(
      store.moveChat('project-one', 'task:new', {'task:new'}),
      throwsFormatException,
    );
    expect(api.writes, isEmpty);
  });
  test(
    'remote groups preserve unresolved members through rename and assignment',
    () async {
      final api = _Api();
      final store = ConversationProjects('https://hub.test', 'alice', api: api);
      expect((await store.read()).single.chatIds, [
        'member:opaque',
        'account:visible',
      ]);
      await store.save('手机改名', id: 'project-one');
      expect(api.writes.single.containsKey('chatIds'), isFalse);
      await store.assign('project-one', [
        'member:opaque',
        'account:visible',
        'task:new',
      ]);
      expect(api.rows.single['chatIds'], [
        'member:opaque',
        'account:visible',
        'task:new',
      ]);
      await store.remove('project-one');
      expect(api.rows.single['deleted'], isTrue);
      expect(await store.read(), isEmpty);
      expect(
        await ConversationProjects('https://hub.test', 'bob').read(),
        isEmpty,
      );
    },
  );
  test('revision conflict does not replace the last readable cache', () async {
    final api = _Api();
    final store = ConversationProjects('https://hub.test', 'alice', api: api);
    await store.read();
    api.conflict = true;
    await expectLater(
      store.save('未保存', id: 'project-one'),
      throwsA(isA<ApiFailure>()),
    );
    expect(
      (await ConversationProjects(
        'https://hub.test',
        'alice',
      ).read()).single.name,
      'PC项目',
    );
    expect(api.rows.single['name'], 'PC项目');
  });
  test(
    'stale cached members cannot resurrect projects or block creation after reset',
    () async {
      final legacy = ConversationProjects('https://hub.test', 'alice');
      await legacy.save('旧分组');
      final oldId = (await legacy.read()).single.id;
      await legacy.assign(oldId, ['member:obsolete', 'account:removed']);
      final api = _Api()..rows.clear();
      final store = ConversationProjects('https://hub.test', 'alice', api: api);
      expect(await store.read(), isEmpty);
      expect(await store.read(), isEmpty);
      expect(api.writes, isEmpty);
      await store.save('新项目');
      expect(api.writes, hasLength(1));
      expect(api.writes.single['chatIds'], isEmpty);
      expect((await store.read()).single.name, '新项目');
      api.rows.single['deleted'] = true;
      expect(await store.read(), isEmpty);
      expect(api.writes.length, 1);
    },
  );
  test(
    'invalid local cache cannot block an authoritative server read',
    () async {
      final api = _Api();
      final store = ConversationProjects('https://hub.test', 'alice', api: api);
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(store.storageKey, 'invalid old cache');
      expect((await store.read()).single.name, 'PC项目');
      expect(api.writes, isEmpty);
    },
  );
}

class _Api extends SoduWorkApi {
  final rows = <Map<String, dynamic>>[
    {
      'id': 'project-one',
      'name': 'PC项目',
      'revision': 2,
      'chatIds': ['member:opaque', 'account:visible'],
    },
  ];
  final writes = <Map<String, dynamic>>[];
  final batches = <Map<String, dynamic>>[];
  String? directoryRevision;
  void Function()? beforeBatch;
  bool conflict = false;
  bool cloudOnly = false;
  _Api()
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          baseUrl: 'https://hub.test',
          environment: SoduWorkEnvironment.development,
        ),
      );
  @override
  Future<Map<String, dynamic>> conversationProjects() async => {
    'items': rows.map((r) => Map<String, dynamic>.from(r)).toList(),
    if (directoryRevision != null) 'directoryRevision': directoryRevision,
  };

  @override
  Future<Map<String, dynamic>> saveConversationProjectBatch(
    String revision,
    List<Map<String, dynamic>> edits,
  ) async {
    batches.add({'directoryRevision': revision, 'edits': edits});
    beforeBatch?.call();
    if (directoryRevision != revision) {
      throw const ApiFailure('Project directory changed', status: 409);
    }
    final saved = <Map<String, dynamic>>[];
    for (final edit in edits) {
      final before = rows.where((row) => row['id'] == edit['id']).firstOrNull;
      expect(edit['revision'], before?['revision'] ?? 0);
      saved.add({
        ...?before,
        ...edit,
        'revision': (edit['revision'] as int) + 1,
        if (cloudOnly && edit['chatIds'] is List)
          'deleted': (edit['chatIds'] as List).isEmpty,
      });
    }
    for (final row in saved) {
      final index = rows.indexWhere((old) => old['id'] == row['id']);
      if (index < 0) {
        rows.add(row);
      } else {
        rows[index] = row;
      }
    }
    directoryRevision = 'after-${batches.length}';
    return {'items': saved};
  }

  @override
  Future<Map<String, dynamic>> saveConversationProject(
    String id,
    Map<String, dynamic> data,
  ) async {
    if (conflict) throw const ApiFailure('项目已在其他设备更新', status: 409);
    writes.add(Map.from(data));
    final index = rows.indexWhere((r) => r['id'] == id);
    if (cloudOnly && index < 0 && (data['chatIds'] as List).isEmpty) {
      throw const ApiFailure('只有包含云端会话的分组才会同步', status: 422);
    }
    final before = index < 0
        ? <String, dynamic>{'chatIds': <String>[]}
        : rows[index];
    expect(data['revision'], before['revision'] ?? 0);
    final after = {
      ...before,
      ...data,
      'id': id,
      'revision': (data['revision'] as int) + 1,
      if (cloudOnly && data['chatIds'] is List)
        'deleted': (data['chatIds'] as List).isEmpty,
    };
    if (index < 0) {
      rows.add(after);
    } else {
      rows[index] = after;
    }
    return Map.from(after);
  }
}
