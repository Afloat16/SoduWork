import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/core/workspace_conversation_location.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/models/conversation_models.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';

class LocationState extends MobileState {
  int revision = 0;
  int taskReads = 0;
  bool fail = false;
  bool refreshFails = false;
  Completer<WorkTask>? pending;
  LocationState({String owner = 'owner'}) {
    phase = MobilePhase.ready;
    enrollment = EnrollmentState(
      active: true,
      deviceId: 'phone',
      deviceName: 'Phone',
      authState: 'active',
      ownerUserId: owner,
    );
    api = LocationApi(endpoint);
  }
  @override
  int get identityRevision => revision;
  void change() {
    revision++;
    notifyListeners();
  }

  @override
  Future<void> refreshAll() async {
    if (refreshFails) {
      throw const ApiFailure('unrelated workspace refresh failed');
    }
  }

  @override
  Future<void> loadTeamMessages() async {}
  @override
  Future<void> loadAccountConversations() async {}
  @override
  Future<List<CloudConversation>> loadConversations() async => [];
  @override
  Future<WorkTask> loadTask(String id) async {
    taskReads++;
    if (fail) throw const ApiFailure('temporary unavailable', status: 503);
    return pending?.future ?? Future.value(task(id));
  }

  static WorkTask task(String id) => WorkTask.fromJson({
    'id': id,
    'title': 'Saved cloud conversation',
    'canSend': false,
  });
}

class LocationApi extends SoduWorkApi {
  int reads = 0;
  Completer<Map<String, dynamic>>? pending;
  Map<String, dynamic> row = {
    'id': 'account-chat',
    'title': 'Saved PC conversation',
    'sourceClientId': 'pc-a',
    'localReplica': true,
    'deleted': false,
    'canContinue': false,
  };
  LocationApi(EndpointSettings endpoint)
    : super(
        store: DeviceStore(),
        endpoint: endpoint,
        client: MockClient(
          (_) async => throw StateError('Unexpected real API route'),
        ),
      );
  @override
  Future<Map<String, dynamic>> accountConversationMessages(
    String id, {
    required int after,
    int limit = 100,
  }) async {
    expect(after, 0);
    expect(limit, 1);
    reads++;
    return pending?.future ?? Future.value({'conversation': row});
  }

  @override
  Future<Map<String, dynamic>> conversationProjects() async => {'items': []};
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));
  const cloud = WorkspaceConversationLocation(
    kind: 'task',
    id: 'cloud-chat',
    deviceId: 'phone',
  );
  const pc = WorkspaceConversationLocation(
    kind: 'account',
    id: 'account-chat',
    deviceId: 'phone',
    desktopId: 'pc-a',
  );
  LocationState state() {
    final state = LocationState();
    addTearDown(state.api.client.close);
    addTearDown(state.dispose);
    return state;
  }

  test(
    'location stores only identity hints and keeps legacy sections compatible',
    () {
      expect(
        WorkspaceConversationLocation.parse(cloud.encode())?.id,
        'cloud-chat',
      );
      expect(
        WorkspaceConversationLocation.parse(pc.encode())?.desktopId,
        'pc-a',
      );
      for (final old in [
        null,
        'tab:0',
        'tab:3',
        'resource:library',
        'conversation:v1:bad',
      ]) {
        expect(WorkspaceConversationLocation.parse(old), isNull);
      }
      expect(cloud.encode(), isNot(contains('canSend')));
    },
  );
  test(
    'cloud restore reads the exact task without granting send permission',
    () async {
      final s = state();
      final restored = await cloud.restore(s);
      expect(restored.task?.id, 'cloud-chat');
      expect(restored.task?.canSend, isFalse);
      expect(s.taskReads, 1);
      expect((s.api as LocationApi).reads, 0);
    },
  );
  test(
    'PC restore retains fresh permissions and refuses an omitted send grant',
    () async {
      final s = state();
      s.api.selectHistoryDesktop('pc-a');
      final api = s.api as LocationApi;
      api.row.remove('canContinue');
      final restored = await pc.restore(s);
      expect(restored.account?.id, 'account-chat');
      expect(restored.account?.canContinue, isFalse);
      expect(api.reads, 1);
    },
  );
  test(
    'another device or selected PC cannot restore or implicitly change the target',
    () async {
      final s = state();
      s.api.selectHistoryDesktop('pc-b');
      await expectLater(pc.restore(s), throwsA(isA<ApiFailure>()));
      await expectLater(
        const WorkspaceConversationLocation(
          kind: 'task',
          id: 'cloud-chat',
          deviceId: 'another-phone',
        ).restore(s),
        throwsA(isA<ApiFailure>()),
      );
      expect(s.api.historyDesktopId, 'pc-b');
      expect((s.api as LocationApi).reads, 0);
      expect(s.taskReads, 0);
    },
  );
  test('late task restoration cannot cross a changed account', () async {
    final s = state()..pending = Completer<WorkTask>();
    final future = cloud.restore(s);
    s.change();
    s.pending!.complete(LocationState.task('cloud-chat'));
    await expectLater(future, throwsA(isA<ApiFailure>()));
  });
  test(
    'deleted or mismatched account metadata cannot restore a view',
    () async {
      final s = state();
      s.api.selectHistoryDesktop('pc-a');
      final api = s.api as LocationApi;
      api.row['deleted'] = true;
      await expectLater(pc.restore(s), throwsA(isA<ApiFailure>()));
      api.row['deleted'] = false;
      api.row['id'] = 'other-chat';
      await expectLater(pc.restore(s), throwsA(isA<ApiFailure>()));
    },
  );
  test('a PC switch during metadata read rejects the late result', () async {
    final s = state();
    s.api.selectHistoryDesktop('pc-a');
    final api = s.api as LocationApi
      ..pending = Completer<Map<String, dynamic>>();
    final future = pc.restore(s);
    s.api.selectHistoryDesktop('pc-b');
    api.pending!.complete({'conversation': api.row});
    await expectLater(future, throwsA(isA<ApiFailure>()));
  });
}
