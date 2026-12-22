import uuid
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AuditLog


def audit(
    db: AsyncSession,
    action: str,
    *,
    actor_user_id: uuid.UUID | None,
    tenant_id: uuid.UUID | None = None,
    ip: str | None = None,
    **details: Any,
) -> None:
    """Add an audit entry to the current transaction; it commits with the change it describes."""
    db.add(AuditLog(tenant_id=tenant_id, actor_user_id=actor_user_id, action=action, details=details, ip=ip))
