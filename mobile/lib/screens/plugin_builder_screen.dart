import 'dart:typed_data';

import '../ui/mobile_outline_icon.dart';
import 'package:image_picker/image_picker.dart';

import '../ui/mobile_sheet.dart';
import '../ui/grouped_form_panel.dart';
import '../ui/plugin_draft_icon.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';

import '../core/soduwork_api.dart';
import '../state/mobile_scope.dart';
import '../sdk/soduwork_brand.dart';
import '../ui/mobile_display_preferences.dart';
import '../ui/mobile_theme.dart';
import '../ui/plugin_fields_editor.dart';
import '../ui/plugin_fields_contract.dart';
import '../ui/plugin_workflow_editor.dart';
import '../ui/plugin_workflow_contract.dart';
import '../ui/plugin_workflow_preview.dart';
import '../state/mobile_state.dart';

part 'plugin_builder_draft_state.dart';

/// Mobile plugin builder, following the desktop draft, preflight, and save flow.
/// AppShell provides conversational creation; this page confirms structured drafts.
class PluginBuilderScreen extends StatefulWidget {
  final Map<String, dynamic> initialValues;
  final VoidCallback? onConversationCreate;
  final String? targetComputer;
  final Future<Map<String, dynamic>> Function(Map<String, dynamic>)?
  onPreflight;
  final Future<Map<String, dynamic>> Function(Map<String, dynamic>)? onInstall;

  const PluginBuilderScreen({
    super.key,
    this.initialValues = const {},
    this.onConversationCreate,
    this.targetComputer,
    this.onPreflight,
    this.onInstall,
  });

  @override
  State<PluginBuilderScreen> createState() => _PluginBuilderScreenState();
}

enum _Area {
  form,
  settings,
  identity,
  connections,
  parameters,
  evaluation,
  config,
  review,
}

class _PluginBuilderScreenState extends _PluginBuilderDraftState {
  String _previewIconSource = '';
  Uint8List? _previewIconBytes;

  Future<void> _chooseType() async {
    final kind = await showMobileSheet<String>(
      context,
      title: '插件类型',
      initialSize: .5,
      builder: (ctx, scroll) => Material(
        type: MaterialType.transparency,
        child: ListView(
          controller: scroll,
          children: [
            for (final entry in _types.entries)
              ListTile(
                title: Text(mobileText(ctx, entry.value)),
                trailing: _template == entry.key
                    ? const Icon(Icons.check_rounded)
                    : null,
                onTap: () => popMobileSheet(ctx, entry.key),
              ),
          ],
        ),
      ),
    );
    if (!mounted || !_validOwner || kind == null || kind == _template) return;
    _edit(() {
      _template = kind;
      if (kind != 'workflow') _standalone = false;
      _entrypoints = {..._entrypoints, ..._defaults};
    });
  }

  Future<void> _chooseIcon() async {
    if (_iconLoading) return;
    setState(() {
      _iconLoading = true;
      _error = '';
    });
    try {
      final file = await ImagePicker().pickImage(source: ImageSource.gallery);
      if (!mounted || !_validOwner || file == null) return;
      final icon = await preparePluginDraftIcon(file);
      if (mounted && _validOwner) _edit(() => _icon = icon);
    } catch (e) {
      if (mounted && _validOwner) {
        setState(
          () => _error = e is ApiFailure
              ? e.message
              : '图片无法读取，请重新选择 PNG、JPG 或 WebP 图片。',
        );
      }
    } finally {
      if (mounted) setState(() => _iconLoading = false);
    }
  }

