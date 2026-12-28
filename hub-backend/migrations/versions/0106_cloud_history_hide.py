"""Preserve existing cloud history while enabling account-scoped hiding."""
import sqlalchemy as sa
from alembic import op

revision = "0106_cloud_history_hide"
down_revision = "0105_plugin_publisher_owner"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("conversation_handoff", sa.Column(
        "history_hidden", sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade():
    op.drop_column("conversation_handoff", "history_hidden")
