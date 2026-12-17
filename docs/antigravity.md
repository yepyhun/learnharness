# Antigravity on Windows

The desktop build uses the [native ACP connection](antigravity-acp.md). Enable Antigravity under Settings → Providers, check the installed version and select a model from the discovered catalog. Sign in through the CLI first.

For a nonstandard installation, set `LH_AGY_BINARY` to an absolute executable path before starting LearnHarness. Windows requires an `.exe`. An invalid override stops discovery so the app cannot silently launch a different installation.

Check your CLI billing settings before using a model. The previous Windows transport passed `useG1Credits: false`. The ACP command does not offer that flag. LearnHarness cannot enforce a credit limit through this connection.

## Plugin compatibility

The raw inference methods reject Antigravity. Updated plugins can request one isolated, tool-free task with `inference.managedComplete` when available. It accepts a single user message with text or images, an explicit model and purpose, and an optional deadline. It does not resume a lesson. Use managed workers for tool calls.
