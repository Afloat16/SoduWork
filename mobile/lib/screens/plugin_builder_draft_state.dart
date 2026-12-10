part of 'plugin_builder_screen.dart';

const _types = {
  'method': '工作方法',
  'connector': '系统连接',
  'workflow': '自动化流程',
  'app': '应用',
};
const _scenes = {'conversation': '普通会话', 'task': '需求执行', 'automation': '自动化'};

abstract class _PluginBuilderDraftState extends State<PluginBuilderScreen> {
  late final Map<String, dynamic> _initial;
  final _name = TextEditingController();
  final _version = TextEditingController(text: '0.1.0');
  final _author = TextEditingController();
  final _description = TextEditingController();
  final _instructions = TextEditingController();
  final _mcpServers = TextEditingController();
  final _skills = TextEditingController();
  final _evaluation = TextEditingController();
  final _criteria = TextEditingController();
  List<Map<String, dynamic>> _inputs = [];
  List<String> _runtime = [];
  Map<String, dynamic> _setup = {};
  Map<String, dynamic> _workflow = {};
  MobileState? _owner;
  String _template = 'method';
  bool _standalone = false;
  bool _busy = false;
  int? _identity;
  final _trail = <_Area>[_Area.form];
  _Area get _area => _trail.last;
  String _icon = '';
  Map<String, dynamic> _entrypoints = {};
  List<String> _platforms = [];
  bool _platformsEdited = false;
  bool _iconLoading = false;
  Map<String, dynamic> get _defaults => {
    'conversation': _template != 'workflow',
    'task': true,
    'automation': _template == 'workflow',
  };
  void _go(_Area area) {
    FocusManager.instance.primaryFocus?.unfocus();
    setState(() {
      _trail.add(area);
      _error = '';
    });
  }

  void _return() {
    FocusManager.instance.primaryFocus?.unfocus();
    if (_trail.length > 1) {
      setState(() {
        _trail.removeLast();
        _error = '';
      });
    } else {
      Navigator.of(context).maybePop();
    }
  }

