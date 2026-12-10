import '../state/mobile_state.dart';
import 'conversation_projects.dart';
import 'project_conversation_links.dart';
import 'soduwork_api.dart';

/// A sidebar project organizes conversations. It never selects a runtime or
/// grants the business project permissions used by enterprise workflows.
class ComposerProjects {
  ComposerProjects(this.state, this.check);

  final MobileState state;
  final void Function() check;

  ConversationProjects _store() {
    final identity = state.identityRevision;
    final desktop = state.api.historyDesktopId;
    return ConversationProjects(
      state.endpoint.baseUrl,
      state.enrollment?.ownerUserId ?? '',
      api: state.api,
      isCurrent: () =>
          identity == state.identityRevision &&
          desktop == state.api.historyDesktopId,
    );
  }

  Future<Map<String, dynamic>> handle(
    Map<String, dynamic> args, {
    required String taskId,
    required String accountId,
  }) async {
    check();
    final store = _store();
    final operation = args['operation'];
    if (!{'list', 'create', 'select'}.contains(operation)) {
      throw const ApiFailure('此项目操作不可用。');
    }
    if (operation == 'create') {
      if (args['name'] is! String) throw const ApiFailure('请输入项目名称。');
      final id = await store.create(args['name'] as String);
      check();
      return _select(store, id, taskId, accountId);
    }
    if (operation == 'select') {
      final id = args['id'];
      if (id is! String) throw const ApiFailure('请选择项目。');
      return _select(store, id, taskId, accountId);
    }
    final projects = await store.read();
    check();
    Set<String> aliases = {};
    if ((taskId.isNotEmpty || accountId.isNotEmpty) &&
        projects.any((project) => project.chatIds.isNotEmpty)) {
      final links = await ProjectConversationLinks.load(state, projects);
      check();
      aliases = links.aliases(taskId: taskId, accountId: accountId);
    }
    return {
      'items': [
        for (final p in projects) {'id': p.id, 'title': p.name},
      ],
      'current': projects
          .where((p) => p.chatIds.any(aliases.contains))
          .firstOrNull
          ?.id,
    };
  }

  Future<Map<String, dynamic>> _select(
    ConversationProjects store,
    String id,
    String taskId,
    String accountId,
  ) async {
    final rows = await store.read();
    check();
    final target = rows.where((p) => p.id == id).firstOrNull;
    if (id.isNotEmpty && target == null) throw const ApiFailure('项目已移除，请刷新。');
    if (taskId.isNotEmpty || accountId.isNotEmpty) {
      final links = await ProjectConversationLinks.load(state, rows);
      check();
      final aliases = links.aliases(taskId: taskId, accountId: accountId);
      final writable = links.writableId(taskId: taskId, accountId: accountId);
      await store.moveChat(target?.id, writable, aliases);
      check();
    }
    return {
      'selected': target == null
          ? null
          : {'id': target.id, 'title': target.name},
    };
  }
}
