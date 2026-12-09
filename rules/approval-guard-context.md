---
trigger: always_on
---

For a reviewed terminal command, supply its usual `CommandLine` and a brief
intent in `toolSummary`. When the review depends on workspace files, append a
file list to `toolSummary`:

```text
Run verification script | ApprovalGuardFiles: ["scripts/verify.sh"]
```

Paths are relative to the command's working directory. Include only the
relevant source or configuration files, up to four. Keep both the suffix and
the paths out of `CommandLine`. Omit the suffix when there are no useful files.
Do not attach credentials, environment files, or files unrelated to the command.

Address the refusal reason before retrying. For missing script or file evidence,
attach the requested paths with `ApprovalGuardFiles` and retry. When user
authorization is the only missing requirement and a question is supplied, call
native `ask_question` with its exact decoded text, both given choices and
`is_multi_select: false`. After the
user selects `允许执行这条命令`, retry the same command and working directory.
Approval Guard matches the answer automatically. Treat an unsafe-action refusal
as a direction to find a safer action.
