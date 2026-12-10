import 'package:flutter/material.dart';
import 'mobile_outline_icon.dart';
import 'plugin_workflow_contract.dart';

/// Shows the server's simulation and checks, never locally invented run status.
class PluginWorkflowPreview extends StatelessWidget {
  final Map<String, dynamic> preview;
  const PluginWorkflowPreview({super.key, required this.preview});
  @override
  Widget build(BuildContext context) {
    final simulation = workflowMap(preview['simulation']);
    final rows = workflowRows(simulation['order']);
    final checks = workflowRows(preview['checks']);
    if (rows.isEmpty && checks.isEmpty) return const SizedBox.shrink();
    return ExpansionTile(
      initiallyExpanded: true,
      title: const Text('服务端预检结果'),
      children: [
        if (simulation['sideEffectFree'] == true)
          const Padding(
            padding: EdgeInsets.all(12),
            child: Text('以下为结构预演，不执行实际操作。'),
          ),
        for (final row in rows)
          ListTile(
            contentPadding: const EdgeInsets.symmetric(
              horizontal: 12,
              vertical: 4,
            ),
            horizontalTitleGap: 10,
            minLeadingWidth: 32,
            leading: CircleAvatar(
              radius: 16,
              backgroundColor: Theme.of(context).colorScheme.surfaceContainer,
              foregroundColor: Theme.of(context).colorScheme.onSurfaceVariant,
              child: Text(
                (row['index'] ?? '').toString(),
                style: const TextStyle(fontSize: 12),
              ),
            ),
            title: Text(
              (row['name'] ?? row['key'] ?? '节点').toString(),
              style: const TextStyle(
                fontSize: 15,
                height: 1.4,
                fontWeight: FontWeight.w600,
              ),
            ),
            subtitle: Text(
              [
                pluginWorkflowTypes[row['type']] ??
                    row['type']?.toString() ??
                    '',
                ...workflowNames(row['handoffs']),
                if (row['route'] is Map)
                  ((row['route'] as Map)['agentKind'] ?? '企业默认').toString(),
              ].where((v) => v.isNotEmpty).join('\n'),
              style: const TextStyle(fontSize: 12, height: 1.5),
            ),
          ),
        for (final check in checks)
          ListTile(
            contentPadding: const EdgeInsets.symmetric(
              horizontal: 12,
              vertical: 4,
            ),
            minLeadingWidth: 20,
            horizontalTitleGap: 10,
            leading: MobileOutlineIcon(
              check['ok'] == true
                  ? Icons.check_circle_outline
                  : Icons.info_outline,
              size: 20,
            ),
            title: Text(
              (check['label'] ?? check['message'] ?? '检查项').toString(),
              style: const TextStyle(
                fontSize: 13,
                height: 1.5,
                fontWeight: FontWeight.w400,
              ),
            ),
          ),
      ],
    );
  }
}
