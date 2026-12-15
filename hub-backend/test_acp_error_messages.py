"""ACP diagnostics and DSH output recovery preserve native execution evidence."""
import io
import json
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from app.services import acp_bridge as bridge


class AccountModelCatalogTests(unittest.TestCase):
    def test_discovery_reads_model_specific_effort_without_a_prompt_or_workspace_tools(self):
        def config(model, levels):
            return {"configOptions": [
                {"id": "model", "type": "select", "category": "model", "currentValue": model,
                 "options": [{"name": "Models", "options": [{"name": "A", "value": "vendor/a"},
                                                            {"name": "B", "value": "vendor/b"}]}]},
                {"id": "effort", "type": "select", "category": "thought_level", "currentValue": levels[0],
                 "options": [{"name": value, "value": value} for value in levels]}]}
        with TemporaryDirectory() as folder:
            acp = bridge.AcpBridge([], folder, "copilot", "readonly")
            acp.catalog_only = True
            acp.selected_model = "vendor/b"
            acp.start = Mock()
            acp.request = Mock(side_effect=[
                {"protocolVersion": 1, "agentCapabilities": {"sessionCapabilities": {"delete": {}}}},
                {"sessionId": "disposable", **config("vendor/a", ["low"])},
                config("vendor/b", ["high", "max"]), {}])
            with patch.object(bridge, "_emit") as emit:
                self.assertEqual(acp.run(""), 0)
            self.assertEqual([c.args[0] for c in acp.request.call_args_list],
                             ["initialize", "session/new", "session/set_config_option", "session/delete"])
            self.assertEqual(acp.request.call_args_list[0].args[1]["clientCapabilities"], {})
            result = emit.call_args.args[0]
            self.assertEqual(result["defaultModel"]["reasoningLevels"], ["low"])
            self.assertEqual([r["reasoningLevels"] for r in result["models"]], [[], ["high", "max"]])
            acp.send = Mock()
            acp._incoming({"id": 33, "method": "terminal/create", "params": {}})
            self.assertEqual(acp.send.call_args.args[0]["error"]["code"], -32601)

    def test_cli_must_confirm_selected_value_before_the_turn_starts(self):
        from app.services import acp_model_options
        option = {"id": "thinking", "category": "thought_level", "type": "select",
                  "currentValue": "low", "options": [{"value": "low"}, {"value": "high"}]}
        cli = Mock(session_id="fixture")
        cli.request.return_value = {"configOptions": [option]}
        with self.assertRaises(ValueError):
            acp_model_options.apply(cli, {"configOptions": [option]}, "", "high")
        with self.assertRaises(ValueError):
            acp_model_options.apply(cli, {"configOptions": [option]}, "", "max")
        cli.request.assert_called_once()


