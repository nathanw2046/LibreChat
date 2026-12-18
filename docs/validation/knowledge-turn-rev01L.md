> 历史验证记录。以下状态和命令对应 rev01L，代码已随 b980fdcdc 集成。当前说明见[普通知识交付验证](knowledge-turn.md)。

# 普通聊天知识交付离线验证

2026-12-17，P1.1A rev01L，[LC #27](https://github.com/nathanw2046/LibreChat/issues/27)，父项 [MT #303](https://github.com/nathanw2046/metactic-ai/issues/303)。LC 基线 `7919a5b6`。适用规范为文档库《LibreChat 普通聊天本轮知识引用》和定制总览 LC-028。当前为待验收任务树。

## 交付检查

| 检查点 | 观察 |
| --- | --- |
| 工具入口 | 通过真实 `createMCPStructuredTool`、`formatToolContent` 与合成 MT 回执验证。服务端核对服务器、工具名和配置端点，仍执行原工具准入和预算。原始签名、临时地址和旧图片指令不进入模型回执。工具描述及回执要求先检查各问点、条件和例外，证据齐备即收束，仅补具体缺口。 |
| 本轮绑定 | 以原文稳定路径去重，按成功回执分配 E01 起的编号。重复、混用、无登记、错误、陈旧历史、重试有失败、已消费、错配或伪造地址不能成为新来源。未命中与无法核权的提示分开。合法 PDF 文件名可用。 |
| 回查 | 只向已配置 MT 服务以当前身份读取所用原文，不跟随跳转。合成 200 须同时核对标题、块序、原文与导航。303、401、403、404、503、登录页、换版、撤权及取消都不会放行原答。只显示系统生成的稳定链接，页图须同时满足该块回执和原文导航，不展示签名或推断图意。 |
| 忠实性与适用性 | 完整事实与独立段落走严格核对。完整句可唯一定位时从原文重取连续上下文，保留全角间隔、换行、条件及修撤信息。遇修撤不单独突出旧句。数值问法缺数值仅作摘引或未知。混合句优先整组核对，其次从完整句界重验前缀，不借用前句编号。 |
| 普通聊天与审批 | 知识可用时隔离草稿、推理、工具内容、Graph 和可恢复任务数组。回调同时覆盖 SSE 和任务发布。普通未查库回合保留正文、工具、文件、图片与错误。服务端暂停状态不发前端，只有可证未查库的普通段能经预检恢复。曾查库、缺证明或失权须重新查询。未启用知识工具时仍走原流式路径。 |
| 落库与发布 | 实际请求控制器调用保存前回调后，合成成功引用和拒答的保存正文分别等于终态发布正文。审批恢复控制器验证普通段恢复和知识旧稿拦截。AI 员工私聊保持 MT 答复和 LC 代理已有实现。 |

## 复跑方式与结果

使用 Linux Node 24.22.3、npm 11.19.1 与现有依赖。下列命令以已安装当前工作树依赖且已构建本版 `@librechat/api` 为前提。禁止加载站点环境。测试使用空环境加必要 PATH、临时 HOME、CI、测试模式与 `LOG_TO_FILE=false`，缓存和 JUnit 写入仓外临时目录。

```bash
cd packages/api
NODE_OPTIONS=--max-old-space-size=11264 npm_config_offline=true npx tsc --noEmit
../../node_modules/.bin/jest --runInBand --runTestsByPath src/enterprise/*.spec.ts src/mcp/status.spec.ts src/agents/hitl/policy.spec.ts src/stream/__tests__/RedisJobStore.spec.ts
cd ../../api
../node_modules/.bin/jest --runInBand --forceExit --runTestsByPath server/controllers/agents/__tests__/{callbacks,request.resumeMetadata,resume,request.partialDisconnect}.spec.js
MONGOMS_RUNTIME_DOWNLOAD=false ../node_modules/.bin/jest --runInBand --forceExit -t 'knowledge aggregator' --runTestsByPath server/services/Endpoints/agents/initialize.spec.js
```

本机共享依赖指向另一份已构建包，故本次用任务树的 tsdown 配置在临时目录生成 CJS，禁用清理与声明生成。控制器 Jest 的临时配置将 `@librechat/api` 指向新构建并补齐本机已装依赖的查找目录。Supertest 只用回环端口，初始化器用缓存的 MongoDB 8.2.6 二进制与临时合成库。控制器测试按进程退出参数结束，未做常驻服务资源回收验证。默认 Node 堆运行类型检查内存不足，增加本次命令的堆上限后通过。

| 最终回归 | 结果 |
| --- | --- |
| 包测试，含授权、自动工具、员工代理、审批投影、离线 RedisJobStore | 10 套，262 通过 |
| 聚合、请求、断流、恢复控制器 | 4 套，450 通过 |
| 初始化器有工具和无工具两条路径 | 2 通过，同文件其他 135 项未选 |
| 静态检查 | 19 个相关 JS 和 TS 文件 ESLint、包类型检查、Git 差异空白检查通过 |

## 独立适用性观察

双端合成契约在仓外按同一批输入复核。53 条事实判断、13 条原文定位、16 组混排与修撤均与约定一致。16 组中直接作答 4 组、明确摘引 12 组、拒绝 0 组。另有伪造链接、错引、缺证与跨行拼接等拒绝测试。以上与 Jest 存在重叠，不合并计数。

获准的原件预审副本仅取原文块在内存测量，不读问答。21 个唯一块有 20 个含换行、7 个含全角空格。逐字整块可定位 21 个，直接事实通过 1 个。以中文句号结尾的 78 行中，直接事实通过 0 行，可定位摘引 77 行，其中 67 行上下文短于原块，另 1 行因跨行数字边界保守拒绝。按自然句界取 156 个句段可定位 151 个，覆盖全部 21 块。这些数字只说明原文可定位，不证明实际答题质量、引用可访问性或语义覆盖。

## 边界

没有重跑原问答、盲测、真实模型、实际 MT 或供应商接口、浏览器、真实 Redis 集群或生产发布。未新增厂商调用或额度调整。是否实际减少检索轮次、端到端撤权时序、真实页面访问、复杂意图与跨块推断仍须另验。当前严格限制直接回答与定位范围，必要时只交付受控摘引或未知。知识可用会话须等核验后给出最终正文。升级需配套发布 API 包和 Express 层，回退先停用对应知识入口。
