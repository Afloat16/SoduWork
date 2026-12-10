import '../ui/mobile_outline_icon.dart';
import '../ui/mobile_catalog_toolbar.dart';
import '../ui/compact_filter_tabs.dart';
import '../ui/pinned_list_layout.dart';
import '../ui/capability_editor_surface.dart';
import '../ui/mobile_display_preferences.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import '../ui/mobile_confirmation.dart';
import '../core/soduwork_api.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import '../ui/mobile_sheet.dart';
import '../ui/mobile_theme.dart';

class MemoriesScreen extends StatefulWidget {
  const MemoriesScreen({super.key});
  @override
  State<MemoriesScreen> createState() => _MemoriesScreenState();
}

class _MemoriesScreenState extends State<MemoriesScreen> {
  MobileState? _state;
  int _identity = -1, _request = 0;
  final _search = TextEditingController();
  String _scope = '', _error = '';
  bool _archived = false, _loading = true, _hasMore = false;
  List<Map<String, dynamic>> _items = [];
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    if (_state != state || _identity != state.identityRevision) {
      _state = state;
      _identity = state.identityRevision;
      _items = [];
      _search.clear();
      _scope = '';
      _archived = false;
      _load();
    }
  }

  bool _current(int identity, int request) =>
      mounted &&
      _identity == identity &&
      _state?.identityRevision == identity &&
      _request == request;
  Future<void> _load({bool more = false}) async {
    final state = _state!, identity = _identity, request = ++_request;
    final offset = more ? _items.length : 0;
    setState(() {
      _loading = true;
      _error = '';
      if (!more) _items = [];
    });
    try {
      final data = await state.api.memoryRecords(
        scope: _scope,
        search: _search.text.trim(),
        archived: _archived,
        offset: offset,
      );
      if (!_current(identity, request)) return;
      if (data['items'] is! List) {
        throw const FormatException('invalid memory list');
      }
      final items = (data['items'] as List)
          .map((r) => Map<String, dynamic>.from(r as Map))
          .toList();
      setState(() {
        _items = [...(more ? _items : <Map<String, dynamic>>[]), ...items];
        _hasMore = data['hasMore'] == true;
      });
    } catch (e) {
      if (_current(identity, request)) setState(() => _error = _memoryError(e));
    } finally {
      if (_current(identity, request)) setState(() => _loading = false);
    }
  }

  Future<void> _open([Map<String, dynamic>? row]) async {
    final identity = _identity;
    final changed = await showMobileSheet<bool>(
      context,
      title: row == null ? '添加记忆' : '记忆详情',
      builder: (_, scroll) => _MemoryEditor(
        scroll: scroll,
        id: row?['id']?.toString(),
        identity: identity,
      ),
    );
    if (mounted && _state?.identityRevision == identity && changed == true) {
      await _load();
    }
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    return PinnedListLayout(
      controller: MobileSheetScope.maybeOf(context)?.scrollController,
      onRefresh: () => _load(),
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
      gap: 8,
      header: [
        MobileCatalogToolbar(
          createLabel: '添加记忆',
          onCreate: _loading ? null : _open,
          search: TextField(
            controller: _search,
            maxLength: 120,
            textInputAction: TextInputAction.search,
            onSubmitted: (_) => _load(),
            decoration: InputDecoration(
              isDense: true,
              contentPadding: const EdgeInsets.symmetric(vertical: 10),
              hintText: mobileText(context, '搜索记忆标题'),
              counterText: '',
              prefixIcon: const Icon(CupertinoIcons.search, size: 20),
              suffixIcon: IconButton(
                tooltip: mobileText(context, '搜索记忆'),
                onPressed: _loading ? null : () => _load(),
                icon: const Icon(CupertinoIcons.arrow_right),
              ),
            ),
          ),
          actions: [
            MobileMenuAction(
              '刷新',
              Icons.refresh_rounded,
              _loading ? null : () => _load(),
            ),
            MobileMenuAction(
              '记忆说明',
              Icons.info_outline_rounded,
              () => showMobilePageInfo(context, '记忆说明', '管理账号已保存的摘要记忆'),
            ),
          ],
        ),
        const SizedBox(height: 4),
        Row(
          children: [
            Expanded(
              child: CompactFilterTabs<String>(
                options: [
                  for (final item in const [
                    ('', '全部'),
                    ('session', '会话'),
                    ('workspace', '工作区'),
                    ('project', '项目'),
                  ])
                    (item.$1, mobileText(context, item.$2)),
                ],
                selected: _scope,
                onSelected: (value) {
                  setState(() => _scope = value);
                  _load();
                },
              ),
            ),
            IconButton(
              tooltip: mobileText(context, '包含已归档记忆'),
              isSelected: _archived,
              selectedIcon: Icon(Icons.inventory_2, color: theme.primary),
              icon: const MobileOutlineIcon(Icons.inventory_2_outlined),
              onPressed: () {
                setState(() => _archived = !_archived);
                _load();
              },
            ),
          ],
        ),
        if (_loading) const LinearProgressIndicator(minHeight: 2),
      ],
      children: [
        if (_error.isNotEmpty) ...[
          Text(mobileText(context, _error)),
          TextButton(
            onPressed: () => _load(),
            child: Text(mobileText(context, '重试')),
          ),
        ],
        if (!_loading && _error.isEmpty && _items.isEmpty) ...[
          const SizedBox(height: 54),
          MobileOutlineIcon(
            CupertinoIcons.book,
            size: 34,
            color: theme.inkMuted,
          ),
          const SizedBox(height: 18),
          Center(child: Text(mobileText(context, '还没有匹配的记忆'))),
        ],
        for (final row in _items)
          Card(
            margin: const EdgeInsets.only(bottom: 8),
            elevation: 0,
            color: theme.surface,
            clipBehavior: Clip.antiAlias,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(16),
              side: BorderSide(color: theme.line.withValues(alpha: .8)),
            ),
            child: ListTile(
              contentPadding: const EdgeInsets.symmetric(horizontal: 12),
              minTileHeight: 72,
              minVerticalPadding: 12,
              horizontalTitleGap: 12,
              minLeadingWidth: 40,
              leading: Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: theme.surfaceMuted,
                  borderRadius: BorderRadius.circular(11),
                ),
                child: MobileOutlineIcon(
                  CupertinoIcons.book,
                  size: 21,
                  color: theme.inkSecondary,
                ),
              ),
              title: Text(
                '${row['title'] ?? '未命名记忆'}',
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: Theme.of(context).textTheme.titleSmall?.copyWith(
                  fontSize: 15,
                  height: 1.35,
                  fontWeight: FontWeight.w600,
                  color: theme.ink,
                ),
              ),
              subtitle: Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Wrap(
                      spacing: 8,
                      runSpacing: 2,
                      children: [
                        Text(
                          _scopeLabel(row['scope']),
                          style: TextStyle(
                            fontSize: 12,
                            height: 1.4,
                            color: theme.inkMuted,
                          ),
                        ),
                        if (row['archived'] == true)
                          Text(
                            mobileText(context, '已归档'),
                            style: TextStyle(
                              fontSize: 12,
                              height: 1.4,
                              color: theme.inkMuted,
                            ),
                          ),
                      ],
                    ),
                    if ('${row['summary'] ?? ''}'.trim().isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(top: 4),
                        child: Text(
                          '${row['summary'] ?? ''}',
                          maxLines: 3,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12,
                            height: 1.5,
                            color: theme.inkSecondary,
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              trailing: MobileOutlineIcon(
                CupertinoIcons.chevron_right,
                size: 15,
                color: theme.inkMuted,
              ),
              onTap: () => _open(row),
            ),
          ),
        if (_hasMore && _error.isEmpty)
          TextButton(
            onPressed: _loading ? null : () => _load(more: true),
            child: Text(mobileText(context, '加载更多记忆')),
          ),
      ],
    );
  }
}

