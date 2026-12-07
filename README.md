# Antigravity Approval Guard

Antigravity 的终端命令审批插件。先用本地规则判断常见只读命令，再通过官方 `agy` 启动独立审查 Agent。审查调用使用 CLI 当前登录的账户及其 Antigravity 额度。插件使用 `PreToolUse` 的结果交还原生权限引擎。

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

1. 命令和工作目录符合确定性规则时，直接向 Antigravity 返回自动批准。例如 `pwd`、`echo CHECK`、`git rev-parse HEAD` 和工作区内受限的目录列表及文本读取。复合命令、重定向、变量展开和外部路径不走这条路径。
2. 其余受支持的命令交给独立审查 Agent。只有低风险且授权清楚的请求可以自动放行。缺少证据、授权不清、审查超时或审查拒绝时，插件会阻止命令，并把简体中文理由交回执行 Agent。

审查默认使用 `gemini-4-hydrogen-medium`。可通过环境变量 `ANTIGRAVITY_APPROVAL_MODEL` 改为同一套餐下的模型。CLI 装在其他位置时，用 `ANTIGRAVITY_APPROVAL_AGY` 指定官方可执行文件的绝对路径。环境变量需要对启动桌面版或 CLI 的进程可见。审查进程使用官方账号认证并关闭 AI Credits 超额使用。审查进程也会跳过 CLI 自动更新检查，避免后台更新器在 Windows 上弹出控制台。

跨项目目录和无项目对话可以审查明确的本地文本文件读取，例如 `Get-Content -LiteralPath`、`cat` 或 `head`。路径必须能按字面解析为普通本地文件。插件会排除隐藏路径、敏感文件名、符号链接、硬链接、通配符和重定向。此类读取只向审查模型提供命令和已核实的路径。明确的公开 HTTPS 查询也可以在无项目对话中放行。

当前桌面版的命令钩子不提供本次会话的有效权限模式。如果当前任务需要用 Turbo 全程交给 Antigravity 原生权限管理，请在已安装插件中关闭 Approval Guard。

## 拒绝后的重试

发现执行脚本缺少正文时，插件会先拒绝，执行 Agent 可以补交文件证据后重试。如果理由中附带了一道原生 `ask_question` 问题，Agent 也可以用它向用户确认。插件从该工具的完成事件核实答复。答复有效期为十分钟，只能在原主会话里为相同命令及工作目录提交一次。审查模型会把答复视为用户授权证据，并继续判断实际风险。明确不应执行的命令会直接返回拒绝理由。Antigravity 自身的原生权限策略仍适用。

## 用户上下文与缓存

审查请求依次包含固定提示词、按时间排列的用户原话、可选的已核实答复，以及本次命令、工作目录、Agent 摘要和文件证据。用户原话从本会话的 Antigravity 记录中核实。截断记录和疑似凭据会以缺口标记替代。工作区或远端的授权可沿用同一任务的较早用户原话，最近的限制和撤销仍然有效。若发现缺口，自动批准需要缺口之后的直接授权或本次已核实的答复。

用户上下文按序列化后的 UTF-8 字节计量。正常情况下原话只向后追加。超过 100 KiB 时，插件用同一 Antigravity 套餐下的模型压缩旧消息，摘要最多 20 KiB，连同近期原话回落到 25 KiB，再继续累计。如果最新一条完整输入本身超过 25 KiB，会完整保留该条，用户块仍须在 100 KiB 的上限内。摘要只提供背景，具体许可依赖仍保留的用户原话或已核实的答复。压缩失败时保留最近的原话，后续消息继续累计。实际缓存命中由 Antigravity 服务决定。

## 文件证据

执行 Agent 可以在 `run_command.toolSummary` 的末尾附上文件列表。

```text
核对并运行验证脚本 | ApprovalGuardFiles: ["scripts/verify.sh", "package.json"]
```

路径相对于命令的工作目录。插件最多读取四个工作区内的 UTF-8 文本文件，每个不超过 8 KiB。文件路径与内容作为审查证据发送给当前 Antigravity 账号下的模型。超限文件、隐藏目录、已知敏感文件、疑似凭据、符号链接、目录联接、硬链接和外部路径会使本次文件取证失败。模型审查后会再次检查已提交的文件。

## 执行范围

插件只审查 Antigravity 原生的 `run_command` 调用。其他终端交互、文件、浏览器和 MCP 工具仍由原生策略管理。显式权限规则仍然优先。主机上获准执行的命令拥有当前进程的权限，证据最后一次检查与命令实际执行之间仍存在竞态。内置命令规则假设本机 Shell 启动配置和非工作区的 PATH 可信。

[Antigravity Hooks](https://antigravity.google/docs/hooks/#pretooluse) · [官方 CLI Headless 模式](https://antigravity.google/docs/cli/headless/) · [插件管理](https://antigravity.google/docs/plugins/)
