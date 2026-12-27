# Preserve body bytes while allowing SQL text queries

SQLite columns with BLOB affinity can hold TEXT and BLOB values in a non-STRICT table. Bind recognized textual bodies as TEXT only when UTF-8 round-trips exactly, allowing direct JSON queries while preserving the decompressed bytes. Readers must handle both storage classes in the same column.
