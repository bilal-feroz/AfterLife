# Build log

AFTERLIFE is built with **Tirion**. Each spec in [`docs/tasks`](../tasks) is handed to Tirion with [`scripts/tirion-task.ps1`](../../scripts/tirion-task.ps1), and Tirion's JSON receipt for that run lands here as `<task>.json`: its answer, how the run ended, its session id and what it cost.

The commit that follows each receipt is the code that session wrote, reviewed and then committed.
