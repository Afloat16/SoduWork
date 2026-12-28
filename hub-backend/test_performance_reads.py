"""Regression checks for indexes supporting production reads."""
import sqlite3
import unittest
from contextlib import closing

from test_unified_requirements import _schema_template


class ReadTests(unittest.TestCase):
    def test_composite_indexes_exist(self):
        with closing(sqlite3.connect(_schema_template())) as connection:
            names = {name for (name,) in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='index'")}
        self.assertTrue({"ix_task_event_timeline", "ix_task_owner_state_updated",
                         "ix_workflow_outbox_due", "ix_execution_runner_active",
                         "ix_node_run_attempt", "ix_execution_task_latest",
                         "ix_task_comment_timeline", "ix_workflow_task_latest"} <= names)


if __name__ == "__main__":
    unittest.main()
