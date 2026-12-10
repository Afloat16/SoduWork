"""Reconcile endpoint input staging using only opaque identifiers in the Hub journal."""
import json
import logging
import uuid
from pathlib import Path
from types import SimpleNamespace

from ..conversation_handoff_models import ConversationHandoff
from . import artifact_staging, conversation_content

log = logging.getLogger("uvicorn.error")


def input_record(row_id, batch, index):
    return f"cloud-upload:{row_id}:{batch}:{index}"


class Upload(artifact_staging.ObjectList):
    def __init__(self, session, runner_id, owner, row_id):
        super().__init__(session, "cloud-input:" + owner + ":" + row_id)
        self.runner_id = runner_id
        self.owner = owner
        self.row_id = row_id
        self.batch = uuid.uuid4().hex

    async def begin(self, session, descriptors):
        # The complete list is small (up to twenty digests), and one fsync
        # covers a failed first chunk as well as a lost seal acknowledgement.
        await self.recover(session)
        self.endpoint = await conversation_content.owned_endpoint(session, SimpleNamespace(user_ref=self.owner), self.runner_id)
        self.register(descriptors)

    def register(self, descriptors):
        self.record([[self.runner_id, self.batch, index, digest] for index, digest in descriptors])

    async def put(self, session, index, data):
        record = input_record(self.row_id, self.batch, index)
        return await conversation_content.put(self.runner_id, self.owner, record, data, session=session, endpoint=self.endpoint)

    async def _reconcile(self, session, handle, *, abandoned=False):
        await self._fence(session, handle, abandoned=abandoned)
        persisted = await session.get(ConversationHandoff, self.row_id, populate_existing=True)
        winner = ((persisted.options or {}).get("inputBatch")
                  if persisted is not None and persisted.phase != "aborted" else None)
        handle.seek(1)
        for line in handle:
            if not line.endswith(b"\n"):
                continue
            runner_id, batch, index, digest = json.loads(line)
            if batch == winner:
                continue
            record = input_record(self.row_id, batch, index)
            try:
                await conversation_content.discard_upload(runner_id, self.owner, record, digest, session=session)
            except Exception:
                # Retain this manifest for the next retry, even after Hub restart.
                log.warning("Deferred cleanup of staged conversation inputs for %s", self.row_id, exc_info=True)
                return False
        return True

    @classmethod
    async def cancelling(cls, session, row):
        options = row.options or {}
        if not options.get("inputBatch"):
            return None
        descriptors = ([("archive", row.sha256)] if options.get("archiveRef")
                       else list(enumerate(options.get("inputDigests") or [])))
        if not descriptors:
            return None
        upload = cls(session, options["targetSnapshot"]["runnerId"], row.owner_user_id, row.id)
        upload.batch = options["inputBatch"]
        # The abort is still uncommitted. Repair other journals only after
        # observing a durable row; here we publish this intent and its fence.
        try:
            upload.register(descriptors)
            await upload.before_insert(session)
        except BaseException:
            upload.close()
            raise
        return upload

    def confirmed(self):
        if self.handle:
            path = Path(self.handle.name)
            self.close()
            path.unlink(missing_ok=True)
