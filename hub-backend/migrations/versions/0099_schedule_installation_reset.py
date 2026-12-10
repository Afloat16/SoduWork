"""Record completed desktop reinstall reconciliations independently of user preferences."""
import sqlalchemy as sa
from alembic import op

revision = "0099_schedule_installation_reset"
down_revision = "0098_merge_runner_notifications"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("ai_schedule", sa.Column("activation_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("ai_schedule_run", sa.Column("plan_activation_at", sa.DateTime(timezone=True), nullable=True))
    op.create_table(
        "schedule_installation_reset",
        sa.Column("client_id", sa.String(64), primary_key=True),
        sa.Column("user_id", sa.String(64), primary_key=True),
        sa.Column("installation_id", sa.String(36), primary_key=True),
        sa.Column("detected_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("reconciled_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade():
    op.drop_table("schedule_installation_reset")
    op.drop_column("ai_schedule_run", "plan_activation_at")
    op.drop_column("ai_schedule", "activation_at")
