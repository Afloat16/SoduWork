import '../ui/mobile_outline_icon.dart';
import '../ui/mobile_catalog_toolbar.dart';
import '../ui/compact_filter_tabs.dart';
import '../ui/pinned_list_layout.dart';
import '../ui/mobile_input_border.dart';
import '../ui/mobile_display_preferences.dart';
import 'package:flutter/material.dart';
import '../core/soduwork_api.dart';
import '../core/plugin_presentation.dart';
import '../core/plugin_publication.dart';
import 'plugin_submission_screen.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import '../ui/mobile_theme.dart';
import 'plugin_builder_screen.dart';
import 'plugin_installation_screen.dart';
import 'plugin_package_screen.dart';

class PluginCatalogScreen extends StatefulWidget {
  final VoidCallback? onConversationCreate;
  final bool marketOnly;
  const PluginCatalogScreen({
    super.key,
    this.onConversationCreate,
    this.marketOnly = false,
  });
  @override
  State<PluginCatalogScreen> createState() => _PluginCatalogScreenState();
}

class _PluginCatalogScreenState extends State<PluginCatalogScreen> {
  MobileState? _state;
  int? _identity;
  int _generation = 0;
  bool _loading = true;
  bool _hasResult = false;
  String _error = '';
  String _query = '';
  final _search = TextEditingController();
  int _tab = 0;
  List<Map<String, dynamic>> _items = [];
  List<Map<String, dynamic>> _submissions = [];
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    if (!identical(state, _state)) {
      _state?.removeListener(_changed);
      _hasResult = false;
      _items = [];
      _submissions = [];
      _state = state;
      _identity = state.identityRevision;
      state.addListener(_changed);
      _load();
    }
  }

  @override
  void dispose() {
    _state?.removeListener(_changed);
    _search.dispose();
    super.dispose();
  }

  void _changed() {
    if (_identity == _state?.identityRevision || !mounted) return;
    _identity = _state!.identityRevision;
    _hasResult = false;
    _query = '';
    _search.clear();
    _items = [];
    _submissions = [];
    _load();
  }

  List<Map<String, dynamic>> _rows(dynamic value) => value is List
      ? value.whereType<Map>().map((v) => Map<String, dynamic>.from(v)).toList()
      : [];
  Future<void> _load() async {
    final state = _state!;
    final generation = ++_generation;
    final identity = state.identityRevision;
    setState(() {
      _loading = true;
      _error = '';
    });
    try {
      final result = await state.api.pluginCatalog();
      if (!mounted ||
          generation != _generation ||
          identity != state.identityRevision) {
        return;
      }
      setState(() {
        _items = _rows(result['items']);
        _submissions = _rows(result['submissions']);
        _hasResult = true;
      });
    } catch (error) {
      if (mounted &&
          generation == _generation &&
          identity == state.identityRevision) {
        setState(
          () => _error = error is ApiFailure ? error.message : '插件目录未能加载，请重试。',
        );
      }
    } finally {
      if (mounted && generation == _generation) {
        setState(() => _loading = false);
      }
    }
  }

  Future<void> _open(Widget page, {bool showSavedSubmission = false}) async {
    final owner = _state!;
    final identity = owner.identityRevision;
    final result = await Navigator.of(
      context,
    ).push<Object?>(MaterialPageRoute(builder: (_) => page));
    if (!mounted ||
        !identical(owner, _state) ||
        identity != owner.identityRevision) {
      return;
    }
    final saved =
        showSavedSubmission &&
        result is Map &&
        result['ok'] == true &&
        result['plugin'] is Map &&
        (result['plugin'] as Map)['id']?.toString().isNotEmpty == true;
    if (saved) {
      setState(() {
        _tab = 2;
        _query = '';
        _search.clear();
      });
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('插件已保存，可在“我的提交”查看审核状态。')));
    }
    await _load();
  }

  String _status(Map<String, dynamic> row) {
    if (_tab == 2) return PluginPublication(row).status;
    if (row['updateAvailable'] == true) return '有更新';
    if (row['installed'] == true) return '已安装';
    return '未安装';
  }

  Widget _card(Map<String, dynamic> row) {
    final policy = row['marketPolicy'] is Map
        ? row['marketPolicy'] as Map
        : const {};
    final permissions = row['permissions'] is Map
        ? row['permissions'] as Map
        : const {};
    final canManage =
        _tab != 2 &&
        (row['installed'] == true ||
            (permissions['canUse'] == true &&
                policy['installation'] != 'not_available'));
    final note = _tab == 2
        ? (row['reviewNote']?.toString().trim().isNotEmpty == true
              ? row['reviewNote'].toString()
              : PluginPublication(row).current.detail)
        : row['description']?.toString() ?? '';
    return Card(
      key: ValueKey((
        _state,
        _identity,
        _tab,
        row['pluginId'] ?? row['id'] ?? row['name'],
        row['versionId'] ?? row['version'],
      )),
      margin: const EdgeInsets.only(bottom: 8),
      color: context.soduWorkTheme.surface,
      elevation: 0,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(
          color: context.soduWorkTheme.line.withValues(alpha: .8),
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
                    color: context.soduWorkTheme.surfaceMuted,
                    borderRadius: BorderRadius.circular(9),
                  ),
                  child: MobileOutlineIcon(
                    Icons.extension_outlined,
                    size: 20,
                    color: context.soduWorkTheme.inkSecondary,
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Tooltip(
                        message: row['name']?.toString() ?? '未命名插件',
                        excludeFromSemantics: true,
                        child: Text(
                          row['name']?.toString() ?? '未命名插件',
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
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
                          color: context.soduWorkTheme.inkMuted,
                          fontSize: 12,
                          height: 1.4,
                        ),
                        child: Wrap(
                          spacing: 8,
                          runSpacing: 2,
                          children: [
                            Text(_status(row)),
                            if ((row['version'] ?? '').toString().isNotEmpty)
                              Text('v${row['version']}'),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
            if (note.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: _PluginDescription(message: note),
              ),
            if (_tab == 2 || canManage) ...[
              const SizedBox(height: 10),
              Divider(
                height: 1,
                color: context.soduWorkTheme.line.withValues(alpha: .65),
              ),
              const SizedBox(height: 4),
              Align(
                alignment: Alignment.centerRight,
                child: Wrap(
                  spacing: 8,
                  runSpacing: 4,
                  alignment: WrapAlignment.end,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    if (_tab == 2)
                      OutlinedButton.icon(
                        onPressed: _loading
                            ? null
                            : () => _open(PluginSubmissionScreen(item: row)),
                        icon: const MobileOutlineIcon(Icons.chevron_right, size: 18),
                        label: const Text('查看审核进度'),
                      ),
                    if (canManage)
                      OutlinedButton(
                        onPressed: _loading
                            ? null
                            : () => _open(PluginInstallationScreen(item: row)),
                        child: Text(
                          row['installed'] == true ? '管理与设置' : '查看并安装',
                        ),
                      ),
                  ],
                ),
              ),
            ],
            if (_tab != 2 &&
                row['installed'] == true &&
                (row['conversationEntrypoints'] is Map &&
                    (row['conversationEntrypoints'] as Map)['conversation'] ==
                        true))
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(
                  mobileText(context, '已安装到账号。在会话中点「插件」，可查看当前执行位置能使用的插件。'),
                  style: TextStyle(
                    color: context.soduWorkTheme.inkMuted,
                    fontSize: 12,
                  ),
                ),
              ),
            if (_tab != 2 && !canManage)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(
                  '此插件按企业配置用于需求或自动化。',
                  style: TextStyle(
                    color: context.soduWorkTheme.inkMuted,
                    fontSize: 12,
                    height: 1.45,
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final source = _tab == 2 ? _submissions : _items;
    final rows = source
        .where(
          (row) =>
              !isWorkspaceApplication(row) &&
              (!widget.marketOnly ||
                  (row['personal'] != true && row['listed'] != false)) &&
              (_tab != 1 || row['installed'] == true) &&
              '${row['name'] ?? ''} ${row['description'] ?? ''} ${row['version'] ?? ''}'
                  .toLowerCase()
                  .contains(_query.toLowerCase()),
        )
        .toList();
    return PinnedListLayout(
      onRefresh: _load,
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
      gap: 8,
      header: [
        MobileCatalogToolbar(
          createLabel: widget.marketOnly ? null : '对话制作',
          onCreate: widget.onConversationCreate,
          search: TextField(
            controller: _search,
            onChanged: (value) => setState(() => _query = value),
            decoration: InputDecoration(
              isDense: true,
              contentPadding: const EdgeInsets.symmetric(vertical: 10),
              prefixIcon: const Icon(Icons.search, size: 20),
              hintText: '搜索名称或用途',
              suffixIcon: _query.isEmpty
                  ? null
                  : IconButton(
                      tooltip: '清空搜索',
                      icon: const Icon(Icons.close_rounded),
                      onPressed: () => setState(() {
                        _query = '';
                        _search.clear();
                      }),
                    ),
              border: const MobileInputBorder(),
            ),
          ),
          actions: [
            if (!widget.marketOnly) ...[
              MobileMenuAction(
                '编辑草稿',
                Icons.edit_note,
                () => _open(
                  PluginBuilderScreen(
                    onConversationCreate: widget.onConversationCreate == null
                        ? null
                        : () {
                            Navigator.of(context).pop();
                            widget.onConversationCreate!();
                          },
                  ),
                  showSavedSubmission: true,
                ),
              ),
              MobileMenuAction(
                '导入插件',
                Icons.file_open_outlined,
                () => _open(
                  const PluginPackageScreen(),
                  showSavedSubmission: true,
                ),
              ),
            ],
            MobileMenuAction(
              '刷新目录',
              Icons.refresh_rounded,
              _loading ? null : _load,
            ),
            MobileMenuAction(
              '目录说明',
              Icons.info_outline_rounded,
              () => showMobilePageInfo(
                context,
                '目录说明',
                '这里显示企业授权的插件；电脑本机的内置和个人插件不在此列表。提交的草稿可在“我的提交”跟进审核。',
              ),
            ),
          ],
        ),
        const SizedBox(height: 4),
        CompactFilterTabs<int>(
          options: [(0, '全部'), (1, '已安装'), if (!widget.marketOnly) (2, '我的提交')],
          selected: _tab,
          onSelected: (value) => setState(() => _tab = value),
        ),
      ],
      children: [
        if (_loading && !_hasResult)
          const Padding(
            padding: EdgeInsets.all(24),
            child: Center(child: CircularProgressIndicator()),
          ),
        if (_error.isNotEmpty)
          Card(
            elevation: 0,
            margin: EdgeInsets.zero,
            color: context.soduWorkTheme.surface,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(16),
              side: BorderSide(color: context.soduWorkTheme.line),
            ),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(14, 14, 14, 6),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      MobileOutlineIcon(
                        Icons.error_outline_rounded,
                        size: 20,
                        color: Theme.of(context).colorScheme.error,
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: SelectableText(
                          _error,
                          style: TextStyle(
                            fontSize: 13,
                            height: 1.5,
                            color: context.soduWorkTheme.inkSecondary,
                          ),
                        ),
                      ),
                    ],
                  ),
                  TextButton(
                    style: TextButton.styleFrom(
                      minimumSize: const Size(0, 44),
                      foregroundColor: context.soduWorkTheme.ink,
                    ),
                    onPressed: _load,
                    child: const Text('重新加载'),
                  ),
                ],
              ),
            ),
          ),
        if (_hasResult && _error.isEmpty && rows.isEmpty)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 28),
            child: Column(
              children: [
                Container(
                  width: 40,
                  height: 40,
                  decoration: BoxDecoration(
                    color: context.soduWorkTheme.surfaceMuted,
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: MobileOutlineIcon(
                    _query.isNotEmpty
                        ? Icons.search_rounded
                        : Icons.extension_outlined,
                    size: 20,
                    color: context.soduWorkTheme.inkSecondary,
                  ),
                ),
                const SizedBox(height: 12),
                Text(
                  _query.isNotEmpty
                      ? '没有匹配的插件'
                      : _tab == 2
                      ? '还没有提交记录'
                      : _tab == 1
                      ? '还没有安装插件'
                      : '当前账号暂无已授权的插件',
                  textAlign: TextAlign.center,
                  style: TextStyle(
                    color: context.soduWorkTheme.ink,
                    fontSize: 15,
                    height: 1.4,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
            ),
          ),
        ...rows.map(_card),
      ],
    );
  }
}

