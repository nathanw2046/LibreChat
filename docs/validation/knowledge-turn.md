# 普通聊天知识引用离线验证

[LibreChat #27](https://github.com/nathanw2046/LibreChat/issues/27)

本轮引用需要同时更新 `@librechat/api` 和 Express 控制器。声明构建覆盖 `KnowledgeTurn.pause` 的普通回合与知识回合返回类型。测试均使用合成请求、回执和页面。知识来源、授权状态和商业准入在测试进程内模拟。

## 交付检查

| 检查点 | 观察 |
| --- | --- |
| 工具入口 | 通过真实 `createMCPStructuredTool`、`formatToolContent` 与合成 MT 回执验证。服务端核对服务器、工具名和配置端点，仍执行原工具准入和预算。原始签名、临时地址和旧图片指令不进入模型回执。工具描述及回执要求先检查各问点、条件和例外，证据齐备即收束，仅补具体缺口。 |
| 本轮绑定 | 以原文稳定路径去重，按成功回执分配 E01 起的编号。重复、混用、无登记、错误、陈旧历史、重试有失败、已消费、错配或伪造地址不能成为新来源。未命中与无法核权的提示分开。合法 PDF 文件名可用。 |
| 回查 | 只向已配置 MT 服务以当前身份读取所用原文，不跟随跳转。合成 200 须同时核对标题、块序、原文与导航。303、401、403、404、503、登录页、换版、撤权及取消都不会放行原答。只显示系统生成的稳定链接，页图须同时满足该块回执和原文导航，不展示签名或推断图意。 |
| 忠实性与适用性 | 完整事实与独立段落走严格核对。完整句可唯一定位时从原文重取连续上下文，保留全角间隔、换行、条件及修撤信息。遇修撤不单独突出旧句。数值问法缺数值仅作摘引或未知。混合句优先整组核对，其次从完整句界重验前缀，不借用前句编号。 |
| 普通聊天与审批 | 知识可用时隔离草稿、推理、工具内容、Graph 和可恢复任务数组。回调同时覆盖 SSE 和任务发布。普通未查库回合保留正文、工具、文件、图片与错误。服务端暂停状态不发前端，只有可证未查库的普通段能经预检恢复。曾查库、缺证明或失权须重新查询。未启用知识工具时仍走原流式路径。 |
| 落库与发布 | 实际请求控制器调用保存前回调后，合成成功引用和拒答的保存正文分别等于终态发布正文。审批恢复控制器验证普通段恢复和知识旧稿拦截。AI 员工私聊保持 MT 答复和 LC 代理已有实现。 |

## 复跑

使用 Node.js 24、锁文件对应的依赖和独立测试环境。在仓库根目录用 Bash 依次运行以下命令。控制器测试需要本地 MongoDB 测试二进制和回环连接。普通 MCP 工具同样经过商业准入，`createMCPTool` 测试复用模拟准入，另验证知识工具的服务器名、工具名、地址和回合绑定。未注册回合时，调用应在请求发送前被拒绝。

```bash
npm run build:data-provider
npm run build:data-schemas
npm run build:api
(cd packages/api && NODE_OPTIONS=--max-old-space-size=11264 ../../node_modules/.bin/tsc --noEmit)
(cd packages/api && ../../node_modules/.bin/jest --runInBand --runTestsByPath src/enterprise/*.spec.ts src/mcp/{status,tools}.spec.ts src/agents/hitl/policy.spec.ts src/stream/__tests__/RedisJobStore.spec.ts)
(cd api && MONGOMS_RUNTIME_DOWNLOAD=false ../node_modules/.bin/jest --runInBand --forceExit --runTestsByPath server/controllers/agents/__tests__/{callbacks,request.resumeMetadata,resume,request.partialDisconnect}.spec.js server/services/{MCP.spec.js,MCPAuthorizationFenceRetry.spec.js,__tests__/MCP.spec.js,Endpoints/agents/initialize.spec.js} server/controllers/agents/{__tests__/managedSkillsCallbacks.spec.js,callbacks.background.spec.js})
```

## 复核范围

| 测试 | 结果 |
| --- | --- |
| 包测试，包括授权、工具、员工代理、审批投影与离线 RedisJobStore | 11 套，291 项通过 |
| 控制器、回调、MCP 服务和完整初始化器 | 10 套，740 项通过 |

测试覆盖引用交付约束、员工代理的限额和超时提示、断开后取消请求。合成验证无法说明真实答题质量、检索耗时或文档可访问性。控制器套件按参数强制退出，长运行服务资源回收仍需单独验证。
