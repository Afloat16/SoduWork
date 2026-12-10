import 'soduwork_api.dart';

/// An explicit catalog selection carried into the normal unsent composer.
class DesktopPluginUse {
  final String clientId, runnerId, computerName, pluginId, checksum, name;
  DesktopPluginUse({
    required this.clientId,
    required this.runnerId,
    required this.computerName,
    required this.pluginId,
    required this.checksum,
    required this.name,
  }) {
    if ([clientId, runnerId, pluginId, checksum, name].any((s) => s.isEmpty)) {
      throw const ApiFailure('插件信息不完整，请刷新目录后重试。');
    }
  }
  String get prefill => '请使用「$name」完成下面的工作：\n\n';
  Map<String, dynamic> get target => {
    'runnerId': runnerId,
    'runnerKind': 'work-computer',
    'name': computerName,
  };
  Map<String, dynamic> get selection => {
    'pluginId': 'desktop:$runnerId:$checksum:$pluginId',
    'clientId': clientId,
    'target': target,
  };
}
