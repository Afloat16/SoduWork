import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'desktop_peer_credentials.dart';

/// This client only issues history requests approved by the paired PC.
class DesktopPeer {
  Future<String> generateKey() => Isolate.run(newDesktopPeerKey);
  void Function()? onDisconnected;
  bool get supported => Platform.isAndroid || Platform.isIOS;
  String deviceId = '';
  SecureSocket? _socket;
  int _epoch = 0, _serial = 0;
  final _pending = <String, _HistoryReply>{};
  Completer<void>? _paired;
  Timer? _expiration;
  DateTime? _expiresAt;

  void close() {
    _epoch++;
    _expiration?.cancel();
    _expiresAt = null;
    _socket?.destroy();
    _socket = null;
    final reason = StateError('电脑直连已断开，请重新配对');
    final paired = _paired;
    if (paired != null && !paired.isCompleted) paired.completeError(reason);
    _paired = null;
    for (final job in _pending.values) {
      job.completer.completeError(reason);
    }
    _pending.clear();
    final connected = deviceId.isNotEmpty;
    deviceId = '';
    if (connected) onDisconnected?.call();
  }

  Future<void> connect({
    required String invitation,
    required String localDevice,
    required String account,
    required Future<String> Function() key,
    required Future<Map<String, dynamic>> Function(Map<String, dynamic>) issue,
    required Future<String?> Function(String) pin,
    required Future<void> Function(String, String) remember,
    required bool Function() current,
  }) async {
    if (invitation.length > 16000) throw const FormatException('配对信息过长');
    final dynamic data;
    try {
      data = jsonDecode(invitation);
    } on FormatException {
      throw const FormatException('请粘贴电脑生成的完整配对信息');
    }
    if (data is! Map ||
        data['deviceId'] is! String ||
        data['offer'] is! String ||
        !RegExp(r'^[A-Za-z0-9._:-]{1,128}$').hasMatch(data['deviceId']) ||
        !RegExp(r'^[A-Za-z0-9_-]{43}$').hasMatch(data['offer']) ||
        data['endpoints'] is! List) {
      throw const FormatException('请粘贴电脑生成的完整配对信息');
    }
    final target = data['deviceId'] as String;
    final addresses = <Uri>[];
    for (final raw in data['endpoints'] as List) {
      final u = raw is String ? Uri.tryParse(raw) : null;
      if (u != null &&
          u.scheme == 'tls' &&
          InternetAddress.tryParse(u.host) != null &&
          u.hasPort &&
          u.port > 0 &&
          u.port <= 65535 &&
          u.userInfo.isEmpty &&
          !u.hasQuery &&
          !u.hasFragment &&
          (u.path.isEmpty || u.path == '/')) {
        addresses.add(u);
      }
    }
    if (addresses.isEmpty || addresses.length > 16) {
      throw const FormatException('配对信息缺少可用的直连地址');
    }
    close();
    final epoch = _epoch;
    void guard() {
      if (epoch != _epoch || !current()) throw StateError('账号或连接已变化');
    }

    Socket? rawSocket;
    SecureSocket? secure;
    try {
      final privateKey = await key();
      guard();
      final proof = desktopPeerProof(localDevice, privateKey);
      final credentials = await issue(proof);
      guard();
      final cert = credentials['certificate'] as String,
          ca = credentials['authority'] as String;
      final expires = DateTime.fromMillisecondsSinceEpoch(
        credentials['expiresAt'] as int,
      );
      final ownPin = checkPeerCertificate(
        peerPemBytes(cert),
        localDevice,
        account,
        'mobile',
      );
      if (ownPin !=
              sha256.convert(base64Decode(proof['publicKey'])).toString() ||
          !expires.isAfter(DateTime.now()) ||
          expires.difference(DateTime.now()).inMinutes > 31) {
        throw const FormatException('手机直连凭据无效');
      }
      final known = await pin(target);
      guard();
      final context = SecurityContext(withTrustedRoots: false)
        ..minimumTlsProtocolVersion = TlsProtocolVersion.tls1_3;
      if (Platform.isIOS) {
        final bundle = await _iosIdentity(privateKey, cert);
        guard();
        context.setTrustedCertificatesBytes(peerPemBytes(ca));
        context.usePrivateKeyBytes(bundle.$1, password: bundle.$2);
      } else {
        context.setTrustedCertificatesBytes(utf8.encode(ca));
        context.useCertificateChainBytes(utf8.encode(cert));
        context.usePrivateKeyBytes(utf8.encode(privateKey));
      }
      for (final endpoint in addresses) {
        guard();
        try {
          rawSocket = await Socket.connect(
            endpoint.host,
            endpoint.port,
            timeout: const Duration(seconds: 3),
          );
          break;
        } on SocketException {
          continue;
        }
      }
      if (rawSocket == null) {
        throw const SocketException('无法连接配对电脑，请检查同网段地址与监听端口');
      }
      guard();
      // The signed CN is the selected device ID; the TCP destination is its LAN IP.
      secure = await SecureSocket.secure(
        rawSocket,
        host: target,
        context: context,
      ).timeout(const Duration(seconds: 10));
      guard();
      final remote = secure.peerCertificate!;
      final fingerprint = checkPeerCertificate(
        remote.der,
        target,
        account,
        'desktop',
      );
      if (known != null && known != fingerprint) {
        throw const FormatException('电脑公钥已变化，请核对配对设备');
      }
      _socket = secure;
      final paired = _paired = Completer<void>();
      final buffer = BytesBuilder(copy: false);
      secure.listen(
        (chunk) {
          if (_epoch != epoch) return;
          try {
            guard();
            if (_expiresAt != null && !DateTime.now().isBefore(_expiresAt!)) {
              close();
              return;
            }
            var start = 0;
            for (var i = 0; i < chunk.length; i++) {
              if (chunk[i] != 10) continue;
              if (buffer.length + i - start > 524288) {
                throw const FormatException('直连数据超限');
              }
              buffer.add(chunk.sublist(start, i));
              start = i + 1;
              _packet(jsonDecode(utf8.decode(buffer.takeBytes())) as Map);
            }
            if (buffer.length + chunk.length - start > 524288) {
              throw const FormatException('直连数据超限');
            }
            if (start < chunk.length) buffer.add(chunk.sublist(start));
          } catch (_) {
            close();
          }
        },
        onDone: () {
          if (epoch == _epoch) close();
        },
        onError: (Object e) {
          if (epoch == _epoch) close();
        },
        cancelOnError: true,
      );
      secure.write('${jsonEncode({'type': 'pair', 'offer': data['offer']})}\n');
      await paired.future.timeout(const Duration(seconds: 30));
      guard();
      await remember(target, fingerprint);
      guard();
      deviceId = target;
      final expiry = remote.endValidity.isBefore(expires)
          ? remote.endValidity
          : expires;
      _expiresAt = expiry;
      _expiration = Timer(expiry.difference(DateTime.now()), close);
    } catch (_) {
      if (_epoch == epoch) close();
      secure?.destroy();
      rawSocket?.destroy();
      rethrow;
    }
  }

