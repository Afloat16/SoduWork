import '../ui/mobile_outline_icon.dart';
import '../ui/mobile_display_preferences.dart';
import '../ui/mobile_catalog_toolbar.dart';
import '../ui/pinned_list_layout.dart';
import 'package:flutter/material.dart';
import '../core/soduwork_api.dart';
import '../ui/capability_widgets.dart';
import 'skill_editor_screen.dart';
import 'skill_detail_screen.dart';

class SkillCatalogScreen extends StatefulWidget {
  const SkillCatalogScreen({super.key});
  @override
  State<SkillCatalogScreen> createState() => _SkillCatalogScreenState();
}

class _SkillCatalogScreenState extends CapabilityState<SkillCatalogScreen> {
  List<Map<String, dynamic>> _rows = [];
  final _search = TextEditingController();
  bool _enabledOnly = false;
  bool _loaded = false;
  @override
  void initialize() {
    _load();
  }

  Future<void> _load({bool refresh = false}) => perform((api) async {
    final result = await (refresh
        ? api.refreshSkills()
        : api.capabilityCatalog());
    if (!current) return;
    setState(() {
      _rows = capabilityRows(result['skills']);
      _loaded = true;
      receipt = result['refreshWarning']?.toString() ?? '';
    });
  });

  Future<void> _toggle(Map<String, dynamic> row, bool enabled) => perform((
    api,
  ) async {
    // Read the complete selection first, preserving unrelated and hidden skills.
    final latest = await api.workSkillCatalog();
    if (!current) return;
    final name = row['name'].toString();
    if (!capabilityRows(latest['skills']).any((item) => item['name'] == name)) {
      throw const ApiFailure('技能权限已变化，请刷新目录后重试。');
    }
    final selected = (latest['enabled'] as List? ?? [])
        .whereType<String>()
        .toSet();
    if (enabled) {
      selected.add(name);
    } else {
      selected.remove(name);
    }
    final result = await api.saveSkillSelection(selected.toList());
    if (!current) return;
    if (result['ok'] != true || result['enabled'] is! List) {
      throw const ApiFailure('未收到保存回执，请刷新目录核对。');
    }
    final accepted = (result['enabled'] as List).contains(name);
    setState(() {
      for (final item in _rows) {
        item['enabled'] = (result['enabled'] as List).contains(item['name']);
      }
      receipt = accepted == enabled
          ? '选择已保存，下次任务按实际权限生效。'
          : '服务端未接受此选择，请刷新目录核对权限。';
    });
  });

