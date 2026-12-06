> 权威资料入口已于 2026-12-06 切换到文档仓库 [metactic-docs](https://github.com/nathanw2046/metactic-docs)（ubuntu02：`/home/alex/projects/metactic-docs`）。先读其 README.md 与 AGENTS.md；Notion「metactic-ai」根冻结为只读归档。

# Local AI 开发与缺陷管理

MT = Metactic AI；CD = Casdoor；LC = LibreChat。

## 信息归属

- metactic-docs 是有效需求、架构、设计和验收规则的权威来源；只有 `00-overview/`—`05-demo/` 中 `status: effective` 的文档是现行规则，`90-drafts/` 不作为需求。不以更新时间代替有效性。
- Issue 记录可执行任务、缺陷和技术验证；Project 汇总三个仓库的执行状态。不要在 metactic-docs 复制每日任务状态。
- 修改属于哪个仓库，Issue 就放在哪个仓库；跨仓库总任务放 MT，引用子任务及依赖。不要给上游项目创建本项目内部任务。
- 每个任务包含有效设计链接、范围、依赖、验收标准和验证计划。优先使用 Local AI 模板。

## 工作流

待梳理 → 待开发 → 开发中 → 待验收 → 已完成；遇到阻塞进入“阻塞”，写明原因及解除条件。取消的任务记录原因并关闭为 not planned。

- 待开发：需求和验收明确，已核对代码现状，依赖满足，可以执行。
- 优先级 P0 紧急、P1 本期优先、P2 正常、P3 以后；缺陷严重程度与修复优先级分别记录。
- 合并 PR 不等于验收通过。用 Related to owner/repo#N 关联；验收前不使用自动关闭关键字。
- 待验收：代码已交付，记录提交号、环境、检查命令和结果，列明未验证内容。
- 已完成：验收标准通过，证据已记录，再关闭 Issue。失败则退回开发中；新发现的独立缺陷另建 Issue 并关联。
- 用 Project 的目标版本字段安排本期工作；本期视图按该字段筛选。项目字段与 Issue 不重复维护。
- 初期手动把 Local AI Issue 加入 Project；看板状态由执行者更新，不假设创建 Issue 自动入板或 Codex 自动执行。

## Codex 执行约定

收到执行指令后读取 Project、相关 Issue、仓库 AGENTS.md 和 metactic-docs 有效设计。按优先级、依赖及实际代码选择无阻塞任务，不只按视觉排序执行。
开工前更新开发中；完成后记录修改、PR/提交链接和验证证据并转待验收。需求不明时记录阻塞，不自行决定业务规则。用户未授权的其他任务不自动扩大范围。
开发和运行使用 WSL2 ubuntu02。Git 仅使用 ubuntu02 Linux Git，仓库位于 /home/alex/projects/。不覆盖其他未提交修改。
模型调用须确认实际进程、所属分发版和端点；仅使用 ubuntu02 既有服务，无法确认则报告，不自动启动、安装或切换模型。
跨仓库工作遵守各仓库分支、PR 和验证规定；本指南不覆盖仓库 AGENTS.md。

## 设计入口

- [设计与实现](https://github.com/nathanw2046/metactic-docs/tree/main/02-design-and-impl)
- [管理模块当前基线](https://github.com/nathanw2046/metactic-docs/blob/main/01-requirements/管理控制台-导航与总览.md)
- [账号与实时准入](https://github.com/nathanw2046/metactic-docs/blob/main/02-design-and-impl/认证会话与实时准入.md)

## 日常整理

每周检查待梳理、阻塞、本期目标和待验收。需求变更先更新有效设计，Issue 记录影响及链接。已确认、已编码、已验证、已发布分别表述。

# Mandatory module development and bug-fix workflow

- Standing user instruction (2026-11-29): every module/subfeature development and bug fix must proactively update GitHub and metactic-docs as part of completion, without waiting for a reminder. Task authorization includes this necessary tracking and documentation maintenance.
- Before coding, read metactic-docs (`README.md`, `AGENTS.md`) and the relevant effective specifications. Reuse or create the appropriate GitHub Issue, add it to the Project, and record scope, acceptance criteria, priority and dependencies. Use parent/sub-issues for modules; bugs need environment/version, reproducible steps, expected versus actual behavior and impact.
- For new or changed behavior, update effective metactic-docs requirements/design before implementation. For a bug against an existing requirement, preserve that requirement; record unresolved conflicts or missing decisions rather than inventing business rules.
- Set work to In progress when starting. Maintain meaningful progress, blockers, scope changes and cross-repository dependencies in GitHub; update metactic-docs when requirements/design change, without duplicating daily board status across documents.
- Before delivery, run appropriate checks and review; record implementation/version, results, evidence, unverified areas and remaining risks in Issue/PR. Update the necessary metactic-docs specification, technical design, operating instructions or concise implementation/fix record. A bug with unchanged behavior requires a fix record, not an invented requirement change.
- Move to Awaiting acceptance first; mark Done and close only after acceptance criteria pass. A merge, simulated test or local demo does not by itself prove real integration or production acceptance. Track independent newly found defects separately and link them.
- Completion reports must include code and verification outcomes plus GitHub and metactic-docs updates. If either platform is unavailable, report the unsynchronized work and do not claim the documentation loop is complete.
- This instruction does not authorize unconfirmed business decisions or automatic Git commits/pushes. Retain the existing commit/push reminder and explicit-user-instruction rule.
