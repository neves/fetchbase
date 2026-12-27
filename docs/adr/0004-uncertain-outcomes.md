# Require explicit replay of uncertain non-idempotent requests

A remote side effect can succeed before the local result is committed. After interruption or loss of a response, isolate uncertain non-idempotent requests until the operator chooses retry or skip. This sacrifices unattended completion for affected inputs to avoid silently duplicating operations.
