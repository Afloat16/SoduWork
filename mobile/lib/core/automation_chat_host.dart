import 'automation_execution_directory.dart';
import 'cloud_conversation_request.dart';
import 'soduwork_api.dart';
import '../models/work_models.dart';

/// Narrow host for the reused PC automation card. Credentials stay in Dart.
class AutomationChatHost {
  final SoduWorkApi api;
  final String identity;
  final WorkTask? source;
  bool dark;
  String accent;
  final void Function() checkCurrent;
  final void Function() onClose;
  Map<String, dynamic>? created;
  late final String _requirementCardId = mobileRequestId();
  bool _creating = false;
  bool _uncertain = false;

  AutomationChatHost({
    required this.api,
    required this.identity,
    this.source,
    required this.dark,
    this.accent = 'blue',
    required this.checkCurrent,
    required this.onClose,
  });

  Future<Object?> handle(String method, Map<String, dynamic> args) async {
    checkCurrent();
    switch (method) {
      case 'ready':
        final task = source;
        return {
          'identity': identity,
          'dark': dark,
          'accent': accent,
          if (task != null)
            'requirementSeed': {
              'cardId': _requirementCardId,
              'sourceRequirement': {
                'id': task.id,
                'title': task.title,
                'requirementVersion': task.requirementVersion,
              },
              'proposal': {
                'title': task.title,
                'note': task.note,
                'acceptance': task.acceptanceCriteria,
                'repoId': task.repoId,
                'enabled': false,
              },
            },
        };
      case 'models':
        final result = await api.chatModelCatalog();
        checkCurrent();
        return {
          'usable': [
            for (final row in result['usable'] as List? ?? const [])
              if (row is Map) {'name': row['name'], 'label': row['label']},
          ],
        };
      case 'executionOptions':
        final result = await loadAutomationExecutionDirectory(
          api,
          checkCurrent: checkCurrent,
        );
        checkCurrent();
        return result;
      case 'parse':
        final text = args['text'];
        if (text is! String || text.trim().isEmpty || text.length > 100000) {
          throw const ApiFailure('请描述自动化要求，内容不能超过 100000 个字符。');
        }
        final result = await api.parseAutomation(
          text,
          model: args['model'] is String ? args['model'] as String : '',
          instruction: args['instruction'] is String
              ? args['instruction'] as String
              : text,
          candidates: args['candidates'] is Map
              ? Map<String, dynamic>.from(args['candidates'] as Map)
              : const {},
        );
        checkCurrent();
        return result;
      case 'preflight':
        final savedId = created?['id'];
        final result = await api.preflightAutomation({
          ..._body(args, patch: savedId != null),
          'scheduleId': ?savedId,
        });
        checkCurrent();
        return result;
      case 'create':
      case 'update':
        final updating = method == 'update';
        final previous = created;
        final id = args['id'];
        if (updating &&
            (previous == null || id is! String || id != previous['id'])) {
          throw const ApiFailure('请从本次保存的自动化卡片修改计划。');
        }
        if (_creating || _uncertain || (!updating && previous != null)) {
          throw const ApiFailure('保存已发起，请返回自动化列表核对，勿重复创建。');
        }
        final raw = updating ? args['changes'] : args;
        if (raw is! Map) throw const ApiFailure('自动化修改内容不可用。');
        final body = _body(Map<String, dynamic>.from(raw), patch: updating);
        if (updating && body.isEmpty) return previous;
        _creating = true;
        var submitting = false;
        try {
          final pausing =
              updating && body.length == 1 && body['enabled'] == false;
          if (!pausing) {
            final check = await api.preflightAutomation({
              if (updating) 'scheduleId': id,
              ...body,
            });
            checkCurrent();
            if (!{'ready', 'waiting'}.contains(check['state'])) {
              throw ApiFailure(check['message']?.toString() ?? '执行条件尚未满足');
            }
          }
          submitting = true;
          final result = updating
              ? await api.updateAutomation(id as String, body)
              : await api.createAutomation(body);
          if (result.id.isEmpty || (updating && result.id != id)) {
            throw const ApiFailure('保存回执与当前计划不一致，请在列表核对。', isNetwork: true);
          }
          created = Map<String, dynamic>.from(result.configuration);
          checkCurrent();
          return created;
        } on ApiFailure catch (error) {
          _uncertain = submitting && (error.isNetwork || error.status >= 500);
          rethrow;
        } catch (_) {
          _uncertain = submitting;
          rethrow;
        } finally {
          _creating = false;
        }
      case 'close':
        onClose();
        return {'ok': true};
      default:
        throw const ApiFailure('此自动化操作不受支持。');
    }
  }

  Map<String, dynamic> _body(Map<String, dynamic> value, {bool patch = false}) {
    if (value.containsKey('enabled') && value['enabled'] is! bool) {
      throw const ApiFailure('请选择创建后是否启用。');
    }
    const allowed = {
      'title',
      'note',
      'every',
      'runAt',
      'atHour',
      'atMinute',
      'weekday',
      'weekdays',
      'monthDays',
      'monthDayPolicy',
      'startDate',
      'endDate',
      'customRule',
      'timeZone',
      'assigneeId',
      'modelName',
      'modelSource',
      'repoId',
      'flow',
      'pluginBindingId',
      'personalPluginKey',
      'personalPluginVersionPolicy',
      'personalPluginVersion',
      'personalPluginChecksum',
      'pluginInputs',
      'requiredCapabilities',
      'retryLimit',
      'retryDelayMinutes',
    };
    return {
      for (final item in value.entries)
        if (allowed.contains(item.key)) item.key: item.value,
      if (!patch && source != null) ...{
        'sourceRequirement': {
          'id': source!.id,
          'requirementVersion': source!.requirementVersion,
        },
        'creationRequestId': value['creationRequestId'],
      },
      if (!patch || value.containsKey('enabled'))
        'enabled': source == null && value['enabled'] == true,
      if (!patch) 'assigneeType': 'agent',
    };
  }
}
