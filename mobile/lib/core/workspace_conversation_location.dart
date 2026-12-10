import 'dart:convert';

import '../models/account_conversation.dart';
import '../models/work_models.dart';
import '../state/mobile_state.dart';
import 'soduwork_api.dart';

/// A navigation hint only. Permissions and labels always come from a fresh read.
class WorkspaceConversationLocation {
  static const _prefix = 'conversation:v1:';
  final String kind, id, deviceId, desktopId;

  const WorkspaceConversationLocation({
    required this.kind,
    required this.id,
    required this.deviceId,
    this.desktopId = '',
  });

  String encode() =>
      _prefix +
      base64Url.encode(
        utf8.encode(
          jsonEncode({
            'kind': kind,
            'id': id,
            'device': deviceId,
            'desktop': desktopId,
          }),
        ),
      );

  static WorkspaceConversationLocation? parse(String? value) {
    if (value == null || !value.startsWith(_prefix)) return null;
    try {
      final row = jsonDecode(
        utf8.decode(base64Url.decode(value.substring(_prefix.length))),
      );
      if (row is! Map ||
          !const ['task', 'account'].contains(row['kind']) ||
          row['id'] is! String ||
          (row['id'] as String).isEmpty ||
          (row['id'] as String).length > 2048 ||
          row['device'] is! String ||
          (row['device'] as String).isEmpty ||
          row['desktop'] is! String) {
        return null;
      }
      return WorkspaceConversationLocation(
        kind: row['kind'] as String,
        id: row['id'] as String,
        deviceId: row['device'] as String,
        desktopId: row['desktop'] as String,
      );
    } catch (_) {
      return null;
    }
  }

  Future<RestoredWorkspaceConversation> restore(MobileState state) async {
    final identity = state.identityRevision;
    void check() {
      if (state.phase != MobilePhase.ready ||
          state.identityRevision != identity ||
          state.enrollment?.deviceId != deviceId) {
        throw const ApiFailure('账号或设备已变化，请从侧栏重新打开会话。');
      }
      if (desktopId.isNotEmpty && state.api.historyDesktopId != desktopId) {
        throw const ApiFailure('电脑连接已变化，请选择原电脑后重试，或从侧栏打开其他会话。');
      }
    }

    check();
    if (kind == 'task') {
      final task = await state.loadTask(id);
      check();
      if (task.id != id) throw const ApiFailure('返回的会话与保存的位置不匹配。');
      return RestoredWorkspaceConversation(task: task);
    }
    final response = await state.api.accountConversationMessages(
      id,
      after: 0,
      limit: 1,
    );
    check();
    final metadata = response['conversation'];
    if (metadata is! Map<String, dynamic> ||
        metadata['id'] != id ||
        metadata['deleted'] == true ||
        (desktopId.isNotEmpty &&
            (metadata['localReplica'] != true ||
                metadata['sourceClientId'] != desktopId))) {
      throw const ApiFailure('这条会话已不可用，请从侧栏重新打开。');
    }
    // An omitted permission is never a grant to send a message.
    final account = AccountConversation.fromJson({
      ...metadata,
      'canContinue': metadata['canContinue'] == true,
    });
    if (account.localReplica &&
        (desktopId.isEmpty ||
            account.sourceClientId != state.api.historyDesktopId)) {
      throw const ApiFailure('电脑连接已变化，请从侧栏重新打开会话。');
    }
    return RestoredWorkspaceConversation(account: account);
  }
}

class RestoredWorkspaceConversation {
  final WorkTask? task;
  final AccountConversation? account;
  const RestoredWorkspaceConversation({this.task, this.account});
}
