class CampusError(ValueError):
    """A safe explanation for the account holder, independent of raw browser logs."""

    def __init__(self, code, message, retryable=False):
        super().__init__(message)
        self.code = code
        self.retryable = retryable
