import '../ui/mobile_outline_icon.dart';
import '../ui/mobile_display_preferences.dart';
import 'package:flutter/material.dart';
import '../ui/capability_editor_surface.dart';
import 'package:image_picker/image_picker.dart';
import '../core/soduwork_api.dart';
import '../core/work_file_picker.dart';
import '../ui/capability_widgets.dart';

class SkillEditorScreen extends StatefulWidget {
  final bool importing;
  final Future<List<XFile>> Function()? chooseFiles;
  const SkillEditorScreen({
    super.key,
    this.importing = false,
    this.chooseFiles,
  });
  @override
  State<SkillEditorScreen> createState() => _SkillEditorScreenState();
}

class _SkillEditorScreenState extends CapabilityState<SkillEditorScreen> {
  final _form = GlobalKey<FormState>();
  final _name = TextEditingController();
  final _description = TextEditingController();
  final _instructions = TextEditingController();
  final _nameFocus = FocusNode(),
      _purposeFocus = FocusNode(),
      _methodFocus = FocusNode();
  final _validName = RegExp(r'^[a-z0-9]+(?:-[a-z0-9]+)*$');
  bool _showInformation = false;
  XFile? _file;
  Map<String, dynamic>? _preview;
  bool _saved = false;
  bool get _dirty =>
      !_saved &&
      (_file != null ||
          _name.text.isNotEmpty ||
          _description.text.isNotEmpty ||
          _instructions.text.isNotEmpty);

  Future<void> _pick() => perform((api) async {
    final files = await (widget.chooseFiles ?? pickWorkFiles)();
    if (!current || files.isEmpty) return;
    if (files.length != 1) throw const ApiFailure('每次请选择一个技能文件。');
    setState(() {
      _file = files.single;
      _preview = null;
      _saved = false;
    });
    final result = await api.preflightSkill(_file!);
    if (!current) return;
    if (result['ok'] != true) throw const ApiFailure('技能检查未通过，请核对文件。');
    setState(() => _preview = result);
  });

