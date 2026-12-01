"""Core domain entrypoint for {{PACKAGE_NAME}}."""

from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class HealthStatus:
    """Typed health report returned by the service."""

    service: str
    ok: bool


def check_health(service: str) -> HealthStatus:
    """Return a validated health status for the named service."""
    if not service.strip():
        raise ValueError("service name must be non-empty")
    return HealthStatus(service=service, ok=True)
