# 01 · 架构

> 说明性文档。规范性的要求在 02–08；本文只交代组件、依赖方向和数据流，并给出依赖约束 REQ-A1..A3。

## 1. 分层

```
┌──────────────────────── 浏览器 / 无界面 Node ────────────────────────┐
│  Univer (core + sheets + 可选插件)                                    │
│        ▲ 执行 mutation（fromCollab）        │ 监听本地 mutation        │
│        │                                    ▼                         │
│  ┌─ client ─────────────────────────────────────────────────────┐    │
│  │ UniverEditor = Capture（影子模型 + 差分） + applyToUniver      │    │
│  │ ───────────── Editor 接口（flush / apply / load / digest）──── │    │
│  │ Session 状态机：inflight / buffer / 重新同步   （只处理 COP）   │    │
│  └───────────────┬──────────────────────────────────────────────┘    │
└──────────────────┼────────────────────────────────────────────────────┘
                   │ protocol（每帧一个 JSON；WebSocket 文本帧；版本见 05 的 `PROTOCOL_VERSION`）
┌──────────────────┼──────────────── 服务端（Node）─────────────────────┐
│  ┌─ server ──────▼──────────────────────────────────────────────┐    │
│  │ Hub：解析帧 → 版本/限速 → 鉴权 → 按文档找/建 Room → 引用计数卸载 │    │
│  │ Room（每个文档一个串行队列）：                                 │    │
│  │   幂等 → 权限 → 形状/大小 → base → 转换 → 模型上校验并应用     │    │
│  │   → 落盘 → 提交 → ack / 广播 → 定期快照与摘要                  │    │
│  │ Storage（追加日志 + 快照）：MemoryStorage / FileStorage        │    │
│  └──────────────────────────────────────────────────────────────┘    │
└───────────────────────────────────────────────────────────────────────┘

           ot（纯函数，无依赖）：模型 · COP · 校验 · transform · diff · 提取
           被 protocol、server、client、testkit 共同使用
```

服务端**只运行模型**，不运行 Univer：一个变更集能否提交，由 `ot` 包在参考模型上判定（`validateOps` → `transformSeq` → `tryApplyOps`）。客户端的 Univer 由适配器对齐到同一个模型（04）。

## 2. 包

| 包 | 依赖 | 职责 |
|---|---|---|
| `@univer-collab/ot` | 无 | 模型状态、COP 类型、形状校验与状态校验、`applyOp` / `tryApplyOps`、`transform` / `transformSeq`、规范化 JSON 与摘要、`diffBook`、Univer 快照形状的纯提取函数 |
| `@univer-collab/protocol` | `ot` | 消息类型、两个方向的解析器、限制常量、历史链哈希 |
| `@univer-collab/server` | `ot`、`protocol`、`ws` | `Hub`、`Room`、客户端 id 的派生、`Storage` 接口与两个实现、WebSocket 传输 |
| `@univer-collab/client` | `ot`、`protocol`；`src/univer/` 另依赖 `@univerjs/core`、`@univerjs/sheets` | `Session` 状态机、`Editor` 接口、`ModelEditor`、WebSocket 连接器；`src/univer/` 下是 Univer 适配器（`Capture`、`applyToUniver`、`UniverEditor`） |
| `@univer-collab/testkit` | 全部 | 生成器、TP1 检查器、模糊测试、回归语料加载、内存网络与假时钟、全系统仿真、无界面 Univer |

**REQ-A1**：`ot` 不得 import 任何 `@univerjs/*`、Node 内置模块；不使用 `Date`、`Math.random` 等不确定来源；是确定性的纯函数库。
**REQ-A2**：`protocol` 与 `server` 不得依赖 Univer。服务端的全部判定只用 `ot`。
**REQ-A3**：转换函数只有一份实现，客户端和服务端使用同一个包；握手时双方交换 `PROTOCOL_VERSION` 与 `OT_VERSION`，任一不等则拒绝连接（05）。改动转换规则或模型语义必须提升 `OT_VERSION`。
**REQ-A4**：在 `client` 包内，只有 `src/univer/` 目录可以 import `@univerjs/*`；`Session` 只通过 `Editor` 接口接触被编辑的对象。

REQ-A1、A2、A4 与 REQ-G5（不得出现 `@univerjs-pro`）由 `packages/testkit/test/purity.test.ts` 扫描源码检查。

## 3. 一次编辑的数据流

1. 用户操作触发 Univer 命令，命令执行若干 mutation。`Capture` 监听 mutation：行列结构与子表列表的变化立即记为 COP；其余只标记"哪里可能变了"。
2. `Capture` 通知 `Session` 有改动；`Session` 在下一个微任务调用 `editor.flush()`，适配器把标记处的 Univer 状态与影子模型比较，产出恰好等于差异的 COP 序列，并把影子模型推进到新状态。
3. `Session` 把 COP 放入 `buffer`；没有在途变更集时，取一批（受大小限制）作为变更集，以 `base = 已知服务端 rev` 提交。
4. `Room` 把它与 `base` 之后已提交的全部变更集转换，在模型的副本上逐个校验并应用；通过后先写日志，再更新内存状态，给作者回 `ack`，给其他连接发 `op`。任何一步不通过都回 `reject`，不改变任何状态。
5. 其他客户端收到 `op`：先 `flush` 本地改动，把远端操作依次与 `inflight`、`buffer` 转换，再 `editor.apply()`。适配器先更新影子模型，再以 `fromCollab` 写入 Univer，并核对写入结果。
6. 任何一环发现不一致（哈希、摘要、应用失败、转换冲突、被拒绝）：客户端向服务端要快照，用它替换本地状态，并在 `resync` 事件里报告被放弃的本地操作：确定没有提交的（`discarded`），和已经发出、无法得知是否提交的（`uncertain`）（07）。
7. 服务端自己出了问题（存储写入失败、内部错误、关闭）：房间停止，所有连接收到 `UNAVAILABLE` 或 `INTERNAL` 后被断开；客户端带退避地重连，下一次加入从存储重新装载文档，未确认的变更集原样重发（06 的 fail-stop）。

## 4. 为什么需要 COP 层（设计依据）

以下事实均来自对 Univer 1.6.3 / dev 源码的核对和无界面实测（`probes/`）：

| 事实 | 后果 |
|---|---|
| `set-range-values` 对每个单元格是**部分合并**；值的类型由新值、旧值、旧样式、新样式共同推断 | 两个并发写入不能按字段简单合并；必须自己定义单元格写入语义 |
| 样式写入有耦合：字体颜色 `cl` 会被复制进 `ul/ol/st` 的颜色；改数字格式会重新推断值类型 | 样式和内容不是独立的；应用时必须写入完整目标状态 |
| 样式 id 是每个副本本地生成的随机串 | mutation 参数里的样式 id 不能跨副本传输，必须解析成样式对象 |
| 插入/删除行列的 mutation 只移动单元格和行列属性；合并单元格由 `MergeCellController` 在 mutation 执行后平移，与编辑范围相交的合并由命令额外发出的 mutation 修正 | 并发新增的合并不会被对方的修正覆盖到；必须由模型规定合并的调整规则 |
| 写公式时，清除旧值的 mutation 是 `onlyLocal`；计算结果也是 `onlyLocal` | 公式单元格的 `v/t` 是派生状态，不能同步；捕获必须看最终效果而不是单个 mutation 的参数 |
| 结构命令会对所有受影响公式发一个 `set-range-values`，其中包含"旧位置置空"这类对作者无影响的写入 | 按参数捕获会制造虚假的并发冲突；必须按前后差异捕获 |
