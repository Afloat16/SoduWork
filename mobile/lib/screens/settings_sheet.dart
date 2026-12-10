import '../ui/mobile_outline_icon.dart';
import '../sdk/soduwork_sdk_config.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import '../ui/mobile_confirmation.dart';
import '../ui/mobile_select_field.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import '../ui/mobile_display_preferences.dart';
import '../ui/mobile_theme.dart';
import 'account_privacy_screen.dart';
import 'connect_screen.dart';
import 'signed_in_devices_screen.dart';
import 'account_profile_editor.dart';
import '../ui/mobile_sheet.dart';
import '../ui/mobile_haptics.dart';

class SettingsSheet extends StatefulWidget {
  final ScrollController scrollController;
  final MobileDisplayPreferences preferences;
  final bool preview, accountDetails;
  final ValueChanged<String> onResource;
  const SettingsSheet({
    super.key,
    required this.scrollController,
    required this.preferences,
    this.preview = false,
    this.accountDetails = false,
    required this.onResource,
  });
  @override
  State<SettingsSheet> createState() => _SettingsSheetState();
}

class _SettingsSheetState extends State<SettingsSheet> {
  Map<String, dynamic>? _profile;
  String _error = '';
  bool _loading = false;
  int? _identity;
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    if (_identity == null) {
      _identity = state.identityRevision;
      if (!widget.preview) _load();
    } else if (_identity != state.identityRevision) {
      _profile = null;
      _error = '账号已变化，请关闭后重新打开。';
      _loading = false;
    }
  }

  Future<void> _load() async {
    final state = MobileScope.read(context);
    if (_identity != state.identityRevision) return;
    setState(() {
      _loading = true;
      _error = '';
    });
    try {
      final data = await state.api.currentAccount();
      if (!mounted || _identity != state.identityRevision) return;
      final user = data['user'];
      if (user is! Map ||
          user['id']?.toString() != state.enrollment?.ownerUserId) {
        throw StateError('account mismatch');
      }
      setState(() => _profile = data);
    } catch (_) {
      if (mounted && _identity == state.identityRevision) {
        setState(() => _error = '账号资料暂时无法读取');
      }
    } finally {
      if (mounted && _identity == state.identityRevision) {
        setState(() => _loading = false);
      }
    }
  }

  Widget _preferenceRow<T extends Object>(
    IconData icon,
    String label,
    List<(T, String)> choices,
    T value,
    ValueChanged<T> selected,
  ) {
    final current = choices.firstWhere((item) => item.$1 == value);
    Widget row(VoidCallback? onTap) => _row(
      icon,
      label,
      preference: true,
      value: mobileText(context, current.$2),
      onTap: onTap,
    );
    final platform = Theme.of(context).platform;
    if (platform == TargetPlatform.iOS || platform == TargetPlatform.android) {
      return MobileSelectField<T>(
        initialValue: value,
        platformChoices: true,
        decoration: InputDecoration(labelText: mobileText(context, label)),
        items: [
          for (final item in choices)
            DropdownMenuItem(
              value: item.$1,
              child: Text(mobileText(context, item.$2)),
            ),
        ],
        rowBuilder: (_, _, onTap) => row(onTap),
        onChanged: (choice) {
          if (choice != null) selected(choice);
        },
      );
    }
    return Builder(
      builder: (ctx) => row(() => _choice(ctx, choices, value, selected)),
    );
  }

  Future<void> _choice<T>(
    BuildContext rowContext,
    List<(T, String)> choices,
    T value,
    ValueChanged<T> selected,
  ) async {
    final box = rowContext.findRenderObject() as RenderBox;
    final overlay =
        Overlay.of(rowContext).context.findRenderObject() as RenderBox;
    final point = box.localToGlobal(Offset.zero, ancestor: overlay);
    final picked = await showMenu<T>(
      context: rowContext,
      position: RelativeRect.fromRect(
        Rect.fromLTWH(
          point.dx + box.size.width - 44,
          point.dy,
          44,
          box.size.height,
        ),
        Offset.zero & overlay.size,
      ),
      constraints: const BoxConstraints(minWidth: 200, maxWidth: 240),
      color: context.soduWorkTheme.surfaceRaised,
      surfaceTintColor: Colors.transparent,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
      items: [
        for (final item in choices)
          PopupMenuItem<T>(
            value: item.$1,
            child: Row(
              children: [
                SizedBox(
                  width: 24,
                  child: item.$1 == value
                      ? Icon(
                          CupertinoIcons.check_mark,
                          size: 17,
                          color: Theme.of(rowContext).colorScheme.primary,
                        )
                      : null,
                ),
                Expanded(
                  child: Text(
                    mobileText(context, item.$2),
                    style: const TextStyle(fontSize: 15),
                  ),
                ),
              ],
            ),
          ),
      ],
    );
    if (mounted && picked != null) selected(picked);
  }

  Future<void> _signOut() async {
    final state = MobileScope.read(context);
    if (_identity != state.identityRevision) return;
    final identity = state.identityRevision;
    final confirmed = await showSignOutConfirmation(context);
    if (!mounted || confirmed != true || identity != state.identityRevision) {
      return;
    }
    await state.signOut();
    if (mounted && state.phase != MobilePhase.ready) Navigator.pop(context);
  }

  @override
  Widget build(BuildContext context) {
    final state = MobileScope.of(context);
    if (_identity != state.identityRevision ||
        (!widget.preview && state.phase != MobilePhase.ready)) {
      return Center(child: Text(mobileText(context, '账号已变化，请关闭后重新打开。')));
    }
    final prefs = widget.preferences;
    final theme = context.soduWorkTheme;
    final user = _profile?['user'] is Map ? _profile!['user'] as Map : const {};
    final quota = _profile?['quota'] is Map
        ? _profile!['quota'] as Map
        : const {};
    final display = user['displayName']?.toString().trim() ?? '';
    final account = user['username']?.toString() ?? '';
    final title = widget.preview
        ? mobileText(context, '界面预览')
        : display.isNotEmpty
        ? display
        : account.isNotEmpty
        ? account
        : mobileText(context, '账号');
    String value(Object? raw) => raw == null || raw.toString().isEmpty
        ? mobileText(context, '未提供')
        : raw.toString();
    return ListenableBuilder(
      listenable: prefs,
      builder: (context, _) => ListView(
        controller: widget.scrollController,
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
        children: [
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: theme.surface,
              borderRadius: BorderRadius.circular(16),
            ),
            child: Row(
              children: [
                Container(
                  width: 48,
                  height: 48,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: theme.surfaceMuted,
                    borderRadius: BorderRadius.circular(14),
                  ),
                  child: _loading
                      ? SizedBox(
                          width: 20,
                          height: 20,
                          child: CircularProgressIndicator(
                            strokeWidth: 1.5,
                            color: theme.inkSecondary,
                          ),
                        )
                      : Padding(
                          padding: const EdgeInsets.all(6),
                          child: FittedBox(
                            fit: BoxFit.scaleDown,
                            child: Text(
                              title.characters.take(2).toString(),
                              maxLines: 1,
                              style: TextStyle(
                                color: theme.ink,
                                fontSize: 18,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ),
                        ),
                ),
                const SizedBox(width: 14),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        title,
                        style: TextStyle(
                          color: theme.ink,
                          fontSize: 17,
                          fontWeight: FontWeight.w600,
                          height: 1.35,
                        ),
                      ),
                      if (display.isNotEmpty && account.isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.only(top: 4),
                          child: Text(
                            account,
                            style: TextStyle(
                              color: theme.inkMuted,
                              fontSize: 13,
                              height: 1.4,
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ],
            ),
          ),
          if (_error.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 14),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      mobileText(context, _error),
                      style: TextStyle(color: theme.inkMuted, fontSize: 12),
                    ),
                  ),
                  if (_identity == state.identityRevision)
                    TextButton(
                      onPressed: _loading ? null : _load,
                      child: Text(mobileText(context, '重试')),
                    ),
                ],
              ),
            ),
          _label('账户信息'),
          _group([
            _row(
              CupertinoIcons.person,
              '账号',
              value: widget.preview
                  ? mobileText(context, '界面预览')
                  : account.isNotEmpty
                  ? account
                  : '—',
              selectableValue: true,
            ),
            if (!widget.preview && user['id'] != null)
              _row(CupertinoIcons.person_crop_circle, '编辑个人资料', onTap: () async {
                final saved = await showMobileSheet<bool>(context, title: '编辑个人资料',
                  builder: (_, scroll) => AccountProfileEditor(user: Map<String, dynamic>.from(user), scroll: scroll));
                if (saved == true && mounted) await _load();
              }),
            if (!widget.preview)
              _row(
                CupertinoIcons.device_laptop,
                '登录设备',
                onTap: () => showMobileSheet(context, title: '登录设备',
                  builder: (_, scroll) => SignedInDevicesScreen(scrollController: scroll)),
              ),
            if (!widget.preview)
              _row(
                CupertinoIcons.lock_shield,
                '账号与隐私',
                onTap: () => showMobileSheet(
                  context,
                  title: '账号与隐私',
                  builder: (_, scroll) => AccountPrivacyScreen(
                    embedded: true,
                    scrollController: scroll,
                  ),
                ),
              ),
            if (!widget.preview)
              _row(
                CupertinoIcons.arrow_2_circlepath,
                '切换账号',
                onTap: state.signingOut ? null : _signOut,
              ),
            _row(
              CupertinoIcons.building_2_fill,
              !widget.preview && !state.endpointLocked ? '服务地址' : '企业服务',
              value: widget.preview
                  ? 'SoduWork'
                  : (SoduWorkSdkScope.maybeOf(
                          context,
                        )?.serviceDisplayName.isNotEmpty ??
                        false)
                  ? SoduWorkSdkScope.of(context).serviceDisplayName
                  : Uri.tryParse(state.endpoint.baseUrl)?.host ?? '—',
              selectableValue: true,
              onTap: widget.preview || state.endpointLocked || state.signingOut
                  ? null
                  : () => Navigator.of(context).push(MaterialPageRoute<void>(
                      builder: (_) => MobileScope(
                        state: state,
                        child: const ConnectScreen(editConnection: true),
                      ),
                    )),
            ),
            if (!widget.preview)
              _row(
                CupertinoIcons.device_phone_portrait,
                '当前设备',
                value: value(state.enrollment?.deviceName),
                stackedValue: true,
                selectableValue: true,
              ),
            if (!widget.preview)
              ExpansionTile(
                initiallyExpanded: widget.accountDetails,
                tilePadding: const EdgeInsets.symmetric(horizontal: 14),
                minTileHeight: 56,
                leading: _icon(CupertinoIcons.person_crop_circle),
                iconColor: theme.inkMuted,
                collapsedIconColor: theme.inkMuted,
                title: Text(
                  mobileText(context, '账号详情'),
                  style: TextStyle(
                    color: theme.ink,
                    fontSize: 15,
                    fontWeight: FontWeight.w500,
                  ),
                ),
                shape: const Border(),
                collapsedShape: const Border(),
                childrenPadding: const EdgeInsets.fromLTRB(56, 0, 14, 14),
                children: [
                  for (final detail in [
                    ('用户标识', state.enrollment?.ownerUserId),
                    ('设备标识', state.enrollment?.deviceId),
                    ('团队标识', user['orgId']),
                    ('角色标识', user['roleId']),
                  ])
                    if (detail.$2 != null && detail.$2.toString().isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(top: 8),
                        child: Align(
                          alignment: Alignment.centerLeft,
                          child: SelectableText(
                            '${mobileText(context, detail.$1)}: ${detail.$2}',
                            style: TextStyle(
                              color: theme.inkMuted,
                              fontSize: 12,
                              height: 1.5,
                            ),
                          ),
                        ),
                      ),
                ],
              ),
          ]),
          _label('偏好设置'),
          _group([
            if (MobileHaptics.supported)
              SwitchListTile.adaptive(
                contentPadding: const EdgeInsets.symmetric(horizontal: 14),
                secondary: _icon(CupertinoIcons.device_phone_portrait),
                title: Text(
                  mobileText(context, '触感反馈'),
                  style: TextStyle(
                    color: theme.ink,
                    fontSize: 15,
                    fontWeight: FontWeight.w500,
                  ),
                ),
                value: prefs.haptics,
                onChanged: (value) {
                  prefs.update(haptics: value);
                  if (value) MobileHaptics.selection(context);
                },
              ),
            _preferenceRow(
              CupertinoIcons.sun_max,
              '外观',
              const [
                (MobileAppearanceMode.system, '跟随系统'),
                (MobileAppearanceMode.light, '浅色'),
                (MobileAppearanceMode.dark, '深色'),
              ],
              prefs.appearance,
              (value) => prefs.update(appearance: value),
            ),
            _preferenceRow(
              CupertinoIcons.globe,
              '语言',
              const [
                (MobileLanguage.chinese, '简体中文'),
                (MobileLanguage.english, 'English'),
              ],
              prefs.language,
              (value) => prefs.update(language: value),
            ),
            _preferenceRow(
              CupertinoIcons.paintbrush,
              '强调色',
              const [
                ('brand', '品牌紫'),
                ('neutral', '黑白'),
                ('blue', '蓝色'),
                ('green', '绿色'),
              ],
              prefs.accent,
              (value) => prefs.update(accent: value),
            ),
          ]),
          if (prefs.language == MobileLanguage.english)
            Padding(
              padding: const EdgeInsets.only(top: 10),
              child: Text(
                mobileText(context, '界面语言用于导航、设置与工作操作。你的内容、插件说明及服务端返回的信息保留原文。'),
                style: TextStyle(
                  color: theme.inkMuted,
                  fontSize: 12,
                  height: 1.5,
                ),
              ),
            ),
          if (prefs.saveError.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 8),
              child: Text(
                mobileText(context, prefs.saveError),
                style: TextStyle(color: theme.inkMuted, fontSize: 12),
              ),
            ),
          if (quota['enabled'] == true) ...[
            _label('使用情况'),
            _group([
              _row(
                CupertinoIcons.chart_bar,
                '本月已用',
                value: value(quota['used']),
              ),
              _row(CupertinoIcons.gauge, '本月额度', value: value(quota['limit'])),
            ]),
          ],
          _label('个性化'),
          _group([
            _row(
              CupertinoIcons.folder,
              '项目',
              onTap: () => widget.onResource('projects'),
            ),
            _row(
              CupertinoIcons.square_grid_2x2,
              '插件',
              onTap: () => widget.onResource('tools'),
            ),
          ]),
          _label('工作空间'),
          _group([
            _row(
              CupertinoIcons.bell,
              '通知',
              onTap: () => widget.onResource('notifications'),
            ),
            _row(
              CupertinoIcons.slider_horizontal_3,
              '我的模型',
              onTap: () => widget.onResource('models'),
            ),
            _row(
              CupertinoIcons.cloud,
              '云端环境',
              onTap: () => widget.onResource('cloud'),
            ),
            _row(
              CupertinoIcons.clock,
              '自动化',
              onTap: () => widget.onResource('automations'),
            ),
          ]),
          const SizedBox(height: 18),
          if (!widget.preview)
            _group([
              ListTile(
                minTileHeight: 52,
                title: Text(
                  mobileText(context, state.signingOut ? '正在退出…' : '退出当前账号'),
                  textAlign: TextAlign.center,
                  style: TextStyle(
                    color: theme.danger,
                    fontSize: 15,
                    fontWeight: FontWeight.w500,
                  ),
                ),
                onTap: state.signingOut ? null : _signOut,
              ),
            ]),
          const SizedBox(height: 16),
          Center(
            child: Text(
              widget.preview
                  ? 'SoduWork · ${mobileText(context, '界面预览')}'
                  : 'SoduWork',
              style: TextStyle(color: theme.inkMuted, fontSize: 11),
            ),
          ),
        ],
      ),
    );
  }

  Widget _label(String label) => Padding(
    padding: const EdgeInsets.fromLTRB(4, 20, 4, 8),
    child: Text(
      mobileText(context, label),
      style: TextStyle(
        color: context.soduWorkTheme.inkMuted,
        fontSize: 12,
        fontWeight: FontWeight.w600,
        height: 1.35,
      ),
    ),
  );
  Widget _group(List<Widget> rows) => Material(
    color: context.soduWorkTheme.surface,
    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
    clipBehavior: Clip.antiAlias,
    child: ListTileTheme(
      data: const ListTileThemeData(
        minLeadingWidth: 32,
        horizontalTitleGap: 8,
      ),
      child: Column(
        children: [
          for (var i = 0; i < rows.length; i++) ...[
            if (i > 0)
              Divider(
                height: 1,
                indent: 54,
                endIndent: 14,
                color: context.soduWorkTheme.line.withValues(alpha: .65),
              ),
            rows[i],
          ],
        ],
      ),
    ),
  );
  Widget _icon(IconData icon) {
    final theme = context.soduWorkTheme;
    return Container(
      width: 32,
      height: 32,
      decoration: BoxDecoration(
        color: theme.surfaceMuted,
        borderRadius: BorderRadius.circular(9),
      ),
      alignment: Alignment.center,
      child: MobileOutlineIcon(icon, size: 18, color: theme.inkSecondary),
    );
  }

  Widget _row(
    IconData icon,
    String label, {
    String? value,
    bool stackedValue = false,
    bool selectableValue = false,
    bool preference = false,
    VoidCallback? onTap,
  }) {
    final inlineValue =
        !stackedValue &&
        !selectableValue &&
        MediaQuery.textScalerOf(context).scale(15) <= 20;
    final arrow = onTap == null
        ? null
        : Icon(
            value == null
                ? CupertinoIcons.chevron_right
                : CupertinoIcons.chevron_up_chevron_down,
            size: 14,
            color: context.soduWorkTheme.inkMuted,
          );
    return ListTile(
      minTileHeight: preference ? 52 : 56,
      minLeadingWidth: 32,
      horizontalTitleGap: 8,
      contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 2),
      leading: _icon(icon),
      title: Row(
        children: [
          Expanded(
            child: Text(
              mobileText(context, label),
              style: TextStyle(
                color: context.soduWorkTheme.ink,
                fontSize: 15,
                fontWeight: FontWeight.w500,
                height: 1.4,
              ),
            ),
          ),
          if (value != null && inlineValue)
            const SizedBox(width: 12),
          if (value != null && inlineValue)
            Expanded(
              child: Text(
                value,
                textAlign: TextAlign.right,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  color: context.soduWorkTheme.inkSecondary,
                  fontSize: 13,
                  height: 1.4,
                ),
              ),
            ),
          if (inlineValue && value != null && arrow != null) ...[
            const SizedBox(width: 8),
            arrow,
          ],
        ],
      ),
      subtitle: value == null || inlineValue
          ? null
          : selectableValue
          ? Padding(
              padding: const EdgeInsets.only(top: 3),
              child: SelectableText(
                value,
                style: TextStyle(
                  color: context.soduWorkTheme.inkMuted,
                  fontSize: 13,
                  height: 1.4,
                ),
              ),
            )
          : Text(
              value,
              style: TextStyle(
                color: context.soduWorkTheme.inkMuted,
                fontSize: 13,
                height: 1.4,
              ),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
            ),
      trailing: inlineValue && value != null ? null : arrow,
      onTap: onTap,
    );
  }
}
