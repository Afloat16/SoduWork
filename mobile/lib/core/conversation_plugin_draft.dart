import 'dart:convert';
import 'cloud_conversation_request.dart';
import 'soduwork_api.dart';

/// Binds confirmation to the producing session's computer, never the current
/// composer selection. Uses the same preflight/install service as the PC editor.
class ConversationPluginDraft {
  final SoduWorkApi api;
  final void Function() check;
  final String clientId;
  final String runnerId;
  final String computerName;
  final Map<String, dynamic> version;
  final _installs = <String, String>{};

  ConversationPluginDraft._(
    this.api,
    this.check,
    this.clientId,
    this.runnerId,
    this.computerName,
    this.version,
  );

  static Future<ConversationPluginDraft?> resolve(
    SoduWorkApi api,
    void Function() check,
    Map<String, dynamic> session,
    Map<String, dynamic> draft,
  ) async {
    final context = session['executionContext'];
    final runner = context is Map ? context['runner'] : null;
    final client =
        (runner is Map ? runner['clientId'] : null)?.toString() ??
        session['runnerClientId']?.toString() ??
        '';
    final runnerId = session['runnerId']?.toString() ?? '';
    if (client.isEmpty) {
      if (runner is Map && runner['mode'] == 'remote' && runnerId.isNotEmpty) {
        return null; // Enterprise cloud drafts retain their review workflow.
      }
      throw const ApiFailure('无法确认草稿的原执行环境，请刷新会话后重试。');
    }
    final targets = await api.desktopCapabilityTargets();
    check();
    final matches = (targets['items'] as List? ?? [])
        .whereType<Map>()
        .where(
          (row) =>
              row['id'] == client &&
              row['runnerId'] == runnerId &&
              row['ready'] == true,
        )
        .toList();
    if (matches.length != 1) {
      throw const ApiFailure('原电脑暂不可用，请确认在线后重试；草稿已保留。');
    }
    final catalog = await api.desktopCapabilityRequest(
      client,
      'catalog',
      {},
      mobileRequestId(),
    );
    check();
    final existing = (catalog['plugins'] as List? ?? [])
        .whereType<Map>()
        .where((row) => draft['key'] is String && row['key'] == draft['key'])
        .toList();
    if (existing.length > 1 || existing.any((row) => row['builtIn'] == true)) {
      throw const ApiFailure('此插件不能直接覆盖，请使用新的插件标识。');
    }
    final version = <String, dynamic>{};
    if (existing.isNotEmpty) {
      final row = existing.single;
      if (row['pluginId'] is! String || row['checksum'] is! String) {
        throw const ApiFailure('原插件版本无法确认，请刷新后重试。');
      }
      version.addAll({
        'pluginId': row['pluginId'],
        'expectedChecksum': row['checksum'],
      });
    }
    return ConversationPluginDraft._(
      api,
      check,
      client,
      runnerId,
      matches.single['name']?.toString() ?? '本人电脑',
      version,
    );
  }

  Future<Map<String, dynamic>> _request(
    String operation,
    Map<String, dynamic> draft,
  ) async {
    check();
    final targets = await api.desktopCapabilityTargets();
    check();
    if (!(targets['items'] as List? ?? []).whereType<Map>().any(
      (row) =>
          row['id'] == clientId &&
          row['runnerId'] == runnerId &&
          row['ready'] == true,
    )) {
      throw const ApiFailure('原电脑连接已变化，请重新打开草稿。');
    }
    final body = {'draft': draft, ...version};
    // Retry a lost installation response with the original durable request ID.
    final requestId = operation == 'plugin.install'
        ? _installs.putIfAbsent(jsonEncode(body), mobileRequestId)
        : mobileRequestId();
    final result = await api.desktopCapabilityRequest(
      clientId,
      operation,
      body,
      requestId,
    );
    check();
    return result;
  }

  Future<Map<String, dynamic>> preflight(Map<String, dynamic> draft) =>
      _request('plugin.preflight', draft);
  Future<Map<String, dynamic>> install(Map<String, dynamic> draft) =>
      _request('plugin.install', draft);
}
