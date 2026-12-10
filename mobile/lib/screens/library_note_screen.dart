import 'package:flutter/material.dart';
import '../core/soduwork_api.dart';
import '../ui/capability_widgets.dart';
import '../ui/mobile_display_preferences.dart';
import '../core/mobile_library.dart';
import '../ui/library_feedback.dart';
import '../ui/mobile_outline_icon.dart';

class LibraryNoteScreen extends StatefulWidget {
  final String folderId, storage, folderPath;
  final LibraryLocation? location;
  const LibraryNoteScreen({
    super.key,
    this.folderId = '',
    this.storage = '',
    this.location,
    this.folderPath = '',
  });
  @override
  State<LibraryNoteScreen> createState() => _LibraryNoteScreenState();
}

class _LibraryNoteScreenState extends CapabilityState<LibraryNoteScreen> {
  final _title = TextEditingController(), _body = TextEditingController();
  final _titleFocus = FocusNode();
  String _format = 'txt';
  bool _saved = false, _uncertain = false;
  MobileLibrary? _library;
  Future<void> _save() async {
    if (_title.text.trim().isEmpty) {
      setState(() => error = '请填写标题');
      _titleFocus.requestFocus();
      return;
    }
    await perform((api) async {
      Map<String, dynamic> result;
      try {
        result = widget.location != null
            ? await (_library ??= MobileLibrary(
                api,
                widget.location!,
                checkOwner: () {
                  if (!current) throw const ApiFailure('账号已切换');
                },
              )).call(
                'createItem',
                body: {
                  'kind': 'document',
                  'format': _format,
                  'filename':
                      _title.text.trim().toLowerCase().endsWith('.$_format')
                      ? _title.text.trim()
                      : '${_title.text.trim()}.$_format',
                  'title': _title.text.trim(),
                  'content': _body.text,
                  'folderId': widget.folderId,
                },
              )
            : await api.createLibraryNote(
                _title.text.trim(),
                _body.text,
                folderId: widget.folderId,
                format: _format,
                storage: widget.storage,
              );
      } on ApiFailure catch (e) {
        if (current && e.isNetwork) setState(() => _uncertain = true);
        rethrow;
      }
      if (!current) return;
      if (result['ok'] != true) {
        setState(() => _uncertain = true);
        throw const ApiFailure('未收到保存回执，请刷新核对。');
      }
      setState(() {
        _saved = true;
        receipt = '资料已保存';
      });
    });
  }

  @override
  void dispose() {
    _title.dispose();
    _titleFocus.dispose();
    _body.dispose();
    super.dispose();
  }

  InputDecoration _paperField(String hint) => InputDecoration(
    hintText: mobileText(context, hint),
    filled: false,
    border: InputBorder.none,
    enabledBorder: InputBorder.none,
    focusedBorder: InputBorder.none,
    disabledBorder: InputBorder.none,
    contentPadding: EdgeInsets.zero,
    counterText: '',
  );

  @override
  Widget build(BuildContext context) {
    final editable = !invalidated && !busy && !_saved && !_uncertain;
    final theme = Theme.of(context);
    final path = widget.folderPath.isNotEmpty
        ? widget.folderPath
        : widget.location?.label ?? mobileText(context, '资料库');
    return CapabilityDraftGuard(
      dirty:
          !invalidated &&
          !_saved &&
          (_title.text.isNotEmpty || _body.text.isNotEmpty || _format != 'txt'),
      busy: !invalidated && busy,
      child: Scaffold(
        backgroundColor: theme.colorScheme.surface,
        appBar: AppBar(
          title: text('新建文档'),
          actions: [
            if (!invalidated)
              Padding(
                padding: const EdgeInsetsDirectional.only(end: 12),
                child: FilledButton(
                  onPressed: editable ? _save : null,
                  child: text('保存文档'),
                ),
              ),
          ],
        ),
        body: invalidated
            ? identityNotice
            : SafeArea(
                top: false,
                child: ListView(
                  padding: const EdgeInsets.fromLTRB(22, 10, 22, 24),
                  children: [
                    if (busy) const LinearProgressIndicator(),
                    if (error.isNotEmpty)
                      LibraryFeedback(message: error, isError: true),
                    if (receipt.isNotEmpty) LibraryFeedback(message: receipt),
                    if (_uncertain)
                      const LibraryFeedback(
                        message: '保存结果未确认，请先返回资料库刷新核对，避免重复创建。',
                      ),
                    if (_saved || _uncertain)
                      Align(
                        alignment: AlignmentDirectional.centerStart,
                        child: TextButton(
                          onPressed: () => Navigator.of(context).maybePop(),
                          child: text('返回资料库'),
                        ),
                      ),
                    Wrap(
                      alignment: WrapAlignment.spaceBetween,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      spacing: 8,
                      runSpacing: 4,
                      children: [
                        Text.rich(
                          TextSpan(
                            children: [
                              WidgetSpan(
                                alignment: PlaceholderAlignment.middle,
                                child: Padding(
                                  padding: const EdgeInsetsDirectional.only(
                                    end: 5,
                                  ),
                                  child: MobileOutlineIcon(
                                    Icons.folder_outlined,
                                    size: 15,
                                    color: theme.colorScheme.onSurfaceVariant,
                                  ),
                                ),
                              ),
                              TextSpan(text: path),
                            ],
                          ),
                          style: theme.textTheme.bodySmall?.copyWith(
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                        ),
                        Semantics(
                          label: mobileText(context, '文档格式'),
                          child: SegmentedButton<String>(
                            segments: [
                              ButtonSegment(value: 'txt', label: text('纯文本')),
                              const ButtonSegment(
                                value: 'md',
                                label: Text('Markdown'),
                              ),
                            ],
                            selected: {_format},
                            showSelectedIcon: false,
                            style: SegmentedButton.styleFrom(
                              visualDensity: VisualDensity.compact,
                              padding: const EdgeInsets.symmetric(
                                horizontal: 8,
                              ),
                              side: BorderSide.none,
                              backgroundColor:
                                  theme.colorScheme.surfaceContainerLow,
                              selectedBackgroundColor:
                                  theme.colorScheme.surfaceContainerHighest,
                              selectedForegroundColor:
                                  theme.colorScheme.onSurface,
                            ),
                            onSelectionChanged: editable
                                ? (values) =>
                                      setState(() => _format = values.single)
                                : null,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 16),
                    TextField(
                      controller: _title,
                      focusNode: _titleFocus,
                      enabled: editable,
                      maxLength: 240,
                      textInputAction: TextInputAction.next,
                      style: theme.textTheme.headlineSmall?.copyWith(
                        fontWeight: FontWeight.w600,
                      ),
                      decoration: _paperField('标题'),
                      onChanged: (_) => setState(() {}),
                    ),
                    const Divider(height: 20),
                    TextField(
                      controller: _body,
                      enabled: editable,
                      minLines: 12,
                      maxLines: 24,
                      maxLength: 100000,
                      style: theme.textTheme.bodyLarge?.copyWith(height: 1.65),
                      decoration: _paperField('文档内容'),
                      onChanged: (_) => setState(() {}),
                    ),
                  ],
                ),
              ),
      ),
    );
  }
}
