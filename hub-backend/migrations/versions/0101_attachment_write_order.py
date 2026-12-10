"""Record insert order for attachments sharing a timestamp."""
from alembic import op
import sqlalchemy as sa

revision = "0101_attachment_write_order"
down_revision = "0100_library_purge_attempts"
branch_labels = None
depends_on = None


def install_write_order(connection):
    """Install the database allocator on a migrated or newly created table."""
    if connection.dialect.name == "sqlite":
        # SQLite serializes writers. The index gives MAX a single indexed lookup.
        connection.exec_driver_sql("""
            CREATE TRIGGER IF NOT EXISTS attachment_assign_write_order
            AFTER INSERT ON attachment WHEN NEW.write_order IS NULL
            BEGIN
                UPDATE attachment
                SET write_order = (SELECT COALESCE(MAX(write_order), 0) + 1 FROM attachment)
                WHERE id = NEW.id;
            END
        """)
    elif connection.dialect.name == "postgresql":
        connection.exec_driver_sql(
            "CREATE SEQUENCE IF NOT EXISTS attachment_write_order_seq OWNED BY attachment.write_order")
        # Uploads can hold a transaction open before inserting their attachment.
        connection.exec_driver_sql(
            "ALTER TABLE attachment ALTER COLUMN write_order SET DEFAULT nextval('attachment_write_order_seq'), "
            "ALTER COLUMN created_at SET DEFAULT statement_timestamp()")


def migrate_schema(connection):
    """Legacy adoption also uses this before stamping the current head."""
    columns = sa.inspect(connection).get_columns("attachment")
    if not any(column["name"] == "write_order" for column in columns):
        # Add the column before its default so pre-existing rows keep NULL.
        connection.exec_driver_sql("ALTER TABLE attachment ADD COLUMN write_order BIGINT")
    connection.exec_driver_sql("CREATE INDEX IF NOT EXISTS ix_attachment_write_order ON attachment (write_order)")
    install_write_order(connection)


def upgrade():
    migrate_schema(op.get_bind())


def downgrade():
    if op.get_bind().dialect.name == "sqlite":
        op.execute("DROP TRIGGER attachment_assign_write_order")
    elif op.get_bind().dialect.name == "postgresql":
        op.execute("ALTER TABLE attachment ALTER COLUMN created_at SET DEFAULT now()")
    op.drop_index("ix_attachment_write_order", table_name="attachment")
    # PostgreSQL removes the owned sequence when its column is dropped.
    op.drop_column("attachment", "write_order")
