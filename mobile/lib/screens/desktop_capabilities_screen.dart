import '../ui/mobile_outline_icon.dart';
import '../core/desktop_plugin_use.dart';
import '../ui/compact_filter_tabs.dart';
import '../ui/mobile_display_preferences.dart';
import '../ui/pinned_list_layout.dart';
import 'dart:convert';
import 'dart:async';
import 'package:flutter/material.dart';
import '../core/soduwork_api.dart';
import '../core/plugin_improvement.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import 'plugin_builder_screen.dart';

/// The selected desktop owns this catalog and every operation on it.
class DesktopCapabilitiesScreen extends StatefulWidget {
  final VoidCallback onEnterprise;
  final VoidCallback? onConversationCreate;
  final ValueChanged<PluginImprovement>? onImprove;
  final ValueChanged<DesktopPluginUse>? onUse;
  const DesktopCapabilitiesScreen({
    super.key,
    required this.onEnterprise,
    this.onConversationCreate,
    this.onImprove,
    this.onUse,
  });
  @override
  State<DesktopCapabilitiesScreen> createState() =>
      _DesktopCapabilitiesScreenState();
}

class _DesktopCapabilitiesScreenState extends State<DesktopCapabilitiesScreen> {
  MobileState? _owner;
  int? _identity;
  int _generation = 0, _tab = 0, _serial = 0;
  bool _busy = false;
  String _target = '', _error = '', _search = '', _notice = '';
  List<Map<String, dynamic>> _targets = [];
  Map<String, dynamic> _catalog = {};
  final Map<String, String> _requests = {};
  final Set<String> _expanded = {};
  static const _sections = ['plugins', 'connectors', 'skills', 'market'];
  static const _labels = ['插件', '连接器', '技能', '市场'];
  List<Map<String, dynamic>> _rows(dynamic value) => value is List
      ? value
            .whereType<Map>()
            .map((row) => Map<String, dynamic>.from(row))
            .toList()
      : [];
  bool get _current =>
      mounted &&
      identical(MobileScope.read(context), _owner) &&
      _owner?.identityRevision == _identity;
  Map<String, dynamic> get _device =>
      _targets.where((row) => row['id'] == _target).firstOrNull ?? {};

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final owner = MobileScope.of(context);
    if (!identical(_owner, owner) || _identity != owner.identityRevision) {
      _owner = owner;
      _identity = owner.identityRevision;
      _generation++;
      _target = '';
      _targets = [];
      _catalog = {};
      _requests.clear();
      _error = '';
      _notice = '';
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_current) _load();
      });
    }
  }

  Future<Map<String, dynamic>> _request(
    String target,
    String operation,
    Map<String, dynamic> args,
  ) {
    if (!_current || target != _target) {
      throw const ApiFailure('账号或电脑已切换，请重新操作');
    }
    final key = jsonEncode([target, operation, args]);
    final id = _requests.putIfAbsent(
      key,
      () => 'mobile-${DateTime.now().microsecondsSinceEpoch}-${_serial++}',
    );
    return _owner!.api.desktopCapabilityRequest(target, operation, args, id);
  }

  Future<void> _load() async {
    final generation = ++_generation;
    setState(() {
      _busy = true;
      _error = '';
    });
    try {
      final result = await _owner!.api.desktopCapabilityTargets();
      if (!_current || generation != _generation) return;
      _targets = _rows(result['items']);
      if (_target.isEmpty) {
        final selected = _owner!.api.historyDesktopId;
        _target = selected.isNotEmpty
            ? selected
            : ((_targets.where((row) => row['ready'] == true).firstOrNull ??
                          _targets.firstOrNull)?['id']
                      ?.toString() ??
                  '');
      }
      if (_target.isNotEmpty && !_targets.any((row) => row['id'] == _target)) {
        _target = '';
        if (_targets.isNotEmpty) _error = '原电脑已不可访问，请重新选择';
      }
      if (_target.isNotEmpty && _device['ready'] == true) {
        final catalog = await _request(_target, 'catalog', {});
        if (!_current || generation != _generation) return;
        _catalog = catalog;
      } else {
        _catalog = {};
      }
    } catch (error) {
      if (_current && generation == _generation) {
        _catalog = {};
        _error = error.toString();
      }
    } finally {
      if (_current && generation == _generation) setState(() => _busy = false);
    }
  }

  Future<void> _chooseComputer() async {
    final generation = _generation, owner = _owner!;
    final selected = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      builder: (sheet) => SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(16),
          child: ListenableBuilder(
            listenable: owner,
            builder: (_, _) {
              if (!_current || generation != _generation) {
                return const Text('列表已更新，请重新选择');
              }
              return Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text('选择本人电脑', style: Theme.of(sheet).textTheme.titleMedium),
                  for (final row in _targets)
                    ListTile(
                      leading: const MobileOutlineIcon(Icons.computer_outlined),
                      title: Text(row['name']?.toString() ?? '本人电脑'),
                      trailing: row['id'] == _target
                          ? const Icon(Icons.check)
                          : null,
                      subtitle: row['ready'] == true
                          ? null
                          : Text(
                              row['reason']?.toString().isNotEmpty == true
                                  ? row['reason'].toString()
                                  : '电脑未就绪',
                            ),
                      enabled: row['ready'] == true,
                      onTap: () => Navigator.pop(sheet, row['id'].toString()),
                    ),
                ],
              );
            },
          ),
        ),
      ),
    );
    if (!_current ||
        generation != _generation ||
        selected == null ||
        selected == _target) {
      return;
    }
    setState(() {
      _target = selected;
      _catalog = {};
      _notice = '';
    });
    unawaited(_owner!.selectHistoryDesktop(selected));
    await _load();
  }

  Future<void> _improve(Map<String, dynamic> row) async {
    final target = _target, generation = _generation;
    setState(() {
      _busy = true;
      _error = '';
    });
    try {
      final detail = await _request(target, 'plugin.get', {
        'pluginId': row['pluginId'],
      });
      if (!_current || generation != _generation) return;
      final plugin = Map<String, dynamic>.from(detail['plugin'] as Map);
      if (plugin['checksum'] != row['checksum']) {
        throw const ApiFailure('插件版本已变化，请刷新目录后重试。');
      }
      final draft = plugin['localDraft'];
      if (draft is! Map || draft.isEmpty) {
        throw const ApiFailure('当前插件没有可改进的原始草稿。');
      }
      final snapshot = PluginImprovement(
        clientId: target,
        runnerId: _device['runnerId']?.toString() ?? '',
        computerName: _device['name']?.toString() ?? '本人电脑',
        pluginId: row['pluginId']?.toString() ?? '',
        checksum: row['checksum']?.toString() ?? '',
        draft: Map<String, dynamic>.from(draft),
      );
      widget.onImprove?.call(snapshot);
    } catch (error) {
      if (_current) setState(() => _error = error.toString());
    } finally {
      if (_current) setState(() => _busy = false);
    }
  }

  Future<void> _edit([Map<String, dynamic>? row]) async {
    final target = _target, generation = _generation;
    setState(() {
      _busy = true;
      _error = '';
    });
    try {
      Map<String, dynamic> draft = {};
      if (row != null) {
        final detail = await _request(target, 'plugin.get', {
          'pluginId': row['pluginId'],
        });
        final plugin = Map<String, dynamic>.from(detail['plugin'] as Map);
        draft = Map<String, dynamic>.from(plugin['localDraft'] as Map);
        final parts = (draft['version']?.toString() ?? '').split('.');
        if (parts.length == 3 && int.tryParse(parts[2]) != null) {
          draft['version'] =
              '${parts[0]}.${parts[1]}.${int.parse(parts[2]) + 1}';
        }
      }
      if (!mounted || !_current || generation != _generation) return;
      final installed = await Navigator.of(context).push<Map<String, dynamic>>(
        MaterialPageRoute(
          builder: (formContext) => PluginBuilderScreen(
            initialValues: draft,
            onConversationCreate:
                row != null || widget.onConversationCreate == null
                ? null
                : () {
                    if (!_current || generation != _generation) return;
                    Navigator.of(formContext).pop();
                    widget.onConversationCreate!();
                  },
            targetComputer: _device['name']?.toString() ?? '本人电脑',
            onPreflight: (body) => _request(target, 'plugin.preflight', {
              'draft': body,
              if (row != null) ...{
                'pluginId': row['pluginId'],
                'expectedChecksum': row['checksum'],
              },
            }),
            onInstall: (body) => _request(target, 'plugin.install', {
              'draft': body,
              if (row != null) ...{
                'pluginId': row['pluginId'],
                'expectedChecksum': row['checksum'],
              },
            }),
          ),
        ),
      );
      if (!_current || generation != _generation) return;
      if (installed != null) _notice = '已安装到 ${_device['name']}，可以开始使用。';
      await _load();
    } catch (error) {
      if (_current) setState(() => _error = error.toString());
    } finally {
      if (_current) setState(() => _busy = false);
    }
  }

  void _use(Map<String, dynamic> row) {
    if (!_current || _busy || _device['ready'] != true) return;
    try {
      widget.onUse?.call(
        DesktopPluginUse(
          clientId: _target,
          runnerId: _device['runnerId']?.toString() ?? '',
          computerName: _device['name']?.toString() ?? '本人电脑',
          pluginId: row['pluginId']?.toString() ?? '',
          checksum: row['checksum']?.toString() ?? '',
          name: row['name']?.toString() ?? '',
        ),
      );
    } catch (error) {
      if (_current) setState(() => _error = error.toString());
    }
  }

  Future<void> _setSkill(Map<String, dynamic> row, bool enabled) async {
    final target = _target, generation = _generation;
    final args = <String, dynamic>{'name': row['name'], 'enabled': enabled};
    // Each explicit switch gesture is a new desired-state operation, including a retry after an outage.
    _requests.remove(jsonEncode([target, 'skill.set', args]));
    setState(() {
      _busy = true;
      _error = '';
    });
    try {
      final result = await _request(target, 'skill.set', args);
      if (!_current || generation != _generation) return;
      if (result['ok'] != true ||
          result['name'] != row['name'] ||
          result['enabled'] != enabled) {
        throw const ApiFailure('设置尚未确认，请刷新后核对');
      }
      _requests.remove(jsonEncode([target, 'skill.set', args]));
      setState(() {
        row['enabled'] = enabled;
        _catalog['skills'] = _rows(
          _catalog['skills'],
        ).map((item) => item['name'] == row['name'] ? row : item).toList();
      });
    } catch (error) {
      if (_current && generation == _generation) {
        setState(() => _error = error.toString());
      }
    } finally {
      if (_current && generation == _generation) setState(() => _busy = false);
    }
  }

  Widget _card(Map<String, dynamic> row) {
    final theme = Theme.of(context), colors = Theme.of(context).colorScheme;
    final skill = _tab == 2, plugin = _tab == 0;
    final name = row['name']?.toString() ?? '';
    final description = row['description']?.toString() ?? '';
    final key = '$_target:$_tab:$name';
    final expanded = _expanded.contains(key);
    final meta = <String>[
      if (row['builtIn'] == true)
        '内置'
      else if ((row['source'] ?? '').toString().isNotEmpty)
        row['source'].toString(),
      if ((row['version'] ?? '').toString().trim().isNotEmpty)
        row['version'].toString(),
      if (skill) row['installed'] == true ? '本机已安装' : '启用后同步到本机',
    ];
    return Card(
      margin: const EdgeInsets.only(bottom: 8),
      elevation: 0,
      color: colors.surface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.outline.withValues(alpha: .8)),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                Container(
                  width: 32,
                  height: 32,
                  decoration: BoxDecoration(
                    color: colors.surfaceContainer,
                    borderRadius: BorderRadius.circular(9),
                  ),
                  child: MobileOutlineIcon(
                    skill
                        ? Icons.auto_awesome_outlined
                        : plugin
                        ? Icons.extension_outlined
                        : Icons.grid_view_outlined,
                    size: 20,
                    color: colors.onSurfaceVariant,
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Tooltip(
                        message: name,
                        excludeFromSemantics: true,
                        child: Text(
                          name,
                          style: theme.textTheme.titleSmall?.copyWith(
                            fontSize: 15,
                            height: 1.35,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                      if (meta.isNotEmpty) ...[
                        const SizedBox(height: 3),
                        Text(
                          meta.join(' · '),
                          style: theme.textTheme.bodySmall?.copyWith(
                            fontSize: 12,
                            height: 1.4,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                if (skill)
                  SizedBox(
                    height: 48,
                    child: Switch.adaptive(
                      key: ValueKey('skill-$name'),
                      value: row['enabled'] == true,
                      onChanged: _busy
                          ? null
                          : (value) => _setSkill(row, value),
                    ),
                  ),
              ],
            ),
            if (description.isNotEmpty) ...[
              const SizedBox(height: 8),
              InkWell(
                onTap: () => setState(() {
                  if (expanded) {
                    _expanded.remove(key);
                  } else {
                    _expanded.add(key);
                  }
                }),
                borderRadius: BorderRadius.circular(6),
                child: ConstrainedBox(
                  constraints: const BoxConstraints(minHeight: 44),
                  child: Align(
                    alignment: Alignment.centerLeft,
                    child: Text(
                      description,
                      maxLines: expanded ? null : 2,
                      overflow: expanded ? null : TextOverflow.ellipsis,
                      style: theme.textTheme.bodyMedium?.copyWith(
                        fontSize: 13,
                        color: colors.onSurfaceVariant,
                        height: 1.45,
                      ),
                    ),
                  ),
                ),
              ),
            ],
            if (plugin) ...[
              const SizedBox(height: 8),
              Divider(height: 1, color: colors.outline.withValues(alpha: .65)),
              const SizedBox(height: 4),
              Align(
                alignment: Alignment.centerRight,
                child: Wrap(
                  spacing: 4,
                  runSpacing: 4,
                  alignment: WrapAlignment.end,
                  children: [
                    if (row['builtIn'] != true && widget.onImprove != null)
                      TextButton.icon(
                        style: TextButton.styleFrom(
                          foregroundColor: colors.onSurfaceVariant,
                          minimumSize: const Size(44, 44),
                        ),
                        onPressed: _busy ? null : () => _improve(row),
                        icon: const MobileOutlineIcon(
                          Icons.auto_fix_high_outlined,
                          size: 16,
                        ),
                        label: const Text('用 SoduWork 改进'),
                      ),
                    if (row['builtIn'] != true)
                      TextButton(
                        style: TextButton.styleFrom(
                          foregroundColor: colors.onSurfaceVariant,
                          minimumSize: const Size(44, 44),
                        ),
                        onPressed: _busy ? null : () => _edit(row),
                        child: const Text('编辑'),
                      ),
                    TextButton.icon(
                      style: TextButton.styleFrom(
                        foregroundColor: colors.onPrimaryContainer,
                        backgroundColor: colors.primaryContainer,
                        minimumSize: const Size(72, 44),
                        padding: const EdgeInsets.symmetric(horizontal: 12),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(10),
                        ),
                      ),
                      onPressed:
                          _busy ||
                              widget.onUse == null ||
                              row['enabled'] == false
                          ? null
                          : () => _use(row),
                      icon: const MobileOutlineIcon(
                        Icons.play_arrow_rounded,
                        size: 18,
                      ),
                      label: const Text('使用'),
                    ),
                  ],
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _messageSurface(
    String message, {
    bool error = false,
    IconData? icon,
    bool refreshTargets = false,
  }) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: colors.surface,
        border: Border.all(color: colors.outline.withValues(alpha: .8)),
        borderRadius: BorderRadius.circular(16),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          MobileOutlineIcon(
            icon ??
                (error
                    ? Icons.error_outline_rounded
                    : Icons.info_outline_rounded),
            size: 20,
            color: error ? colors.error : colors.onSurfaceVariant,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SelectableText(
                  message,
                  style: TextStyle(
                    color: error ? colors.error : colors.onSurfaceVariant,
                    fontSize: 13,
                    height: 1.5,
                  ),
                ),
                if (refreshTargets)
                  TextButton.icon(
                    onPressed: _busy ? null : _load,
                    icon: const MobileOutlineIcon(
                      Icons.refresh_rounded,
                      size: 16,
                    ),
                    label: const Text('刷新电脑列表'),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final section = _sections[_tab];
    final items = _rows(_catalog[section])
        .where(
          (row) => '${row['name']} ${row['description']}'
              .toLowerCase()
              .contains(_search.toLowerCase()),
        )
        .toList();
    final sectionError =
        (_catalog['errors'] is Map ? _catalog['errors'][section] : null)
            ?.toString() ??
        '';
    return PinnedListLayout(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
      gap: 8,
      header: [
        Row(
          children: [
            Expanded(
              child: Tooltip(
                message: '切换电脑',
                child: TextButton.icon(
                  style: TextButton.styleFrom(
                    alignment: Alignment.centerLeft,
                    foregroundColor: Theme.of(
                      context,
                    ).colorScheme.onSurfaceVariant,
                    minimumSize: const Size(44, 44),
                    padding: const EdgeInsets.symmetric(horizontal: 4),
                  ),
                  onPressed: _busy || _targets.isEmpty ? null : _chooseComputer,
                  icon: const MobileOutlineIcon(
                    Icons.computer_outlined,
                    size: 20,
                  ),
                  label: Row(
                    children: [
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Tooltip(
                              message: _target.isEmpty
                                  ? '选择电脑'
                                  : '${_device['name'] ?? '本人电脑'}',
                              excludeFromSemantics: true,
                              child: Text(
                                _target.isEmpty
                                    ? '选择电脑'
                                    : '${_device['name'] ?? '本人电脑'}',
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                  fontSize: 13,
                                  height: 1.4,
                                ),
                              ),
                            ),
                            if (_target.isNotEmpty && _device['ready'] != true)
                              Padding(
                                padding: const EdgeInsets.only(top: 2),
                                child: Text(
                                  '未就绪',
                                  style: TextStyle(
                                    color: Theme.of(context).colorScheme.error,
                                    fontSize: 12,
                                    height: 1.4,
                                  ),
                                ),
                              ),
                          ],
                        ),
                      ),
                      const MobileOutlineIcon(
                        Icons.expand_more_rounded,
                        size: 18,
                      ),
                    ],
                  ),
                ),
              ),
            ),
            TextButton(
              onPressed: widget.onEnterprise,
              child: Text(mobileText(context, '企业目录')),
            ),
            PopupMenuButton<String>(
              tooltip: '电脑与目录选项',
              enabled: !_busy,
              icon: const MobileOutlineIcon(Icons.more_horiz_rounded),
              onSelected: (action) {
                if (action == 'refresh') _load();
                if (action == 'help') {
                  showModalBottomSheet<void>(
                    context: context,
                    useSafeArea: true,
                    showDragHandle: true,
                    builder: (_) => const SafeArea(
                      top: false,
                      child: Padding(
                        padding: EdgeInsets.fromLTRB(20, 0, 20, 24),
                        child: Text('与所选电脑同步，创建与安装也保存在这台电脑。技能开关自动保存，下次任务生效。'),
                      ),
                    ),
                  );
                }
              },
              itemBuilder: (_) => const [
                PopupMenuItem(value: 'refresh', child: Text('刷新')),
                PopupMenuItem(value: 'help', child: Text('同步说明')),
              ],
            ),
          ],
        ),
        CompactFilterTabs<int>(
          options: [for (var i = 0; i < _labels.length; i++) (i, _labels[i])],
          selected: _tab,
          onSelected: (value) => setState(() => _tab = value),
        ),
        if (_device['ready'] == true)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Row(
              children: [
                Expanded(
                  child: TextField(
                    decoration: const InputDecoration(
                      isDense: true,
                      contentPadding: EdgeInsets.symmetric(vertical: 10),
                      prefixIcon: Icon(Icons.search, size: 20),
                      hintText: '搜索名称或用途',
                    ),
                    onChanged: (value) => setState(() => _search = value),
                  ),
                ),
                if (_tab == 0) ...[
                  const SizedBox(width: 8),
                  IconButton.filledTonal(
                    tooltip: '创建插件',
                    style: IconButton.styleFrom(
                      minimumSize: const Size(44, 44),
                      backgroundColor: Theme.of(
                        context,
                      ).colorScheme.surfaceContainer,
                      foregroundColor: Theme.of(context).colorScheme.onSurface,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(12),
                      ),
                    ),
                    onPressed: _busy ? null : () => _edit(),
                    icon: const MobileOutlineIcon(Icons.add_rounded),
                  ),
                ],
              ],
            ),
          ),
        SizedBox(
          height: 2,
          child: _busy ? const LinearProgressIndicator(minHeight: 2) : null,
        ),
      ],
      children: [
        if (_error.isNotEmpty || sectionError.isNotEmpty)
          _messageSurface(
            _error.isNotEmpty ? _error : sectionError,
            error: true,
          ),
        if (!_busy && _error.isEmpty && _targets.isEmpty)
          _messageSurface(
            '暂未发现可连接的电脑。请在电脑端登录同一账号，并确认执行器已连接。',
            refreshTargets: true,
            icon: Icons.computer_outlined,
          ),
        if (!_busy && _target.isNotEmpty && _device['ready'] != true)
          _messageSurface(
            _device['reason']?.toString() ?? '请先连接这台电脑',
            refreshTargets: true,
            icon: Icons.computer_outlined,
          ),
        if (_notice.isNotEmpty) _messageSurface(_notice),
        if (_device['ready'] == true) ...[
          if (!_busy && _error.isEmpty && sectionError.isEmpty && items.isEmpty)
            _messageSurface(
              _search.trim().isEmpty
                  ? '这台电脑暂无${_labels[_tab]}'
                  : '没有匹配的${_labels[_tab]}',
              icon: _search.trim().isEmpty
                  ? Icons.extension_outlined
                  : Icons.search_rounded,
            ),
          for (final row in items) _card(row),
        ],
      ],
    );
  }
}