  void _edit(VoidCallback apply) => setState(() {
    apply();
    _preview = null;
    _created = null;
    _error = '';
    if (_area == _Area.review) _trail.removeLast();
  });
  bool get _validOwner =>
      identical(_owner, MobileScope.read(context)) &&
      _identity == _owner?.identityRevision;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    _owner ??= state;
    _identity ??= state.identityRevision;
  }

  String _error = '';
  Map<String, dynamic>? _preview;
  Map<String, dynamic>? _created;

  @override
  void initState() {
    super.initState();
    _initial = cloneWorkflow(widget.initialValues);
    final values = _initial;
    _workflow = cloneWorkflow(workflowMap(values['workflow']));
    _runtime = workflowNames(
      values['runtimeCapabilities'] ?? values['runtime'],
    );
    _inputs = (values['inputs'] is List ? values['inputs'] as List : const [])
        .whereType<Map>()
        .map((item) => Map<String, dynamic>.from(item))
        .toList();
    _setup = values['setup'] is Map
        ? Map<String, dynamic>.from(values['setup'] as Map)
        : {};
    _name.text = values['name']?.toString() ?? '';
    _version.text = values['version']?.toString() ?? '0.1.0';
    _author.text = values['author']?.toString() ?? '';
    _description.text = values['description']?.toString() ?? '';
    _instructions.text = values['instructions']?.toString() ?? '';
    final servers = values['mcpServers'];
    _mcpServers.text = servers is List
        ? servers.join(', ')
        : servers?.toString() ?? '';
    _evaluation.text = values['evaluationInstruction']?.toString() ?? '';
    final criteria = values['evaluationCriteria'];
    _criteria.text = criteria is List
        ? criteria.join('\n')
        : criteria?.toString() ?? '';
    final skills = values['skills'];
    _skills.text = skills is List
        ? skills.join(', ')
        : skills?.toString() ?? '';
    _template =
        const {
          'method',
          'connector',
          'workflow',
          'app',
        }.contains(values['template'])
        ? values['template'].toString()
        : 'method';
    _standalone = values['distribution'] == 'standalone';
    if (_standalone && !values.containsKey('workflow')) _addReleaseSteps();
    _icon = values['icon'] is String ? values['icon'] as String : '';
    _entrypoints = workflowMap(values['entrypoints']);
    _platforms = workflowNames(values['platforms']);
    for (final controller in _controllers) {
      controller.addListener(_invalidatePreview);
    }
  }

  List<TextEditingController> get _controllers => [
    _name,
    _version,
    _author,
    _description,
    _instructions,
    _mcpServers,
    _skills,
    _evaluation,
    _criteria,
  ];

  void _addReleaseSteps() {
    if (workflowRows(_workflow['nodes']).isNotEmpty) return;
    final nodes = [
      for (final (key, type, label, parent) in [
        ('readiness', 'ai', '发布前就绪检查', ''),
        ('approval', 'approval', '发布审批', 'readiness'),
        ('deploy', 'deploy_chain', '环境发布链', 'approval'),
        ('validate', 'validate', '上线后核对', 'deploy'),
        ('publish', 'publish', '独立插件办结', 'validate'),
      ])
        {
          ...newWorkflowNode(type, key),
          'name': label,
          'dependsOn': [if (parent.isNotEmpty) parent],
        },
    ];
    nodes[0]['config'] = {
      'prompt': '检查已合并的代码版本和发布前条件，输出可审核的就绪结论。',
      'timeoutSeconds': 3600,
    };
    nodes[0]['outputs'] = [
      {'key': 'result', 'kind': 'evidence', 'label': '就绪结论', 'required': true},
    ];
    nodes[1]['config'] = {'action': 'deploy'};
    nodes[2]['config'] = {'strategy': 'environment-center'};
    for (final node in nodes) {
      node['inputs'] = workflowAutomaticInputs(node, nodes);
    }
    _workflow = {..._workflow, 'nodes': nodes};
  }

  @override
  void dispose() {
    for (final controller in _controllers) {
      controller.removeListener(_invalidatePreview);
      controller.dispose();
    }
    super.dispose();
  }

  void _invalidatePreview() {
    if (!mounted || (_preview == null && _created == null)) return;
    setState(() {
      _preview = null;
      _created = null;
      _error = '';
    });
  }

  List<String> _values(String value) => value
      .split(RegExp(r'[,，\n]'))
      .map((item) => item.trim())
      .where((item) => item.isNotEmpty)
      .toList(growable: false);

  Map<String, dynamic> _draft() {
    final workflow = _template == 'workflow' || _standalone;
    final mcp = _values(_mcpServers.text).toList();
    final runtime = [..._runtime];
    if (_platformsEdited && _platforms.isNotEmpty) {
      if (_platforms.contains('feishu') && !mcp.contains('feishu')) {
        mcp.add('feishu');
      }
      for (final required in ['files', 'terminal']) {
        if (!runtime.contains(required)) runtime.add(required);
      }
    }
    return <String, dynamic>{
      ..._initial,
      'template': workflow ? 'workflow' : _template,
      'name': _name.text.trim(),
      'version': _version.text.trim(),
      'author': _author.text.trim(),
      'description': _description.text.trim(),
      'instructions': _instructions.text.trim(),
      'distribution': _standalone ? 'standalone' : '',
      'skills': _values(_skills.text),
      'mcpServers': mcp.join(', '),
      'runtimeCapabilities': runtime,
      if (_initial.containsKey('platforms') || _platformsEdited)
        'platforms': _platforms,
      if (_icon.isNotEmpty || _initial.containsKey('icon')) 'icon': _icon,
      'evaluationInstruction': _evaluation.text.trim(),
      'evaluationCriteria': _criteria.text.trim(),
      'inputs': _inputs,
      'setup': _setup,
      if (workflow || _workflow.isNotEmpty) 'workflow': _workflow,
      'entrypoints': {..._defaults, ..._entrypoints},
    };
  }

  Future<void> _submit() async {
    if (_busy || _created != null) return;
    if (_area != _Area.review && _preview != null) {
      _go(_Area.review);
      return;
    }
    final name = _name.text.trim();
    final description = _description.text.trim();
    final instructions = _instructions.text.trim();
    if (name.isEmpty || description.isEmpty || instructions.isEmpty) {
      setState(() => _error = '插件名称、用途说明和工作方法都要写清楚。');
      return;
    }
    final state = MobileScope.read(context);
    final identity = state.identityRevision;
    if (_identity != identity || !identical(state, _owner)) {
      setState(() => _error = '账号或服务已切换，请重新打开草稿。');
      return;
    }
    FocusManager.instance.primaryFocus?.unfocus();
    final draft = _draft();
    if (_version.text.trim().isEmpty) {
      _go(_Area.identity);
      setState(() => _error = '请填写插件版本。');
      return;
    }
    if (_template == 'connector' &&
        _values(_mcpServers.text).isEmpty &&
        _platforms.isEmpty &&
        !(_runtime.contains('terminal') &&
            workflowRows(
              draft['resources'],
            ).any((item) => item['kind'] == 'script'))) {
      _go(_Area.connections);
      setState(() => _error = '请选择平台账号、填写连接器，或使用随包 CLI 脚本。');
      return;
    }
    final errors = [
      ...validatePluginFields(_inputs, _setup),
      if (draft['template'] == 'workflow')
        ...validatePluginWorkflow(_workflow, plugin: draft),
    ];
    if (errors.isNotEmpty) {
      setState(() => _error = errors.first);
      return;
    }
    setState(() {
      _busy = true;
      _error = '';
      _created = null;
    });
    try {
      if (_preview == null) {
        final preview =
            await (widget.onPreflight?.call(draft) ??
                state.api.preflightPluginDraft(draft));
        if (!mounted ||
            state.identityRevision != identity ||
            !identical(MobileScope.read(context), _owner)) {
          return;
        }
        if (preview.isEmpty) throw const ApiFailure('未收到插件检查结果，请重试。');
        if (preview['ok'] == false) {
          throw ApiFailure(
            preview['message']?.toString() ??
                preview['reason']?.toString() ??
                '插件检查没有通过，请修正后重试。',
          );
        }
        setState(() {
          _preview = preview;
          _trail.add(_Area.review);
        });
      } else {
        final created =
            await (widget.onInstall?.call(draft) ??
                state.api.createPluginDraft(draft));
        if (!mounted ||
            state.identityRevision != identity ||
            !identical(MobileScope.read(context), _owner)) {
          return;
        }
        if (created['ok'] != true ||
            created['plugin'] is! Map ||
            ((created['plugin'] as Map)[widget.onInstall == null
                        ? 'id'
                        : 'pluginId'])
                    ?.toString()
                    .isNotEmpty !=
                true) {
          throw ApiFailure(
            created['reason']?.toString() ?? '提交结果未确认，请先到插件目录核对结果。',
          );
        }
        setState(() => _created = created);
        Navigator.of(context).pop(created);
      }
    } on ApiFailure catch (error) {
      if (mounted &&
          identical(MobileScope.read(context), _owner) &&
          _owner?.identityRevision == identity) {
        setState(() => _error = error.message);
      }
    } catch (_) {
      if (mounted &&
          identical(MobileScope.read(context), _owner) &&
          _owner?.identityRevision == identity) {
        setState(() => _error = '插件草稿未完成，请检查内容后重试。');
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }
}