  void _packet(Map packet) {
    final paired = _paired;
    if (paired != null && !paired.isCompleted) {
      if (packet['type'] != 'paired') throw const FormatException('电脑没有确认配对');
      paired.complete();
      return;
    }
    final id = packet['id'], job = _pending[id];
    if (job == null) return;
    if (packet['type'] == 'history-response') {
      final total = packet['total'],
          offset = packet['offset'],
          digest = packet['sha256'],
          encoded = packet['data'];
      if (total is! int ||
          total < 1 ||
          total > 128 * 1024 * 1024 ||
          offset != job.bytes.length ||
          digest is! String ||
          !RegExp(r'^[a-f0-9]{64}$').hasMatch(digest) ||
          encoded is! String ||
          encoded.length > 174764 ||
          (job.total != null && (job.total != total || job.digest != digest))) {
        throw const FormatException('电脑历史分片无效');
      }
      if (job.total == null &&
          _pending.values.fold<int>(0, (sum, p) => sum + (p.total ?? 0)) +
                  total >
              128 * 1024 * 1024) {
        throw const FormatException('电脑历史数据超限');
      }
      job.total = total;
      job.digest = digest;
      final chunk = base64Decode(encoded), remaining = total - job.bytes.length;
      if (chunk.length != (remaining > 131072 ? 131072 : remaining) ||
          chunk.isEmpty) {
        throw const FormatException('电脑历史分片长度无效');
      }
      job.bytes.add(chunk);
      if (job.bytes.length != total) return;
      final bytes = job.bytes.takeBytes();
      if (sha256.convert(bytes).toString() != digest) {
        throw const FormatException('电脑历史内容校验失败');
      }
      final result = jsonDecode(utf8.decode(bytes)) as Map<String, dynamic>;
      _pending.remove(id);
      job.completer.complete(result);
      return;
    }
    if (packet['type'] != 'response') throw const FormatException('未知直连响应');
    if (packet['ok'] == true) {
      if (job.total != null) throw const FormatException('电脑历史分片不完整');
      final result = packet['result'] as Map<String, dynamic>;
      _pending.remove(id);
      job.completer.complete(result);
    } else {
      _pending.remove(id);
      job.completer.completeError(
        StateError(packet['error']?.toString() ?? '电脑读取失败'),
      );
    }
  }

  Future<Map<String, dynamic>> read(
    String method,
    Map<String, dynamic> params,
  ) async {
    if (_expiresAt != null && !DateTime.now().isBefore(_expiresAt!)) close();
    if (_socket == null || deviceId.isEmpty) throw StateError('请重新配对电脑');
    if (!{'history.list', 'history.read'}.contains(method)) {
      throw UnsupportedError('直连仅支持历史读取');
    }
    if (_pending.length >= 8) throw StateError('电脑正在读取历史，请稍后重试');
    final id = 'mobile-${++_serial}', job = _HistoryReply();
    _pending[id] = job;
    try {
      _socket!.write(
        '${jsonEncode({'type': 'request', 'id': id, 'method': method, 'params': params})}\n',
      );
      return await job.completer.future.timeout(const Duration(seconds: 60));
    } finally {
      _pending.remove(id);
    }
  }
}

Future<(Uint8List, String)> _iosIdentity(String key, String cert) =>
    Isolate.run(() => desktopPeerPkcs12(key, cert));

class _HistoryReply {
  final completer = Completer<Map<String, dynamic>>(),
      bytes = BytesBuilder(copy: false);
  int? total;
  String? digest;
}
