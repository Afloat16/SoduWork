import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../core/soduwork_api.dart';
import '../core/legal_document_translations.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import '../ui/legal_document_content.dart';
import '../ui/mobile_theme.dart';
import '../ui/mobile_select_field.dart';
import '../ui/mobile_sheet.dart';
import '../ui/mobile_display_preferences.dart';

/// All documents, deletion scope and decisions come from the signed-in Hub.
/// The view owns only transient form state, never another account lifecycle.
class AccountPrivacyScreen extends StatefulWidget {
  final bool embedded;
  final ScrollController? scrollController;
  const AccountPrivacyScreen({
    super.key,
    this.embedded = false,
    this.scrollController,
  });
  @override
  State<AccountPrivacyScreen> createState() => _AccountPrivacyScreenState();
}

class _AccountPrivacyScreenState extends State<AccountPrivacyScreen> {
  MobileState? _state;
  int? _identity;
  Map<String, dynamic>? _privacy;
  String? _error;
  bool _loading = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    if (_state == null) {
      _state = state;
      _identity = state.identityRevision;
      unawaited(_load());
    }
  }

  bool get _current =>
      mounted &&
      _identity == _state?.identityRevision &&
      _state?.phase == MobilePhase.ready;

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final data = await _state!.api.accountPrivacy();
      if (_current) setState(() => _privacy = data);
    } catch (error) {
      if (_current) {
        setState(
          () => _error = error is ApiFailure ? error.message : '隐私信息暂时不可用，请重试。',
        );
      }
    } finally {
      if (_current) setState(() => _loading = false);
    }
  }

  Future<void> _delete() async {
    final state = _state!;
    final accepted = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      useRootNavigator: false,
      builder: (_) => AccountVerificationDialog.deleteAccount(
        state: state,
        identity: _identity!,
        scope: _privacy!['deletionScopeSummary'].toString(),
      ),
    );
    if (accepted == true && _current) {
      // The server has durably accepted deletion and revoked device access.
      // Clear cached account data through the existing sign-out lifecycle.
      await state.signOut();
      if (mounted) {
        if (widget.embedded) {
          popMobileSheet(context);
        } else {
          Navigator.of(context).pop();
        }
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final documents = (_privacy?['documents'] as List? ?? const [])
        .whereType<Map<String, dynamic>>();
    final documentGroups = groupLegalTranslations(documents);
    final scope = _privacy?['deletionScopeSummary'];
    final body = SafeArea(
      top: false,
      child: !_current
          ? Center(child: Text(mobileText(context, '账号已变化，请返回后重新打开。')))
          : _loading
          ? const Center(child: CircularProgressIndicator())
          : ListView(
              controller: widget.scrollController,
              padding: const EdgeInsets.fromLTRB(20, 12, 20, 24),
              children: [
                if (_error != null) ...[
                  Text(mobileText(context, _error!)),
                  TextButton(onPressed: _load, child: Text(mobileText(context, '重试'))),
                ],
                for (final entry in documentGroups.entries)
                  _PrivacyDocumentTile(
                    key: ValueKey(entry.key),
                    translations: entry.value,
                  ),
                if (_privacy != null && documents.isEmpty)
                  Text(mobileText(context, '企业服务尚未提供隐私文件，请联系企业管理员补充。')),
                if (scope is String && scope.isNotEmpty) ...[
                  const SizedBox(height: 28),
                  Text(mobileText(context, '注销账号'), style: Theme.of(context).textTheme.titleMedium),
                  const SizedBox(height: 12),
                  Text(scope),
                  const SizedBox(height: 12),
                  Text(mobileText(context, '操作不可撤销。正在执行的工作和管理员权限需要先完成移交。')),
                  const SizedBox(height: 16),
                  OutlinedButton(
                    onPressed: _delete,
                    child: Text(mobileText(context, '申请注销账号')),
                  ),
                ],
              ],
            ),
    );
    return widget.embedded
        ? body
        : Scaffold(
            appBar: AppBar(title: Text(mobileText(context, '账号与隐私'))),
            body: body,
          );
  }
}

class _PrivacyDocumentTile extends StatefulWidget {
  final List<Map<String, dynamic>> translations;