class _PluginDescription extends StatefulWidget {
  final String message;
  const _PluginDescription({required this.message});

  @override
  State<_PluginDescription> createState() => _PluginDescriptionState();
}

class _PluginDescriptionState extends State<_PluginDescription>
    with AutomaticKeepAliveClientMixin<_PluginDescription> {
  bool _expanded = false;

  @override
  bool get wantKeepAlive => _expanded;

  @override
  void didUpdateWidget(covariant _PluginDescription oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.message != widget.message && _expanded) {
      _expanded = false;
      updateKeepAlive();
    }
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final defaults = DefaultTextStyle.of(context);
    final style = defaults.style.copyWith(
      color: context.soduWorkTheme.inkSecondary,
      fontSize: 13,
      height: 1.45,
      fontWeight: MediaQuery.boldTextOf(context)
          ? FontWeight.bold
          : FontWeight.normal,
    );
    final scaler = MediaQuery.textScalerOf(context);
    final direction = Directionality.of(context);
    final locale = Localizations.maybeLocaleOf(context);
    return LayoutBuilder(
      builder: (context, constraints) {
        final painter = TextPainter(
          text: TextSpan(text: widget.message, style: style),
          textDirection: direction,
          textScaler: scaler,
          locale: locale,
          maxLines: 2,
          ellipsis: '\u2026',
          textHeightBehavior: defaults.textHeightBehavior,
        )..layout(maxWidth: constraints.maxWidth);
        final overflows = painter.didExceedMaxLines;
        painter.dispose();
        final body = Text(
          widget.message,
          maxLines: _expanded ? null : 2,
          overflow: _expanded ? TextOverflow.visible : TextOverflow.ellipsis,
          style: style,
          textDirection: direction,
          textScaler: scaler,
          locale: locale,
          textHeightBehavior: defaults.textHeightBehavior,
        );
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (_expanded) SelectionArea(child: body) else body,
            if (overflows)
              Semantics(
                expanded: _expanded,
                child: TextButton(
                  style: TextButton.styleFrom(
                    minimumSize: const Size(0, 44),
                    foregroundColor: context.soduWorkTheme.inkSecondary,
                    padding: const EdgeInsets.symmetric(
                      horizontal: 4,
                      vertical: 8,
                    ),
                    textStyle: Theme.of(context).textTheme.labelLarge?.copyWith(
                      fontSize: 13,
                      height: 1.4,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  onPressed: () {
                    setState(() => _expanded = !_expanded);
                    updateKeepAlive();
                  },
                  child: Text(mobileText(context, _expanded ? '收起详情' : '展开详情')),
                ),
              ),
          ],
        );
      },
    );
  }
}
