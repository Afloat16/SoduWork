"""Desktop RPC isolation, cancellation ordering and bounded control capacity."""
import asyncio
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import AsyncMock, patch

from app.services import agent_setup, ai_local, local_stream, runner_admission
from app.services import runner_local_rpc as rpc
from runner_main import LOCAL_RPC_PREFIX, Runner


class LocalRpcTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.replies = {}
        self.changed = asyncio.Event()
        self.loop = asyncio.get_running_loop()
        self.server = None

    def write(self, blob):
        self.assertTrue(blob.startswith(LOCAL_RPC_PREFIX))
        packet = json.loads(blob[len(LOCAL_RPC_PREFIX):])
        self.loop.call_soon_threadsafe(self.record, packet)

    def record(self, packet):
        self.replies[packet["id"]] = packet
        self.changed.set()

    def create(self, dispatch):
        self.server = rpc.Server(dispatch, self.write, LOCAL_RPC_PREFIX)
        return self.server

    async def reply(self, identity):
        async with asyncio.timeout(3):
            while identity not in self.replies:
                self.changed.clear()
                if identity not in self.replies:
                    await self.changed.wait()
        return self.replies[identity]

    async def asyncTearDown(self):
        if self.server:
            await self.server.close()

    def runner(self):
        machine = Runner.__new__(Runner)
        machine._admission = runner_admission.AdmissionQueue()
        machine._admission_wake = asyncio.Event()
        machine._ensure_admission_loop = lambda: None
        machine._drop_message_transfers = AsyncMock()
        return machine

    async def test_local_absence_query_counts_dispatch_waiting_before_admission(self):
        from app.services.dispatch_identity import execution_ref
        machine = self.runner()
        machine._dispatching_refs = set()
        machine.boot_id = "fixture"
        async def dispatch(message):
            if message["op"] == "job.dispatch":
                return {"ok": False, "error": "Rejected before admission"}
            return await machine._local_rpc_dispatch(message)
        server = self.create(dispatch)
        machine._pending_rpc_requests = server.workers.pending
        gate = server.semaphores["work"] = asyncio.Semaphore(0)
        ref = execution_ref("fixture-waiting")
        query = {"op": "job.has", "ref": ref, "admissionKey": "dispatch:" + ref}
        await server.submit("first", {"op": "job.dispatch", "dispatchId": "fixture-waiting"})
        self.assertNotIn("localWorkPending", (await machine._job(query))["data"])
        await server.submit("blocked", {**query, "checkPendingWork": True})
        blocked = (await self.reply("blocked"))["result"]["data"]
        self.assertTrue(blocked["has"])
        self.assertTrue(blocked["inflight"])
        self.assertFalse(blocked["persisted"])
        self.assertTrue(blocked["localWorkPending"])
        gate.release()
        await asyncio.gather(*server.tasks)
        await server.submit("finished", {**query, "checkPendingWork": True})
        finished = (await self.reply("finished"))["result"]["data"]
        self.assertFalse(finished["localWorkPending"])
        self.assertFalse(finished["has"])

    async def test_image_receipts_run_on_the_local_query_lane_with_the_runner_store(self):
        server = self.create(self.runner()._local_rpc_dispatch)
        request = {"op": "runtime.history.imageReceipts", "ref": "synthetic-local-chat",
                   "revision": 4, "calls": [{"callId": "read-1", "path": "/synthetic.png"}]}
        receipt = {"ref": request["ref"], "revision": 4, "callIds": ["read-1"]}
        with patch("app.services.local_base._STORE", "/trusted/runner/local-runs"), \
                patch("app.services.codex_image_history.lookup", return_value=receipt) as lookup:
            await server.submit("lookup", request)
            self.assertEqual((await self.reply("lookup"))["result"], {"ok": True, "data": receipt})
            root, forwarded = lookup.call_args.args
            self.assertEqual(root, "/trusted/runner/local-runs")
            self.assertTrue(forwarded["_localParent"])
            self.assertEqual(forwarded["calls"], request["calls"])

    async def test_session_permission_contract_remains_available_during_cli_discovery(self):
        from app.services import access_policy
        server = self.create(self.runner()._local_rpc_dispatch)
        gate = server.semaphores["probe"] = asyncio.Semaphore(0)
        for agent in sorted(access_policy.ACP_AGENTS | access_policy.REQUEST_AGENTS):
            with self.subTest(agent=agent), patch.object(agent_setup, "detect", return_value={"installed": True}) as detect:
                request = {"op": "runtime.detect", "key": agent}
                await server.submit(agent + "-discovery", request)
                try:
                    await server.submit(agent + "-access", {**request, "accessControlOnly": True})
                    reply = (await self.reply(agent + "-access"))["result"]
                    spec = access_policy.AGENTS[agent]["runner"]
                    model_fields = {field: spec[field] for field in (
                        "managedProvider", "vendorModels", "managedReasoning", "managedReasoningModels") if field in spec}
                    self.assertEqual(reply, {"ok": True, "data": {
                        "accessControl": access_policy.capability(agent), **model_fields}})
                    detect.assert_not_called()
                finally:
                    gate.release()
                    await self.reply(agent + "-discovery")
                    await gate.acquire()
                detect.assert_called_once_with(agent, has_model=True)

    async def test_only_local_desktop_can_inspect_and_answer_its_requests(self):
        machine = self.runner()
        ref = "isolated-approval"
        permission = {"requestId": "fixture", "arguments": {"content": "approval details"}}
        data = {"ok": True, "pendingPermissions": [permission], "access": {"pendingPermissions": [permission]}}
        with patch.dict(ai_local._RUNS, {ref: {"eventDestination": "local"}}), \
                patch.object(ai_local, "session_sync", return_value=data), \
                patch.object(local_stream, "authorization_required_sync", return_value=False), \
                patch("app.services.access_broker.respond", return_value={"ok": True}) as respond:
            read = {"op": "job.session", "ref": ref}
            decision = {"op": "job.permission", "ref": ref, "requestId": "fixture",
                        "policyRevision": 1, "decision": "once"}
            remote = await machine._job(read)
            self.assertEqual(remote["data"]["pendingPermissions"], [])
            self.assertEqual(remote["data"]["access"]["pendingPermissions"], [])
            self.assertFalse((await machine._job(decision))["ok"])
            respond.assert_not_called()
            local = await machine._local_rpc_dispatch(read)
            self.assertEqual(local["data"]["pendingPermissions"], [permission])
            self.assertTrue((await machine._local_rpc_dispatch(decision))["ok"])
            respond.assert_called_once_with(ref, "fixture", "once", 1, None)

    async def test_background_command_lookup_uses_only_the_local_query_lane(self):
        server = self.create(self.runner()._local_rpc_dispatch)
        request = {"op": "runtime.history.codexBackgroundCommands", "ref": "chat", "adapterId": "codex-harness",
                   "revision": 5, "callIds": ["exec"]}
        with patch("app.services.local_base._STORE", "/trusted/local-runs"), \
                patch("app.services.codex_background_history.lookup", return_value={"callIds": ["exec"]}) as lookup:
            await server.submit("background", request)
            self.assertEqual((await self.reply("background"))["result"]["data"], {"callIds": ["exec"]})
            root, forwarded = lookup.call_args.args
            self.assertEqual(root, "/trusted/local-runs")
            self.assertTrue(forwarded["_localParent"])
            self.assertEqual(forwarded["callIds"], ["exec"])

    async def test_account_models_follow_the_native_binding_and_executing_cli(self):
        from app.services import codex_account_home as account, codex_runtime_home
        dispatch = self.runner()._local_rpc_dispatch

        async def catalog(ref=None, available=True):
            packet = await dispatch({"op": "runtime.models", "key": "codex", **({"ref": ref} if ref else {})})
            self.assertTrue(packet["ok"], packet)
            self.assertIs(packet["data"]["catalogAvailable"], available)
            return packet["data"]["models"]

        def write(home, name, version="0.1.0"):
            home.mkdir(parents=True, exist_ok=True)
            (home / "models_cache.json").write_text(json.dumps({"client_version": version, "models": [
                {"slug": name, "display_name": "Native model", "visibility": "list", "default_reasoning_level": "low",
                 "supported_reasoning_levels": [{"effort": "low"}, {"effort": "unsupported"}], "private": "omitted"},
                {"slug": "review-only", "visibility": "hide"}, {"slug": name, "visibility": "list"},
            ]}, indent=2), encoding="utf-8")

        def scoped_cli(executable, args, env, *unused, status_output=False):
            if args == ["login", "status"]:
                self.assertTrue(status_output)
                return b"Not logged in"
            self.assertFalse(status_output)
            if args == ["--version"]:
                return b"codex-cli 0.1.0"
            if args == ["debug", "models", "--bundled"]:
                return b'{"models":[]}'
            self.assertEqual(args, ["debug", "models"])
            cached = Path(env["CODEX_HOME"]) / "models_cache.json"
            return cached.read_bytes() if cached.exists() else b'{"models":[]}'


        with tempfile.TemporaryDirectory() as temp, patch.object(agent_setup, "_bin_of", return_value="synthetic-codex.exe"), \
                patch("app.services.codex_model_catalog._run", side_effect=scoped_cli), \
                patch.dict(os.environ, {"SODUWORK_DATA_ROOT": temp, "CODEX_HOME": str(Path(temp) / "desktop")}):
            root = Path(temp)
            write(root / "desktop", "desktop-only", "0.2.0")
            self.assertEqual(await catalog(available=False), [])
            self.assertEqual(await catalog("new", available=False), [])
            self.assertFalse((root / "agents").exists(), "Browsing models must not allocate a conversation")
            write(root / "desktop", "source-account")
            self.assertEqual(await catalog(available=False), [])
            write(Path(account.connected_home(temp)), "connected-account")
            self.assertEqual([r["id"] for r in await catalog()], ["connected-account"])
            legacy = root / "agents/codex" / codex_runtime_home._folder("old")
            write(legacy, "session-only")
            account.activate(temp)
            selected = Path(account.account_home(temp))
            self.assertEqual(await catalog(available=False), [], "A private account cannot fall back to a desktop cache")
            write(selected, "account-model")
            self.assertEqual([r["id"] for r in await catalog()], ["account-model"])
            self.assertEqual([r["id"] for r in await catalog("new")], ["account-model"])
            self.assertEqual(await catalog("old"), [{"id": "session-only", "label": "Native model",
                            "reasoningLevels": ["low"], "defaultReasoning": "low"}])
            bound = root / "agents/codex" / codex_runtime_home._folder("bound")
            self.assertEqual(account.runtime_home(temp, str(bound)), str(selected))
            self.assertEqual([r["id"] for r in await catalog("bound")], ["account-model"])
            write(selected, "other-cli", "0.2.0")
            self.assertEqual(await catalog("bound", available=False), [])
            cache = selected / "models_cache.json"
            cache.write_text(json.dumps({"clientVersion": "0.1.0", "models": [{"id": "old-format",
                             "supportedReasoningLevels": [{}, [], {"name": "high"}, {"effort": []}],
                             "defaultReasoningLevel": {"unexpected": "value"}}]}), encoding="utf-8")
            self.assertEqual(await catalog("bound"), [{"id": "old-format", "label": "old-format",
                             "reasoningLevels": ["high"], "defaultReasoning": ""}])
            cache.write_text(json.dumps({"client_version": "0.1.0", "models": [{"slug": "hidden", "visibility": "hide"}]}))
            self.assertEqual(await catalog("bound"), [])
            self.assertEqual([r["id"] for r in await catalog("old")], ["session-only"])
            (legacy / "models_cache.json").unlink()
            os.link(root / "desktop/models_cache.json", legacy / "models_cache.json")
            self.assertEqual(await catalog("old", available=False), [])

    async def test_slow_native_detection_does_not_block_other_session_status_or_stop(self):
        machine = self.runner()
        server = self.create(machine._local_rpc_dispatch)
        entered, release = asyncio.Event(), threading.Event()

        def detect(*args, **kwargs):
            self.loop.call_soon_threadsafe(entered.set)
            if not release.wait(5):
                raise AssertionError("test did not release detector")
            return {"installed": True}

        try:
            with patch.object(agent_setup, "detect", side_effect=detect), \
                    patch.object(ai_local, "status_sync", return_value={"status": "running"}), \
                    patch.object(local_stream, "stop_sync", return_value={"ok": True}) as stopped:
                await server.submit("detect", {"op": "runtime.detect", "key": "codex"})
                await asyncio.wait_for(entered.wait(), 3)
                await server.submit("status", {"op": "job.status", "ref": "other-session"})
                await server.submit("stop", {"op": "job.stop", "ref": "other-session"})
                await server.submit("ping", {"op": "runtime.ping"})
                self.assertEqual((await self.reply("status"))["result"]["data"]["status"], "running")
                self.assertTrue((await self.reply("stop"))["result"]["data"]["ok"])
                self.assertTrue((await self.reply("ping"))["result"]["ok"])
                stopped.assert_called_once_with({"taskGoalControl": None}, "other-session")
                self.assertNotIn("detect", self.replies)
                release.set()
                self.assertTrue((await self.reply("detect"))["result"]["ok"])
        finally:
            release.set()

    async def test_same_session_mutations_remain_ordered_while_other_sessions_advance(self):
        entered, release = asyncio.Event(), asyncio.Event()
        seen = []

        async def dispatch(message):
            seen.append(message["tag"])
            if message["tag"] == "first":
                entered.set()
                await release.wait()
            return {"ok": True}

        server = self.create(dispatch)
        try:
            await server.submit("first", {"op": "job.comment", "ref": "a", "tag": "first"})
            await entered.wait()
            await server.submit("second", {"op": "job.authorize", "ref": "a", "tag": "second"})
            await server.submit("other", {"op": "job.comment", "ref": "b", "tag": "other"})
            await self.reply("other")
            self.assertEqual(seen, ["first", "other"])
            release.set()
            await self.reply("second")
            self.assertEqual(seen, ["first", "other", "second"])
        finally:
            release.set()

    async def test_stop_fences_pre_admission_validation_and_new_mutations_wait_for_cleanup(self):
        machine = self.runner()
        entered, release, stopped = asyncio.Event(), asyncio.Event(), asyncio.Event()
        seen = []

        async def dispatch(message):
            seen.append(message["id"])
            if message["op"] == "job.stop":
                stopped.set()
                return {"ok": True}
            if message["id"] == "before-stop":
                entered.set()
                await release.wait()
            return await machine._admit(message, key=message["id"], ref="a",
                category=runner_admission.INTERACTIVE, operation="comment")

        server = self.create(dispatch)
        try:
            await server.submit("before-stop", {"id": "before-stop", "op": "job.comment", "ref": "a"})
            await entered.wait()
            await server.submit("queued", {"id": "queued", "op": "job.comment", "ref": "a"})
            await server.submit("stop", {"id": "stop", "op": "job.stop", "ref": "a"})
            await self.reply("stop")
            await server.submit("after-stop", {"id": "after-stop", "op": "job.comment", "ref": "a"})
            self.assertEqual(seen, ["before-stop", "stop"])
            release.set()
            self.assertEqual((await self.reply("before-stop"))["result"]["code"], "RUNNER_REQUEST_CANCELLED")
            self.assertEqual((await self.reply("queued"))["result"]["code"], "RUNNER_REQUEST_CANCELLED")
            self.assertTrue((await self.reply("after-stop"))["result"]["ok"])
            self.assertIsNone(machine._admission.get("before-stop"))
            self.assertIsNone(machine._admission.get("queued"))
            self.assertIsNotNone(machine._admission.get("after-stop"))
        finally:
            release.set()

    async def test_stop_after_durable_admission_cancels_the_existing_receipt(self):
        machine = self.runner()

        async def dispatch(message):
            if message["op"] == "job.stop":
                return await machine._job({**message, "_localParent": True})
            return await machine._admit(message, key="accepted", ref="a",
                category=runner_admission.INTERACTIVE, operation="dispatch")

        server = self.create(dispatch)
        await server.submit("send", {"op": "job.dispatch", "ref": "a"})
        self.assertTrue((await self.reply("send"))["result"]["ok"])
        await server.submit("stop", {"op": "job.stop", "ref": "a"})
        self.assertTrue((await self.reply("stop"))["result"]["ok"])
        self.assertEqual(machine._admission.get("accepted").state, "cancelled")

    async def test_cancellation_before_coroutine_start_does_not_let_a_later_mutation_jump(self):
        entered, release = asyncio.Event(), asyncio.Event()
        seen = []

        async def dispatch(message):
            seen.append(message["tag"])
            if message["tag"] == "first":
                entered.set()
                await release.wait()
            return {"ok": True}

        server = self.create(dispatch)
        try:
            await server.submit("first", {"op": "job.comment", "ref": "a", "tag": "first"})
            await entered.wait()
            before = set(server.tasks)
            await server.submit("cancel", {"op": "job.comment", "ref": "a", "tag": "cancel"})
            next(iter(server.tasks - before)).cancel()
            await server.submit("later", {"op": "job.comment", "ref": "a", "tag": "later"})
            await server.submit("other", {"op": "job.status", "ref": "b", "tag": "other"})
            await self.reply("other")
            self.assertEqual(seen, ["first", "other"])
            release.set()
            await self.reply("later")
            self.assertEqual(seen, ["first", "other", "later"])
        finally:
            release.set()

    async def test_saturated_work_lane_retains_control_and_query_capacity(self):
        release = asyncio.Event()

        async def dispatch(message):
            if message["op"] == "job.comment":
                await release.wait()
            return {"ok": True}

        server = self.create(dispatch)
        try:
            for index in range(32):
                await server.submit(str(index), {"op": "job.comment", "ref": str(index)})
            await server.submit("overflow", {"op": "job.comment", "ref": "overflow"})
            self.assertEqual((await self.reply("overflow"))["result"]["code"], "RUNNER_RPC_BUSY")
            await server.submit("stop", {"op": "job.stop", "ref": "0"})
            await server.submit("status", {"op": "job.status", "ref": "other"})
            self.assertTrue((await self.reply("stop"))["result"]["ok"])
            self.assertTrue((await self.reply("status"))["result"]["ok"])
            self.assertLessEqual(len(server.tasks), 34)
        finally:
            release.set()

    async def test_repeated_stalled_polls_are_bounded_per_session(self):
        entered, release = asyncio.Event(), asyncio.Event()

        async def dispatch(message):
            if message.get("ref") == "slow":
                entered.set()
                await release.wait()
            return {"ok": True}

        server = self.create(dispatch)
        try:
            await server.submit("slow", {"op": "job.session", "ref": "slow"})
            await entered.wait()
            await server.submit("repeat", {"op": "job.session", "ref": "slow"})
            self.assertEqual((await self.reply("repeat"))["result"]["code"], "RUNNER_RPC_BUSY")
            await server.submit("fast", {"op": "job.session", "ref": "fast"})
            self.assertTrue((await self.reply("fast"))["result"]["ok"])
        finally:
            release.set()

    async def test_one_request_failure_does_not_cancel_its_sibling(self):
        async def dispatch(message):
            if message.get("ref") == "bad":
                raise ValueError("synthetic failure")
            return {"ok": True, "unicode": "独立会话"}

        server = self.create(dispatch)
        await server.submit("bad", {"op": "job.session", "ref": "bad"})
        await server.submit("good", {"op": "job.session", "ref": "good"})
        self.assertFalse((await self.reply("bad"))["ok"])
        self.assertEqual((await self.reply("good"))["result"]["unicode"], "独立会话")

    async def test_slow_reply_pipe_bounds_retained_results_without_blocking_stop_dispatch(self):
        entered, stopped, release = asyncio.Event(), asyncio.Event(), threading.Event()

        def write(blob):
            self.loop.call_soon_threadsafe(entered.set)
            release.wait(5)
            self.write(blob)

        async def dispatch(message):
            if message["op"] == "job.stop":
                stopped.set()
            return {"ok": True}

        self.server = server = rpc.Server(dispatch, write, LOCAL_RPC_PREFIX)
        try:
            for index in range(32):
                await server.submit(str(index), {"op": "job.comment", "ref": str(index)})
            await asyncio.wait_for(entered.wait(), 3)
            await server.submit("overflow", {"op": "job.comment", "ref": "overflow"})
            await server.submit("stop", {"op": "job.stop", "ref": "unrelated"})
            await asyncio.wait_for(stopped.wait(), 3)
            self.assertEqual(server.counts["work"], 32)
            self.assertEqual(len(server.tasks), 33)
            self.assertEqual(len(server.replies), 1)
            release.set()
            self.assertTrue((await self.reply("stop"))["result"]["ok"])
            self.assertEqual((await self.reply("overflow"))["result"]["code"], "RUNNER_RPC_BUSY")
        finally:
            release.set()

    async def test_broken_reply_pipe_retires_transport_without_retrying_the_operation(self):
        failed = asyncio.Event()
        writes = []
        calls = []

        def write(blob):
            writes.append(blob)
            raise BrokenPipeError("synthetic closed parent")

        async def dispatch(message):
            calls.append(message)
            return {"ok": True}

        self.server = server = rpc.Server(dispatch, write, LOCAL_RPC_PREFIX, failed.set)
        await server.submit("first", {"op": "runtime.ping"})
        await asyncio.wait_for(failed.wait(), 3)
        with self.assertRaises(ConnectionError):
            await server.submit("second", {"op": "job.dispatch"})
        self.assertEqual(len(writes), 1)
        self.assertEqual(len(calls), 1)

    async def test_cancelled_thread_keeps_its_lane_until_the_worker_finishes(self):
        entered, release = asyncio.Event(), threading.Event()

        def work():
            self.loop.call_soon_threadsafe(entered.set)
            release.wait(5)

        async def dispatch(message):
            await rpc.to_thread(work)
            return {"ok": True}

        server = self.create(dispatch)
        try:
            await server.submit("worker", {"op": "runtime.detect", "key": "codex"})
            await entered.wait()
            task = next(iter(server.tasks))
            task.cancel()
            await asyncio.sleep(0)
            self.assertFalse(task.done())
            self.assertEqual(server.counts["probe"], 1)
            task.cancel()
            await asyncio.sleep(0)
            self.assertFalse(task.done(), "repeated cancellation must retain the actual worker")
            self.assertEqual(server.counts["probe"], 1)
            release.set()
            await asyncio.gather(task, return_exceptions=True)
            self.assertEqual(server.counts["probe"], 0)
        finally:
            release.set()

    async def test_actual_pipe_reader_keeps_consuming_during_slow_dispatch(self):
        machine = self.runner()
        incoming = asyncio.Queue()
        entered, release = asyncio.Event(), asyncio.Event()

        async def lines(stream):
            while True:
                value = await incoming.get()
                yield value
                if not value:
                    return

        async def dispatch(message):
            if message["op"] == "runtime.detect":
                entered.set()
                await release.wait()
            return {"ok": True}

        machine._local_rpc_dispatch = dispatch
        machine._write_local_rpc = self.write
        task = None
        try:
            with patch("app.services.runner_lifecycle.parent_lines", side_effect=lines):
                task = asyncio.create_task(machine._local_rpc_loop())
                for identity, op in (("slow", "runtime.detect"), ("ping", "runtime.ping")):
                    await incoming.put((LOCAL_RPC_PREFIX + json.dumps({"id": identity,
                        "message": {"op": op}}) + "\n").encode())
                await self.reply("ping")
                self.assertTrue(entered.is_set())
                self.assertNotIn("slow", self.replies)
                release.set()
                await self.reply("slow")
                await incoming.put(b"")
                await asyncio.wait_for(task, 3)
        finally:
            release.set()
            if task and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)