class _MemoryEditor extends StatefulWidget {
  final ScrollController scroll;
  final String? id;
  final int identity;
  const _MemoryEditor({required this.scroll, required this.identity, this.id});
  @override
  State<_MemoryEditor> createState() => _MemoryEditorState();
}

class _MemoryEditorState extends State<_MemoryEditor> {
  final _title = TextEditingController();
  final _fields = <String, TextEditingController>{};
  final _dimensionKey = TextEditingController();
  final _titleFocus = FocusNode(),
      _dimensionFocus = FocusNode(),
      _contentFocus = FocusNode();
  late final _sessionKey =
      'mobile-memory-${DateTime.now().microsecondsSinceEpoch}';
  Map<String, dynamic> _row = {};
  String _scope = 'session', _error = '';
  MobileState? _state;
  bool _loading = true, _saving = false, _started = false, _revoked = false;
  bool get _current =>
      mounted && !_revoked && _state?.identityRevision == widget.identity;
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _state = MobileScope.of(context);
    if (_state!.identityRevision != widget.identity) {
      _revoked = true;
      _title.clear();
      _dimensionKey.clear();
      for (final c in _fields.values) {
        c.clear();
      }
      _row = {};
      return;
    }
    if (!_started) {
      _started = true;
      _load();
    }
  }

  Future<void> _load() async {
    if (widget.id == null) {
      _fields['summary'] = TextEditingController();
      _loading = false;
      return;
    }
    try {
      final data = await _state!.api.memoryRecord(widget.id!);
      if (!_current) return;
      final row = Map<String, dynamic>.from(data['item'] as Map);
      final fields = Map<String, dynamic>.from(row['fields'] as Map);
      if (fields.isEmpty ||
          fields.length > 16 ||
          fields.values.any((v) => v is! String)) {
        throw const FormatException('invalid fields');
      }
      setState(() {
        _row = row;
        _title.text = '${row['title'] ?? ''}';
        _scope = '${row['scope'] ?? 'session'}';
        for (final entry in fields.entries) {
          _fields[entry.key] = TextEditingController(text: entry.value);
        }
      });
    } catch (e) {
      if (_current) setState(() => _error = _memoryError(e));
    } finally {
      if (_current) setState(() => _loading = false);
    }
  }

  Future<void> _action(String action) async {
    if (!_current || _saving) return;
    final state = _state!;
    if (action == 'delete') {
      final yes = await showMobileConfirmation(
        context: context,
        title: mobileText(context, '删除这条记忆？'),
        message: mobileText(context, '将从账号中永久删除这份摘要，无法恢复。原会话记录会保留。'),
        confirmLabel: mobileText(context, '删除记忆'),
        destructive: true,
        filledConfirm: false,
      );
      if (yes != true || !_current) return;
    }
    if (action == 'save' &&
        (_title.text.trim().isEmpty ||
            _fields.values.every((c) => c.text.trim().isEmpty))) {
      setState(() => _error = '请填写标题和记忆内容');
      (_title.text.trim().isEmpty ? _titleFocus : _contentFocus).requestFocus();
      return;
    }
    if (widget.id == null &&
        _scope != 'session' &&
        _dimensionKey.text.trim().isEmpty) {
      setState(() => _error = '请填写该工作区或项目在PC端的记忆标识');
      _dimensionFocus.requestFocus();
      return;
    }
    setState(() {
      _saving = true;
      _error = '';
    });
    try {
      if (action == 'save') {
        final key = widget.id == null
            ? (_scope == 'session' ? _sessionKey : _dimensionKey.text.trim())
            : _row['key'];
        final result = await state.api.saveMemoryRecord(widget.id, {
          'title': _title.text.trim(),
          'fields': {
            for (final e in _fields.entries) e.key: e.value.text.trim(),
          },
          'scope': _scope,
          'key': key,
          'confirmed': true,
          'revision': _row['revision'] ?? 1,
          if (widget.id == null && _scope == 'workspace') 'workspaceKey': key,
          if (widget.id == null && _scope == 'project') 'projectKey': key,
        });
        if (result['ok'] != true) throw const ApiFailure('未收到保存回执，请刷新核对。');
      } else {
        await state.api.memoryRecordAction(widget.id!, action);
      }
      if (mounted && _current) popMobileSheet(context, true);
    } catch (e) {
      if (_current) setState(() => _error = _memoryError(e));
    } finally {
      if (_current) setState(() => _saving = false);
    }
  }

  @override
  void dispose() {
    _title.dispose();
    _dimensionKey.dispose();
    _titleFocus.dispose();
    _contentFocus.dispose();
    _dimensionFocus.dispose();
    for (final c in _fields.values) {
      c.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    if (!_current) {
      return Center(child: Text(mobileText(context, '账号已切换，请关闭后重新打开记忆。')));
    }
    if (_loading || _fields.isEmpty) {
      return ListView(
        controller: widget.scroll,
        padding: const EdgeInsets.all(22),
        children: [
          if (_loading)
            const LinearProgressIndicator()
          else ...[
            Semantics(
              liveRegion: true,
              child: Text(mobileText(context, _error)),
            ),
            TextButton(
              onPressed: () {
                setState(() {
                  _loading = true;
                  _error = '';
                });
                _load();
              },
              child: Text(mobileText(context, '重新读取')),
            ),
          ],
        ],
      );
    }
    final colors = Theme.of(context).colorScheme;
    InputDecoration paper(String label) => InputDecoration(
      labelText: mobileText(context, label),
      alignLabelWithHint: true,
      filled: false,
      counterText: '',
      contentPadding: const EdgeInsets.symmetric(vertical: 7),
      border: InputBorder.none,
      enabledBorder: InputBorder.none,
      focusedBorder: InputBorder.none,
      disabledBorder: InputBorder.none,
    );
    return ColoredBox(
      color: colors.surface,
      child: CapabilityEditorBody(
        body: SingleChildScrollView(
          controller: widget.scroll,
          padding: const EdgeInsets.fromLTRB(22, 8, 22, 20),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (widget.id == null) ...[
                Semantics(
                  label: mobileText(context, '记忆范围'),
                  child: Wrap(
                    crossAxisAlignment: WrapCrossAlignment.center,
                    spacing: 12,
                    runSpacing: 0,
                    children: [
                      Text(
                        mobileText(context, '记忆范围'),
                        style: TextStyle(color: theme.inkMuted, fontSize: 13),
                      ),
                      SegmentedButton<String>(
                        segments: [
                          for (final option in const [
                            ('session', '会话'),
                            ('workspace', '工作区'),
                            ('project', '项目'),
                          ])
                            ButtonSegment(
                              value: option.$1,
                              label: Text(mobileText(context, option.$2)),
                            ),
                        ],
                        selected: {_scope},
                        showSelectedIcon: false,
                        style: SegmentedButton.styleFrom(
                          visualDensity: VisualDensity.compact,
                          padding: const EdgeInsets.symmetric(horizontal: 6),
                          side: BorderSide.none,
                          backgroundColor: colors.surfaceContainerLow,
                          selectedBackgroundColor:
                              colors.surfaceContainerHighest,
                          selectedForegroundColor: colors.onSurface,
                        ),
                        onSelectionChanged: _saving
                            ? null
                            : (values) => setState(() {
                                _scope = values.single;
                                _error = '';
                              }),
                      ),
                    ],
                  ),
                ),
                if (_scope != 'session') ...[
                  const SizedBox(height: 6),
                  TextField(
                    controller: _dimensionKey,
                    focusNode: _dimensionFocus,
                    enabled: !_saving,
                    maxLength: 240,
                    decoration: paper('PC端记忆标识').copyWith(
                      helperText: mobileText(context, '精确标识用于关联，项目名称不能替代标识'),
                      helperMaxLines: 3,
                    ),
                  ),
                ],
              ] else
                Text(
                  '${mobileText(context, _scopeLabel(_scope))} · ${mobileText(context, _row['archived'] == true ? '已归档' : '当前记忆')}',
                  style: TextStyle(color: theme.inkMuted, fontSize: 13),
                ),
              const SizedBox(height: 10),
              TextField(
                controller: _title,
                focusNode: _titleFocus,
                enabled: !_saving,
                maxLength: 240,
                textInputAction: TextInputAction.next,
                style: Theme.of(
                  context,
                ).textTheme.titleLarge?.copyWith(fontWeight: FontWeight.w600),
                decoration: paper('标题'),
              ),
              Divider(height: 18, color: colors.outlineVariant),
              for (final entry in _fields.entries)
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: TextField(
                    controller: entry.value,
                    focusNode: entry.key == _fields.keys.first
                        ? _contentFocus
                        : null,
                    enabled: !_saving,
                    minLines: _fields.length == 1 ? 8 : 4,
                    maxLines: 12,
                    maxLength: 6000,
                    style: Theme.of(
                      context,
                    ).textTheme.bodyLarge?.copyWith(height: 1.6),
                    decoration: paper(_fieldLabel(entry.key)),
                  ),
                ),
              if (widget.id != null)
                Wrap(
                  spacing: 8,
                  runSpacing: 4,
                  children: [
                    OutlinedButton(
                      onPressed: _saving
                          ? null
                          : () => _action(
                              _row['archived'] == true ? 'restore' : 'archive',
                            ),
                      child: Text(
                        mobileText(
                          context,
                          _row['archived'] == true ? '恢复记忆' : '归档记忆',
                        ),
                      ),
                    ),
                    TextButton(
                      onPressed: _saving ? null : () => _action('delete'),
                      style: TextButton.styleFrom(
                        foregroundColor: colors.error,
                      ),
                      child: Text(mobileText(context, '删除记忆')),
                    ),
                  ],
                ),
            ],
          ),
        ),
        footer: DecoratedBox(
          decoration: BoxDecoration(
            color: colors.surface,
            border: Border(top: BorderSide(color: colors.outlineVariant)),
          ),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(22, 9, 22, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (_error.isNotEmpty)
                  Semantics(
                    liveRegion: true,
                    child: Padding(
                      padding: const EdgeInsets.only(bottom: 6),
                      child: Text(
                        mobileText(context, _error),
                        style: TextStyle(color: colors.error, fontSize: 13),
                      ),
                    ),
                  ),
                Text(
                  mobileText(context, '保存前请核对内容。只保存你确认的摘要，不会修改原会话。'),
                  style: TextStyle(
                    fontSize: 12,
                    height: 1.45,
                    color: theme.inkMuted,
                  ),
                ),
                const SizedBox(height: 6),
                FilledButton(
                  onPressed: _saving ? null : () => _action('save'),
                  child: Text(mobileText(context, _saving ? '正在保存…' : '确认并保存')),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

String _scopeLabel(dynamic value) => switch (value) {
  'workspace' => '工作区记忆',
  'project' => '项目记忆',
  _ => '会话记忆',
};
String _memoryError(Object e) => e is ApiFailure
    ? switch (e.status) {
        404 => '当前服务尚未提供这项记忆，或记录已移除，请确认后台版本后重试。',
        409 => '记忆已在其他设备更新，请关闭详情并重新读取后编辑。',
        401 || 403 => '登录或权限已失效，请重新登录后打开记忆。',
        _ => e.message,
      }
    : '记忆暂时无法读取或保存，请重试。';

String _fieldLabel(String key) => switch (key) {
  'summary' => '记忆内容',
  'decisions' => '已确认的决定',
  'facts' => '已知事实',
  'constraints' => '约束与偏好',
  'nextSteps' => '下一步',
  'context' => '背景',
  'preferences' => '偏好',
  _ => key,
};
