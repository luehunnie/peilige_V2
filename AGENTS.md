# 任务与执行工作流

## 任务：GitHub Issues

- GitHub Issues 是唯一任务源，用 `gh` 操作，不在仓库里建本地任务卡或任务索引。
- 每个 issue 写清：目标、范围（负责的文件和排除项）、验收标准、验证方式、`Blocked by` / `Blocks`（写完整 URL，没有就写 none）。
- 大任务拆成少而大的 issue，依赖关系不能成环，并尽量让各 issue 改不同的文件。
- 过时的 issue 直接关闭，并写明原因。

## 执行：Orca

- 用 Orca 之前，先读 `orca-cli` 和 `orchestration` 技能，不要凭记忆写命令。Orca 不可用时报告阻塞。
- 一个 issue 对应一个子代理、一个分支和一个**子 worktree**：用 `worker-start --worktree new-child` 或 `--parent-worktree active`；禁止使用 `new-top-level` 和 `--no-parent`。
- 派工时带上 issue URL、范围、验收标准、依赖、前置提交和思考等级。思考等级按难度选：机械任务用 `low`，局部修改用 `medium`，跨模块任务用 `high`（默认），高不确定性任务用 `xhigh`。
- 没有依赖的 issue 并行派发。前置任务验收通过、后续 worktree 已包含其提交后，再派发后续任务。
- 状态以 issue 为准。会话中断后恢复时，先看 issue 评论和远端，可能已经有人做完了。
- 全部完成后按依赖顺序集成，整体验证一次。

## 交付

- 日志、报告放进 `.artifacts/`（Git 忽略），不提交。
- 关闭 issue 时，在评论里写提交 SHA、验证命令和实际结果。验证失败或只验证了一部分，就如实写明。

## 编码克制

- 只做被要求或明显必要的改动，不顺手重构；发现无关问题时在交付说明里提一句。
- 只在系统边界做校验，不加兜底，也不吞异常。
- 不为一次性操作做抽象；默认不写注释。
- 只为新行为和修复的缺陷写测试，不改弱断言。