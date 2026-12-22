"""An expired read may resume only with a verified, direct replacement grant."""
from unittest.mock import patch

from app.api import task_mcp
from app.services import connector_oauth as oauth, mcp_http
from test_managed_bindings import ResourceFixture


class ReadRecovery(ResourceFixture):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.app.include_router(task_mcp.router)
        self.item.pop("personalHeader")
        self.item.update(flow="authorizationCodePkce", issuerRef="company", clientId="public-app",
                         scopes=["items.read"])
        self.publish()
        await self.connect()

    async def invoke(self, ticket):
        response = await self.http.post("/api/v1/mcp", headers={"Authorization": "Bearer " + ticket},
            json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "plugin_mcp_call",
                  "arguments": {"server": "one", "tool": "my_items", "arguments": {"page": 7}}}})
        self.assertEqual(response.status_code, 200, response.text)
        for private in ("staff-id", "synthetic-", "fixture-app-key", self.item["url"]):
            self.assertNotIn(private, response.text)
        return response.json()["result"]

    async def expired(self):
        self.invoked.side_effect = mcp_http.AuthorizationRejected("denied", status=401)
        self.exchange.side_effect = oauth.AuthorizationExpired("invalid grant")
        result = await self.invoke(self.ticket)
        self.assertTrue(result["isError"])
        self.assertIn("_meta", result)
        metadata = result["_meta"]["soduwork"]
        self.assertEqual(metadata["code"], "managed_reauth_required")
        self.assertNotIn(metadata["renewalProof"], str(result["content"]))
        self.exchange.side_effect = self.invoked.side_effect = None
        return metadata["renewalProof"]

    async def replace(self, **changes):
        old = (await self.req("GET", "/mcp-servers", "alice")).json()["personal"][0]
        new = {**await self.instance(), **changes}
        result = await self.req("POST", "/mcp-servers/upsert", "alice", json={"server": new, "original": old})
        self.assertEqual(result.status_code, 200, result.text)

    async def resume(self, proof, ref="fixture-chat", *, expected=409):
        row = (await self.req("GET", "/mcp-servers?conversation=true", "alice")).json()["personal"][0]
        body = {"personalMcpServers": ["one"], "conversationId": ref, "renewalProof": proof,
                "connectorSelection": {"kind": "personal", "name": "one", "id": "one",
                                       "mode": "read", "revision": row["readRevision"]}}
        reply = await self.req("POST", "/plugins/conversation-grant", "alice", json=body)
        self.assertEqual(reply.status_code, expected, reply.text)
        return reply.json().get("mcpGrant")

    async def test_verified_replacement_and_fresh_ticket(self):
        proof = await self.expired()
        await self.resume(proof)
        await self.replace()
        old = await self.invoke(self.ticket)
        self.assertTrue(old["isError"])
        self.assertNotIn("_meta", old)
        for ref in ("another", "", None, "x" * 121):
            await self.resume(proof, ref)
        for wrong in (None, "", {}, proof[:-1] + ("0" if proof[-1] != "0" else "1")):
            await self.resume(wrong)
        with patch.object(oauth, "now", return_value=oauth.now() + 601):
            await self.resume(proof)
        grant = await self.resume(proof, expected=200)
        self.assertTrue(grant["renewalValidated"])
        result = await self.invoke(grant["ticket"])
        self.assertFalse(result["isError"], result)
        self.assertIn("approved content", str(result))
        self.assertEqual(self.invoked.call_count, 2)

    async def test_modified_instance_and_second_rotation_are_rejected(self):
        proof = await self.expired()
        await self.replace(tags=["changed"])
        await self.resume(proof)
        await self.replace()
        await self.resume(proof)

    async def test_forbidden_and_untrusted_errors_do_not_prompt(self):
        for error in (mcp_http.AuthorizationRejected("forbidden", status=403),
                      ValueError("managed_reauth_required")):
            self.invoked.side_effect = error
            result = await self.invoke(self.ticket)
            self.assertTrue(result["isError"])
            self.assertNotIn("_meta", result)

    async def test_other_identity_cannot_be_substituted(self):
        await self.expired()
        self.account = "different-staff-id"
        self.assertEqual((await self.callback(await self.begin()))["state"], "account_changed")