  Widget _mark() {
    final palette = GroupedFormPalette.of(context);
    if (_previewIconSource != _icon) {
      _previewIconBytes = pluginDraftIconBytes(_icon);
      _previewIconSource = _icon;
    }
    final bytes = _previewIconBytes;
    final fallback = MobileOutlineIcon(
      Icons.extension_outlined,
      size: 24,
      color: palette.accent,
    );
    return Container(
      width: 44,
      height: 44,
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: palette.accentSoft,
        borderRadius: BorderRadius.circular(11),
      ),
      child: bytes == null
          ? fallback
          : Image.memory(
              bytes,
              fit: BoxFit.contain,
              frameBuilder: (_, child, frame, _) =>
                  frame == null ? fallback : child,
              errorBuilder: (context, error, stack) => fallback,
            ),
    );
  }

  Widget _field(
    TextEditingController controller,
    String label,
    int limit, {
    String? hint,
    bool title = false,
    int minLines = 1,
    int? maxLines = 1,
  }) {
    final palette = GroupedFormPalette.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: TextField(
        controller: controller,
        maxLength: limit,
        minLines: minLines,
        maxLines: maxLines,
        style: TextStyle(
          fontSize: title ? 19 : 15,
          height: 1.5,
          fontWeight: title ? FontWeight.w600 : FontWeight.w400,
          color: palette.ink,
        ),
        decoration: groupedWritingDecoration(
          context,
          mobileText(context, label),
          hint: hint == null ? null : mobileText(context, hint),
        ).copyWith(alignLabelWithHint: true),
      ),
    );
  }

  Widget _row(
    IconData icon,
    String label,
    VoidCallback onTap, {
    String? detail,
  }) {
    final theme = context.soduWorkTheme;
    return ListTile(
      contentPadding: EdgeInsets.zero,
      minLeadingWidth: 22,
      horizontalTitleGap: 10,
      minTileHeight: 50,
      leading: MobileOutlineIcon(icon, size: 19, color: theme.inkSecondary),
      title: Text(
        mobileText(context, label),
        style: TextStyle(fontSize: 15, color: theme.ink),
      ),
      subtitle: detail == null
          ? null
          : Text(
              mobileText(context, detail),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 12, color: theme.inkMuted),
            ),
      trailing: MobileOutlineIcon(
        CupertinoIcons.chevron_right,
        size: 14,
        color: theme.inkMuted,
      ),
      onTap: onTap,
    );
  }

  Widget _toggle(String label, bool value, ValueChanged<bool> onChanged) {
    return SwitchListTile.adaptive(
      contentPadding: EdgeInsets.zero,
      title: Text(
        mobileText(context, label),
        style: const TextStyle(fontSize: 15),
      ),
      value: value,
      onChanged: onChanged,
    );
  }

  Widget _heading(String text) => Padding(
    padding: const EdgeInsets.only(top: 14, bottom: 3),
    child: Text(
      mobileText(context, text),
      style: TextStyle(
        fontSize: 13,
        fontWeight: FontWeight.w600,
        color: context.soduWorkTheme.inkSecondary,
      ),
    ),
  );
  Widget get _line => const GroupedFormDivider();
  Widget _workflowEditor() => PluginWorkflowEditor(
    compact: true,
    value: _workflow,
    plugin: _draft(),
    buildPlugin: _draft,
    onChanged: (value) => _edit(() => _workflow = value),
  );

  List<Widget> _content(SoduWorkBrandTheme theme) {
    switch (_area) {
      case _Area.form:
        return [
          GroupedFormPanel(
            children: [
              Padding(
                padding: const EdgeInsets.only(top: 4, bottom: 3),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Tooltip(
                      message: mobileText(context, '设置插件图标'),
                      child: Semantics(
                        button: true,
                        child: InkWell(
                          borderRadius: BorderRadius.circular(14),
                          onTap: () => _go(_Area.identity),
                          child: _mark(),
                        ),
                      ),
                    ),
                    const SizedBox(width: 14),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          _field(
                            _name,
                            '插件名称',
                            120,
                            title: true,
                            maxLines: null,
                          ),
                          TextButton(
                            onPressed: _chooseType,
                            style: TextButton.styleFrom(
                              alignment: Alignment.centerLeft,
                              minimumSize: const Size(44, 44),
                              padding: EdgeInsets.zero,
                              foregroundColor: theme.inkSecondary,
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Text(
                                  mobileText(context, _types[_template]!),
                                  style: const TextStyle(fontSize: 13),
                                ),
                                const SizedBox(width: 4),
                                const MobileOutlineIcon(
                                  CupertinoIcons.chevron_down,
                                  size: 12,
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
              _line,
              _field(
                _description,
                '用途',
                600,
                hint: '什么时候使用，最终交付什么',
                maxLines: null,
              ),
              _line,
              _field(
                _instructions,
                '工作方法',
                50000,
                hint: '按步骤描述插件如何工作',
                minLines: 3,
                maxLines: null,
              ),
            ],
          ),
          const SizedBox(height: 16),
          if (_template == 'workflow' || _standalone) ...[
            GroupedFormPanel(children: [_workflowEditor()]),
            const SizedBox(height: 16),
          ],
          GroupedFormPanel(
            padding: const EdgeInsets.symmetric(horizontal: 14),
            children: [
              _row(
                CupertinoIcons.slider_horizontal_3,
                '高级配置',
                () => _go(_Area.settings),
                detail: '版本、参数、连接与验收',
              ),
              if (widget.onConversationCreate != null) ...[
                _line,
                _row(
                  CupertinoIcons.chat_bubble,
                  '对话创建',
                  widget.onConversationCreate!,
                ),
              ],
            ],
          ),
        ];
      case _Area.settings:
        return [
          _row(
            CupertinoIcons.info_circle,
            '版本与目录展示',
            () => _go(_Area.identity),
            detail: _version.text,
          ),
          _line,
          _row(
            CupertinoIcons.list_bullet,
            '调用参数与使用偏好',
            () => _go(_Area.parameters),
          ),
          _line,
          _row(CupertinoIcons.link, '能力与连接', () => _go(_Area.connections)),
          _line,
          _row(
            CupertinoIcons.checkmark_shield,
            '评测与验收',
            () => _go(_Area.evaluation),
          ),
          if (_template == 'workflow') ...[_line, _workflowEditor()],
          if (_initial.isNotEmpty) ...[
            _line,
            _row(CupertinoIcons.doc_text, '生成的完整配置', () => _go(_Area.config)),
          ],
        ];
      case _Area.identity:
        return [
          _heading('插件图标'),
          ListTile(
            contentPadding: EdgeInsets.zero,
            leading: _mark(),
            title: Text(
              mobileText(
                context,
                _iconLoading
                    ? '正在处理图标…'
                    : _icon.isEmpty
                    ? '选择图片'
                    : '更换图片',
              ),
            ),
            subtitle: const Text('PNG、JPG、WebP · 2 MB'),
            trailing: const Icon(CupertinoIcons.chevron_right, size: 15),
            onTap: _iconLoading ? null : _chooseIcon,
          ),
          if (_icon.isNotEmpty)
            Align(
              alignment: AlignmentDirectional.centerEnd,
              child: TextButton(
                onPressed: _iconLoading ? null : () => _edit(() => _icon = ''),
                child: Text(mobileText(context, '移除图片')),
              ),
            ),
          _line,
          _field(_version, '版本', 40, hint: '0.1.0'),
          _line,
          _field(_author, '作者', 120, hint: '显示在插件目录中的名称'),
          _line,
          _heading('使用场景'),
          for (final entry in _scenes.entries)
            _toggle(
              entry.value,
              (_entrypoints[entry.key] ?? _defaults[entry.key]) == true,
              (value) {
                final chosen = {
                  ..._defaults,
                  ..._entrypoints,
                  entry.key: value,
                };
                if (!_scenes.keys.any((key) => chosen[key] == true)) {
                  setState(() => _error = '至少保留一个使用场景。');
                  return;
                }
                _edit(() => _entrypoints = chosen);
              },
            ),
        ];
      case _Area.connections:
        return [
          _field(_mcpServers, '依赖的连接器', 600, hint: 'knowledge-base, figma'),
          _line,
          _field(_skills, '复用 Skill', 600, hint: '用逗号或换行分隔'),
          _line,
          _heading('复用平台账号'),
          for (final platform in {
            'feishu': '飞书',
            'wecom': '企业微信',
            'dingtalk': '钉钉',
          }.entries)
            _toggle(
              platform.value,
              _platforms.contains(platform.key),
              (on) => _edit(() {
                _platformsEdited = true;
                _platforms = on
                    ? {..._platforms, platform.key}.toList()
                    : _platforms.where((v) => v != platform.key).toList();
              }),
            ),
          _line,
          _heading('插件运行能力'),
          for (final capability in {
            'browser',
            'computer',
            'repository',
            ..._runtime,
          })
            _toggle(
              {
                    'browser': '浏览网页',
                    'computer': '操作电脑',
                    'repository': '代码仓库',
                  }[capability] ??
                  capability,
              _runtime.contains(capability),
              (on) => _edit(
                () => _runtime = on
                    ? {..._runtime, capability}.toList()
                    : _runtime.where((v) => v != capability).toList(),
              ),
            ),
          if (_template == 'workflow') ...[
            _line,
            _toggle(
              '独立上线插件',
              _standalone,
              (on) => _edit(() {
                _standalone = on;
                if (on) {
                  _entrypoints = {..._entrypoints, ..._defaults};
                  _addReleaseSteps();
                }
              }),
            ),
          ],
        ];
      case _Area.parameters:
        return [
          PluginFieldsEditor(
            inputs: _inputs,
            setup: _setup,
            onChanged: (inputs, setup) => _edit(() {
              _inputs = inputs;
              _setup = setup;
            }),
          ),
        ];
      case _Area.evaluation:
        return [
          _field(
            _evaluation,
            '代表性评测试题',
            2000,
            hint: '给一份真实输入，插件应完成什么',
            minLines: 2,
            maxLines: null,
          ),
          _line,
          _field(
            _criteria,
            '验收标准',
            4000,
            hint: '每行一条',
            minLines: 4,
            maxLines: null,
          ),
        ];
      case _Area.config:
        return [_DraftDetails(draft: _draft())];
      case _Area.review:
        return [
          _heading('预检通过'),
          Text(
            _name.text,
            style: TextStyle(
              fontSize: 22,
              fontWeight: FontWeight.w600,
              color: theme.ink,
            ),
          ),
          Text(_description.text),
          const SizedBox(height: 14),
          _line,
          _Notice(
            theme: theme,
            color: theme.inkSecondary,
            icon: CupertinoIcons.checkmark_alt_circle,
            text: widget.targetComputer == null
                ? '预检通过，检查预览后可提交企业审核。提交不会立即安装或开放执行。'
                : '检查通过，确认后安装到 ${widget.targetComputer}。不会自动开始工作。',
          ),
          PluginWorkflowPreview(preview: _preview ?? {}),
          if (_template == 'workflow') _workflowEditor(),
          _row(CupertinoIcons.pencil, '返回编辑', _return),
        ];
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    final palette = GroupedFormPalette.of(context);
    final owner = MobileScope.of(context);
    final current =
        identical(owner, _owner) && owner.identityRevision == _identity;
    final waiting = _busy || _iconLoading;
    final form = _area == _Area.form, review = _area == _Area.review;
    const titles = {
      _Area.form: '创建插件',
      _Area.settings: '高级配置',
      _Area.identity: '版本与目录展示',
      _Area.connections: '能力与连接',
      _Area.parameters: '调用参数与使用偏好',
      _Area.evaluation: '评测与验收',
      _Area.config: '生成的完整配置',
      _Area.review: '插件预检',
    };
    final destination = widget.targetComputer ?? '企业插件审核';
    final action = _busy
        ? '处理中…'
        : !review
        ? '检查并继续'
        : widget.onInstall == null
        ? '提交审核'
        : '安装到电脑';
    return PopScope(
      canPop: !current || (!waiting && _trail.length == 1),
      onPopInvokedWithResult: (didPop, result) {
        if (!didPop && current && !waiting && _trail.length > 1) _return();
      },
      child: Scaffold(
        backgroundColor: palette.background,
        appBar: AppBar(
          centerTitle: false,
          backgroundColor: palette.background,
          scrolledUnderElevation: 0,
          title: Text(
            mobileText(context, titles[_area]!),
            style: TextStyle(
              fontWeight: FontWeight.w600,
              fontSize: 19,
              color: palette.ink,
            ),
          ),
          leading: IconButton(
            tooltip: MaterialLocalizations.of(context).backButtonTooltip,
            onPressed: waiting ? null : _return,
            icon: DecoratedBox(
              decoration: BoxDecoration(
                color: theme.surfaceMuted,
                shape: BoxShape.circle,
              ),
              child: Padding(
                padding: const EdgeInsets.all(7),
                child: MobileOutlineIcon(
                  form ? CupertinoIcons.xmark : CupertinoIcons.chevron_left,
                  size: 16,
                  color: theme.ink,
                ),
              ),
            ),
          ),
        ),
        body: !current
            ? const Center(child: Text('账号或服务已切换，请关闭后重新打开草稿。'))
            : SafeArea(
                top: false,
                bottom: false,
                child: Column(
                  children: [
                    Expanded(
                      child: AbsorbPointer(
                        absorbing: waiting,
                        child: ListView(
                          key: PageStorageKey(_area),
                          keyboardDismissBehavior:
                              ScrollViewKeyboardDismissBehavior.onDrag,
                          padding: const EdgeInsets.fromLTRB(16, 6, 16, 24),
                          children: form
                              ? _content(theme)
                              : [GroupedFormPanel(children: _content(theme))],
                        ),
                      ),
                    ),
                    if (_error.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 16,
                          vertical: 5,
                        ),
                        child: Semantics(
                          liveRegion: true,
                          child: ConstrainedBox(
                            constraints: BoxConstraints(
                              maxHeight:
                                  MediaQuery.sizeOf(context).height * .19,
                            ),
                            child: SingleChildScrollView(
                              child: _Notice(
                                theme: theme,
                                color: theme.danger,
                                icon: CupertinoIcons.exclamationmark_triangle,
                                text: _error,
                              ),
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
        bottomNavigationBar: current && (form || review)
            ? DecoratedBox(
                decoration: BoxDecoration(
                  color: palette.footer,
                  border: Border(top: BorderSide(color: palette.line)),
                ),
                child: SafeArea(
                  top: false,
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(16, 5, 16, 10),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Row(
                          children: [
                            Text(
                              mobileText(context, '草稿去向'),
                              style: TextStyle(
                                color: theme.inkSecondary,
                                fontSize: 12,
                              ),
                            ),
                            const Spacer(),
                            MobileOutlineIcon(
                              widget.targetComputer == null
                                  ? CupertinoIcons.cloud
                                  : CupertinoIcons.desktopcomputer,
                              color: theme.inkSecondary,
                              size: 15,
                            ),
                            const SizedBox(width: 5),
                            Flexible(
                              flex: 3,
                              child: Tooltip(
                                message: destination,
                                child: Text(
                                  destination,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    color: theme.inkSecondary,
                                    fontSize: 12,
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 6),
                        FilledButton(
                          style: palette.primaryButton,
                          onPressed: waiting || _created != null
                              ? null
                              : _submit,
                          child: Text(mobileText(context, action)),
                        ),
                      ],
                    ),
                  ),
                ),
              )
            : null,
      ),
    );
  }
}

class _Notice extends StatelessWidget {
  final SoduWorkBrandTheme theme;
  final Color color;
  final IconData icon;
  final String text;
  const _Notice({
    required this.theme,
    required this.color,
    required this.icon,
    required this.text,
  });

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.all(13),
    decoration: BoxDecoration(
      color: theme.surface,
      borderRadius: BorderRadius.circular(16),
      border: Border.all(color: theme.line),
    ),
    child: Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        MobileOutlineIcon(icon, color: color, size: 18),
        const SizedBox(width: 10),
        Expanded(
          child: Text(
            mobileText(context, text),
            style: TextStyle(
              color: theme.inkSecondary,
              fontSize: 13,
              height: 1.5,
            ),
          ),
        ),
      ],
    ),
  );
}

class _DraftDetails extends StatelessWidget {
  final Map<String, dynamic> draft;
  const _DraftDetails({required this.draft});
  @override
  Widget build(BuildContext context) {
    final setup = draft['setup'];
    final workflow = draft['workflow'];
    final groups = <String, dynamic>{
      '启动参数': draft['inputs'],
      '使用偏好': setup is Map ? setup['preferences'] : null,
      '流程节点': workflow is Map ? workflow['nodes'] : null,
      '随包资源': draft['resources'],
      '执行能力': draft['runtimeCapabilities'],
    };
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (final group in groups.entries)
          if (group.value is List && (group.value as List).isNotEmpty) ...[
            Text(
              group.key,
              style: const TextStyle(fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 6),
            for (final item in group.value as List)
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: Text(
                  item is Map
                      ? (item['label'] ??
                                item['name'] ??
                                item['path'] ??
                                item['key'] ??
                                '')
                            .toString()
                      : item.toString(),
                  style: TextStyle(
                    color: context.soduWorkTheme.inkSecondary,
                    fontSize: 13,
                  ),
                ),
              ),
            const SizedBox(height: 10),
          ],
      ],
    );
  }
}
