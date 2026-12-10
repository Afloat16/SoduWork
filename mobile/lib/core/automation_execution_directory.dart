import 'soduwork_api.dart';
import 'execution_target.dart';

/// Preserve desktop execution options and add only account-authorized remote seats.
/// The Hub still validates the exact seat again during preflight and dispatch.
Future<Map<String, dynamic>> loadAutomationExecutionDirectory(
  SoduWorkApi api, {
  void Function()? checkCurrent,
}) async {
  var local = <String, dynamic>{};
  var remote = <String, dynamic>{};
  final errors = <String>[];
  try {
    local = await api.automationExecutionOptions();
  } on ApiFailure catch (error) {
    if (error.status == 401 || error.status == 403) rethrow;
    errors.add('电脑 · 执行目录读取失败。${error.message}');
  }
  checkCurrent?.call();
  try {
    remote = await api.cloudConversationTargets();
  } on ApiFailure catch (error) {
    if (error.status == 401 || error.status == 403) rethrow;
    errors.add('云端 · 执行目录读取失败。${error.message}');
  }
  checkCurrent?.call();
  return mergeAutomationExecutionDirectory(local, remote, errors: errors);
}

Map<String, dynamic> mergeAutomationExecutionDirectory(
  Map<String, dynamic> local,
  Map<String, dynamic> remote, {
  List<String> errors = const [],
}) {
  final rows = <Map<String, dynamic>>[
    for (final row in local['substrates'] as List? ?? const [])
      if (row is Map) Map<String, dynamic>.from(row),
  ];
  final keys = rows.map((row) => row['key']).toSet();
  for (final value in remote['targets'] as List? ?? const []) {
    if (value is! Map || !isUsableExecutionTarget(value)) continue;
    final target = normalizeExecutionTarget(value);
    final id = target['id'];
    final agent = target['agentId'];
    if (id is! String ||
        !id.startsWith('runner:') ||
        agent is! String ||
        agent.isEmpty ||
        !keys.add(id)) {
      continue;
    }
    rows.add({
      'key': id,
      'name': value['name'] ?? agent,
      'cli': agent,
      'adapterId': agent,
      'available': true,
      'locationLabel':
          '${isWorkComputerExecutionTarget(target) ? '本人在线 PC' : '云端执行机'} · ${target['runnerName']}',
      'runnerKind': target['runnerKind'],
      'runnerId': target['runnerId'],
      'onlineSeats': 1,
    });
  }
  // Prefer an account-authorized online personal computer for new plans.
  // Existing plans keep their explicit assignee identifier.
  bool personal(Map<String, dynamic> row) =>
      row['runnerKind'] == 'work-computer' &&
      row['available'] != false &&
      row['online'] != false;
  final ordered = [
    ...rows.where(personal),
    ...rows.where((row) => !personal(row)),
  ];
  final availability = local['availability'] is Map
      ? Map<String, dynamic>.from(local['availability'] as Map)
      : <String, dynamic>{};
  final reasons = <String>[];
  final hasSeat = rows.any(
    (row) => row['available'] != false && row['online'] != false,
  );
  if (!hasSeat) {
    final computerReason = availability['agentReason']?.toString().trim() ?? '';
    final diagnostics = remote['diagnostics'];
    final cloudReason =
        diagnostics is Map &&
            const {
              'unavailable',
              'not_configured',
            }.contains(diagnostics['state'])
        ? diagnostics['summary']?.toString().trim() ?? ''
        : '';
    // Desktop and mobile forms both render this existing directory hint.
    reasons.addAll([
      if (computerReason.isNotEmpty) '电脑 · $computerReason',
      if (cloudReason.isNotEmpty) '云端 · $cloudReason',
    ]);
  } else if (errors.isEmpty &&
      remote['targets'] is List &&
      ordered.any(personal) &&
      !ordered.any(
        (row) =>
            row['runnerKind'] == 'cloud' &&
            row['available'] != false &&
            row['online'] != false,
      )) {
    // The Hub's remote summary can count a personal PC as a cloud machine.
    reasons.add('当前可选工作电脑，暂无可用的云端执行机。');
  }
  availability['agentReason'] = [...reasons, ...errors].join('\n');
  return {...local, 'substrates': ordered, 'availability': availability};
}
