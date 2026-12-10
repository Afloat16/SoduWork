import '../core/legal_document_translations.dart';
import 'package:flutter/material.dart';
import '../core/soduwork_api.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import '../ui/mobile_display_preferences.dart';
import '../ui/legal_document_content.dart';

/// Acceptance is explicit and bound to the exact displayed revision/language.
/// A 428 never logs the account out or retries the original write automatically.
class LegalReviewScreen extends StatefulWidget {
  const LegalReviewScreen({super.key});
  @override
  State<LegalReviewScreen> createState() => _LegalReviewScreenState();
}

class _LegalReviewScreenState extends State<LegalReviewScreen> {
  MobileState? _state;
  int? _identity;
  List<Map<String, dynamic>> _documents = [];
  int _selected = 0;
  bool _busy = true, _accepted = false;
  bool _loadError = false;
  String _error = '';
  bool get _current =>
      mounted &&
      _state?.identityRevision == _identity &&
      _state?.phase == MobilePhase.ready;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_state != null) return;
    _state = MobileScope.of(context);
    _identity = _state!.identityRevision;
    _load();
  }

  Future<void> _load() async {
    try {
      final value = await _state!.api.legalStatus();
      if (!_current) return;
      if (value['acceptanceRequired'] != true) {
        _state!.legalCompleted();
        return;
      }
      final documents = (value['documents'] as List? ?? [])
          .whereType<Map<String, dynamic>>()
          .where((row) => row['key'] == 'terms' && row['revisionId'] is String)
          .toList();
      if (documents.isEmpty) throw const ApiFailure('协议正文暂不可用，请重试');
      setState(() {
        _documents = documents;
        final english = MobileDisplayScope.maybeOf(context)?.language == MobileLanguage.english;
        _selected = documents.indexOf(preferredLegalTranslation(documents, english ? 'en-US' : 'zh-CN'));
        _accepted = false;
        _busy = false;
        if (_loadError) {
          _error = '';
          _loadError = false;
        }
      });
    } catch (error) {
      if (_current) {
        setState(() {
          _error = error is ApiFailure ? error.message : '协议正文暂不可用，请重试';
          _loadError = true;
          _busy = false;
        });
      }
    }
  }

  Future<void> _accept() async {
    if (!_current || !_accepted || _busy || _documents.isEmpty) return;
    final document = _documents[_selected];
    setState(() {
      _busy = true;
      _error = '';
      _loadError = false;
    });
    try {
      await _state!.api.acceptLegalRevision(
        document['revisionId'].toString(),
        document['locale'].toString(),
      );
      if (!_current) return;
      await _load();
    } on ApiFailure catch (error) {
      if (!_current) return;
      setState(() {
        _busy = false;
        _accepted = false;
        _error = error.message;
      });
      if (error.status == 409) await _load();
    } catch (_) {
      if (_current) {
        setState(() {
          _busy = false;
          _error = '确认未完成，请重试';
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: Tooltip(
        message: mobileText(context, '请确认更新后的用户协议'),
        excludeFromSemantics: true,
        child: Text(mobileText(context, '请确认更新后的用户协议')),
      ),
    ),
    body: SafeArea(
      child: LayoutBuilder(
        builder: (context, bounds) => Column(
          children: [
            if (_documents.length > 1)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 20),
                child: DropdownButton<int>(
                  value: _selected,
                  isExpanded: true,
                  items: List.generate(
                    _documents.length,
                    (index) => DropdownMenuItem(
                      value: index,
                      child: Text(_documents[index]['locale'].toString()),
                    ),
                  ),
                  onChanged: _busy
                      ? null
                      : (value) => setState(() {
                          _selected = value ?? 0;
                          _accepted = false;
                        }),
                ),
              ),
            Expanded(
              child: _documents.isEmpty
                  ? Center(
                      child: _busy
                          ? const CircularProgressIndicator()
                          : TextButton(
                              onPressed: _load,
                              child: Text(mobileText(context, '重试')),
                            ),
                    )
                  : LegalDocumentContent(document: _documents[_selected]),
            ),
            ConstrainedBox(
              constraints: BoxConstraints(maxHeight: bounds.maxHeight * .55),
              child: SingleChildScrollView(
                child: Column(
                  children: [
                    if (_error.isNotEmpty)
                      Container(
                        margin: const EdgeInsets.fromLTRB(16, 12, 16, 8),
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(
                          color: Theme.of(context).colorScheme.surfaceContainer,
                          borderRadius: BorderRadius.circular(14),
                        ),
                        child: SelectableText(
                          mobileText(context, _error),
                          style: TextStyle(
                            color: Theme.of(context).colorScheme.error,
                            fontSize: 13,
                            height: 1.5,
                          ),
                        ),
                      ),
                    CheckboxListTile(
                      value: _accepted,
                      onChanged: _busy || _documents.isEmpty
                          ? null
                          : (value) =>
                                setState(() => _accepted = value == true),
                      title: Text(mobileText(context, '我已阅读并同意此版本用户协议')),
                    ),
                    Padding(
                      padding: const EdgeInsets.fromLTRB(20, 0, 20, 12),
                      child: SizedBox(
                        width: double.infinity,
                        child: FilledButton(
                          onPressed: _busy || !_accepted ? null : _accept,
                          child: Text(mobileText(context, '确认并继续')),
                        ),
                      ),
                    ),
                    TextButton(
                      onPressed: _busy ? null : () => _state!.signOut(),
                      child: Text(mobileText(context, '退出登录')),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    ),
  );
}