  const _PrivacyDocumentTile({super.key, required this.translations});

  @override
  State<_PrivacyDocumentTile> createState() => _PrivacyDocumentTileState();
}

class _PrivacyDocumentTileState extends State<_PrivacyDocumentTile> {
  String? _chosenLocale;

  @override
  Widget build(BuildContext context) {
    final rows = widget.translations;
    final english = MobileDisplayScope.maybeOf(context)?.language == MobileLanguage.english;
    final preferred = english ? 'en-US' : 'zh-CN';
    final selected = preferredLegalTranslation(rows, preferred, selectedLocale: _chosenLocale);
    final locales = rows.map(legalDocumentLocale).where((value) => value.isNotEmpty).toSet();
    const labels = {'zh-CN': '简体中文', 'en-US': 'English', 'ja-JP': '日本語', 'ko-KR': '한국어'};
    return Card(
      child: ExpansionTile(
        title: Text(selected['title']?.toString() ?? mobileText(context, '隐私文件')),
        subtitle: Text(selected['version']?.toString() ?? ''),
        childrenPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        children: [
          if (locales.length > 1)
            Align(
              alignment: AlignmentDirectional.centerEnd,
              child: MobileSelectField<String>(
                initialValue: locales.contains(legalDocumentLocale(selected)) ? legalDocumentLocale(selected) : null,
                platformChoices: true,
                compact: true,
                decoration: InputDecoration(labelText: mobileText(context, '语言')),
                hint: Text(mobileText(context, '语言')),
                items: [
                  for (final locale in locales)
                    DropdownMenuItem(value: locale, child: Text(labels[locale] ?? locale)),
                ],
                onChanged: (value) => setState(() => _chosenLocale = value),
              ),
            ),
          SizedBox(
            height: (MediaQuery.sizeOf(context).height * .65).clamp(240.0, 600.0).toDouble(),
            child: LegalDocumentContent(document: selected),
          ),
        ],
      ),
    );
  }
}

class AccountVerificationDialog extends StatefulWidget {
  final MobileState state;
  final int identity;
  final String scope;
  final String? deviceId;
  const AccountVerificationDialog.deleteAccount({
    super.key, required this.state, required this.identity, required this.scope,
  }) : deviceId = null;

  const AccountVerificationDialog.removeDevice({
    super.key, required this.state, required this.identity, required this.scope,
    required String this.deviceId,
  });
  @override
  State<AccountVerificationDialog> createState() => _AccountVerificationDialogState();
}

class _AccountVerificationDialogState extends State<AccountVerificationDialog> {
  final _password = TextEditingController();
  final _code = TextEditingController();
  final _confirmation = TextEditingController();
  bool _email = false, _busy = false, _accepted = false;
  String? _challenge, _error;
  DateTime? _retryAt;
  Timer? _timer;
  bool get _current =>
      widget.identity == widget.state.identityRevision &&
      widget.state.phase == MobilePhase.ready;

  @override
  void initState() {
    super.initState();
    widget.state.addListener(_changed);
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    widget.state.removeListener(_changed);
    _timer?.cancel();
    _password.dispose();
    _code.dispose();
    _confirmation.dispose();
    super.dispose();
  }

