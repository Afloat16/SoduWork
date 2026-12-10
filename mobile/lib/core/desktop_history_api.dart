part of 'soduwork_api.dart';

/// Local transcripts are read from the selected online computer, never from a
/// previous account's cloud transcript or an implicitly selected other device.
extension DesktopHistoryApi on SoduWorkApi {
  String get historyDesktopId => _historyDesktopId;
  bool isDirectHistoryDesktop(String id) =>
      id.isNotEmpty && id == _directTarget;
  bool canReadHistoryDesktop(String id) =>
      id == _historyDesktopId &&
      (!isDirectHistoryDesktop(id) || desktopPeer.deviceId == id);

  Future<void> pairHistoryDesktop(String invitation, String account) async {
    if (!desktopPeer.supported || account.isEmpty) {
      throw const ApiFailure('请使用已登录的手机安装版');
    }
    final endpoint = baseUrl, revision = _authRevision;
    var generation = _historyDesktopGeneration;
    final uri = Uri.parse(endpoint);
    if (uri.scheme != 'https' || uri.userInfo.isNotEmpty) {
      throw const ApiFailure('请先连接受信任的 HTTPS 企业服务，再配对电脑');
    }
    bool current() =>
        revision == _authRevision &&
        generation == _historyDesktopGeneration &&
        endpoint == baseUrl;
    void guard() {
      if (!current()) throw const ApiFailure('账号或电脑已切换，请重新配对');
    }

    final credentials = await store.credentials(endpoint);
    guard();
    await desktopPeer.connect(
      invitation: invitation,
      localDevice: credentials.id,
      account: account,
      key: () => store.peerPrivateKey(
        endpoint,
        credentials.id,
        desktopPeer.generateKey,
      ),
      pin: (id) => store.peerPin(endpoint, account, id),
      remember: (id, pin) {
        guard();
        return store.rememberPeerPin(endpoint, account, id, pin);
      },
      current: current,
      issue: (proof) async {
        final token = await _session();
        guard();
        final request =
            http.Request('POST', _uri('/api/v1/client-auth/peer-identity'))
              ..followRedirects = false
              ..headers.addAll({
                'Authorization': 'Device $token',
                'X-Device-Key': credentials.secret,
                'Content-Type': 'application/json',
              })
              ..body = jsonEncode(proof);
        final response = await (() async => http.Response.fromStream(
          await client.send(request),
        ))().timeout(const Duration(seconds: 18));
        guard();
        final body = _decode(response);
        if (response.statusCode != 200) {
          throw ApiFailure(
            SoduWorkApi._error(body, response.statusCode),
            status: response.statusCode,
          );
        }
        return _asMap(body);
      },
    );
    guard();
    _historyDesktopId = _directTarget = desktopPeer.deviceId;
    generation = ++_historyDesktopGeneration;
  }

  void selectHistoryDesktop(String id) {
    if (_historyDesktopId == id) return;
    _directTarget = '';
    desktopPeer.close();
    _historyDesktopId = id;
    _historyDesktopGeneration++;
  }

  String _desktopHistoryId(String desktop, String id) =>
      'pc-${base64Url.encode(utf8.encode(jsonEncode([desktop, id])))}';

  List<String>? _desktopHistorySource(String id) {
    if (!id.startsWith('pc-')) return null;
    try {
      final value = jsonDecode(utf8.decode(base64Url.decode(id.substring(3))));
      if (value is! List ||
          value.length != 2 ||
          value.any((item) => item is! String || item.isEmpty)) {
        throw const FormatException('Invalid desktop conversation identity');
      }
      return value.cast<String>();
    } catch (_) {
      throw const ApiFailure('会话标识无效');
    }
  }

  Map<String, dynamic> _desktopHistoryRow(String desktop, dynamic value) {
    final row = _asMap(value);
    final id = row['id'] as String? ?? '';
    if (id.isEmpty) throw const ApiFailure('电脑返回的会话标识无效');
    return {
      ...row,
      'id': _desktopHistoryId(desktop, id),
      'sourceClientId': desktop,
      'sourceSessionId': id,
      'localReplica': true,
      if (desktop == _directTarget) ...{
        'canContinue': false,
        'continuationId': '',
      },
    };
  }

  Future<Map<String, dynamic>> _historyCall(
    String target,
    Map<String, dynamic> args,
  ) async {
    final auth = _authRevision, generation = _historyDesktopGeneration;
    if (target != _historyDesktopId || target.isEmpty) {
      throw const ApiFailure('电脑连接已变化，请重新打开会话');
    }
    final Map<String, dynamic> result;
    if (target == _directTarget) {
      final action = args['action'];
      if (action != 'list' && action != 'read') {
        throw const ApiFailure('当前直连仅支持读取历史');
      }
      if (desktopPeer.deviceId != target) {
        throw const ApiFailure('电脑直连已断开，请重新配对');
      }
      try {
        result = await desktopPeer.read(
          'history.$action',
          {...args}..remove('action'),
        );
      } on Exception {
        throw const ApiFailure('电脑历史读取失败，请检查直连状态');
      }
    } else {
      result = await desktopCapabilityRequest(
        target,
        'conversation.history',
        args,
        'history-${DateTime.now().microsecondsSinceEpoch}-${++_historyRequestSerial}',
      );
    }
    if (auth != _authRevision ||
        generation != _historyDesktopGeneration ||
        target != _historyDesktopId) {
      throw const ApiFailure('电脑连接已变化，请重新打开会话');
    }
    if (result['ok'] == false && result['needsConfirm'] != true) {
      throw ApiFailure(result['reason']?.toString() ?? '电脑未完成会话操作');
    }
    return result;
  }

