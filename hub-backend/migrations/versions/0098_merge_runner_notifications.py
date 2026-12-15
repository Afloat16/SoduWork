"""Join the shared Runner notification queue and release desktop scheduling."""

revision = "0098_merge_runner_notifications"
down_revision = ("0096_schedule_target_desktop", "0097_runner_notifications")
branch_labels = None
depends_on = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
