import '../ui/mobile_outline_icon.dart';
import '../core/desktop_plugin_use.dart';
import '../ui/compact_filter_tabs.dart';
import '../core/plugin_improvement.dart';
import 'package:flutter/material.dart';
import '../ui/mobile_display_preferences.dart';
import 'connector_catalog_screen.dart';
import 'plugin_catalog_screen.dart';
import 'skill_catalog_screen.dart';
import 'desktop_capabilities_screen.dart';

class CapabilityCenterScreen extends StatefulWidget {
  final ValueChanged<DesktopPluginUse>? onUse;
  final VoidCallback? onConversationCreate;
  final ValueChanged<PluginImprovement>? onImprove;
  const CapabilityCenterScreen({
    super.key,
    this.onConversationCreate,
    this.onImprove,
    this.onUse,
  });
  @override
  State<CapabilityCenterScreen> createState() => _CapabilityCenterScreenState();
}

class _CapabilityCenterScreenState extends State<CapabilityCenterScreen> {
  bool _personal = true;
  int _tab = 0;
  final Set<int> _visited = {0};
  @override
  Widget build(BuildContext context) => _personal
      ? DesktopCapabilitiesScreen(
          onEnterprise: () => setState(() => _personal = false),
          onConversationCreate: widget.onConversationCreate,
          onImprove: widget.onImprove,
          onUse: widget.onUse,
        )
      : Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
              child: Align(
                alignment: Alignment.centerLeft,
                child: TextButton.icon(
                  style: TextButton.styleFrom(
                    foregroundColor: Theme.of(
                      context,
                    ).colorScheme.onSurfaceVariant,
                    minimumSize: const Size(44, 44),
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    textStyle: Theme.of(context).textTheme.labelLarge?.copyWith(
                      fontSize: 13,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                  onPressed: () => setState(() => _personal = true),
                  icon: const MobileOutlineIcon(
                    Icons.arrow_back_rounded,
                    size: 18,
                  ),
                  label: const Text('返回本人电脑'),
                ),
              ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: CompactFilterTabs<int>(
                options: [
                  for (final entry in const [
                    (0, '插件'),
                    (1, '连接器'),
                    (2, '技能'),
                    (3, '市场'),
                  ])
                    (entry.$1, mobileText(context, entry.$2)),
                ],
                selected: _tab,
                onSelected: (value) => setState(() {
                  _tab = value;
                  _visited.add(value);
                }),
              ),
            ),
            Expanded(
              child: IndexedStack(
                index: _tab,
                children: [
                  PluginCatalogScreen(
                    key: const ValueKey('plugins'),
                    onConversationCreate: widget.onConversationCreate,
                  ),
                  if (_visited.contains(1))
                    const ConnectorCatalogScreen()
                  else
                    const SizedBox.shrink(),
                  if (_visited.contains(2))
                    const SkillCatalogScreen()
                  else
                    const SizedBox.shrink(),
                  if (_visited.contains(3))
                    const PluginCatalogScreen(
                      key: ValueKey('market'),
                      marketOnly: true,
                    )
                  else
                    const SizedBox.shrink(),
                ],
              ),
            ),
          ],
        );
}
