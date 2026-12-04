# Job Processing

Tracks submitted code through execution and records its final outcome.

## Language

**Job**: A submitted function expression with an identity, submission time, status, and optional result.

**Job update**: A report that a **Job** is processing, done, or failed. A done or failed status is terminal.

**Job result**: The text produced by a completed **Job**. Strings remain text, other JSON-compatible values use JSON, and null or undefined has no result.
