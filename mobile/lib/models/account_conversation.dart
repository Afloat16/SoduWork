import 'conversation_visible_text.dart';

/// Hub-owned projection of a conversation created on another device.
/// The source device owns native checkpoints; an account device may continue
/// on the original PC through the authorized relay, or explicitly branch.
class AccountConversation {
  final String id;
  final String sourceSessionId;
  final String taskProjectionId;
  final String projectSourceSessionId;
  final int? messageCount;
  final String sourceClientId;
  final String sourceDeviceName;
  final String title;
  final String state;
  final bool archived;
  final bool deleted;
  final bool canContinue;
  final int revision;
  final DateTime? updatedAt;
  final DateTime? createdAt;
  final bool localReplica;
  final String continuationId;
  final int continuationRevision;

  const AccountConversation({
    required this.id,
    required this.sourceSessionId,
    this.taskProjectionId = '',
    this.projectSourceSessionId = '',
    this.messageCount,
    required this.sourceClientId,
    required this.sourceDeviceName,
    required this.title,
    required this.state,
    required this.archived,
    required this.deleted,
    required this.canContinue,
    required this.revision,
    this.updatedAt,
    this.createdAt,
    this.localReplica = false,
    this.continuationId = '',
    this.continuationRevision = 0,
  });

  factory AccountConversation.fromJson(Map<String, dynamic> json) =>
      AccountConversation(
        id: json['id']?.toString() ?? '',
        sourceSessionId: json['sourceSessionId']?.toString() ?? '',
        taskProjectionId: json['taskProjectionId']?.toString() ?? '',
        projectSourceSessionId: json['projectSourceSessionId']?.toString() ?? '',
        messageCount: (json['messageCount'] as num?)?.toInt(),
        sourceClientId: json['sourceClientId']?.toString() ?? '',
        sourceDeviceName: json['sourceDeviceName']?.toString() ?? '',
        title: json['title']?.toString() ?? '',
        state: json['state']?.toString() ?? '',
        archived: json['archived'] == true,
        deleted: json['deleted'] == true,
        canContinue: json['canContinue'] != false,
        revision: (json['revision'] as num?)?.toInt() ?? 0,
        updatedAt: DateTime.tryParse(json['updatedAt']?.toString() ?? ''),
        createdAt: DateTime.tryParse(json['createdAt']?.toString() ?? ''),
        localReplica: json['localReplica'] == true,
        continuationId: json['continuationId']?.toString() ?? '',
        continuationRevision: (json['continuationRevision'] as num?)?.toInt() ?? 0,
      );

  AccountConversation get continuation => !localReplica ? this : AccountConversation(
    id: continuationId, sourceSessionId: sourceSessionId, taskProjectionId: taskProjectionId,
    sourceClientId: sourceClientId, sourceDeviceName: sourceDeviceName, title: title,
    state: state, archived: archived, deleted: deleted, canContinue: canContinue,
    revision: continuationRevision, updatedAt: updatedAt, createdAt: createdAt);

  String get displayTitle => title.trim().isEmpty ? '未命名会话' : title;

  // Unknown counts from older servers must not hide existing conversations.
  bool get isEmptyPlaceholder =>
      messageCount == 0 && taskProjectionId.isEmpty && state == 'idle';
}

class HistoryInput {
  final String name;
  final String? file;
  final int after;
  final int limit;
  const HistoryInput(this.name, this.file, this.after, this.limit);

  static List<HistoryInput> parse(Object? value) {
    if (value is! List) return const [];
    final result = <HistoryInput>[];
    for (final entry in value.whereType<Map>()) {
      final name = entry['name'], key = entry['file'];
      final after = entry['after'], limit = entry['limit'];
      if (name is! String || name.isEmpty || name.length > 255 ||
          RegExp(r'[\\/\x00-\x1f\x7f]').hasMatch(name)) {
        continue;
      }
      final readable = key is String && RegExp(r'^[a-f0-9]{64}$').hasMatch(key) &&
          after is int && after >= 0 && limit is int && limit >= 1 && limit <= 200;
      result.add(readable ? HistoryInput(name, key, after, limit) : HistoryInput(name, null, 0, 0));
    }
    return List.unmodifiable(result);
  }
}

class AccountConversationMessage {
  final List<HistoryInput> attachments;
  List<String> get attachmentNames => [for (final file in attachments) file.name];
  final String id;
  final int position;
  final String role;
  final String text;
  final bool deleted;
  final int revision;
  final DateTime? createdAt;
  final List<Map<String, String>> plugins;

  const AccountConversationMessage({
    required this.id,
    required this.position,
    required this.role,
    required this.text,
    required this.deleted,
    required this.revision,
    this.createdAt,
    this.attachments = const [],
    this.plugins = const [],
  });

  factory AccountConversationMessage.fromJson(Map<String, dynamic> json) =>
      AccountConversationMessage(
        id: json['id']?.toString() ?? '',
        position: (json['position'] as num?)?.toInt() ?? 0,
        role: json['role']?.toString() ?? '',
        text: conversationVisibleText(
          json['role']?.toString() ?? '', json['text']?.toString() ?? '',
        ),
        deleted: json['deleted'] == true,
        revision: (json['revision'] as num?)?.toInt() ?? 0,
        createdAt: DateTime.tryParse(json['createdAt']?.toString() ?? ''),
        attachments: json['role'] == 'user' && json['deleted'] != true
            ? HistoryInput.parse(json['attachments']) : const [],
        plugins: json['role'] == 'user' && json['deleted'] != true
            ? _publicPluginBadges(json['plugins'])
            : const [],
      );

  // History carries display metadata only. Never restore a grant or plugin inputs.
  static List<Map<String, String>> _publicPluginBadges(Object? value) {
    if (value is! List) return const [];
    final badges = <Map<String, String>>[];
    final seen = <String>{};
    String field(Object? value, int limit) {
      if (value is! String) return '';
      final text = value.trim();
      return text.runes.skip(limit).isEmpty ? text : '';
    }
    for (final row in value.whereType<Map>()) {
      final id = field(row['pluginId'], 160);
      if (id.isEmpty || !seen.add(id)) continue;
      badges.add(Map.unmodifiable(<String, String>{
        'pluginId': id,
        'name': field(row['name'], 120),
        'version': field(row['version'], 40),
        'scopeLabel': field(row['scopeLabel'], 120),
      }));
      if (badges.length == 3) break;
    }
    return List.unmodifiable(badges);
  }
}
