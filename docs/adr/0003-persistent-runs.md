# Commit persistent inputs before dispatch

A reboot cannot restore unread stdin. Persistent runs pay the cost of importing the entire queue into SQLite before dispatch so a user service can resume from a stable input set and configuration. Store references to credentials separately from their values and require replay of the input list if import was interrupted.
