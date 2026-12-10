import '../ui/mobile_outline_icon.dart';
import '../ui/mobile_page_header.dart';
import 'package:flutter/material.dart';
import '../ui/mobile_confirmation.dart';

import '../core/device_store.dart';
import '../state/mobile_scope.dart';
import '../ui/mobile_display_preferences.dart';
import '../ui/mobile_theme.dart';
import '../ui/work_widgets.dart';
import 'ai_resources_screen.dart';
import 'automations_screen.dart';
import 'connect_screen.dart';
import 'notifications_screen.dart';
import 'account_privacy_screen.dart';
import '../core/app_distribution.dart';

class ProfileScreen extends StatefulWidget {
  final VoidCallback? onMenu;
  const ProfileScreen({super.key, this.onMenu});

  @override
  State<ProfileScreen> createState() => _ProfileScreenState();
}

class _ProfileScreenState extends State<ProfileScreen> {
  Future<void> _signOut() async {
    final state = MobileScope.read(context);
    final identity = state.identityRevision;
    final confirmed = await showSignOutConfirmation(context);
    if (confirmed != true || !mounted || identity != state.identityRevision) {
      return;
    }
    await state.signOut();
  }

  @override
  Widget build(BuildContext context) {
    final state = MobileScope.of(context);
    final resourceTheme = Theme.of(context);
    final deviceName =
        state.enrollment?.deviceName ??
        '${context.soduWorkTheme.brandName} Mobile';
    return ColoredBox(
      color: context.soduWorkTheme.canvas,
      child: SafeArea(
        bottom: false,
        child: RefreshIndicator(
          onRefresh: state.refreshAll,
          child: ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.only(bottom: 28),
            children: [
              ColoredBox(
                color: context.soduWorkTheme.surface,
                child: MobilePageHeader(
                  title: mobileText(context, '工作空间'),
                  onMenu: widget.onMenu,
                  actions: [
                    IconButton(
                      tooltip: mobileText(context, '通知'),
                      onPressed: () => NotificationsScreen.show(context),
                      icon: Badge(
                        isLabelVisible: (state.unreadMessageCount ?? 0) > 0,
                        label: Text('${state.unreadMessageCount}'),
                        child: const MobileOutlineIcon(
                          Icons.notifications_none_rounded,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 16, 16, 0),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    _ProfileSurface(
                      padding: const EdgeInsets.fromLTRB(15, 14, 13, 14),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              const SoduWorkMark(size: 42),
                              const SizedBox(width: 12),
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text(
                                      '${context.soduWorkTheme.brandName} ${mobileText(context, '工作空间')}',
                                      style: Theme.of(context)
                                          .textTheme
                                          .titleSmall
                                          ?.copyWith(
                                            fontSize: 15,
                                            height: 1.4,
                                            fontWeight: FontWeight.w600,
                                          ),
                                    ),
                                    const SizedBox(height: 3),
                                    Tooltip(
                                      message: deviceName,
                                      excludeFromSemantics: true,
                                      child: Text(
                                        deviceName,
                                        maxLines: 2,
                                        overflow: TextOverflow.ellipsis,
                                        style: Theme.of(context)
                                            .textTheme
                                            .bodySmall
                                            ?.copyWith(
                                              fontSize: 12,
                                              height: 1.45,
                                            ),
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ],
                          ),
                          const SizedBox(height: 10),
                          Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 10,
                              vertical: 6,
                            ),
                            decoration: BoxDecoration(
                              color: context.soduWorkTheme.surfaceMuted,
                              borderRadius: BorderRadius.circular(9),
                            ),
                            child: Row(
                              children: [
                                MobileOutlineIcon(
                                  state.refreshError.isNotEmpty
                                      ? Icons.sync_problem_rounded
                                      : Icons.check_rounded,
                                  size: 15,
                                  color: state.refreshError.isNotEmpty
                                      ? context.soduWorkTheme.warning
                                      : context.soduWorkTheme.inkSecondary,
                                ),
                                const SizedBox(width: 6),
                                Expanded(
                                  child: Text(
                                    mobileText(
                                      context,
                                      state.syncing
                                          ? '同步中'
                                          : state.refreshError.isNotEmpty
                                          ? '更新失败'
                                          : '已登录',
                                    ),
                                    style: TextStyle(
                                      fontSize: 12,
                                      height: 1.4,
                                      color: state.refreshError.isNotEmpty
                                          ? context.soduWorkTheme.warning
                                          : context.soduWorkTheme.inkSecondary,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 20),
                    Text(
                      mobileText(context, '设置'),
                      style: TextStyle(
                        color: context.soduWorkTheme.inkMuted,
                        fontSize: 12,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                    const SizedBox(height: 8),
                    _ProfileSurface(
                      padding: EdgeInsets.zero,
                      child: ListTileTheme(
                        data: ListTileThemeData(
                          minTileHeight: 56,
                          minLeadingWidth: 24,
                          horizontalTitleGap: 12,
                          contentPadding: const EdgeInsets.symmetric(
                            horizontal: 16,
                            vertical: 6,
                          ),
                          iconColor: context.soduWorkTheme.inkSecondary,
                          titleTextStyle: TextStyle(
                            fontFamily: context.soduWorkTheme.fontFamily,
                            fontFamilyFallback:
                                context.soduWorkTheme.fontFallbacks,
                            color: context.soduWorkTheme.ink,
                            fontSize: 15,
                            height: 1.4,
                            fontWeight: FontWeight.w500,
                          ),
                          subtitleTextStyle: TextStyle(
                            fontFamily: context.soduWorkTheme.fontFamily,
                            fontFamilyFallback:
                                context.soduWorkTheme.fontFallbacks,
                            color: context.soduWorkTheme.inkMuted,
                            fontSize: 13,
                            height: 1.4,
                          ),
                        ),
                        child: IconTheme(
                          data: IconThemeData(
                            size: 20,
                            color: context.soduWorkTheme.inkSecondary,
                          ),
                          child: Column(
                            children: [
                              ListTile(
                                leading: const MobileOutlineIcon(
                                  Icons.hub_outlined,
                                ),
                                title: Text(mobileText(context, '我的模型')),
                                subtitle: Text(
                                  mobileText(context, '查看当前账号授权的模型'),
                                ),
                                trailing: const MobileOutlineIcon(
                                  Icons.chevron_right_rounded,
                                ),
                                onTap: () => Navigator.of(context).push(
                                  MaterialPageRoute(
                                    builder: (_) => Theme(
                                      data: resourceTheme,
                                      child: const AiResourcesScreen(
                                        section: AiResourceSection.models,
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                              _divider(context),
                              ListTile(
                                leading: const MobileOutlineIcon(
                                  Icons.cloud_outlined,
                                ),
                                title: Text(mobileText(context, '云端环境')),
                                trailing: const MobileOutlineIcon(
                                  Icons.chevron_right_rounded,
                                ),
                                onTap: () => Navigator.of(context).push(
                                  MaterialPageRoute(
                                    builder: (_) => Theme(
                                      data: resourceTheme,
                                      child: const AiResourcesScreen(
                                        section: AiResourceSection.cloud,
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                              _divider(context),
                              ListTile(
                                leading: const MobileOutlineIcon(
                                  Icons.auto_mode_outlined,
                                ),
                                title: Text(mobileText(context, '我的自动化')),
                                subtitle: Text(
                                  mobileText(context, '查看计划、运行记录和失败恢复'),
                                ),
                                trailing: const MobileOutlineIcon(
                                  Icons.chevron_right_rounded,
                                ),
                                onTap: () => Navigator.of(context).push(
                                  MaterialPageRoute(
                                    builder: (_) => Theme(
                                      data: resourceTheme,
                                      child: const AutomationsScreen(),
                                    ),
                                  ),
                                ),
                              ),
                              _divider(context),
                              ListTile(
                                leading: const MobileOutlineIcon(
                                  Icons.notifications_none_rounded,
                                ),
                                title: Text(mobileText(context, '通知')),
                                subtitle: Text(
                                  mobileText(context, '同事留言、工作交办与已读回执'),
                                ),
                                trailing: const MobileOutlineIcon(
                                  Icons.chevron_right_rounded,
                                ),
                                onTap: () => NotificationsScreen.show(context),
                              ),
                              _divider(context),
                              ListTile(
                                leading: const MobileOutlineIcon(
                                  Icons.devices_outlined,
                                ),
                                title: Text(mobileText(context, '连接与设备')),
                                subtitle: Text(
                                  state.endpoint.environment.label,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                ),
                                trailing: const MobileOutlineIcon(
                                  Icons.chevron_right_rounded,
                                ),
                                onTap: () => Navigator.of(context).push(
                                  MaterialPageRoute(
                                    builder: (_) => Theme(
                                      data: resourceTheme,
                                      child: ConnectScreen(
                                        editConnection: !state.endpointLocked,
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                              _divider(context),
                              ListTile(
                                leading: const MobileOutlineIcon(
                                  Icons.privacy_tip_outlined,
                                ),
                                title: Text(mobileText(context, '账号与隐私')),
                                trailing: const MobileOutlineIcon(
                                  Icons.chevron_right_rounded,
                                ),
                                onTap: () => Navigator.of(context).push(
                                  MaterialPageRoute(
                                    builder: (_) => MobileScope(
                                      state: state,
                                      child: const AccountPrivacyScreen(),
                                    ),
                                  ),
                                ),
                              ),
                              _divider(context),
                              ListTile(
                                leading: const MobileOutlineIcon(
                                  Icons.info_outline_rounded,
                                ),
                                onTap: () => showAboutDialog(
                                  context: context,
                                  applicationName:
                                      '${context.soduWorkTheme.brandName} Mobile',
                                  applicationVersion: appVersion,
                                  applicationIcon: const SoduWorkMark(size: 42),
                                  children: [
                                    Text(
                                      mobileText(
                                        context,
                                        '企业团队的移动 AI 工作空间。使用企业账号，在手机和电脑之间接续工作。隐私政策和账号注销可在“账号与隐私”查看。',
                                      ),
                                    ),
                                  ],
                                ),
                                title: Text(mobileText(context, '关于')),
                                subtitle: Text(
                                  '${context.soduWorkTheme.brandName} Mobile · $appVersion',
                                ),
                                trailing: const MobileOutlineIcon(
                                  Icons.chevron_right_rounded,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(height: 16),
                    SizedBox(
                      width: double.infinity,
                      child: OutlinedButton.icon(
                        onPressed: state.signingOut ? null : _signOut,
                        icon: const MobileOutlineIcon(Icons.logout_rounded),
                        label: Text(
                          mobileText(
                            context,
                            state.signingOut ? '正在退出…' : '退出当前账号',
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(height: 16),
                    Center(
                      child: Text(
                        state.endpoint.baseUrl,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: Theme.of(context).textTheme.bodySmall,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _divider(BuildContext context) => Divider(
    height: 1,
    thickness: .5,
    indent: 52,
    endIndent: 16,
    color: context.soduWorkTheme.line,
  );
}

class _ProfileSurface extends StatelessWidget {
  const _ProfileSurface({required this.child, required this.padding});

  final Widget child;
  final EdgeInsets padding;

  @override
  Widget build(BuildContext context) => Material(
    color: context.soduWorkTheme.surface,
    borderRadius: BorderRadius.circular(16),
    clipBehavior: Clip.antiAlias,
    child: Padding(padding: padding, child: child),
  );
}