  Future<void> _open(Widget screen) async {
    await Navigator.of(context).push(MaterialPageRoute(builder: (_) => screen));
    if (current) await _load();
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (invalidated) return identityNotice;
    final query = _search.text.trim().toLowerCase();
    final rows = _rows
        .where(
          (row) =>
              (!_enabledOnly || row['enabled'] == true) &&
              '${row['name']} ${row['description']} ${row['source']} ${row['version']}'
                  .toLowerCase()
                  .contains(query),
        )
        .toList();
    return PinnedListLayout(
      onRefresh: _load,
      gap: 8,
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
      header: [
        MobileCatalogToolbar(
          createLabel: '创建技能',
          onCreate: busy ? null : () => _open(const SkillEditorScreen()),
          search: TextField(
            controller: _search,
            onChanged: (_) => setState(() {}),
            decoration: InputDecoration(
              isDense: true,
              contentPadding: const EdgeInsets.symmetric(vertical: 10),
              hintText: mobileText(context, '搜索技能或来源'),
              prefixIcon: const Icon(Icons.search, size: 20),
              suffixIcon: _search.text.isEmpty
                  ? null
                  : IconButton(
                      tooltip: '清空搜索',
                      onPressed: () => setState(_search.clear),
                      icon: const Icon(Icons.close),
                    ),
            ),
          ),
          actions: [
            MobileMenuAction(
              '导入技能',
              Icons.file_open_outlined,
              busy
                  ? null
                  : () => _open(const SkillEditorScreen(importing: true)),
            ),
            MobileMenuAction(
              '刷新目录',
              Icons.refresh_rounded,
              busy ? null : () => _load(refresh: true),
            ),
            MobileMenuAction(
              '能力说明',
              Icons.info_outline_rounded,
              () => showMobilePageInfo(
                context,
                '能力说明',
                CapabilityScopeNote.message,
              ),
            ),
          ],
        ),
        Align(
          alignment: Alignment.centerLeft,
          child: FilterChip(
            label: text('仅已启用'),
            selected: _enabledOnly,
            onSelected: (value) => setState(() => _enabledOnly = value),
          ),
        ),
      ],
      children: [
        ...feedback,
        if (error.isNotEmpty)
          TextButton(onPressed: busy ? null : _load, child: text('重新加载')),
        if (_loaded && !busy && error.isEmpty && rows.isEmpty)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 28),
            child: Column(
              children: [
                Container(
                  width: 40,
                  height: 40,
                  decoration: BoxDecoration(
                    color: Theme.of(context).colorScheme.surfaceContainer,
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: MobileOutlineIcon(
                    query.isEmpty
                        ? Icons.auto_awesome_outlined
                        : Icons.search_off_rounded,
                    size: 20,
                    color: Theme.of(context).colorScheme.onSurfaceVariant,
                  ),
                ),
                const SizedBox(height: 12),
                Text(
                  mobileText(context, query.isEmpty ? '当前目录没有可用技能' : '没有匹配的技能'),
                  textAlign: TextAlign.center,
                  style: Theme.of(context).textTheme.titleSmall?.copyWith(
                    fontSize: 15,
                    height: 1.4,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
            ),
          ),
        for (final row in rows)
          Card(
            margin: const EdgeInsets.only(bottom: 8),
            elevation: 0,
            color: Theme.of(context).colorScheme.surface,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(16),
              side: BorderSide(
                color: Theme.of(
                  context,
                ).colorScheme.outline.withValues(alpha: .8),
              ),
            ),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 16, 16, 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Container(
                        width: 32,
                        height: 32,
                        decoration: BoxDecoration(
                          color: Theme.of(context).colorScheme.surfaceContainer,
                          borderRadius: BorderRadius.circular(9),
                        ),
                        child: MobileOutlineIcon(
                          Icons.auto_awesome_outlined,
                          size: 20,
                          color: Theme.of(context).colorScheme.onSurfaceVariant,
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Tooltip(
                              message: row['name']?.toString() ?? '',
                              excludeFromSemantics: true,
                              child: Text(
                                row['name']?.toString() ?? '',
                                style: Theme.of(context).textTheme.titleSmall
                                    ?.copyWith(
                                      fontSize: 15,
                                      height: 1.35,
                                      fontWeight: FontWeight.w600,
                                    ),
                              ),
                            ),
                            const SizedBox(height: 3),
                            DefaultTextStyle.merge(
                              style: TextStyle(
                                fontSize: 12,
                                height: 1.4,
                                color: Theme.of(
                                  context,
                                ).colorScheme.onSurfaceVariant,
                              ),
                              child: Wrap(
                                spacing: 8,
                                runSpacing: 2,
                                children: [
                                  Text(row['source']?.toString() ?? ''),
                                  if (row['version']?.toString().isNotEmpty ==
                                      true)
                                    Text(row['version'].toString()),
                                ],
                              ),
                            ),
                          ],
                        ),
                      ),
                      Switch.adaptive(
                        value: row['enabled'] == true,
                        onChanged: busy || row['available'] != true
                            ? null
                            : (value) => _toggle(row, value),
                      ),
                    ],
                  ),
                  if (row['description']?.toString().isNotEmpty == true)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 8),
                      child: Text(
                        row['description'].toString(),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                          fontSize: 13,
                          height: 1.45,
                          color: Theme.of(context).colorScheme.onSurfaceVariant,
                        ),
                      ),
                    ),
                  DefaultTextStyle.merge(
                    style: TextStyle(
                      fontSize: 12,
                      height: 1.4,
                      color: Theme.of(context).colorScheme.onSurfaceVariant,
                    ),
                    child: Wrap(
                      spacing: 8,
                      runSpacing: 4,
                      children: [
                        text(
                          row['available'] != true
                              ? '未授权'
                              : row['runtimeAvailable'] == true
                              ? '执行端已发现'
                              : '执行端待确认',
                        ),
                        if (row['hasScripts'] == true) text('包含脚本'),
                      ],
                    ),
                  ),
                  const SizedBox(height: 8),
                  Divider(
                    height: 1,
                    color: Theme.of(
                      context,
                    ).colorScheme.outline.withValues(alpha: .65),
                  ),
                  const SizedBox(height: 4),
                  Align(
                    alignment: Alignment.centerRight,
                    child: TextButton.icon(
                      style: TextButton.styleFrom(
                        minimumSize: const Size(44, 44),
                        foregroundColor: Theme.of(
                          context,
                        ).colorScheme.onSurface,
                        padding: const EdgeInsets.symmetric(horizontal: 10),
                      ),
                      onPressed: busy
                          ? null
                          : () => _open(
                              SkillDetailScreen(name: row['name'].toString()),
                            ),
                      icon: const MobileOutlineIcon(Icons.description_outlined, size: 18),
                      label: text('查看用法与文件'),
                    ),
                  ),
                ],
              ),
            ),
          ),
      ],
    );
  }
}
