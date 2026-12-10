import 'package:flutter/material.dart';
import '../core/soduwork_api.dart';
import '../ui/capability_widgets.dart';
import '../ui/mobile_display_preferences.dart';
import 'account_privacy_screen.dart';

class SignedInDevicesScreen extends StatefulWidget {
  const SignedInDevicesScreen({super.key, required this.scrollController});
  final ScrollController scrollController;
  @override
  State<SignedInDevicesScreen> createState() => _SignedInDevicesState();
}

class _SignedInDevicesState extends CapabilityState<SignedInDevicesScreen> {
  List<Map<String, dynamic>> devices = [];
  bool loaded = false;

  @override
  void initialize() => refresh();

  Future<void> refresh() => perform((api) async {
    final rows = await api.signedInDevices();
    if (!current) return;
    setState(() {
      devices = rows;
      loaded = true;
    });
  });

  Future<void> remove(Map<String, dynamic> device) async {
    final id = device['id'] as String?;
    if (busy ||
        !current ||
        id == null ||
        id.isEmpty ||
        device['current'] != false ||
        id == owner!.enrollment?.deviceId) {
      return;
    }
    final removed = await showDialog<bool>(
      context: context,
      useRootNavigator: false,
      barrierDismissible: false,
      builder: (_) => AccountVerificationDialog.removeDevice(
        state: owner!,
        identity: identity!,
        deviceId: id,
        scope: mobileText(
          context,
          '移除后，{0} 需要重新登录。',
          values: [device['name']?.toString() ?? id],
        ),
      ),
    );
    if (!current || removed != true) return;
    setState(() => devices = devices.where((row) => row['id'] != id).toList());
    await refresh();
  }

  @override
  Widget build(BuildContext context) {
    if (invalidated) return identityNotice;
    final local = MaterialLocalizations.of(context);
    return ListView(
      controller: widget.scrollController,
      padding: const EdgeInsets.all(16),
      children: [
        Align(
          alignment: AlignmentDirectional.centerEnd,
          child: IconButton(
            tooltip: mobileText(context, '刷新'),
            icon: const Icon(Icons.refresh_outlined),
            onPressed: busy ? null : refresh,
          ),
        ),
        ...feedback,
        if (loaded && devices.isEmpty && error.isEmpty) text('暂无设备记录'),
        for (final device in devices)
          Builder(
            builder: (context) {
              final id = device['id']?.toString() ?? '';
              final own =
                  device['current'] == true ||
                  id == owner!.enrollment?.deviceId;
              final at = DateTime.tryParse(
                device['lastSeenAt']?.toString() ?? '',
              )?.toLocal();
              final activity = at == null
                  ? mobileText(context, '暂无活动记录')
                  : mobileText(
                      context,
                      '最近活动 {0}',
                      values: [
                        '${local.formatShortDate(at)} ${local.formatTimeOfDay(TimeOfDay.fromDateTime(at))}',
                      ],
                    );
              return ListTile(
                contentPadding: EdgeInsets.zero,
                title: Text(device['name']?.toString() ?? id),
                subtitle: Text(
                  [
                    device['platform']?.toString() ?? '',
                    activity,
                  ].where((s) => s.isNotEmpty).join(' · '),
                ),
                trailing: own
                    ? text('当前设备')
                    : TextButton(
                        onPressed:
                            busy || id.isEmpty || device['current'] != false
                            ? null
                            : () => remove(device),
                        child: text('移除设备'),
                      ),
              );
            },
          ),
      ],
    );
  }
}