class RunnerPipeProcessTests(unittest.TestCase):
    def test_real_runner_pipe_can_admit_observe_and_cancel_while_detection_is_blocked(self):
        # Exercise real stdin/stdout, worker threads and the durable admission
        # journal. Only native discovery is synthetic; no provider is contacted.
        child_source = '''
import asyncio, json, threading
from runner_main import Runner, LOCAL_RPC_PREFIX
from app.services import agent_setup
machine = Runner("http://127.0.0.1:1", "", "fixture-device", "fixture-runner")
machine._ensure_admission_loop = lambda: None
gate = threading.Event()
def detect(key, **kwargs):
    if key == "codex":
        machine._write_local_rpc(LOCAL_RPC_PREFIX + json.dumps({"id":"detector-entered","ok":True}) + "\\n")
        if not gate.wait(15):
            raise RuntimeError("test detector release missing")
    else:
        gate.set()
    return {"installed": True}
agent_setup.detect = detect
asyncio.run(machine._local_rpc_loop())
'''
        with tempfile.TemporaryDirectory(prefix="runner-pipe-") as directory:
            env = {key: value for key, value in os.environ.items()
                   if key in {"PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR"}}
            env.update(SODUWORK_DATA_ROOT=directory, AUTH_SECRET="fixture-rpc-secret",
                       ADMIN_PASS="fixture-rpc-password", PYTHONDONTWRITEBYTECODE="1",
                       PYTHONUNBUFFERED="1")
            with tempfile.TemporaryFile() as errors:
                process = subprocess.Popen([sys.executable, "-c", child_source],
                    cwd=Path(__file__).parent, env=env, stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE, stderr=errors, text=True, encoding="utf-8")
                packets = queue.Queue()
                pending = {}

                def read():
                    for line in process.stdout:
                        if line.startswith(LOCAL_RPC_PREFIX):
                            packets.put(json.loads(line[len(LOCAL_RPC_PREFIX):]))

                reader = threading.Thread(target=read, daemon=True)
                reader.start()

                def send(identity, op, **payload):
                    process.stdin.write(LOCAL_RPC_PREFIX + json.dumps({"id": identity,
                        "message": {"op": op, **payload}}) + "\n")
                    process.stdin.flush()

                def receive(identity):
                    while identity not in pending:
                        packet = packets.get(timeout=5)
                        pending[packet["id"]] = packet
                    return pending.pop(identity)

                try:
                    send("detect", "runtime.detect", key="codex")
                    receive("detector-entered")
                    send("access", "runtime.detect", key="codex", accessControlOnly=True)
                    contract = receive("access")["result"]
                    self.assertTrue(contract["ok"], contract)
                    self.assertIn("full", contract["data"]["accessControl"]["modes"])
                    send("dispatch", "job.dispatch", cli="opencode", dispatchId="chat:pipe-isolation",
                         task={"id": "pipe-fixture"}, ctx={"conversationMode": "chat"})
                    admitted = receive("dispatch")["result"]
                    self.assertTrue(admitted["ok"], admitted)
                    ref = admitted["data"]["ref"]
                    send("session", "job.session", ref=ref)
                    self.assertEqual(receive("session")["result"]["data"]["status"], "queued")
                    send("stop", "job.stop", ref=ref)
                    self.assertTrue(receive("stop")["result"]["ok"])
                    send("status", "job.status", ref=ref)
                    self.assertEqual(receive("status")["result"]["data"]["status"], "cancelled")
                    self.assertNotIn("detect", pending)
                    send("release", "runtime.detect", key="qwen")
                    self.assertTrue(receive("release")["result"]["ok"])
                    self.assertTrue(receive("detect")["result"]["ok"])
                    process.stdin.close()
                    self.assertEqual(process.wait(timeout=5), 0)
                finally:
                    if process.poll() is None:
                        process.kill()
                        process.wait(timeout=5)
                    if not process.stdin.closed:
                        process.stdin.close()
                    reader.join(timeout=2)
                    process.stdout.close()


if __name__ == "__main__":
    unittest.main()