  Future<Map<String, dynamic>> desktopHistoryPage({
    required int after,
    int limit = 100,
  }) async {
    if (_historyDesktopId.isEmpty) {
      final auth = _authRevision, generation = _historyDesktopGeneration;
      final targets = await desktopCapabilityTargets();
      if (auth != _authRevision) throw const ApiFailure('登录状态已变化');
      if (generation != _historyDesktopGeneration) {
        throw const ApiFailure('电脑连接已变化，请重新打开会话');
      }
      final connected = _asList(
        targets['items'],
      ).map(_asMap).where((row) => row['ready'] == true);
      final ready = connected
          .where((row) => row['historyReady'] == true)
          .toList();
      if (ready.isEmpty) {
        throw ApiFailure(
          connected.isEmpty ? '请打开并连接已更新的电脑客户端' : '电脑已连接，当前连接方式不支持读取本地历史。',
        );
      }
      if (ready.length > 1) throw const ApiFailure('请选择要同步会话的电脑');
      selectHistoryDesktop(ready.single['id'].toString());
    }
    final target = _historyDesktopId;
    final data = await _historyCall(target, {
      'action': 'list',
      'after': after,
      'limit': limit,
    });
    if (target == _directTarget && (after == 0 || data['hasMore'] == false)) {
      _pairedOrder = DesktopSidebarOrder.parse(data['sidebarOrder']);
      _orderScope = (_authRevision, _historyDesktopGeneration);
    }
    return {
      ...data,
      'workspace': '$target:${data['workspace']}',
      'items': _asList(
        data['items'],
      ).map((row) => _desktopHistoryRow(target, row)).toList(),
    };
  }

  DesktopSidebarOrder? get pairedSidebarOrder =>
      _orderScope == (_authRevision, _historyDesktopGeneration) &&
      _directTarget.isNotEmpty && desktopPeer.deviceId == _directTarget ? _pairedOrder : null;

  Future<Uint8List> readPairedInput(String conversation, String key, int after, int limit, {int byteLimit = 256 * 1024 * 1024}) async {
    final source = _desktopHistorySource(conversation);
    if (source == null || !isDirectHistoryDesktop(source[0])) throw const ApiFailure('请先直连来源电脑');
    final generation = _historyDesktopGeneration, auth = _authRevision;
    var offset = 0;
    Uint8List? result;
    String? version;
    do {
      if (generation != _historyDesktopGeneration || auth != _authRevision ||
          !isDirectHistoryDesktop(source[0])) {
        throw const ApiFailure('电脑连接已变化');
      }
      final chunk = await _historyCall(source[0], {
        'action': 'read', 'id': source[1], 'file': key, 'after': after, 'limit': limit,
        'offset': offset, 'version': ?version,
      });
      final size = chunk['size'], stamp = chunk['version'], data = chunk['data'];
      if (_asMap(chunk['conversation'])['id'] != source[1] || chunk['file'] != key ||
          chunk['offset'] != offset || stamp is! String || !RegExp(r'^[0-9a-f]{64}$').hasMatch(stamp) ||
          (version != null && stamp != version) || size is! int || size < offset ||
          size > 256 * 1024 * 1024 || size > byteLimit || (result != null && size != result.length) ||
          data is! String || data.length > 699052) {
        throw const ApiFailure('附件读取不完整，请重新打开');
      }
      version = stamp;
      final bytes = base64Decode(data);
      if (bytes.length != (size - offset).clamp(0, 512 * 1024)) throw const ApiFailure('附件内容已变化');
      result ??= Uint8List(size);
      result.setRange(offset, offset + bytes.length, bytes);
      offset += bytes.length;
    } while (offset < result.length);
    return result;
  }

  Future<Map<String, dynamic>> desktopHistoryMessages(
    String id, {
    required int after,
    int limit = 100,
    String? segmentId,
  }) async {
    final source = _desktopHistorySource(id);
    if (source == null) throw const ApiFailure('不是本地会话');
    final data = await _historyCall(source[0], {
      'action': 'read',
      'id': source[1],
      'after': after,
      'limit': limit,
      'segmentId': ?segmentId,
    });
    return {
      ...data,
      'conversation': _desktopHistoryRow(source[0], data['conversation']),
    };
  }

  Future<Map<String, dynamic>> desktopHistoryLifecycle(
    String id,
    String action, {
    bool confirmed = false,
    required int expectedRevision,
  }) async {
    final source = _desktopHistorySource(id);
    if (source == null) throw const ApiFailure('不是本地会话');
    return _historyCall(source[0], {
      'action': action,
      'id': source[1],
      'confirmed': confirmed,
      'expectedRevision': expectedRevision,
    });
  }
}
