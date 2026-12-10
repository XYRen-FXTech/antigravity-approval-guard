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
attach the requested paths with `ApprovalGuardFiles`. When user authorization
is needed, decide whether to call native `ask_question`. Describe the proposed
operation, target and scope clearly, then retry within the user's answer. The
reviewer sees the native question and answer in the execution history. Treat an
unsafe-action refusal as a direction to find a safer action.

As a delegated Agent, submit commands within the assigned workspace and task.
If the review needs further user authorization, tell the parent what must be
confirmed in the root conversation before retrying.
