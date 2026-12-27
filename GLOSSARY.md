# HTTP collection

A collection gathers HTTP results for a set of inputs.

## Language

**Input**:
A complete URL or a value used to construct a request.

**Collection key**:
The **Input** after trimming surrounding whitespace and before substitution. It identifies one result in a collection.

**Parallelism**:
Maximum number of simultaneous requests in a collection.

**Request rate (RPS)**:
Global limit on request starts per second, with starts evenly spaced.

**Worker delay**:
Time a worker waits after completing a request before starting another.

**Simulated duration**:
Time a dry-run request occupies a worker before its **Worker delay** begins.

**Persistent run**:
A collection that can resume after a restart using its saved inputs and settings.

**Uncertain outcome**:
A request may have changed the remote system, but Fetchbase cannot confirm its result. Repeating it requires an explicit decision.

**Definitive result**:
An outcome requiring no further attempt. A later run skips its **Collection key** unless overwrite is requested.