  Future<void> _save() async {
    if (!current || busy || _saved) return;
    if (!widget.importing && !_form.currentState!.validate()) {
      final focus = !_validName.hasMatch(_name.text.trim())
          ? _nameFocus
          : _description.text.trim().isEmpty
          ? _purposeFocus
          : _methodFocus;
      if (focus != _methodFocus) setState(() => _showInformation = true);
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (current) focus.requestFocus();
      });
      return;
    }
    if (widget.importing && (_file == null || _preview == null)) return;
    await perform((api) async {
      final result = widget.importing
          ? await api.importSkill(_file!)
          : await api.createSkill({
              'name': _name.text.trim(),
              'description': _description.text.trim(),
              'instructions': _instructions.text.trim(),
            });
      if (!current) return;
      if (result['ok'] != true) throw const ApiFailure('未收到保存回执，请返回目录核对。');
      setState(() {
        _saved = true;
        receipt = '技能已保存并启用；远程执行可用性请以目标环境为准。';
      });
    });
  }

  @override
  void dispose() {
    _name.dispose();
    _description.dispose();
    _instructions.dispose();
    _nameFocus.dispose();
    _purposeFocus.dispose();
    _methodFocus.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => CapabilityDraftGuard(
    dirty: !invalidated && _dirty,
    busy: !invalidated && busy,
    child: Scaffold(
      backgroundColor: Theme.of(context).colorScheme.surface,
      appBar: AppBar(
        title: text(widget.importing ? '导入技能' : '创建技能'),
        actions: [
          if (!widget.importing && !invalidated)
            Padding(
              padding: const EdgeInsetsDirectional.only(end: 12),
              child: FilledButton(
                onPressed: busy || _saved ? null : _save,
                child: text('保存并启用'),
              ),
            ),
        ],
      ),
      body: invalidated
          ? identityNotice
          : !widget.importing
          ? _createForm(context)
          : Form(
              key: _form,
              onChanged: () => setState(() {}),
              child: ListView(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
                children: [
                  const CapabilityScopeNote(),
                  text('选择 .skill 或 ZIP 包，先检查内容，再确认导入。'),
                  OutlinedButton.icon(
                    onPressed: busy || _saved ? null : _pick,
                    icon: const Icon(Icons.file_open_outlined),
                    label: text(_file == null ? '选择技能文件' : '重新选择'),
                  ),
                  if (_file != null)
                    CapabilityEditorSurface(
                      child: SelectionArea(
                        child: Text(
                          _file!.name,
                          style: const TextStyle(fontSize: 13, height: 1.5),
                        ),
                      ),
                    ),
                  if (_preview != null) ...[
                    Text(
                      (_preview!['skill'] as Map?)?['name']?.toString() ?? '',
                      style: const TextStyle(
                        fontSize: 15,
                        height: 1.4,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    for (final row in capabilityRows(_preview!['checks']))
                      ListTile(
                        contentPadding: const EdgeInsets.symmetric(
                          horizontal: 8,
                        ),
                        minLeadingWidth: 20,
                        horizontalTitleGap: 10,
                        leading: MobileOutlineIcon(
                          row['ok'] == true
                              ? Icons.check_circle_outline
                              : Icons.info_outline,
                          size: 20,
                        ),
                        title: Text(
                          row['label']?.toString() ?? '',
                          style: const TextStyle(fontSize: 13, height: 1.5),
                        ),
                      ),
                    ExpansionTile(
                      title: text('随包文件'),
                      children: [
                        for (final row in capabilityRows(_preview!['files']))
                          ListTile(
                            title: SelectionArea(
                              child: Text(
                                row['path']?.toString() ?? '',
                                style: const TextStyle(
                                  fontSize: 13,
                                  height: 1.5,
                                ),
                              ),
                            ),
                            subtitle: Text(
                              '${row['bytes'] ?? 0} B',
                              style: const TextStyle(fontSize: 12, height: 1.5),
                            ),
                          ),
                      ],
                    ),
                  ],
                  if (busy) const LinearProgressIndicator(),
                  if (error.isNotEmpty)
                    CapabilityEditorNotice(
                      message: mobileText(context, error),
                      isError: true,
                      bounded: true,
                    ),
                  if (receipt.isNotEmpty)
                    CapabilityEditorNotice(
                      message: mobileText(context, receipt),
                    ),
                  const SizedBox(height: 16),
                  FilledButton(
                    onPressed: busy || _saved || _preview == null
                        ? null
                        : _save,
                    child: text('确认导入并启用'),
                  ),
                  if (_saved)
                    TextButton(
                      onPressed: () => Navigator.pop(context, true),
                      child: text('返回目录'),
                    ),
                ],
              ),
            ),
    ),
  );

  Widget _createForm(BuildContext context) {
    final theme = Theme.of(context);
    final editable = !busy && !_saved;
    InputDecoration field(String label, {String? hint}) => InputDecoration(
      labelText: mobileText(context, label),
      hintText: hint == null ? null : mobileText(context, hint),
      filled: false,
      border: InputBorder.none,
      enabledBorder: InputBorder.none,
      focusedBorder: InputBorder.none,
      disabledBorder: InputBorder.none,
      contentPadding: const EdgeInsets.symmetric(vertical: 9),
      counterText: '',
    );
    return Form(
      key: _form,
      onChanged: () => setState(() {}),
      child: SafeArea(
        top: false,
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(22, 12, 22, 24),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (busy) const LinearProgressIndicator(),
              if (error.isNotEmpty)
                CapabilityEditorNotice(
                  message: mobileText(context, error),
                  isError: true,
                  bounded: true,
                ),
              if (receipt.isNotEmpty)
                CapabilityEditorNotice(message: mobileText(context, receipt)),
              if (_saved)
                Align(
                  alignment: AlignmentDirectional.centerStart,
                  child: TextButton(
                    onPressed: () => Navigator.pop(context, true),
                    child: text('返回目录'),
                  ),
                ),
              Material(
                color: theme.colorScheme.surfaceContainerLow,
                borderRadius: BorderRadius.circular(12),
                clipBehavior: Clip.antiAlias,
                child: Column(
                  children: [
                    Semantics(
                      expanded: _showInformation,
                      child: ListTile(
                        minTileHeight: 48,
                        contentPadding: const EdgeInsets.symmetric(
                          horizontal: 14,
                        ),
                        title: text('技能信息'),
                        subtitle: _name.text.trim().isEmpty
                            ? null
                            : Text(
                                _name.text.trim(),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                        trailing: MobileOutlineIcon(
                          _showInformation
                              ? Icons.expand_less
                              : Icons.expand_more,
                          size: 19,
                        ),
                        onTap: () => setState(
                          () => _showInformation = !_showInformation,
                        ),
                      ),
                    ),
                    Visibility(
                      visible: _showInformation,
                      maintainState: true,
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(14, 0, 14, 10),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            const CapabilityScopeNote(),
                            TextFormField(
                              controller: _name,
                              focusNode: _nameFocus,
                              enabled: editable,
                              maxLength: 64,
                              autocorrect: false,
                              textInputAction: TextInputAction.next,
                              decoration: field(
                                '技能标识',
                                hint: '例如 text-processing',
                              ),
                              validator: (v) =>
                                  _validName.hasMatch(v?.trim() ?? '')
                                  ? null
                                  : mobileText(context, '请使用小写字母、数字和连字符'),
                            ),
                            const Divider(height: 1),
                            TextFormField(
                              controller: _description,
                              focusNode: _purposeFocus,
                              enabled: editable,
                              minLines: 1,
                              maxLines: 4,
                              maxLength: 1024,
                              decoration: field('用途'),
                              validator: (v) => v!.trim().isEmpty
                                  ? mobileText(context, '请填写用途')
                                  : null,
                            ),
                          ],
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 22),
              Text(
                mobileText(context, '工作方法'),
                style: theme.textTheme.headlineSmall?.copyWith(
                  fontSize: 23,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 8),
              Semantics(
                label: mobileText(context, '工作方法'),
                child: TextFormField(
                  controller: _instructions,
                  focusNode: _methodFocus,
                  enabled: editable,
                  minLines: 10,
                  maxLines: 18,
                  maxLength: 50000,
                  style: theme.textTheme.bodyLarge?.copyWith(height: 1.65),
                  decoration: InputDecoration(
                    hintText: mobileText(context, '写下执行步骤、规则和输出要求…'),
                    filled: false,
                    border: InputBorder.none,
                    enabledBorder: InputBorder.none,
                    focusedBorder: InputBorder.none,
                    disabledBorder: InputBorder.none,
                    contentPadding: EdgeInsets.zero,
                    counterText: '',
                  ),
                  validator: (v) =>
                      v!.trim().isEmpty ? mobileText(context, '请填写工作方法') : null,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
