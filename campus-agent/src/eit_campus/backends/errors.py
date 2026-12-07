"""Errors raised by the backend adapters themselves.

School-side failures keep their own vocabulary: the local modules raise
``eit_campus.campus.errors.CampusError`` and an MCP transport raises whatever its
client raises. ``BackendError`` only covers adapter-level contract problems (bad
arguments, refused confirmation, a closed backend), so callers can tell "this
request was wrong" apart from "the school answered no".
"""


class BackendError(RuntimeError):
    """A backend contract violation with a machine-readable code."""

    def __init__(self, code, message, retryable=False):
        super().__init__(message)
        self.code = code
        self.retryable = retryable

    def __repr__(self):
        return f"BackendError(code={self.code!r}, retryable={self.retryable!r}, message={str(self)!r})"
