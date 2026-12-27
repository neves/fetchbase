# Use the original input as the result key

A single database holds one result per trimmed input, independent of the URL template, request method and headers. This lets users resume a list by its original values and query results directly by key. Collecting the same keys from multiple sources requires separate output names to prevent collisions.
