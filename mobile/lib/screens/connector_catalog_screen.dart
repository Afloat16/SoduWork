import '../ui/mobile_outline_icon.dart';
import '../ui/mobile_display_preferences.dart';
import '../ui/mobile_catalog_toolbar.dart';
import '../ui/compact_filter_tabs.dart';
import '../ui/pinned_list_layout.dart';
import 'package:flutter/material.dart';
import '../core/soduwork_api.dart';
import '../ui/capability_widgets.dart';
import 'connector_editor_screen.dart';

class ConnectorCatalogScreen extends StatefulWidget {
  const ConnectorCatalogScreen({super.key});
  @override
  State<ConnectorCatalogScreen> createState() => _ConnectorCatalogScreenState();
}

class _ConnectorCatalogScreenState
    extends CapabilityState<ConnectorCatalogScreen> {
  Map<String, dynamic> _catalog = {};
  final _search = TextEditingController();
  String _scope = 'all';
  bool _loaded = false;
  Map<String, dynamic>? _probe;
  String _probeName = '';
  @override
  void initialize() {
    _load();
  }

  void _check(Map<String, dynamic> result) {
    if (result['ok'] == false) {
      throw ApiFailure(
        (result['error'] ?? result['reason'] ?? '操作未完成，请刷新后核对。').toString(),
      );
    }
    if (result['company'] is! List || result['personal'] is! List) {
      throw const ApiFailure('目录回执不完整，请刷新后核对。');
    }
  }

  Future<void> _load() => perform((api) async {
    final result = await api.connectorCatalog();
    _check(result);
    if (current) {
      setState(() {
        _catalog = result;
        _loaded = true;
        _probe = null;
      });
    }
  });
  Future<void> _toggle(Map<String, dynamic> row, bool company, bool enabled) =>
      perform((api) async {
        final result = await api.selectConnector(
          company ? 'company' : 'personal',
          (company ? row['name'] : row['id']).toString(),
          enabled,
        );
        _check(result);
        if (!current) return;
        setState(() {
          _catalog = result;
          receipt = result['warning']?.toString().isNotEmpty == true
              ? result['warning'].toString()
              : '选择已保存，下次任务按实际权限生效。';
        });
      });
  Future<void> _test(Map<String, dynamic> row, bool company) =>
      perform((api) async {
        setState(() {
          _probe = null;
          _probeName = row['name'].toString();
        });
        final result = await api.probeConnector(row, company: company);
        if (current) setState(() => _probe = result);
      });
  Future<void> _remove(Map<String, dynamic> row) async {
    if (!await confirm(
      '删除个人连接器？',
      '此操作只移除当前连接配置，不删除远端业务数据。',
      destructive: true,
    )) {
      return;
    }
    await perform((api) async {
      final result = await api.removeConnector(row['id'].toString());
      _check(result);
      if (current) setState(() => _catalog = result);
    });
  }

  Future<void> _edit([Map<String, dynamic>? row]) async {
    await Navigator.of(context).push(
      MaterialPageRoute(builder: (_) => ConnectorEditorScreen(original: row)),
    );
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
    final rows =
        [
              ...capabilityRows(_catalog['company']).map((row) => (row, true)),
              ...capabilityRows(
                _catalog['personal'],
              ).map((row) => (row, false)),
            ]
            .where(
              (entry) =>
                  (_scope == 'all' || (_scope == 'company') == entry.$2) &&
                  '${entry.$1['name']} ${entry.$1['description']}'
                      .toLowerCase()
                      .contains(_search.text.trim().toLowerCase()),
            )
            .toList();
    return PinnedListLayout(
      onRefresh: _load,
      gap: 8,
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
      header: [
        MobileCatalogToolbar(
          createLabel: '添加连接器',
          onCreate: busy ? null : () => _edit(),
          search: TextField(
            controller: _search,
            onChanged: (_) => setState(() {}),
            decoration: InputDecoration(
              isDense: true,
              contentPadding: const EdgeInsets.symmetric(vertical: 10),
              hintText: mobileText(context, '搜索连接器'),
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
              '刷新目录',
              Icons.refresh_rounded,
              busy ? null : _load,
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
        const SizedBox(height: 4),
        CompactFilterTabs<String>(
          options: [
            for (final entry in const [
              ('all', '全部'),
              ('company', '企业'),
              ('personal', '个人'),
            ])
              (entry.$1, mobileText(context, entry.$2)),
          ],
          selected: _scope,
          onSelected: (value) => setState(() => _scope = value),
        ),
      ],
      children: [
        ...feedback,
        if (error.isNotEmpty)
          TextButton(onPressed: busy ? null : _load, child: text('重新加载')),
        if (_probe != null)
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
              padding: const EdgeInsets.all(16),
              child: SelectionArea(
                child: DefaultTextStyle.merge(
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    fontSize: 13,
                    height: 1.5,
                    color: Theme.of(context).colorScheme.onSurfaceVariant,
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        _probeName,
                        style: Theme.of(context).textTheme.titleSmall?.copyWith(
                          fontSize: 15,
                          height: 1.35,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      const SizedBox(height: 6),
                      text(_probe!['ok'] == true ? '连接测试通过' : '连接尚未就绪'),
                      const SizedBox(height: 6),
                      Text(
                        (_probe!['message'] ??
                                _probe!['error'] ??
                                _probe!['connectionState'] ??
                                '')
                            .toString(),
                      ),
                      if (_probe!['verificationScope'] != null)
                        Text(_probe!['verificationScope'].toString()),
                      if (_probe!['runOn'] != null)
                        Text(
                          '${_probe!['runOn']} ${_probe!['runnerHost'] ?? ''}',
                        ),
                      if (_probe!['runner'] is Map)
                        Text(
                          (_probe!['runner'] as Map)['host']?.toString() ?? '',
                        ),
                      for (final tool
                          in _probe!['tools'] is List
                              ? _probe!['tools'] as List
                              : [])
                        Text(
                          tool is Map
                              ? tool['name']?.toString() ?? ''
                              : tool.toString(),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ),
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
                    Icons.cable_outlined,
                    size: 20,
                    color: Theme.of(context).colorScheme.onSurfaceVariant,
                  ),
                ),
                const SizedBox(height: 12),
                Text(
                  mobileText(context, '当前筛选下没有连接器'),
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
        for (final entry in rows) _card(entry.$1, entry.$2),
      ],
    );
  }

  Widget _card(Map<String, dynamic> row, bool company) => Card(
    margin: const EdgeInsets.only(bottom: 8),
    elevation: 0,
    color: Theme.of(context).colorScheme.surface,
    shape: RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(16),
      side: BorderSide(
        color: Theme.of(context).colorScheme.outline.withValues(alpha: .8),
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
                  Icons.cable_outlined,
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
                        style: Theme.of(context).textTheme.titleSmall?.copyWith(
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
                        color: Theme.of(context).colorScheme.onSurfaceVariant,
                      ),
                      child: Wrap(
                        spacing: 8,
                        runSpacing: 2,
                        children: [
                          text(company ? '企业' : '个人'),
                          if (row['builtIn'] == true) text('内置'),
                          Text(row['type']?.toString() ?? ''),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          if (row['description']?.toString().isNotEmpty == true)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Text(
                row['description'].toString(),
                style: TextStyle(
                  fontSize: 13,
                  height: 1.45,
                  color: Theme.of(context).colorScheme.onSurfaceVariant,
                ),
              ),
            ),
          SwitchListTile.adaptive(
            contentPadding: EdgeInsets.zero,
            dense: true,
            title: Text(
              mobileText(context, '下次任务启用'),
              style: const TextStyle(fontSize: 13, height: 1.4),
            ),
            value: company ? row['selected'] == true : row['enabled'] == true,
            onChanged: busy ? null : (value) => _toggle(row, company, value),
          ),
          Divider(
            height: 1,
            color: Theme.of(context).colorScheme.outline.withValues(alpha: .65),
          ),
          const SizedBox(height: 4),
          Align(
            alignment: Alignment.centerRight,
            child: Wrap(
              spacing: 4,
              runSpacing: 4,
              alignment: WrapAlignment.end,
              children: [
                TextButton.icon(
                  style: TextButton.styleFrom(
                    minimumSize: const Size(44, 44),
                    foregroundColor: Theme.of(context).colorScheme.onSurface,
                    padding: const EdgeInsets.symmetric(horizontal: 10),
                  ),
                  onPressed: busy ? null : () => _test(row, company),
                  icon: const MobileOutlineIcon(Icons.network_check, size: 18),
                  label: text('测试连接'),
                ),
                if (!company && row['canEdit'] == true)
                  TextButton(
                    style: TextButton.styleFrom(
                      foregroundColor: Theme.of(
                        context,
                      ).colorScheme.onSurfaceVariant,
                      minimumSize: const Size(44, 44),
                    ),
                    onPressed: busy ? null : () => _edit(row),
                    child: text('编辑配置'),
                  ),
                if (!company && row['canDelete'] == true)
                  TextButton(
                    style: TextButton.styleFrom(
                      foregroundColor: Theme.of(context).colorScheme.error,
                      minimumSize: const Size(44, 44),
                    ),
                    onPressed: busy ? null : () => _remove(row),
                    child: text('删除'),
                  ),
              ],
            ),
          ),
        ],
      ),
    ),
  );
}
