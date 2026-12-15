"""Pin an explicitly selected personal desktop independently of the plan creator."""
from alembic import op
import sqlalchemy as sa

revision = "0096_schedule_target_desktop"
down_revision = "0095_schedule_device_scope"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("ai_schedule", sa.Column("target_desktop_id", sa.String(64), nullable=False, server_default=""))

    op.create_table("ai_schedule_plan_version",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("schedule_id", sa.String(36), nullable=False),
        sa.Column("definition", sa.JSON(), nullable=False))
    op.create_index("ix_ai_schedule_plan_version_schedule_id", "ai_schedule_plan_version", ["schedule_id"])


def downgrade():
    if op.get_bind().execute(sa.text("SELECT 1 FROM ai_schedule WHERE target_desktop_id <> '' LIMIT 1")).first():
        raise RuntimeError("Cannot discard explicit automation desktop destinations")
    if op.get_bind().execute(sa.text("SELECT 1 FROM ai_schedule_plan_version LIMIT 1")).first():
        raise RuntimeError("Cannot discard immutable automation plan versions referenced by run receipts")
    op.drop_table("ai_schedule_plan_version")
    op.drop_column("ai_schedule", "target_desktop_id")
