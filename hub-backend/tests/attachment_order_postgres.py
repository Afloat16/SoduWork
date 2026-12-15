"""Exercise sequential Hub uploads against the PostgreSQL CI database."""
import io
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from fastapi import UploadFile
from sqlalchemy import BigInteger, Column, MetaData, String, Table, delete, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import models
from app.services import storage, task_attachment_uploads, workflow_inputs
from migrate_sqlite_to_pg import _copy_rows, _read_all


class AttachmentOrderPostgresTests(unittest.IsolatedAsyncioTestCase):
    def prepare_uploads(self):
        url = make_url(os.environ["DATABASE_URL"])
        self.assertEqual((url.drivername, url.database), ("postgresql+asyncpg", "soduwork_ci"))
        self.assertIn(url.host, {"127.0.0.1", "localhost"})
        engine = create_async_engine(url)
        self.addAsyncCleanup(engine.dispose)
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        task_id = str(uuid4())

        async def clean_rows():
            async with engine.begin() as conn:
                await conn.execute(delete(models.Attachment).where(models.Attachment.task_id == task_id))

        self.addAsyncCleanup(clean_rows)
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        settings = SimpleNamespace(attach_max_mb=1, attach_owner_quota_bytes=None, attach_org_quota_bytes=None,
                                   artifact_staging_dir=str(root / "staging"), minio_endpoint="")
        self.enterContext(patch.object(storage, "get_settings", return_value=settings))
        self.enterContext(patch.object(storage, "_LOCAL_DIR", str(root / "objects")))

        async def upload(session, data):
            return await task_attachment_uploads.save(
                session, task_id, UploadFile(filename="input.txt", file=io.BytesIO(data)),
                settings=settings, account_id="fixture-user", uploader="fixture-device",
            )
        return sessions, task_id, upload

    async def test_replacement_from_a_hub_with_a_slower_clock(self):
        sessions, task_id, upload = self.prepare_uploads()
        async with sessions() as session:
            first = await upload(session, b"first")
        with patch.object(models, "datetime", wraps=datetime) as second_hub_clock:
            second_hub_clock.now.return_value = first.created_at - timedelta(seconds=2)
            async with sessions() as session:
                await upload(session, b"replacement")
        async with sessions() as session:
            files = await workflow_inputs.all_files(session, task_id)
        self.assertEqual(files, [("input.txt", b"replacement", "application/octet-stream")])

    async def test_replacement_written_from_an_earlier_open_transaction(self):
        sessions, task_id, upload = self.prepare_uploads()
        async with sessions() as delayed, sessions() as initial:
            # Open delayed's real DB transaction and wait past its starting clock tick.
            await delayed.execute(text("SELECT pg_sleep_until(transaction_timestamp() + interval '1 millisecond')"))
            first = await upload(initial, b"first")
            await delayed.execute(text("SELECT pg_sleep_until(:after_first)"),
                                  {"after_first": first.created_at + timedelta(milliseconds=1)})
            replacement = await upload(delayed, b"replacement")
        async with sessions() as session:
            files = await workflow_inputs.all_files(session, task_id)
        self.assertEqual(files, [("input.txt", b"replacement", "application/octet-stream")])
        self.assertGreater(replacement.created_at, first.created_at)

    async def test_sqlite_copy_preserves_order_and_resumes_target_sequence(self):
        url = make_url(os.environ["DATABASE_URL"])
        self.assertEqual((url.drivername, url.database), ("postgresql+asyncpg", "soduwork_ci"))
        self.assertIn(url.host, {"127.0.0.1", "localhost"})
        engine = create_async_engine(url)
        self.addAsyncCleanup(engine.dispose)
        source = Path(self.enterContext(tempfile.TemporaryDirectory())) / "source.db"
        table = Table("attachment", MetaData(), Column("id", String, primary_key=True),
                      Column("write_order", BigInteger))
        with closing(sqlite3.connect(source)) as db:
            db.executescript("CREATE TABLE attachment(id TEXT PRIMARY KEY); INSERT INTO attachment VALUES ('legacy');")
            legacy, _ = _read_all(str(source), [table])
            db.executescript("ALTER TABLE attachment ADD COLUMN write_order INTEGER;"
                             "INSERT INTO attachment VALUES ('ordered', 40);")
            upgraded, _ = _read_all(str(source), [table])

        async with engine.begin() as conn:
            # Temporary names shadow the migrated target's real attachment table and sequence.
            await conn.exec_driver_sql("CREATE TEMP SEQUENCE attachment_write_order_seq")
            await conn.exec_driver_sql("CREATE TEMP TABLE attachment (id text PRIMARY KEY, write_order bigint "
                                       "DEFAULT nextval('pg_temp.attachment_write_order_seq'))")
            await _copy_rows(conn, [table], legacy)
            self.assertEqual((await conn.execute(select(table))).all(), [("legacy", None)])
            insert = table.insert().returning(table.c.write_order)
            self.assertEqual(await conn.scalar(insert, {"id": "first"}), 1)

            await _copy_rows(conn, [table], upgraded)
            self.assertEqual((await conn.execute(select(table).order_by(table.c.id))).all(),
                             [("legacy", None), ("ordered", 40)])
            self.assertEqual(await conn.scalar(insert, {"id": "next"}), 41)
            await _copy_rows(conn, [table], upgraded)
            self.assertEqual(await conn.scalar(insert, {"id": "after-retry"}), 42)
