# univer-collab · 工程约束

基于 Univer 开源内核（Apache-2.0，`@univerjs/*` 1.6.3）的表格实时协作层，第 2 档：核心 OT。完整规范在 `docs/spec/`，从 [00-overview.md](docs/spec/00-overview.md) 读起。

## 必须遵守

1. **规范先行**。`docs/spec/02`–`09` 是规范性文档。改转换规则、模型语义、协议、适配器行为、服务端流水线、客户端状态机：先改规范，再改代码；改了转换规则或模型语义必须提升 `OT_VERSION`，改了线上消息必须提升 `PROTOCOL_VERSION`。代码与规范不一致本身就是缺陷。
2. **净室**（REQ-G5）。只参考 Apache-2.0 的 `@univerjs/*` 源码和公开文档。不得读取、依赖、反编译任何 `@univerjs-pro/*` 包。
3. **`packages/ot` 是纯函数库**（REQ-A1）：零依赖，不 import `@univerjs/*`、Node 内置模块，不用 `Date`、`Math.random`、`console`、区域相关的字符串比较。
4. **服务端只运行模型**（REQ-A2）：`protocol`、`server` 不依赖 Univer。**只有 `packages/client/src/univer/` 接触 Univer**（REQ-A4）；`Session` 只通过 `Editor` 接口工作。
5. **Univer 版本精确锁定**（ENG-4）。升级必须重跑差分测试（L3/L3b/L4）和 Univer 仿真，并更新 `docs/spec/A1-mutation-catalog.md`。
6. **不掩盖分叉**（ENG-7）。发现状态不一致、应用失败、协议异常，唯一的处理是上报并重新同步（客户端）或停止（服务端）。禁止用重试、吞异常、跳过操作来"修复"。新增 `catch` 必须登记到 `packages/testkit/test/purity.test.ts` 的清单并说明它如何上报。
7. **缺陷先入库再修**（ENG-6）。任何由模糊测试、仿真、评审或使用中发现的问题，先写出会失败的回归用例（`regressions/` 或以发现编号命名的测试），再修到通过。用例只增不删。
8. **边界校验**（ENG-8）。线上消息只经 `parseClientMessage` / `parseServerMessage` 进入；COP 只经 `validateOps` 进入；服务端提交前在模型上 `precheck`。内部不重复校验。
9. **可重现**（ENG-10）。随机测试打印种子；测试不依赖真实时间、执行顺序或网络（L6 端到端除外，它只用本机回环）。
10. **测试要能失败**（REQ-T3）。给 `Room`、`Hub`、存储、解析器、传输、`Session`、适配器、属性测试的检查器（`testkit/src/check.ts`）加检查点时，同步在 `scripts/mutants.ts` 加变异体；变异体存活就补测试。
11. **编号可追溯**（REQ-T4）。规范里新增的 `REQ-*` / `INV-*` / `T-*` / `LIM-*` / `ASM-*` / `ENG-*` 必须被测试引用，或登记到 09 的豁免表；编号退役后不得复用。

## 常用命令

本机没有全局 `pnpm`，用 `corepack pnpm`：

```bash
corepack pnpm install
corepack pnpm typecheck
corepack pnpm test            # 全部测试，随机测试用默认次数（约 1 分钟）
corepack pnpm test:fast       # 不含 L2 模糊扫描
corepack pnpm test:regress    # 只跑回归语料
corepack pnpm test:mutants    # 协议、服务端、适配器与检查器的变异测试（两百多个变异体，半小时量级）；只跑某几组或某几个：node scripts/mutants.ts S H K C12；只检查每个变异体的查找文本是否还在：node scripts/mutants.ts --check
corepack pnpm fuzz            # L2 加量：只跑 tp1.fuzz.test.ts，FUZZ_RUNS 默认 200 000（pnpm test 里是 20 000）；覆盖矩阵由 pnpm test 里的 tp1.prop.test.ts 检查；夜间 FUZZ_RUNS=1000000 corepack pnpm fuzz
corepack pnpm soak            # 仿真与差分加量：package.json 的 soak 列出的 15 个文件，即读 SIM_RUNS / SIM_UNIVER_RUNS / DIFF_RUNS 的全部测试文件（testkit/test/scripts.test.ts 检查）；三个变量可调
corepack pnpm verify          # typecheck + test
node probes/probe-commands.ts [--formula]   # 查看 Univer 命令实际发出的 mutation
```

跑单个文件：`corepack pnpm exec vitest run --project unit <路径>`。

## 合并前检查清单

- [ ] `corepack pnpm verify` 全绿
- [ ] 改了 `ot`：`corepack pnpm fuzz` 全绿；规则/语义有变则规范已更新、`OT_VERSION` 已提升、有新的 L1 例子和回归用例
- [ ] 改了 `server`、`client`（含适配器）：`corepack pnpm test:mutants` 全部杀死、`corepack pnpm soak` 全绿
- [ ] 改了规范性文档、`ot`、适配器、`Room` 提交路径、`Hub`、`Session` 状态机或存储：有对抗评审记录和处置记录（`docs/reviews/`），确认的发现都有先失败后通过的回归用例
- [ ] 改了线上消息或限制：`PROTOCOL_VERSION` 已提升，05 已更新
- [ ] 新增可同步的 Univer mutation 或插件族（ENG-9）：A1 目录、04 的捕获表、L4 测试都已更新
- [ ] 没有新增未登记的 `catch`（ENG-7）
- [ ] 已知限制有变化：`docs/spec/10-limitations.md` 已更新

## 目录

```
docs/spec/      规范（00 概览、01 架构、02–09 规范性、10 已知限制、A1 Univer mutation 目录）
docs/adr/       设计决策记录
docs/reviews/   对抗评审记录与处置记录
packages/ot/        模型、COP、校验、转换、diff、提取（纯函数）
packages/protocol/  消息、解析器、限制、历史链哈希
packages/server/    Hub、Room、Storage（内存 / 文件）、WebSocket 传输
packages/client/    Session、Editor 接口、ModelEditor、WebSocket 连接器；src/univer/ 是 Univer 适配器
packages/testkit/   生成器、TP1 检查器、模糊测试、内存网络、仿真、无界面 Univer
regressions/    回归语料库
scripts/        变异测试清单与运行器
probes/         针对 Univer 行为的实测脚本
```
