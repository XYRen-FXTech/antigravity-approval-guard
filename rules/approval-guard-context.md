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

When a command is denied, use the reason to correct it or provide the requested
evidence. If the denial includes an `ask_question` prompt and you still need the
user's approval, use the native tool to ask the exact question (decode the JSON
string) with the two given options and `is_multi_select: false`. Retry only
after the user selects `允许执行这条命令`. Keep the command and working directory
unchanged and add the exact `ApprovalGuardAuthorization` suffix to `toolSummary`
after `ApprovalGuardFiles` if present. The reviewer considers the verified
answer on that retry. If it still denies the call, address the reason and avoid
repeating an identical request. When no native question is offered, present the
reason to the user if their input is needed.
