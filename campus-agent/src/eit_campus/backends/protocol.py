"""The one async interface every campus backend implements.

The HTTP/draft layer only ever talks to this Protocol, so a deployment can run the
direct school browser modules or a whitelisted MCP server without changing a request
or a persisted draft. Confirm methods take the fixed arguments of an already
persisted draft; they never accept newly supplied school parameters.
"""

from typing import Any, Mapping, Protocol, runtime_checkable


@runtime_checkable
class CampusBackend(Protocol):
    """Query and prepare freely; confirm only through human-approved fixed arguments."""

    async def venue_availability(self, **kwargs: Any) -> Mapping[str, Any]:
        """Read bookable slots for one sport and day, optionally checking the timetable."""

    async def venue_slots(self, **kwargs: Any) -> Mapping[str, Any]:
        """Read one venue calendar for a day."""

    async def prepare_booking(self, **kwargs: Any) -> Mapping[str, Any]:
        """Open the school's review step and return a preview. Never submits the booking."""

    async def prepare_cancellation(self, **kwargs: Any) -> Mapping[str, Any]:
        """Find one reviewed order and return a cancellation preview. Never cancels."""

    async def confirm_booking(self, args: Mapping[str, Any]) -> Mapping[str, Any]:
        """Submit exactly the booking recorded in ``args`` after a human confirmation."""

    async def confirm_cancellation(self, args: Mapping[str, Any]) -> Mapping[str, Any]:
        """Cancel exactly the order recorded in ``args`` after a human confirmation."""

    async def close(self) -> None:
        """Release backend resources. Safe to call at shutdown, not for reuse."""
