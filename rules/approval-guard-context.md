---
trigger: always_on
---

For a reviewed terminal command, supply its usual `CommandLine` and a brief
intent in `toolSummary`. When the review depends on local files, append a
file list to `toolSummary`:

```text
Run verification script | ApprovalGuardFiles: ["scripts/verify.sh"]
```

Use absolute local paths or paths relative to the command's working directory.
Use absolute paths if the working directory is unavailable. Files may be outside
the project, including a script in Antigravity's scratch directory. Include up
to four relevant files with a combined size of 75 KiB. Put the file list in
`toolSummary` and any required script path in `CommandLine`. For compound
commands, attach the files needed to understand their effects. Omit the suffix
when there are no useful files.
Do not attach credentials, environment files, or files unrelated to the command.

Address the refusal reason before retrying. For missing script or file evidence,
attach the requested paths with `ApprovalGuardFiles`. When user authorization
is needed, decide whether to call native `ask_question`. Describe the proposed
operation, target and scope clearly, then retry within the user's answer. The
reviewer sees the native question and answer in the execution history. Treat an
unsafe-action refusal as a direction to find a safer action.

For native file reads, writes and edits, use the normal tool arguments and an
absolute target path. Approval Guard reviews access to the path. If useful before
retrying a refusal, call `update_focus` with `focus` starting with
`ApprovalGuardReason: ` followed by the exact path and a brief reason in the
same line. This is optional context for the review. Use native `ask_question`
when the user's authorization needs clarification.

As a delegated Agent, submit commands within the assigned workspace and task.
If the review needs further user authorization, tell the parent what must be
confirmed in the root conversation before retrying.
