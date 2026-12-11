# Antigravity Approval Guard

Antigravity 的终端命令和工作区外文件访问审批插件。先用本地规则判断常见只读命令，再通过官方 `agy` 启动独立审查 Agent。审查调用使用 CLI 当前登录的账户及其 Antigravity 额度。插件使用 `PreToolUse` 的结果交还原生权限引擎。

## 安装和切换

需要 Node.js 22 或更新版本、Antigravity 以及已用个人 Google 账号登录的官方 CLI。可在 `agy` 中运行 `/usage` 核对套餐。

```powershell
npm.cmd test
agy plugin validate . --strict
agy plugin install .
```

如果 Windows 上的 `agy plugin install .` 在重命名目录时报告拒绝访问，可以按官方的手动安装方式，把插件目录放到 `%USERPROFILE%\.gemini\config\plugins\antigravity-approval-guard`，该目录下应直接包含 `plugin.json`。 [Google 手动安装文档](https://antigravity.google/docs/plugins/#manual-plugin-installation)

在桌面版 **Customizations → Installed → Approval Guard** 开关插件。CLI 也可在 `/plugin` 的 **Installed** 页切换。开关作用于加载该插件的会话。启用后使用原有的主 Agent。列表里的 `approval-guard-reviewer` 由 Hook 内部调用。关闭插件后由 Antigravity 原生权限策略处理命令。

将原生权限预设设为 **Request Review**。这样插件卸载、加载失败或未运行时，Antigravity 仍会按原生审批策略处理命令。在可用的系统上，沙箱是否启用由 Antigravity 的权限预设决定。

验收开关时，分别在两个新对话中测试，并先确认同一条命令在关闭插件时确实需要原生审批。该命令如果已有原生 Allow 规则，是否弹框无法反映插件是否生效。要求 Agent 通过 `run_command` 发送命令正文，整条命令外层加引号可能会把它变成字符串表达式。项目级插件可在项目设置的 **Customizations** 核对。若该版本界面找不到项目级插件，可以使用上面的全局安装方式。

## 审批规则

1. 未附带文件证据，且命令和工作目录符合确定性规则时，直接向 Antigravity 返回自动批准。例如 `pwd`、`echo CHECK`、`git rev-parse HEAD` 和工作区内受限的目录列表及文本读取。复合命令、重定向、变量展开和外部路径不走这条路径。
2. 其余受支持的命令交给独立审查 Agent。模型返回 `allow` 布尔值，拒绝时附简体中文理由。插件核实工作目录和送审的文件证据，审查模型根据用户授权和命令影响作出裁决。

插件开启时，原生 `read_file`、`write_file` 和 `edit_file` 在工作区内交回 Antigravity，在工作区外则送审。钩子看不到原生权限的预判结果，因此工作区外已经会自动放行的调用也会送审。希望完全使用原生权限时，可关闭 Approval Guard。文件审查沿用用户原话、原生答复、委派和执行历史。待执行操作提供目标绝对路径和写入方式，省略待写入内容和编辑差异。

审查默认使用 `gemini-4-hydrogen-medium`。可通过环境变量 `ANTIGRAVITY_APPROVAL_MODEL` 改为同一套餐下的模型。CLI 装在其他位置时，用 `ANTIGRAVITY_APPROVAL_AGY` 指定官方可执行文件的绝对路径。环境变量需要对启动桌面版或 CLI 的进程可见。审查进程使用官方账号认证并关闭 AI Credits 超额使用。审查进程也会跳过 CLI 自动更新检查，避免后台更新器在 Windows 上弹出控制台。

跨项目目录和无项目对话可以审查明确的本地文本文件读取。普通、非敏感的只读操作与用户任务存在合理关联时，可以放行。路径必须能按字面解析为普通本地文件。插件会排除隐藏路径、敏感文件名、符号链接、硬链接、通配符和重定向。此类读取只向审查模型提供命令和已核实的路径。明确的公开 HTTPS 查询也可以在无项目对话中放行。

当前桌面版的命令钩子不提供本次会话的有效权限模式。如果当前任务需要用 Turbo 全程交给 Antigravity 原生权限管理，请在已安装插件中关闭 Approval Guard。

## 拒绝后的重试

缺少证据时，插件返回需补充的事项，执行 Agent 附上文件路径后重试。缺少用户授权时，执行 Agent 可以自行通过原生 `ask_question` 确认拟执行的操作、目标和范围。插件记录原生问答和时间，之后由审查模型判断真实答复是否覆盖本次命令，并评估实际风险。Antigravity 原生权限策略仍适用。

原生文件工具使用本身的参数。执行 Agent 可以在重试前调用 `update_focus`，令 `focus` 以 `ApprovalGuardReason: ` 开头，随后填上目标路径和简短理由。理由会进入执行历史，供审查模型结合用户授权判断。

## 用户上下文与缓存

审查请求依次包含固定提示词、用户上下文和执行上下文。本次命令放在末尾，并附上钩子收到调用的时间、有效工作目录、Agent 意图和文件证据。用户原话与执行事件使用可核实的时间戳，缺少来源时间时标记为空。未经核实的截断用户原话或疑似凭据会以缺口标记替代。

用户上下文通常在达到 48 KiB 时触发压缩，用同一模型把旧消息压缩成不超过 10 KiB 的摘要，再追加最新一条原话。最新原话较长时，预算可随其增加，用户上下文仍受 100 KiB 上限约束。摘要保留用户语义，省略逐条时间戳。已压缩的内容只作背景，具体许可来自用户原话或已核实来源的原生答复。

执行上下文按顺序附上面向用户的 Agent 总结、工具名称、筛选后的参数和可核实状态。`ask_question` 保留可取得的完整问题和答复，并区分原生完成事件与从历史日志推断的问答。普通历史工具输出和完整命令省略。执行历史累计超过 120 KiB 时直接收缩到最近 50 KiB，再重新累计，无需调用模型。实际缓存命中由 Antigravity 服务决定。

考虑到 Antigravity CLI 会截断较长的单轮输入，单次送审正文最多 176 KiB，按 UTF-8 字节计算。附件按原文附在 JSON 后，避免转义扩大体积。预算不足时优先裁减较早的执行记录。当前命令和送审文件保持完整，如果必要材料仍然超限，插件会要求减少附件。

## 文件证据

执行 Agent 提供本次命令、简短意图，以及可选的送审文件路径。意图和文件列表放在 `run_command.toolSummary` 里。

```text
核对并运行验证脚本 | ApprovalGuardFiles: ["scripts/verify.sh", "package.json"]
```

可使用本机绝对路径，或相对于命令工作目录的路径。插件可以读取项目之外的文件，包括无项目对话中 Antigravity 临时目录里的脚本。每次最多四个 UTF-8 文本文件，按原始文件大小合计最多 75 KiB。符合要求的文件内容随路径一起发送给当前 Antigravity 账号下的审查模型。插件拒绝读取隐藏文件、常见敏感目录内的文件、疑似凭据和通过链接访问的文件。模型审查后会再次检查证据文件是否发生变化。

插件将完整命令和每个附件的绝对路径、内容交给审查模型。模型判断命令实际使用哪些文件、证据是否齐全，以及用户授权是否覆盖相应操作。无项目对话里的复合命令也可附文件送审。附件合计超过上限时退回本次请求。

## 执行范围

插件覆盖 Antigravity 原生的 `run_command` 和工作区外的 `read_file`、`write_file`、`edit_file`。其他工具沿用原生策略。模型放行后仍适用原生的显式权限规则。主机上获准执行的命令拥有当前进程的权限，证据最后一次检查与命令实际执行之间仍存在竞态。内置命令规则假设本机 Shell 启动配置和非工作区的 PATH 可信。

子 Agent 继承钩子后，委派关系和工作目录能核实时可以直接送审。审查器以根会话的用户原话和原生答复判断授权，结合委派链说明和子 Agent 自己的执行摘要评估命令。遇到无法核实的委派、工作目录或用户授权时，请交由主 Agent 处理。

[Antigravity Hooks](https://antigravity.google/docs/hooks/#pretooluse) · [官方 CLI Headless 模式](https://antigravity.google/docs/cli/headless/) · [插件管理](https://antigravity.google/docs/plugins/)
