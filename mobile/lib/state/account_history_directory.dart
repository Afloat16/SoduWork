import 'dart:async';
import '../core/soduwork_api.dart';
import '../models/conversation_visible_text.dart';
import '../models/work_models.dart';
import 'account_conversation_sync.dart';
import 'session_feed.dart';

/// Account originals have no dependency on the selected desktop's local copies.
class AccountHistoryDirectory {
  final originals = AccountConversationSync();
  List<SessionFeedEntry> clouds = [];
  String error = '';
  bool loading = false;
  int _generation = 0;
  final _titles = <String, (String, String)>{};
  bool hasResolvedTitle(String taskId) => _titles.containsKey(taskId);
  final _inFlight = <(String, String), Future<String>>{};
  int _snapshot = 0;

  void clear() {
    _generation++;
    _snapshot++;
    _titles.clear();
    _inFlight.clear();
    originals.clear();
    clouds = [];
    error = '';
    loading = false;
  }

  Future<void> refresh(
    SoduWorkApi api,
    bool Function() isCurrent, {
    void Function()? onTitlesChanged,
  }) async {
    if (loading) return;
    final generation = _generation;
    bool current() => generation == _generation && isCurrent();
    loading = true;
    error = '';
    try {
      await originals.refresh(
        load: ({required after, required limit}) =>
            api.projectConversationDirectory(after),
        isCurrent: current,
        maxPages: 100,
      );
      if (!current()) return;
      final rows = <String, SessionFeedEntry>{};
      final privateRows = <String, (String, Map<String, dynamic>)>{};
      var cursor = '';
      for (var page = 0; page < 100; page++) {
        final result = await api.accountCloudDirectory(cursor);
        if (!current()) return;
        final items = result['chats'];
        if (items is! List || result['hasMore'] is! bool) {
          throw const ApiFailure('账号会话目录读取不完整，请重试。');
        }
        for (final raw in items) {
          final row = Map<String, dynamic>.from(raw as Map);
          final id = row['taskId']?.toString() ?? '';
          if (id.isEmpty) throw const ApiFailure('账号会话标识无效。');
          final at = row['at'];
          final task = <String, dynamic>{
            'id': id,
            'title': row['title'],
            'origin': 'cloud-conversation',
            'createdAt': at is num
                ? at
                : DateTime.tryParse('$at')?.millisecondsSinceEpoch,
            'status': row['state'],
            'canSend': row['canSend'],
            'canContinueExecution': row['canContinue'],
            'readOnly': row['readOnly'],
            'canViewExecution': true,
            'ai': {'state': row['state'], 'runnerKind': row['runnerKind']},
            'workRouting': {
              'cloudConversation': {'sessionId': row['sessionId'] ?? row['id']},
            },
          };
          if (row['titleFromContent'] == true) {
            final ref = row['ref']?.toString() ?? '';
            privateRows[id] = (ref, task);
            final cached = _titles[id];
            if (cached != null && cached.$1 == ref) task['title'] = cached.$2;
          } else {
            privateRows.remove(id);
          }
          rows[id] = SessionFeedEntry(WorkTask.fromJson(task));
        }
        if (result['hasMore'] == false) {
          clouds = rows.values.toList();
          error = originals.error;
          final snapshot = ++_snapshot;
          _titles.removeWhere((id, cached) => privateRows[id]?.$1 != cached.$1);
          final pending = privateRows.entries
              .where((e) => !_titles.containsKey(e.key))
              .iterator;
          final positions = {
            for (var i = 0; i < clouds.length; i++) clouds[i].task.id: i,
          };
          bool active() => current() && snapshot == _snapshot;
          Future<void> resolve() async {
            while (active() && pending.moveNext()) {
              final item = pending.current;
              final key = (item.key, item.value.$1);
              final future = _inFlight.putIfAbsent(key, () async {
                final page = await api.conversationSession(
                  key.$1,
                  ref: key.$2,
                  limit: 8,
                );
                if (page['taskId'] != key.$1 ||
                    (key.$2.isNotEmpty && page['ref'] != key.$2)) {
                  return '';
                }
                return cloudHistoryTitle(page['items']);
              });
              try {
                final title = await future;
                if (active() && title.isNotEmpty) {
                  _titles[item.key] = (key.$2, title);
                  clouds[positions[item.key]!] = SessionFeedEntry(
                    WorkTask.fromJson({...item.value.$2, 'title': title}),
                  );
                  onTitlesChanged?.call();
                }
              } on Exception {
                // Keep the directory usable when its execution endpoint is offline.
              } finally {
                if (identical(_inFlight[key], future)) _inFlight.remove(key);
              }
            }
          }

          // Publish the directory first and bound concurrent reads on the runner.
          if (privateRows.isNotEmpty) {
            unawaited(resolve());
            unawaited(resolve());
          }
          return;
        }
        final next = result['nextCursor']?.toString() ?? '';
        if (next.isEmpty || next == cursor) break;
        cursor = next;
      }
      throw const ApiFailure('账号会话目录尚未读取完整，请重试。');
    } on ApiFailure catch (failure) {
      if (!current()) return;
      if (failure.status == 401 || failure.status == 403) clear();
      error = failure.message;
    } catch (_) {
      if (current()) error = '账号会话暂时无法更新，请重试。';
    } finally {
      if (generation == _generation) loading = false;
    }
  }
}