class AcpErrorMessagesTests(unittest.TestCase):
    raw = (r"Internal error: turn failed: MoveFileExW EXDEV (Win32 17): "
           r"D:\private\.dsh\sessions\project\session\session.v4.jsonl.zstd.abc123.tmp"
           r" -> D:\private\.dsh\sessions\project\session\session.v4.jsonl.zstd")

    def setUp(self):
        environment = patch.dict(bridge.os.environ, {
            'SODUWORK_APPROVAL_CHANNEL': '', bridge.runtime_images.ENV_KEY: '',
            bridge._TASK_OUTPUT_RECOVERY_ENV: '',
        })
        environment.start()
        self.addCleanup(environment.stop)

    def test_kimi_deadline_stop_is_a_typed_non_success_without_a_new_prompt(self):
        with TemporaryDirectory() as folder:
            acp = bridge.AcpBridge([], folder, 'kimi', 'workspace')
            replies = [{'protocolVersion': 1}, {'sessionId': 'owned-kimi'}, {
                'stopReason': 'cancelled', '_meta': {'soduworkToolSettlement': {
                    'version': 1, 'outcome': 'deadline-stopped'}}}]
            with patch.object(acp, 'start'), patch.object(acp.access, 'apply'), \
                    patch.object(acp, 'request', side_effect=replies) as request, patch.object(bridge, '_emit') as emit:
                self.assertEqual(acp.run('Synthetic deadline task'), 2)
            self.assertEqual([c.args[0] for c in request.call_args_list],
                             ['initialize', 'session/new', 'session/prompt'])
            events = [c.args[0] for c in emit.call_args_list]
            self.assertEqual([e for e in events if e.get('type') == 'execution_outcome'],
                             [bridge._KIMI_DEADLINE_STOP])
            self.assertFalse(any(e.get('error') for e in events))

    def test_kimi_deadline_marker_requires_the_exact_native_schema_and_settled_tools(self):
        marker = {'version': 1, 'outcome': 'deadline-stopped'}
        invalid = [None, True, 'deadline-stopped', {**marker, 'version': True},
                   {**marker, 'version': 2}, {**marker, 'outcome': 'other'},
                   {**marker, 'providerText': 'PRIVATE_BODY'}]
        with TemporaryDirectory() as folder:
            acp = bridge.AcpBridge([], folder, 'kimi', 'workspace')
            for item in invalid:
                with self.subTest(marker=item), self.assertRaises(bridge.BridgeError):
                    acp._kimi_deadline_stopped({'stopReason': 'cancelled',
                                              '_meta': {'soduworkToolSettlement': item}})
            for reason in ('end_turn', 'max_tokens', None):
                with self.subTest(reason=reason), self.assertRaises(bridge.BridgeError):
                    acp._kimi_deadline_stopped({'stopReason': reason,
                                              '_meta': {'soduworkToolSettlement': marker}})
            with patch.object(bridge, '_emit'):
                acp._update({'sessionUpdate': 'tool_call', 'toolCallId': 'unknown', 'status': 'in_progress'})
                with self.assertRaisesRegex(bridge.BridgeError, 'could not be verified'):
                    acp._kimi_deadline_stopped({'stopReason': 'cancelled',
                                              '_meta': {'soduworkToolSettlement': marker}})
                self.assertTrue(acp.transition.busy())

    def test_deadline_marker_is_not_inferred_from_text_or_other_agents(self):
        result = {'stopReason': 'cancelled', '_meta': {'soduworkToolSettlement': {
            'version': 1, 'outcome': 'deadline-stopped'}}}
        with TemporaryDirectory() as folder:
            for agent in ('qwen', 'dsh', 'opencode', 'codex-harness'):
                self.assertFalse(bridge.AcpBridge([], folder, agent, 'workspace')._kimi_deadline_stopped(result))
            acp = bridge.AcpBridge([], folder, 'kimi', 'workspace')
            self.assertFalse(acp._kimi_deadline_stopped({'stopReason': 'cancelled', 'text': json.dumps(result)}))
            for field in ('requested', 'cancel_sent'):
                setattr(acp.transition, field, True)
                self.assertFalse(acp._kimi_deadline_stopped(result))
                setattr(acp.transition, field, False)

    def test_known_dsh_storage_error_is_actionable_and_keeps_original(self):
        for message in (self.raw, self.raw.replace("\\", "/"),
                        self.raw.replace(".zstd", "")):
            with self.subTest(message=message):
                result = bridge._friendly_bridge_error("dsh", message)
                self.assertIn("无法保存本机会话归档", result)
                self.assertIn("本次执行未完成", result)
                self.assertIn("重新登录或放宽工具权限不能解决", result)
                self.assertTrue(result.endswith("原始信息：" + message))

    def test_other_agents_keep_their_native_error(self):
        for agent in ("qwen", "opencode", "codex-harness", "acp", "dsh-other"):
            with self.subTest(agent=agent):
                self.assertEqual(bridge._friendly_bridge_error(agent, self.raw), self.raw)

    def test_unrelated_paths_and_error_codes_are_not_classified(self):
        cases = [self.raw.replace("session.v4.jsonl", name) for name in (
            "auth.json", "session.v3.jsonl", "session.v4.jsonl-other", "workspace.json")]
        cases += [self.raw.replace("EXDEV (Win32 17)", name) for name in (
            "EACCES (Win32 5)", "ENOENT (Win32 2)", "EXDEV", "EXDEV (Win32 117)")]
        cases.append(self.raw.replace("MoveFileExW", "rename"))
        for message in cases:
            with self.subTest(message=message):
                self.assertEqual(bridge._friendly_bridge_error("dsh", message), message)

    def test_authentication_guidance_still_preserves_original(self):
        message = "Authentication required: Use Qwen Code CLI to authenticate first."
        result = bridge._friendly_bridge_error("qwen", message)
        self.assertIn("qwen 缺少可用的模型凭据", result)
        self.assertTrue(result.endswith("原始信息：" + message))

    def test_personal_codex_authentication_points_to_its_own_connection(self):
        result = bridge._friendly_bridge_error("codex", "Authentication required")
        self.assertIn("连接 Codex", result)
        self.assertNotIn("模型服务", result)
        self.assertIn("模型服务", bridge._friendly_bridge_error("codex-harness", "Authentication required"))
        account = bridge._friendly_bridge_error("copilot", "Authentication required", vendor_account=True)
        self.assertIn("厂商账号授权", account)
        self.assertNotIn("模型服务", account)

    def test_unknown_error_is_unchanged(self):
        message = "Internal error: upstream unavailable"
        self.assertEqual(bridge._friendly_bridge_error("dsh", message), message)

    def test_kimi_and_verified_qwen_output_limits_do_not_add_host_retries(self):
        cases = [
            ('kimi', {}, True),
            ('qwen', {'soduwork': {'outputLimit': True}}, True),
            ('qwen', {}, False),
            ('qwen', {'soduwork': {'outputLimit': 'true'}}, False),
            ('qwen', {'soduwork': {'outputLimit': 1}}, False),
            ('qwen', {'soduwork': 'outputLimit'}, False),
            ('qwen', [], False),
            ('other', {'soduwork': {'outputLimit': True}}, False),
        ]
        for agent, metadata, incomplete in cases:
            with self.subTest(agent=agent, metadata=metadata), TemporaryDirectory() as folder:
                acp = bridge.AcpBridge([], folder, agent, 'workspace', session_id='retained-native')
                prompts = []

                def request(method, params):
                    if method == 'initialize':
                        return {'protocolVersion': 1, 'agentCapabilities': {'loadSession': True}}
                    self.assertEqual(params['sessionId'], 'retained-native')
                    if method == 'session/load':
                        return {}
                    self.assertEqual(method, 'session/prompt')
                    prompts.append(params['prompt'])
                    return {'stopReason': 'max_tokens', '_meta': metadata}

                with patch.object(acp, 'start'), patch.object(acp, 'request', side_effect=request), \
                        patch.object(acp.access, 'apply'), patch.object(bridge.qwen_runtime, 'apply_model'), \
                        patch.object(bridge, '_emit') as emit:
                    if incomplete:
                        self.assertEqual(acp.run('Preserve existing work'), 2)
                    else:
                        with self.assertRaises(bridge.BridgeError):
                            acp.run('Preserve existing work')
                self.assertEqual(prompts, [[{'type': 'text', 'text': 'Preserve existing work'}]])
                endings = [call.args[0]['part']['reason'] for call in emit.call_args_list
                           if call.args[0].get('type') == 'step_finish']
                self.assertEqual(endings, ['max_tokens'] if incomplete else [])

    def test_adaptive_reasoning_only_uses_one_checked_continuation_in_place(self):
        for agent, stop, second, emits_answer, allowed, calls, code in (
            ("opencode", "max_tokens", "end_turn", True, True, 2, 0),
            ("dsh", "max_tokens", "max_tokens", False, True, 2, 2),
            ("kimi", "end_turn", "end_turn", True, True, 2, 0),
            ("dsh", "end_turn", "end_turn", False, True, 2, 0),
            ("qwen", "end_turn", "end_turn", True, True, 2, 0),
            ("codex", "end_turn", "end_turn", True, True, 2, 0),
            ("dsh", "max_tokens", "", False, False, 1, 2),
            ("qwen", "max_tokens", "", False, True, 1, 2),
            ("kimi", "max_tokens", "", False, True, 1, 2),
        ):
            with self.subTest(agent=agent, stop=stop, allowed=allowed), TemporaryDirectory() as folder:
                acp = bridge.AcpBridge([], folder, agent, "readonly")
                prompts = []

                def request(method, params):
                    if method == "initialize":
                        return {"protocolVersion": 1}
                    if method == "session/new":
                        return {"sessionId": "native"}
                    self.assertEqual(method, "session/prompt")
                    self.assertEqual(params["sessionId"], "native")
                    prompts.append(params["prompt"][0]["text"])
                    if len(prompts) == 1 or not emits_answer:
                        for event, text in [("agent_thought_chunk", "work"), ("agent_message_chunk", ""),
                                            ("agent_thought_chunk", "ing")]:
                            acp._update({"sessionUpdate": event, "content": {"type": "text", "text": text}})
                    else:
                        acp._update({"sessionUpdate": "agent_message_chunk",
                                     "content": {"type": "text", "text": "The floor plan is ready."}})
                    return {"stopReason": stop if len(prompts) == 1 else second,
                            "_meta": {"soduwork": {"outputLimit": True}}}

                control = Mock(side_effect=lambda _path, msg: {"continue": allowed}
                               if msg["stage"] == "answer-continuation" else {"requested": False})
                acp.access.channel = {"token": "fixture"}
                with patch.object(acp, "start"), patch.object(acp, "request", side_effect=request), \
                        patch.object(acp.access, "apply"), patch.object(acp.access, "call", control), \
                        patch.object(bridge.opencode_model_selection, "apply_model"), \
                        patch.object(bridge.qwen_runtime, "apply_model"), patch.object(bridge, "_emit") as emit:
                    self.assertEqual(acp.run("Make a floor plan with the chosen defaults."), code)
                self.assertEqual(len(prompts), calls)
                if second == "end_turn" and not emits_answer and calls == 2:
                    self.assertIn({"type": "step_finish", "part": {"reason": "reasoning_only"}},
                                  [c.args[0] for c in emit.call_args_list])
                if calls == 2:
                    self.assertEqual(prompts[1], bridge._ANSWER_CONTINUATION)
                    self.assertNotIn(prompts[0], prompts[1])
                thoughts = [call.args[0]["part"] for call in emit.call_args_list
                            if call.args[0].get("type") == "reasoning"]
                self.assertEqual(len({p["streamId"] for p in thoughts[:3]}), 1)

    def test_only_a_confirmed_kimi_answer_can_start_a_fresh_reasoning_step(self):
        for choice, more_tool, expected in [("default", False, 2), (None, False, 1), ("default", True, 1)]:
            with self.subTest(choice=choice, more_tool=more_tool), TemporaryDirectory() as folder:
                acp = bridge.AcpBridge([], folder, "kimi", "readonly")
                prompts = []
                def request(method, params):
                    if method == "initialize":
                        return {"protocolVersion": 1}
                    if method == "session/new":
                        return {"sessionId": "native"}
                    prompts.append(params["prompt"][0]["text"])
                    if len(prompts) == 2:
                        acp._update({"sessionUpdate": "agent_message_chunk", "content": "A draft."})
                        return {"stopReason": "end_turn"}
                    acp._update({"sessionUpdate": "tool_call", "toolCallId": "q",
                                 "title": "AskUserQuestion", "status": "in_progress"})
                    acp._incoming({"id": 7, "method": "session/request_permission", "params": {
                        "toolCall": {"title": "AskUserQuestion", "toolCallId": "q"},
                        "options": [{"optionId": "default", "kind": "allow_once", "name": "Choose for me"}]}})
                    acp._update({"sessionUpdate": "tool_call_update", "toolCallId": "q", "status": "completed"})
                    if more_tool:
                        acp._update({"sessionUpdate": "tool_call", "toolCallId": "other",
                                     "title": "Write", "status": "completed"})
                    acp._update({"sessionUpdate": "agent_thought_chunk", "content": "Planning."})
                    return {"stopReason": "max_tokens"}

                def control(path, msg):
                    if path == "/request":
                        return {"decision": "answer" if choice else "deny", "optionId": choice}
                    return {"continue": True} if msg["stage"] == "answer-continuation" else {}
                acp.access.channel = {"token": "fixture"}
                with patch.object(acp, "start"), patch.object(acp, "request", side_effect=request), \
                        patch.object(acp, "send"), patch.object(acp.access, "apply"), \
                        patch.object(acp.access, "call", side_effect=control), patch.object(bridge, "_emit"):
                    self.assertEqual(acp.run("Make a plan"), 0 if expected == 2 else 2)
                self.assertEqual(len(prompts), expected)

    def test_answer_continuation_budget_follows_the_live_round_and_owner(self):
        from app.services import access_transition
        policy = {"policyHash": "original"}
        run = {"conversationMode": "adaptive", "state": "running", "round": 2,
               "cliSid": "native", "accessPolicy": policy}
        ask = {"stage": "answer-continuation", "sessionId": "native"}
        with patch.dict(access_transition._RUNS, {"fixture": run}), \
                patch.object(access_transition, "_save_meta") as save:
            for key, value in [("queue", ["Another request"]), ("stopping", True),
                               ("permissionDenied", True), ("pendingPermissions", ["a"]),
                               ("cliSid", "replaced"), ("state", "done"),
                               ("_accessTransition", {"phase": "waiting"}), ("accessPolicy", {"policyHash": "new"})]:
                with self.subTest(key=key), patch.dict(run, {key: value}):
                    self.assertFalse(access_transition.control("fixture", policy, ask)["continue"])
            self.assertTrue(access_transition.control("fixture", policy, ask)["continue"])
            self.assertFalse(access_transition.control("fixture", policy, ask)["continue"])
            save.assert_called_once_with("fixture")
            run["round"] = 3
            self.assertTrue(access_transition.control("fixture", policy, ask)["continue"])

    def test_dsh_output_recovery_is_bounded_and_keeps_the_original_session(self):
        compacted = 'Compacted 4 history items (~32000 tokens).'
        for agent, reasons, tool_status, compact_reply, resumes, succeeds in [
            ('dsh', ['max_tokens', 'end_turn'], None, None, 1, True),
            ('dsh', ['max_tokens', 'max_tokens'], None, None, 1, False),
            ('dsh', ['max_tokens', 'max_tokens', 'end_turn'], None, compacted, 2, True),
            ('dsh', ['max_tokens'] * 3, None, compacted, 2, False),
            ('dsh', ['max_tokens'] * 2, None, 'No compactable history yet.', 1, False),
            ('dsh', ['max_tokens'] * 2, None, '⚠ Compaction cancelled.', 1, False),
            ('dsh', ['max_tokens'], 'in_progress', compacted, 0, False),
            ('dsh', ['max_tokens'], 'pending', compacted, 0, False),
            ('qwen', ['max_tokens'], None, None, 0, False),
        ]:
            with self.subTest(agent=agent, reasons=reasons, tool_status=tool_status, compact_reply=compact_reply), \
                    TemporaryDirectory() as folder:
                acp = bridge.AcpBridge([], folder, agent, 'workspace')
                seen = []
                stops = iter(reasons)

                def request(method, params):
                    if method == 'initialize':
                        return {'protocolVersion': 1}
                    if method == 'session/new':
                        if compact_reply is not None:
                            acp._update({'sessionUpdate': 'available_commands_update',
                                         'availableCommands': [{'name': 'compact'}]})
                        return {'sessionId': 'existing-tools'}
                    self.assertEqual(method, 'session/prompt')
                    seen.append(params)
                    if params['prompt'][0]['text'] == '/compact':
                        acp._update({'sessionUpdate': 'agent_message_chunk',
                                     'content': {'type': 'text', 'text': compact_reply}})
                        return {'stopReason': 'end_turn'}
                    if tool_status:
                        acp._update({'sessionUpdate': 'tool_call', 'toolCallId': 'running-tool',
                                     'title': 'Unsettled fixture', 'status': tool_status})
                    return {'stopReason': next(stops)}

                with patch.object(acp, 'start'), patch.object(acp, 'request', side_effect=request), \
                        patch.object(acp.access, 'apply'), \
                        patch.object(bridge.qwen_runtime, 'apply_model'), patch.object(bridge, '_emit') as emit:
                    if succeeds:
                        self.assertEqual(acp.run('Original synthetic task'), 0)
                    elif agent == 'dsh':
                        self.assertEqual(acp.run('Original synthetic task'), 2)
                    else:
                        with self.assertRaises(bridge.BridgeError):
                            acp.run('Original synthetic task')
                self.assertEqual({p['sessionId'] for p in seen}, {'existing-tools'})
                texts = [p['prompt'][0]['text'] for p in seen]
                expected = ['Original synthetic task'] + [bridge._DSH_OUTPUT_CONTINUATION] * resumes
                if compact_reply is not None and resumes:
                    expected.insert(2, '/compact')
                self.assertEqual(texts, expected)
                if agent == 'dsh':
                    finish_reasons = [call.args[0]['part']['reason'] for call in emit.call_args_list
                                      if call.args[0].get('type') == 'step_finish'
                                      and not call.args[0].get('contextOnly')]
                    self.assertEqual(finish_reasons, [
                        'stop' if reason == 'end_turn' else reason for reason in reasons])
                    self.assertFalse(any(call.args[0].get('error')
                                         for call in emit.call_args_list))
                if compact_reply:
                    self.assertNotIn(compact_reply, str(emit.call_args_list))

    def test_task_owned_recovery_does_not_multiply_retries_across_bridge_restarts(self):
        with TemporaryDirectory() as folder, patch.dict(bridge.os.environ, {
                bridge._TASK_OUTPUT_RECOVERY_ENV: '1'}):
            # Each new bridge attaches to the same native session. Neither an
            # output limit nor an available compact command grants extra tries.
            for _attempt in range(3):
                acp = bridge.AcpBridge([], folder, 'dsh', 'workspace', session_id='saved-task')
                prompts = []

                def request(method, params):
                    if method == 'initialize':
                        return {'protocolVersion': 1, 'agentCapabilities': {'loadSession': True}}
                    self.assertEqual(params['sessionId'], 'saved-task')
                    if method == 'session/load':
                        acp.dsh_can_compact = True
                        return {}
                    self.assertEqual(method, 'session/prompt')
                    prompts.append(params['prompt'][0]['text'])
                    return {'stopReason': 'max_tokens'}

                with patch.object(acp, 'start'), patch.object(acp, 'request', side_effect=request), \
                        patch.object(acp.access, 'apply'), patch.object(bridge, '_emit') as emit, \
                        patch.object(acp, '_compact_dsh_history') as compact:
                    self.assertEqual(acp.run('Continue the retained task'), 2)
                compact.assert_not_called()
                self.assertEqual(prompts, ['Continue the retained task'])
                self.assertEqual([call.args[0]['part']['reason'] for call in emit.call_args_list
                                  if call.args[0].get('type') == 'step_finish'], ['max_tokens'])
                self.assertFalse(any(call.args[0].get('error') for call in emit.call_args_list))

    def test_task_owned_recovery_requires_the_exact_host_flag(self):
        with TemporaryDirectory() as folder:
            for value in ('', '0', 'true', 'yes', '1 ', '1'):
                with self.subTest(value=value), patch.dict(bridge.os.environ, {
                        bridge._TASK_OUTPUT_RECOVERY_ENV: value}):
                    acp = bridge.AcpBridge([], folder, 'dsh', 'workspace')
                    self.assertEqual(acp.task_output_recovery_owned, value == '1')

    def test_task_recovery_control_is_not_exposed_to_native_agent_tools(self):
        with TemporaryDirectory() as folder, patch.dict(bridge.os.environ, {
                bridge._TASK_OUTPUT_RECOVERY_ENV: '1'}):
            acp = bridge.AcpBridge(['synthetic-agent'], folder, 'dsh', 'workspace')
            with patch.object(bridge.subprocess, 'Popen') as spawn, \
                    patch.object(bridge, 'OwnedProcessGroup'), patch.object(bridge.threading, 'Thread'):
                acp.start()
            self.assertTrue(acp.task_output_recovery_owned)
            self.assertNotIn(bridge._TASK_OUTPUT_RECOVERY_ENV, spawn.call_args.kwargs['env'])

    def test_task_owned_recovery_never_masks_a_protocol_or_context_failure(self):
        with TemporaryDirectory() as folder, patch.dict(bridge.os.environ, {
                bridge._TASK_OUTPUT_RECOVERY_ENV: '1'}):
            for error in ('Connection closed', 'context_length_exceeded'):
                with self.subTest(error=error):
                    acp = bridge.AcpBridge([], folder, 'dsh', 'workspace')
                    prompts = []

                    def request(method, params):
                        if method == 'initialize':
                            return {'protocolVersion': 1}
                        if method == 'session/new':
                            return {'sessionId': 'saved-task'}
                        prompts.append(params['prompt'])
                        raise bridge.BridgeError(error)

                    with patch.object(acp, 'start'), patch.object(acp, 'request', side_effect=request), \
                            patch.object(acp.access, 'apply'), patch.object(bridge, '_emit') as emit:
                        with self.assertRaisesRegex(bridge.BridgeError, error):
                            acp.run('Continue the retained task')
                    self.assertEqual(len(prompts), 1)
                    self.assertFalse(any(call.args[0].get('type') == 'step_finish'
                                         for call in emit.call_args_list))

    def test_dsh_unexecuted_preview_allows_one_continuation_in_the_saved_session(self):
        with TemporaryDirectory() as folder:
            acp = bridge.AcpBridge([], folder, 'dsh', 'workspace', session_id='saved-tools')
            methods, prompts = [], []

            def request(method, params):
                methods.append(method)
                if method == 'initialize':
                    return {'protocolVersion': 1, 'agentCapabilities': {'loadSession': True}}
                self.assertEqual(params['sessionId'], 'saved-tools')
                if method == 'session/load':
                    return {}
                self.assertEqual(method, 'session/prompt')
                prompts.append(params['prompt'][0]['text'])
                if len(prompts) == 1:
                    acp._update({'sessionUpdate': 'tool_call', 'toolCallId': 'completed-edit',
                                 'title': 'Completed edit', 'status': 'in_progress'})
                    acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'completed-edit',
                                 'status': 'completed'})
                    acp._update({'sessionUpdate': 'tool_call', 'toolCallId': 'partial-edit',
                                 'title': 'Partial edit', 'status': 'pending',
                                 'rawInput': {'path': 'synthetic.txt'}})
                    self.assertTrue(acp.transition.busy())
                    acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'partial-edit',
                                 'status': 'failed', '_meta': {'soduwork': {
                                     'toolOutcome': 'not-executed', 'reason': 'output-limit'}}})
                    self.assertFalse(acp.transition.busy())
                    return {'stopReason': 'max_tokens'}
                self.assertEqual(len(prompts), 2, 'Only the saved-session continuation may follow')
                self.assertEqual(acp.transition.tools['completed-edit'], 'completed')
                self.assertEqual(acp.transition.tools['partial-edit'], 'failed')
                return {'stopReason': 'end_turn'}

            with patch.object(acp, 'start'), patch.object(acp, 'request', side_effect=request), \
                    patch.object(acp.access, 'apply'), patch.object(bridge, '_emit') as emit:
                self.assertEqual(acp.run('Original synthetic task'), 0)
            self.assertEqual(methods, ['initialize', 'session/load', 'session/prompt', 'session/prompt'])
            self.assertEqual(prompts, ['Original synthetic task', bridge._DSH_OUTPUT_CONTINUATION])
            events = [call.args[0] for call in emit.call_args_list]
            endings = [event for event in events if event.get('type') == 'tool_execution_end']
            self.assertEqual(len(endings), 2)
            preview = next(event for event in endings if event['toolCallId'] == 'partial-edit')
            self.assertEqual(preview['state'], 'cancelled')
            self.assertEqual(preview['cancelReason'], 'output-limit')
            self.assertIs(preview['isError'], False)
            self.assertEqual([event['part']['reason'] for event in events
                              if event.get('type') == 'step_finish'], ['max_tokens', 'stop'])

    def test_dsh_started_tool_rejects_unexecuted_marker_and_blocks_continuation(self):
        for statuses in (('in_progress',), ('pending', 'in_progress'),
                         ('in_progress', 'pending')):
            with self.subTest(statuses=statuses), TemporaryDirectory() as folder:
                acp = bridge.AcpBridge([], folder, 'dsh', 'workspace')
                prompts = []

                def request(method, params):
                    if method == 'initialize':
                        return {'protocolVersion': 1}
                    if method == 'session/new':
                        return {'sessionId': 'running-tools'}
                    self.assertEqual(method, 'session/prompt')
                    prompts.append(params['prompt'][0]['text'])
                    self.assertEqual(len(prompts), 1, 'A started tool must block automatic continuation')
                    for index, status in enumerate(statuses):
                        acp._update({'sessionUpdate': 'tool_call' if index == 0 else 'tool_call_update',
                                     'toolCallId': 'running-edit', 'status': status})
                    acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'running-edit',
                                 'status': 'failed', '_meta': {'soduwork': {
                                     'toolOutcome': 'not-executed', 'reason': 'output-limit'}}})
                    self.assertTrue(acp.transition.busy())
                    self.assertEqual(acp.transition.tools['running-edit'], statuses[-1])
                    return {'stopReason': 'max_tokens'}

                with patch.object(acp, 'start'), patch.object(acp, 'request', side_effect=request), \
                        patch.object(acp.access, 'apply'), patch.object(bridge, '_emit') as emit:
                    self.assertEqual(acp.run('Original synthetic task'), 2)
                self.assertEqual(prompts, ['Original synthetic task'])
                self.assertFalse(any(call.args[0].get('type') == 'tool_execution_end'
                                     for call in emit.call_args_list))

    def test_only_known_pending_dsh_previews_receive_output_limit_cancellation(self):
        marker = {'soduwork': {'toolOutcome': 'not-executed', 'reason': 'output-limit'}}
        cases = [
            ('dsh', 'pending', None),
            ('dsh', 'pending', {'soduwork': {'toolOutcome': 'not-executed', 'reason': 'other'}}),
            ('dsh', 'pending', {'soduwork': {'toolOutcome': 'failed', 'reason': 'output-limit'}}),
            ('dsh', 'pending', {'soduwork': 'not-executed'}),
            ('dsh', 'pending', 'not-executed'),
            ('dsh', None, marker),
            ('dsh', 'completed', marker),
            ('qwen', 'pending', marker),
            ('codex-harness', 'pending', marker),
            ('opencode', 'pending', marker),
        ]
        for agent, previous, metadata in cases:
            with self.subTest(agent=agent, previous=previous, metadata=metadata), TemporaryDirectory() as folder:
                acp = bridge.AcpBridge([], folder, agent, 'workspace')
                with patch.object(bridge, '_emit') as emit:
                    if previous:
                        acp._update({'sessionUpdate': 'tool_call', 'toolCallId': 'untrusted-preview',
                                     'status': previous})
                    acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'untrusted-preview',
                                 'status': 'failed', '_meta': metadata})
                endings = [call.args[0] for call in emit.call_args_list
                           if call.args[0].get('type') == 'tool_execution_end']
                if agent == 'dsh' and metadata == marker and previous in (None, 'completed'):
                    self.assertEqual(endings, [])
                    self.assertEqual(acp.transition.tools.get('untrusted-preview'), previous)
                    continue
                self.assertEqual(len(endings), 1)
                self.assertIs(endings[0]['isError'], True)
                self.assertNotIn('cancelReason', endings[0])
                self.assertNotEqual(endings[0].get('state'), 'cancelled')

    def test_dsh_duplicate_marker_and_reused_tool_ids_preserve_each_execution(self):
        with TemporaryDirectory() as folder:
            acp = bridge.AcpBridge([], folder, 'dsh', 'workspace')
            marker = {'sessionUpdate': 'tool_call_update', 'toolCallId': 'reused-tool',
                      'status': 'failed', '_meta': {'soduwork': {
                          'toolOutcome': 'not-executed', 'reason': 'output-limit'}}}
            with patch.object(bridge, '_emit') as emit:
                acp._update({'sessionUpdate': 'tool_call', 'toolCallId': 'reused-tool',
                             'status': 'in_progress'})
                acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'reused-tool',
                             'status': 'completed'})
                acp._update({'sessionUpdate': 'tool_call', 'toolCallId': 'reused-tool',
                             'status': 'pending'})
                acp._update(marker)
                acp._update(marker)
                self.assertFalse(acp.transition.busy())
                acp._update({'sessionUpdate': 'tool_call', 'toolCallId': 'reused-tool',
                             'status': 'in_progress'})
                self.assertTrue(acp.transition.busy())
                acp._update(marker)
                self.assertTrue(acp.transition.busy())
                acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'reused-tool',
                             'status': 'failed'})
                acp._update(marker)
            endings = [call.args[0] for call in emit.call_args_list
                       if call.args[0].get('type') == 'tool_execution_end']
            self.assertEqual(len(endings), 3, 'Duplicate and conflicting markers must emit no terminal event')
            self.assertIs(endings[0]['isError'], False)
            self.assertNotIn('cancelReason', endings[0])
            self.assertEqual(endings[1]['cancelReason'], 'output-limit')
            self.assertIs(endings[1]['isError'], False)
            self.assertIs(endings[2]['isError'], True)
            self.assertNotIn('cancelReason', endings[2])

    def test_dsh_later_real_failure_overrides_an_earlier_discard_marker(self):
        for starts_late in (False, True):
            with self.subTest(starts_late=starts_late), TemporaryDirectory() as folder:
                acp = bridge.AcpBridge([], folder, 'dsh', 'workspace')
                with patch.object(bridge, '_emit') as emit:
                    acp._update({'sessionUpdate': 'tool_call', 'toolCallId': 'late-failure',
                                 'status': 'pending'})
                    acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'late-failure',
                                 'status': 'failed', '_meta': {'soduwork': {
                                     'toolOutcome': 'not-executed', 'reason': 'output-limit'}}})
                    if starts_late:
                        acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'late-failure',
                                     'status': 'in_progress'})
                        self.assertTrue(acp.transition.busy())
                    acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'late-failure',
                                 'status': 'failed', 'content': [
                                     {'type': 'content', 'content': {'type': 'text', 'text': 'Real execution failed'}}]})
                endings = [call.args[0] for call in emit.call_args_list
                           if call.args[0].get('type') == 'tool_execution_end']
                self.assertEqual(len(endings), 2)
                self.assertEqual(endings[0]['cancelReason'], 'output-limit')
                self.assertIs(endings[1]['isError'], True)
                self.assertNotIn('cancelReason', endings[1])
                self.assertIn('Real execution failed', endings[1]['result'])

    def test_dsh_discarded_preview_does_not_fail_a_pending_permission_change(self):
        for started in (False, True):
            with self.subTest(started=started), TemporaryDirectory() as folder:
                acp = bridge.AcpBridge([], folder, 'dsh', 'workspace', session_id='saved-tools')
                acp.access.channel = {}
                acp.transition.cancel_sent = True
                acp.transition.requested = 'change-1'
                terminal = {'sessionUpdate': 'tool_call_update', 'toolCallId': 'late-tool', 'status': 'failed'}
                if not started:
                    terminal['_meta'] = {'soduwork': {'toolOutcome': 'not-executed', 'reason': 'output-limit'}}
                with patch.object(bridge, '_emit'), patch.object(acp.access, 'call',
                        return_value={'requested': True, 'id': 'change-1'}) as control:
                    acp._update({'sessionUpdate': 'tool_call', 'toolCallId': 'late-tool',
                                 'status': 'in_progress' if started else 'pending'})
                    acp._update(terminal)
                    self.assertFalse(acp.transition.busy())
                    self.assertEqual(acp.transition.failed_after_cancel, {'late-tool'} if started else set())
                    self.assertEqual(acp.transition.complete({'stopReason': 'cancelled'}), not started)
                self.assertEqual(control.call_args.args[1]['stage'], 'failed' if started else 'ready')

    def test_dsh_native_failure_discards_only_unadmitted_pending_previews(self):
        node = shutil.which('node')
        if not node:
            self.skipTest('Node is unavailable')
        loader = Path(__file__).parent / 'app/services/dsh_acp_settlement.mjs'
        script = r'''
import assert from 'node:assert/strict';
const {discardedPreviewUpdates, transformBridgeSource} = await import(process.argv[1]);
const projection = {toolCalls: new Map([
  ['preview', {callId:'preview', status:'pending'}],
  ['running', {callId:'running', status:'in_progress'}],
  ['later-delta', {callId:'later-delta', status:'pending'}],
  ['done', {callId:'done', status:'completed'}],
  ['failed', {callId:'failed', status:'failed'}],
]), soduworkStartedTools: new Set(['running','later-delta'])};
for (const [kind, reason] of [['error','model-error'],['max-tokens','output-limit']]) {
  const updates = discardedPreviewUpdates(projection, {kind,error:{message:'Original model failure'}});
  assert.deepEqual(updates, [{sessionUpdate:'tool_call_update',toolCallId:'preview',status:'failed',
    _meta:{soduwork:{toolOutcome:'not-executed',reason}}}]);
  assert.equal(projection.toolCalls.get('later-delta').status,'pending');
  assert.ok(projection.soduworkStartedTools.has('later-delta'));
}
for (const kind of ['completed','cancelled','interrupted',undefined]) {
  assert.deepEqual(discardedPreviewUpdates(projection,{kind}),[]);
}
for (const version of ['0.4.40','0.4.41','unreviewed']) {
  assert.throws(()=>transformBridgeSource('unreviewed upstream source',version),/unsupported/);
}
'''
        result = subprocess.run([node, '--input-type=module', '-e', script, loader.resolve().as_uri()],
                                capture_output=True, text=True, timeout=15, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_dsh_model_error_marker_preserves_the_original_failure_without_a_new_prompt(self):
        with TemporaryDirectory() as folder:
            acp = bridge.AcpBridge([], folder, 'dsh', 'workspace')
            prompts = []

            def request(method, params):
                if method == 'initialize':
                    return {'protocolVersion': 1}
                if method == 'session/new':
                    return {'sessionId': 'failed-preview-session'}
                self.assertEqual(method, 'session/prompt')
                prompts.append(params['prompt'])
                acp._update({'sessionUpdate': 'tool_call', 'toolCallId': 'preview',
                             'title': 'Write file', 'status': 'pending'})
                acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'preview',
                             'status': 'failed', '_meta': {'soduwork': {
                                 'toolOutcome': 'not-executed', 'reason': 'model-error'}}})
                raise bridge.BridgeError('Original synthetic model stream failure')

            with patch.object(acp, 'start'), patch.object(acp, 'request', side_effect=request), \
                    patch.object(acp.access, 'apply'), patch.object(bridge, '_emit') as emit:
                with self.assertRaisesRegex(bridge.BridgeError, '^Original synthetic model stream failure$'):
                    acp.run('Synthetic task')
            self.assertEqual(len(prompts), 1)
            endings = [call.args[0] for call in emit.call_args_list
                       if call.args[0].get('type') == 'tool_execution_end']
            self.assertEqual(len(endings), 1)
            self.assertEqual(endings[0]['state'], 'cancelled')
            self.assertEqual(endings[0]['cancelReason'], 'model-error')
            self.assertIs(endings[0]['isError'], False)
            self.assertFalse(acp.transition.busy())

    def test_model_error_marker_never_settles_started_or_untrusted_tools(self):
        marker = {'soduwork': {'toolOutcome': 'not-executed', 'reason': 'model-error'}}
        for statuses in (('in_progress',), ('pending', 'in_progress'), ('in_progress', 'pending'),
                         ('completed',), ()):
            with self.subTest(statuses=statuses), TemporaryDirectory() as folder:
                acp = bridge.AcpBridge([], folder, 'dsh', 'workspace')
                with patch.object(bridge, '_emit') as emit:
                    for index, status in enumerate(statuses):
                        acp._update({'sessionUpdate': 'tool_call' if index == 0 else 'tool_call_update',
                                     'toolCallId': 'admitted', 'status': status})
                    acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'admitted',
                                 'status': 'failed', '_meta': marker})
                endings = [call.args[0] for call in emit.call_args_list
                           if call.args[0].get('type') == 'tool_execution_end']
                self.assertEqual(endings, [])
                self.assertEqual(acp.transition.tools.get('admitted'), statuses[-1] if statuses else None)
                if 'in_progress' in statuses:
                    self.assertTrue(acp.transition.busy())
        for agent in ('qwen', 'kimi', 'codex-harness', 'opencode'):
            with self.subTest(agent=agent), TemporaryDirectory() as folder:
                acp = bridge.AcpBridge([], folder, agent, 'workspace')
                with patch.object(bridge, '_emit') as emit:
                    acp._update({'sessionUpdate': 'tool_call', 'toolCallId': 'foreign', 'status': 'pending'})
                    acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'foreign',
                                 'status': 'failed', '_meta': marker})
                ending = next(call.args[0] for call in emit.call_args_list
                              if call.args[0].get('type') == 'tool_execution_end')
                self.assertIs(ending['isError'], True)
                self.assertNotIn('cancelReason', ending)

    def test_dsh_model_error_discard_cannot_hide_a_later_real_tool_failure(self):
        for starts_late in (False, True):
            with self.subTest(starts_late=starts_late), TemporaryDirectory() as folder:
                acp = bridge.AcpBridge([], folder, 'dsh', 'workspace')
                with patch.object(bridge, '_emit') as emit:
                    acp._update({'sessionUpdate': 'tool_call', 'toolCallId': 'late', 'status': 'pending'})
                    acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'late', 'status': 'failed',
                                 '_meta': {'soduwork': {'toolOutcome': 'not-executed', 'reason': 'model-error'}}})
                    if starts_late:
                        acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'late', 'status': 'in_progress'})
                    acp._update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'late', 'status': 'failed'})
                endings = [call.args[0] for call in emit.call_args_list
                           if call.args[0].get('type') == 'tool_execution_end']
                self.assertEqual(len(endings), 2)
                self.assertEqual(endings[0]['cancelReason'], 'model-error')
                self.assertIs(endings[1]['isError'], True)
                self.assertNotIn('cancelReason', endings[1])
                self.assertNotIn('late', acp.transition.discarded_tools)

    def test_real_bridge_entry_emits_failure_and_always_closes(self):
        args = SimpleNamespace(agent=["fixture"], cwd="fixture", agent_name="dsh",
                               permission="workspace", session="", terminal=False)
        agent = Mock(agent_name="dsh")
        agent.run.side_effect = bridge.BridgeError(self.raw)
        output = io.StringIO()
        with patch.object(bridge, "_parse", return_value=args), \
                patch.object(bridge, "_utf8_stdio"), \
                patch.object(bridge, "AcpBridge", return_value=agent), \
                patch.object(bridge.sys, "stdin", io.StringIO("synthetic")), \
                patch.object(bridge.sys, "stdout", output):
            code = bridge.main()
        self.assertEqual(code, 2)
        event = json.loads(output.getvalue())
        self.assertEqual(event["error"]["name"], "AcpBridgeError")
        self.assertEqual(event["error"]["message"], bridge._friendly_bridge_error("dsh", self.raw))
        agent.run.assert_called_once_with("synthetic")
        agent.close.assert_called_once_with()

    def test_dsh_output_limit_entry_returns_two_without_an_adapter_error(self):
        with TemporaryDirectory() as folder:
            args = SimpleNamespace(agent=['fixture'], cwd=folder, agent_name='dsh',
                                   permission='workspace', session='', terminal=False)
            acp = bridge.AcpBridge([], folder, 'dsh', 'workspace')

            def request(method, _params):
                if method == 'initialize':
                    return {'protocolVersion': 1}
                if method == 'session/new':
                    return {'sessionId': 'output-limit-session'}
                self.assertEqual(method, 'session/prompt')
                return {'stopReason': 'max_tokens'}

            output = io.StringIO()
            with patch.object(bridge, '_parse', return_value=args), \
                    patch.object(bridge, '_utf8_stdio'), \
                    patch.object(bridge, 'AcpBridge', return_value=acp), \
                    patch.object(bridge.sys, 'stdin', io.StringIO('synthetic')), \
                    patch.object(bridge.sys, 'stdout', output), \
                    patch.object(acp, 'start'), patch.object(acp, 'request', side_effect=request), \
                    patch.object(acp.access, 'apply'), patch.object(acp, 'close', wraps=acp.close) as close:
                self.assertEqual(bridge.main(), 2)
            events = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertFalse(any(event.get('error') for event in events))
            self.assertEqual([event['part']['reason'] for event in events
                              if event.get('type') == 'step_finish'], ['max_tokens', 'max_tokens'])
            close.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
