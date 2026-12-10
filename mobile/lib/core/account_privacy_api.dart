part of 'soduwork_api.dart';

extension AccountPrivacy on SoduWorkApi {
  Future<Map<String, dynamic>> legalStatus() async =>
      _asMap(await _authorized('GET', '/api/v1/client-auth/me/legal-status'));

  Future<void> acceptLegalRevision(String revisionId, String locale) async {
    await _authorized(
      'POST',
      '/api/v1/client-auth/me/legal-response',
      body: {
        'kind': 'terms',
        'revisionId': revisionId,
        'action': 'accept',
        'locale': locale,
      },
      retry: false,
    );
  }

  Future<Map<String, dynamic>> accountPrivacy() async =>
      _asMap(await _authorized('GET', '/api/v1/client-auth/me/privacy'));

  Future<Map<String, dynamic>> requestAccountVerificationCode() async => _asMap(
    await _authorized(
      'POST',
      '/api/v1/client-auth/me/email-challenges',
      body: {'purpose': 'reauthentication'},
      retry: false,
    ),
  );

  /// The proof is single-use and stays in this call's memory. Bind both requests
  /// to the same endpoint/authentication revision, even if the user switches.
  Future<Map<String, dynamic>> deleteAccount({
    String? password,
    String? challengeId,
    String? code,
    required String confirmation,
  }) async {
    if (confirmation != '注销账号' ||
        (password == null &&
            (challengeId == null ||
                !RegExp(r'^\d{6}$').hasMatch(code ?? ''))) ||
        (password != null &&
            (password.isEmpty ||
                password.length > 128 ||
                challengeId != null))) {
      throw const ApiFailure('请验证身份并输入“注销账号”确认。');
    }
    final revision = authRevision, service = baseUrl;
    final token = await _accountActionProof(
      'delete_account',
      password,
      challengeId,
      code,
    );
    _checkEndpoint(service, revision);
    final result = _asMap(
      await _authorized(
        'POST',
        '/api/v1/client-auth/me/deletion',
        retry: false,
        body: {'verificationToken': token, 'confirmation': confirmation},
      ),
    );
    if (result['ok'] != true ||
        result['logoutRequired'] != true ||
        result['requestId'] is! String ||
        (result['requestId'] as String).isEmpty) {
      throw const ApiFailure('未取得注销受理回执，请重新登录核对账号状态。');
    }
    return result;
  }

  Future<void> saveAccountProfile({
    required String ownerId,
    String? name,
    String? portrait,
  }) async {
    final response = _asMap(
      await _authorized(
        'PATCH',
        '/api/v1/client-auth/me',
        body: {'displayName': ?name, 'avatarDataUrl': ?portrait},
        retry: false,
      ),
    );
    if (_asMap(response['user'])['id'] != ownerId) {
      throw const ApiFailure('账号资料保存结果未确认，请重新打开核对。');
    }
  }

  Future<List<Map<String, dynamic>>> signedInDevices() async {
    final response = _asMap(
      await _authorized('GET', '/api/v1/client-auth/me/devices'),
    );
    if (response['items'] is! List) throw const ApiFailure('设备目录响应不完整，请重试。');
    return List<Map<String, dynamic>>.from(response['items'] as List);
  }

  Future<void> revokeSignedInDevice(
    String id, {
    String? password,
    String? challengeId,
    String? code,
  }) async {
    if (!RegExp(r'^[A-Za-z0-9][A-Za-z0-9._:-]{2,63}$').hasMatch(id)) {
      throw const ApiFailure('设备标识无效。');
    }
    final revision = authRevision, service = baseUrl;
    final token = await _accountActionProof(
      'devices',
      password,
      challengeId,
      code,
    );
    _checkEndpoint(service, revision);
    final response = _asMap(
      await _authorized(
        'DELETE',
        '/api/v1/client-auth/me/devices/$id',
        body: {'verificationToken': token},
        retry: false,
      ),
    );
    if (response['ok'] != true || response['logoutRequired'] != false) {
      throw const ApiFailure('移除结果未确认，请刷新登录设备。');
    }
  }

  Future<String> _accountActionProof(
    String purpose,
    String? password,
    String? challengeId,
    String? code,
  ) async {
    final revision = authRevision, service = baseUrl;
    final proof = _asMap(
      await _authorized(
        'POST',
        '/api/v1/client-auth/me/verification',
        retry: false,
        body: {
          'purpose': purpose,
          'password': ?password,
          if (challengeId != null) ...{
            'challengeId': challengeId,
            'code': code,
          },
        },
      ),
    );
    _checkEndpoint(service, revision);
    final token = proof['verificationToken'];
    if (token is! String || token.length < 32 || token.length > 128) {
      throw const ApiFailure('身份验证未返回有效凭证，请重试。');
    }
    return token;
  }
}