  Future<void> _sendCode() async {
    if (!_current || _busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final value = await widget.state.api.requestAccountVerificationCode();
      if (!mounted || !_current) return;
      final id = value['challengeId'];
      if (id is! String || id.isEmpty) throw const ApiFailure('未取得验证请求，请重试。');
      setState(() {
        _challenge = id;
        _retryAt = DateTime.now().add(
          Duration(
            seconds: (value['retryAfter'] as num? ?? 60).toInt().clamp(
              1,
              86400,
            ),
          ),
        );
      });
      _timer?.cancel();
      _timer = Timer.periodic(const Duration(seconds: 1), (_) {
        if (mounted) setState(() {});
        if (_retryAt == null || !DateTime.now().isBefore(_retryAt!)) {
          _timer?.cancel();
        }
      });
    } catch (error) {
      if (mounted && _current) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  bool get _canSubmit => widget.deviceId == null
      ? _confirmation.text == '注销账号'
      : _email ? _challenge != null && _code.text.length == 6 : _password.text.isNotEmpty;

  Future<void> _submit() async {
    if (!_current || _busy || !_canSubmit) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final id = widget.deviceId;
      if (id != null) {
        await widget.state.api.revokeSignedInDevice(id, password: _email ? null : _password.text,
            challengeId: _email ? _challenge : null, code: _email ? _code.text : null);
        if (mounted && _current) Navigator.pop(context, true);
        return;
      }
      await widget.state.api.deleteAccount(
        password: _email ? null : _password.text,
        challengeId: _email ? _challenge : null,
        code: _email ? _code.text : null,
        confirmation: _confirmation.text,
      );
      if (!mounted || !_current) return;
      _password.clear();
      _code.clear();
      setState(() => _accepted = true);
    } catch (error) {
      if (mounted && _current) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final retry = _retryAt != null && DateTime.now().isBefore(_retryAt!);
    return PopScope(
      canPop: !_busy && !_accepted,
      child: AlertDialog(
        title: Text(mobileText(context, widget.deviceId != null ? '移除登录设备' : _accepted ? '注销申请已受理' : '确认注销账号')),
        scrollable: true,
        content: !_current
            ? Text(mobileText(context, '账号已变化，此操作已停止。'))
            : _accepted
            ? Text(mobileText(context, '企业服务已撤销此账号的登录，个人数据清理已排队处理。即将退出当前设备。'))
            : Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text(widget.scope),
                  const SizedBox(height: 16),
                  SegmentedButton<bool>(
                    segments: [
                      ButtonSegment(value: false, label: Text(mobileText(context, '密码验证'))),
                      ButtonSegment(value: true, label: Text(mobileText(context, '邮箱验证'))),
                    ],
                    selected: {_email},
                    onSelectionChanged: _busy
                        ? null
                        : (values) {
                            setState(() {
                              _email = values.single;
                              _password.clear();
                              _code.clear();
                              _error = null;
                            });
                          },
                  ),
                  const SizedBox(height: 16),
                  if (!_email)
                    TextField(
                      controller: _password,
                      onChanged: (_) => setState(() {}),
                      enabled: !_busy,
                      obscureText: true,
                      autocorrect: false,
                      enableSuggestions: false,
                      decoration: InputDecoration(labelText: mobileText(context, '当前账号密码')),
                    ),
                  if (_email) ...[
                    TextButton(
                      onPressed: _busy || retry ? null : _sendCode,
                      child: Text(mobileText(context, retry ? '请稍后重新发送' : '发送验证码到已验证邮箱')),
                    ),
                    TextField(
                      controller: _code,
                      onChanged: (_) => setState(() {}),
                      enabled: !_busy,
                      keyboardType: TextInputType.number,
                      inputFormatters: [
                        FilteringTextInputFormatter.digitsOnly,
                        LengthLimitingTextInputFormatter(6),
                      ],
                      decoration: InputDecoration(labelText: mobileText(context, '邮箱验证码')),
                    ),
                  ],
                  const SizedBox(height: 16),
                  if (widget.deviceId == null) TextField(
                    controller: _confirmation,
                    enabled: !_busy,
                    onChanged: (_) => setState(() {}),
                    autocorrect: false,
                    decoration: InputDecoration(labelText: mobileText(context, '输入“注销账号”确认')),
                  ),
                  if (_error != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 12),
                      child: Text(
                        mobileText(context, _error!),
                        style: TextStyle(color: context.soduWorkTheme.ink),
                      ),
                    ),
                ],
              ),
        actions: [
          if (!_accepted)
            TextButton(
              onPressed: _busy ? null : () => Navigator.pop(context, false),
              child: Text(mobileText(context, '取消')),
            ),
          if (_accepted)
            FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: Text(mobileText(context, '退出此设备')),
            )
          else
            FilledButton(
              onPressed: !_current || _busy || !_canSubmit
                  ? null
                  : _submit,
              child: Text(mobileText(context, _busy ? '正在验证…' : widget.deviceId == null ? '确认注销' : '移除设备')),
            ),
        ],
      ),
    );
  }
}
