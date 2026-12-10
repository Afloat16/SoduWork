class DesktopPeer {
  Future<String> generateKey() => throw UnsupportedError('仅限安装版');
  void Function()? onDisconnected;
  bool get supported => false;
  String get deviceId => '';
  void close() {}
  Future<void> connect({
    required String invitation,
    required String localDevice,
    required String account,
    required Future<String> Function() key,
    required Future<Map<String, dynamic>> Function(Map<String, dynamic>) issue,
    required Future<String?> Function(String) pin,
    required Future<void> Function(String, String) remember,
    required bool Function() current,
  }) => throw UnsupportedError('请在手机安装版中连接电脑');
  Future<Map<String, dynamic>> read(
    String method,
    Map<String, dynamic> params,
  ) => throw UnsupportedError('请在手机安装版中连接电脑');
}
