"""Keep Runner publication separate from legacy task notification workers."""
from alembic import op
import sqlalchemy as sa

revision = "0097_runner_notifications"
down_revision = "0095_schedule_device_scope"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "runner_notification_outbox",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("task_id", sa.String(36), nullable=False),
        sa.Column("event_type", sa.String(32), nullable=False),
        sa.Column("execution_id", sa.String(36), nullable=False),
        sa.Column("sequence", sa.BigInteger(), nullable=False),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.Column("available_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("lease_token", sa.String(36), nullable=True),
        sa.Column("lease_until", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_runner_notification_due", "runner_notification_outbox",
                    ["available_at", "lease_until"])


def downgrade():
    if op.get_bind().execute(sa.text("SELECT 1 FROM runner_notification_outbox LIMIT 1")).first():
        raise RuntimeError("Drain pending Runner notifications before downgrading")
    op.drop_table("runner_notification_outbox")
