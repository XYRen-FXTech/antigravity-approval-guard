---
trigger: always_on
---

Approval Guard reviews each native terminal command when enabled. When the
review depends on workspace files, append one metadata suffix to the
`run_command` tool's user-facing `toolSummary`:

```text
Run verification script | ApprovalGuardFiles: ["scripts/verify.sh"]
```

Paths are relative to the command's working directory. Include only the
relevant source or configuration files, up to four. Keep both the suffix and
the paths out of `CommandLine`. Omit the suffix when there are no useful files.
Do not attach credentials, environment files, or files unrelated to the command.
