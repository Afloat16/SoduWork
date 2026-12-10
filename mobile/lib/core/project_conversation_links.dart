import 'dart:convert';
import '../models/account_conversation.dart';
import '../state/mobile_state.dart';
import 'conversation_projects.dart';
import 'soduwork_api.dart';

/// Project references are Hub identities; pc-* IDs are transport handles only.
class ProjectConversationLinks {
  final List<AccountConversation> desktop, hub;
  final List<ConversationProject> projects;
  const ProjectConversationLinks(this.desktop, this.hub, this.projects);

  static Future<ProjectConversationLinks> load(
    MobileState state,
    List<ConversationProject> projects, {
    bool forDisplay = false,
  }) async {
    final identity = state.identityRevision, pc = state.api.historyDesktopId;
    final desktop = state.accountConversations.conversations;
    final hub = <AccountConversation>[];
    final needsDirectory =
        (!forDisplay &&
            desktop.any((r) => r.localReplica && r.taskProjectionId.isEmpty)) ||
        projects.any(
          (p) => p.chatIds.any(
            (id) =>
                id.startsWith('account:') &&
                !desktop.any((r) => !r.localReplica && 'account:${r.id}' == id),
          ),
        );
    if (needsDirectory) {
      var cursor = 0;
      for (var page = 0; page < 100; page++) {
        final reply = await state.api.projectConversationDirectory(cursor);
        if (identity != state.identityRevision ||
            pc != state.api.historyDesktopId) {
          throw const ApiFailure('账号或电脑已切换，请重新打开项目。');
        }
        final items = reply['items'], next = reply['cursor'];
        if (items is! List ||
            next is! int ||
            next < cursor ||
            reply['hasMore'] is! bool ||
            (reply['hasMore'] == true && next == cursor)) {
          throw const ApiFailure('项目会话对应信息读取失败，请重试。');
        }
        hub.addAll(
          items.map(
            (r) => AccountConversation.fromJson(
              Map<String, dynamic>.from(r as Map),
            ),
          ),
        );
        cursor = next;
        if (reply['hasMore'] != true) {
          return ProjectConversationLinks(desktop, hub, projects);
        }
      }
      throw const ApiFailure('项目会话目录尚未读取完整，请稍后重试。');
    }
    return ProjectConversationLinks(desktop, hub, projects);
  }

  Set<String> aliases({String taskId = '', String accountId = ''}) {
    final local = desktop
        .where(
          (r) => accountId.isNotEmpty
              ? r.id == accountId
              : taskId.isNotEmpty && r.taskProjectionId == taskId,
        )
        .toList();
    final task = taskId.isNotEmpty
        ? taskId
        : local.firstOrNull?.taskProjectionId ?? '';
    final result = <String>{
      if (task.isNotEmpty) ...['task:$task', 'cloud-task:$task'],
      if (accountId.isNotEmpty) 'account:$accountId',
      for (final row in local) 'account:${row.id}',
    };
    bool matchesSource(
      AccountConversation row,
      Object? client,
      Object? session,
    ) =>
        row.sourceClientId.isNotEmpty &&
        row.sourceClientId == client &&
        session is String &&
        session.isNotEmpty &&
        (row.sourceSessionId == session ||
            row.localReplica &&
                row.taskProjectionId.isNotEmpty &&
                row.projectSourceSessionId == session);
    for (final row in hub) {
      if ((task.isNotEmpty && row.taskProjectionId == task) ||
          local.any(
            (r) => matchesSource(r, row.sourceClientId, row.sourceSessionId),
          )) {
        result.add('account:${row.id}');
      }
    }
    // Opaque members may be retained/removed, but never invented or reassigned.
    for (final id
        in projects
            .expand((p) => p.chatIds)
            .where((id) => id.startsWith('member:'))) {
      try {
        final member = jsonDecode(
          utf8.decode(base64Url.decode(base64Url.normalize(id.substring(7)))),
        );
        if (member is Map &&
            local.any(
              (r) => matchesSource(r, member['client'], member['session']),
            )) {
          result.add(id);
        }
      } catch (_) {
        /* Unknown members remain untouched. */
      }
    }
    return result;
  }

  String? writableId({String taskId = '', String accountId = ''}) {
    final ids = aliases(taskId: taskId, accountId: accountId);
    final cloud = ids.where((id) => id.startsWith('cloud-task:')).firstOrNull;
    if (cloud != null) return cloud;
    final verified = hub
        .where((r) => !r.deleted && ids.contains('account:${r.id}'))
        .toList();
    if (verified.length == 1) return 'account:${verified.single.id}';
    // Legacy account directory entries already use Hub IDs.
    final row = desktop
        .where((r) => r.id == accountId && !r.localReplica)
        .firstOrNull;
    return row == null ? null : 'account:${row.id}';
  }
}
