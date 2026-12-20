# 09 · 测试与评审策略

> **规范性**。收敛性不能靠手工测试保证。本项目的质量门由六层自动化测试、两套变异测试、一个回归语料库和对抗评审流程构成。本文规定每一层必须证明什么、放在哪里、怎么运行。

## 1. 测试分层

| 层 | 证明什么 | 方法 | 位置 |
|---|---|---|---|
| **L1 例子** | 每条转换规则（`T-*`）、每种 COP 的应用语义、形状校验、状态校验、限额、规范形式、协议解析、Room 提交流水线的每个分支、客户端 id 的派生、存储契约 | 表驱动的具体例子，含边界（同一缝隙、相邻、包含、空结果、越界） | `packages/ot/test/{model,struct,transform,validate,tryapply,extract,diff}.test.ts`、`packages/protocol/test/parse.test.ts`、`packages/server/test/{room,identity,storage}.test.ts` |
| **L2 属性** | TP1（INV-2）、合法性保持（INV-3）、确定性与键序无关（INV-4）、冲突对称与拼接一致（T-5、T-6，即 INV-5）、模型不变量（INV-M1..M6） | 随机状态 `S` 与在 `S` 上合法的 `A`、`B`（单个操作与序列），`checkTp1` 比较两条路径的完整状态和"见证"（行列身份）；fast-check 版本负责收缩。检查器和生成器自己也有测试：`check.test.ts` 逐条不变量构造违例，`gen.test.ts` 检查生成器满足 REQ-T1、模糊驱动能把失败写成可重放的用例 | `packages/ot/test/tp1.prop.test.ts`（`FUZZ_RUNS`，默认 40 000；检查覆盖矩阵的扫描不论 `FUZZ_RUNS` 至少 40 000 对，§1.1）、`tp1.fuzz.test.ts`（`FUZZ_RUNS`，默认 1 000 000）；`packages/testkit/test/{check,gen}.test.ts` |
| **L3 应用差分** | 04 的应用保真：任意合法 COP 写入真实 Univer 后，`readBook` 等于模型 | 随机合法 COP 序列同时应用到模型和无界面 Univer，每步比较 | `packages/client/test/apply.diff.test.ts` |
| **L3b 加载差分** | `UniverEditor.load` 能把任意 Univer 状态原地带到任意规范化目标状态，之后捕获正常 | 随机状态对 | `packages/client/test/load.diff.test.ts` |
| **L4 捕获差分** | 04 的捕获保真：真实 Univer 命令 → COP → 模型与第二个 Univer，三者一致；无回声 | 在作者副本上执行随机用户命令（`testkit/src/user.ts`），每次 `flush` 后校验操作逐个合法、模型重放等于作者状态、副本（完整的 `UniverEditor`）应用后等于作者状态且没有要回发的东西。变体：无公式、带公式插件、未定型的初始值、每次 flush 多条命令、撤销/重做 | `packages/client/test/capture.diff.test.ts`；确定性的顺序用例在 `capture.order.test.ts`；评审发现的定点用例在 `adapters.regress.test.ts` |
| **L5 场景与仿真** | 05–07 的全部行为：收敛（INV-1）、不丢不重（INV-6）、在途一致（INV-7）、rev 连续（INV-8）、每个本地操作都有交代（INV-10）、重新同步只因并发（INV-13）、存储可重放（REQ-S3） | ① 场景测试：内存网络上由测试决定每一帧何时送达、哪条连接断开、哪个定时器触发，每个场景以它固定的需求或评审发现命名；包含"服务端行为异常"的故障注入（篡改、丢帧、伪造帧）。② Hub 并发测试：同一时刻多个连接、可控的异步存储与鉴权。③ 随机仿真：N 个客户端 + Hub + 存储，随机调度编辑、投递、断线、定时器（含迟到）、单次与持续的存储失败、快照失败、发送抛错、进程崩溃；可配置只读者与共用密钥；每次运行结束检查全部不变量。有纯模型客户端（量大）和真实 Univer 客户端（量小）两种 | 场景：`packages/client/test/session.test.ts`、`packages/server/test/{hub,identity}.test.ts`；仿真：`packages/testkit/test/sim.test.ts`（模型；它跑的随机世界见 §1.2 末尾的配置清单，每个配置 `SIM_RUNS` 次）、`packages/client/test/sim.univer.test.ts`（Univer）；工具：`packages/testkit/src/{net,sim,sim-univer}.ts` |
| **L6 端到端与传输** | 真实 WebSocket + 文件存储 + 进程重启；传输层对不守规矩的对端（不读取、二进制帧、超大帧、沉默）；文件系统出错时的存储（短写、写入 0 字节、`fsync` 失败、截断失败、磁盘写满）；任意两次改变磁盘的调用之间崩溃后的存储（按"未 `fsync` 的数据和目录项可能丢失"的模型生成每个崩溃状态，新建的文件和存储自己建的根目录也算目录项；检查已确认的创建、追加、快照都在，没有确认过创建时同一个 id 能重新创建；装载交出的一切也算已确认，每次装载之后有一个崩溃点；还有三种历史：注入一次目录 `fsync` 失败、按 Hub 和房间的做法继续之后的每个崩溃状态，追加的 `fsync` 与回退的截断都失败、下一次装载交出那一行之后的每个崩溃状态，以及进程在任意一次改变磁盘的调用（包括建根目录）之前死掉、新进程装载并确认追加之后的每个崩溃状态；覆盖什么、不覆盖什么见 §1.3）；以 `FileStorage` 为盘的整体仿真（写入撕裂、截断失败、重启） | 冒烟与故障注入；`node:fs` 打桩；仿真 | `packages/server/test/{e2e,ws,storage.fault,storage.crash,storage.r6}.test.ts`、`packages/testkit/test/sim.file.test.ts` |
| **静态约束** | ENG-1..4、ENG-7、REQ-A1..A4、REQ-G5 | 扫描源码的 import、全局对象、`catch` 位置、清单与锁文件 | `packages/testkit/test/purity.test.ts` |
| **静态约束（`ot`）** | 02 REQ-M40：以数据为键的对象只经 `keyedObject` 建成 | 用 TypeScript 编译器扫描 `packages/ot/src`，以数据为键的赋值、`setOwn`、`Object.assign`、`fromEntries`、`defineProperty`、计算键、展开索引签名类型的值，每一处都在允许表里写明理由。扫描读磁盘上的源码，所以 `UC_MUTANT` 的变异体它看不见，那些由下一行的测量杀死 | `packages/ot/test/keyed.test.ts` |
| **资源** | 05 REQ-P25（每单位的代价）、06 REQ-S43、02 REQ-M40 | 与同一进程、同一时刻的标尺比较：本线程的 CPU 时间（`process.threadCpuUsage()`，3 次取最短）、完整回收之后的堆；不比较绝对值。断言留 3 倍余量，因为机器的负载在变 | `packages/ot/test/{meter,keyed}.test.ts`、`packages/server/test/keyed.test.ts`、`room.test.ts` 的 R3P-2 |
| **追溯** | 本目录每个编号都有测试引用，或在 §6 的豁免表里说明原因；测试引用的编号都在规范里有定义 | 扫描 | `packages/testkit/test/trace.test.ts` |

### 1.1 生成器要求（REQ-T1）

- 状态生成器偏向**小而密**的表（最多 3 张表、7×6 格），让操作高概率相互作用。
- 操作生成器依赖当前状态产生合法操作（如 `merges.remove` 只删现有合并）。
- L2 对每一对 COP 类型都要有非零命中；`tp1.prop.test.ts` 的第一个扫描（单个操作的对）统计覆盖矩阵，任何一格为 0 即失败。这个扫描至少跑 40 000 对（`MATRIX_RUNS`），`FUZZ_RUNS` 更大时跑 `FUZZ_RUNS` 对，所以每次提交的 `pnpm test`（`FUZZ_RUNS=20000`）、`pnpm test:fast` 都检查矩阵。默认种子下矩阵在第 21 572 对第一次填满（最少见的一格 `rows.move x sheet.remove` 每 20 万对约 26 次；另试的十个种子在 9 114–22 218 对之间填满），20 000 对时还缺一格；多出的 20 000 对在 `pnpm test` 里多花约 6 s 的线程 CPU（本机负载 10–20 时两次测得 6.0 s、5.9 s）。第二轮规范评审 SR2-A2：之前只在 `FUZZ_RUNS ≥ 40000` 时检查，`pnpm test` 设 20 000、`pnpm fuzz` 不跑这个文件，一个从不产生 `exclusive` 的生成器（评审 A 的变异体）通过了 §4 的每一道门禁；现在它在 `pnpm test` 的这个文件里失败。
- 单元格内容生成器必须包含"Univer 自己不会这样存"的值经规范化后的形式（`WILD_CONTENT`）。
- **宽配置**（`GenOptions.wide`，`genWideBook`，R3T-8）：默认配置为了相互作用而收窄了取值，产生不了大多数样式键、`p si ref xf ft fd`、大小写不同的表名等。宽配置补上这些类别：全部扁平样式键（包括奇怪但规范的值）、全部内容键（`WIDE_CONTENT`，含带 `ft`/`fd` 的公式与非公式内容）、各种形状的 `custom`、只差大小写的表名（两个并发操作取同一个名字的不同大小写）、少见字符的表 id 与新 id 的 `sheet.insert`、多键的 `sheet.set`、`book.set` 的名字、`h`/`w` 为 `0` 的行列属性。`tp1.fuzz.test.ts` 把 40% 的次数给宽配置（单操作对 20%、序列 20%）；`gen.test.ts` 检查宽配置的合法性、各类别的命中下限，并用它跑 TP1。
- **服务端的路径**：`checkTp1` 在逐个操作比较两条路径之外，还按服务端的方式应用同一段历史：`A` 作为一个变更集、`B1` 作为一个变更集，各经 `tryApplyOps(…, limitCheck)`（写时复制，02 §9），结果必须与逐个应用相同。`limitCheck` 的拒绝不是分叉（02 §8：上限不是前置条件），所以被它拒绝时只要求不带 `limitCheck` 的 `tryApplyOps` 接受。生成的状态很小（最多 3 张表、7×6 格），模糊测试只能碰到"至少保留一行/一列"的拒绝；行列数、表数的上限和工作量预算碰不到，由 `tryapply.test.ts`、`perf.test.ts` 的固定用例和仿真（`APPLY_FAILED_BY_LIMIT`）覆盖。
- 随机测试必须打印种子；L2 失败时把收缩后的反例写入 `regressions/_failures/`（ENG-10）。

### 1.2 仿真必须检查的断言（REQ-T2）

每次仿真运行结束（网络排空、所有会话 `settled`）必须检查：

1. 每个客户端的 `editor.digest()` 等于 `room.digest()`（INV-1）。
2. 用存储重新打开文档得到的状态、rev、历史哈希与内存中的 Room 相同（REQ-S3）。
3. 日志 rev 连续、哈希成链（INV-8）；每个 `(client, seq)` 至多出现一次（INV-6）。
4. 开启记账的配置下，每个带标记的本地修改恰好处于以下之一（INV-10）：在历史中恰好一次；在某次报告的 `discarded` 中（此时不在历史中）；在某次报告的 `uncertain` 中。检查按次数数（`checkAccounting`）：同一个修改报告两遍也是失败。没有载荷、放不下标记的操作（行、列、子表的插入、删除、移动与合并）不被追踪（10 LIM-74），由会话的单元测试固定。`uncertain` 只允许出现在能产生它的配置里（小的 `MAX_BEHIND`，或共用密钥）；默认限制、各持各的密钥时出现即失败。
5. `resync` 的原因只能是预期集合（INV-13）：`conflict`、`CONFLICT`、`TOO_OLD`、`UNSUPPORTED`、`server`、`undeliverable`；原因属于限额的 `APPLY_FAILED`（说明须完整匹配 `operation <i> (<t>): ` 加上 02 的四种限额原因之一：表至少保留一行或一列、行列或子表太多、一个变更集移动的单元格行列合并太多）；把转换预算调小的配置里的 `too-much-work`；有存储故障的配置里的 `UNSTORABLE`；只读者的 `FORBIDDEN`；以及共用密钥的客户端发现密钥被别人使用时的 `protocol`。出现 `diverged`、`apply-failed`、`capture-failed`、`INVALID` 或其他 `protocol` 即失败：它们表示实现有缺陷，而不是并发的正常结果。唯一写明的例外是 10 LIM-18（03 Q3-2）：去重后的名字已被占用时后到者以 `apply-failed` 重新同步。仿真不会遇到它，所以这里不为它放宽：生成器的名字池里没有形如 `名字_xxxx` 的名字（`packages/testkit/src/gen.ts` 的 `NAMES`、`WIDE_NAMES` 的注释），去重的结果只能与另一次去重的结果相撞，要两张表 id 的 `hashStr` 前四位相同，而模型仿真用的表 id 两两不同（Univer 仿真的表 id 由 Univer 随机取，两张表前四位相同的机会每对约 1/65 536，还要两次去重恰好得到同一个名字）；`server/test/room.lim18.test.ts` 检查这两点，并在两个会话上固定 LIM-18 的两种情形（第二轮规范评审 SR2-A1）。
6. 没有会话以致命错误停止；房间只因被注入的存储故障而停机或保存快照失败；会话 `close()` 时不再持有任何未确认的操作；不共用密钥的客户端从不收到 `REPLACED`（05 REQ-P24）。

仿真必须覆盖的配置（`sim.test.ts`）：只有投递顺序变化；全部故障；全部故障 + 记账；小限制（快照、日志修剪、过旧、补发改快照）；小限制 + 记账；共用密钥 + 记账；只读者 + 记账；长时间存储故障与迟到的定时器 + 记账；关闭滞后于已写出的帧（会话放弃的连接上的 `hello` 可能晚于它新连接的 `hello` 到达，R3P-4）+ 记账；补发按一个条目一片处理（会话的 `CATCHUP_SLICE_WORK = 1`），片与片之间穿插投递、编辑、断线和迟到的定时器 + 记账，以及同样的分片 + 小限制（R4P-A4，07 REQ-C39、REQ-C40）；不透明与独占操作。小限制的配置也把转换预算调到几十对，使 `too-much-work` 与计量出的 `TOO_OLD` 出现（05 REQ-P25）。

### 1.3 存储的崩溃模型覆盖什么（L6）

`storage.crash.test.ts` 把 `node:fs` 包起来：在每一次改变磁盘的调用（以写方式打开、`write`、`ftruncate`、`fsync`、`rename`、`unlink`、`mkdir`）之前，以及每次装载返回之后，把被跟踪的目录树复制几份，按下面的模型丢掉一部分，再用一个新的存储打开每一份，与那一刻已确认的东西比较。

模型：
- `whole`：此前的每个调用都在盘上。
- `data`：每个文件只剩它上一次 `fsync` 时的内容（从未 `fsync` 过的新文件是空的；没有 `fsync` 的截断也被撤销）。
- `names`：自它所在目录上一次 `fsync` 以来的改名、新目录（递归 `mkdir` 建出的每一级）、新文件、删除都被撤销。
- `both`：两者一起。
- `torn`：`whole`，再加上正在进行的那次写入的前一半。

被跟踪的目录树是存储根目录的上两级：存储自己建 `var/data`，所以根目录和它上一级的名字也被跟踪（R6SA-2）。"已确认"是 `append`、`create`、`saveSnapshot` resolve 了的，以及装载交出的一切（读者在它上面被欢迎，作者把其中自己的条目当作确认，R6SA-1）。文档不见了而它的创建从未被确认时，必须能以同一个 id 重新创建。模型自己也被检查：关掉 `fsync` 时，必须有崩溃状态丢掉已确认的 rev。

覆盖的历史：普通的一生（创建、追加、快照、整理、搁置日志、残缺的末行）；一次目录 `fsync` 失败之后按 Hub 和房间的做法继续；追加的 `fsync` 与回退的截断都失败、下一次装载交出那一行；进程在任意一次改变磁盘的调用之前死掉（包括构造时建根目录的那一次），没有写下去的东西只在页缓存里，新进程装载（或创建）、交出、继续追加。

不覆盖的（每一条都可能让真实的断电丢掉这个模型说不会丢的东西）：
1. **没有真实断电**。模型是 POSIX 对 `fsync` 的承诺，不是测量（LIM-38）。只在 macOS（APFS）上运行过；Linux 的 ext4、xfs，网络文件系统、同步盘都没有跑过（LIM-27、LIM-39）。
2. **`fsync` 的成功被当作持久**。一次失败的 `fsync` 被模型当作"什么也没写下去"，之后成功的 `fsync` 当作真的成功；Linux 在写回失败后可能丢弃脏页、之后的 `fsync` 却成功（LIM-38 ①）。磁盘自己的写缓存不在模型里（LIM-38 ②）。
3. **一个文件之内的顺序**。`data` 把一个文件整个退回上一次 `fsync` 的内容，`torn` 只加上正在写的那次的前一半。后面的页落盘、前面的页是零这样的状态（某些文件系统断电后会有，LIM-16）不生成。
4. **跟踪之前就在的文件被当作已持久**。运维放回去的快照或日志、另一个进程写下没有 `fsync` 的文件，模型都当作在盘上；装载对它们的 `fsync`（REQ-S61）由 `storage.r6.test.ts` 检查调用是否发生，不由崩溃模型检查。
5. **被跟踪的树之外**。根目录上两级以外的各级（REQ-S62 一直同步到文件系统的顶）不在树里；对它们的 `fsync`、在挂载点停下、经过符号链接取真实路径，都由 `storage.r6.test.ts` 检查调用，不由崩溃模型检查。整棵树在一个文件系统上。
6. **改名是原子的**。一次 `rename` 要么在、要么被撤销；不生成新旧两个名字都在或都不在的状态。
7. **只有一个进程、一个线程**。第二个写者（LIM-10）、同时进行的调用不在模型里；死亡只发生在两次调用之间（`torn` 近似一次写到一半）。
8. **几乎只有存储**。只有一条历史经过 Hub（R5SA-1 的创建），其余直接调用存储。"装载交出的算作已确认"按 REQ-S19、REQ-P5 而定；它经 Hub 的后果由第六轮评审 R6SA-1 的探针复现过，崩溃模型里没有经 Hub 的这条历史。
9. **元数据只有内容和名字**。修改时间、权限、inode 号不在模型里：崩溃后修改时间与记住的不同，只影响已经不在的那个进程。

## 2. 变异测试（REQ-T3）

测试本身也要被检验：故意改坏实现，测试必须失败。

| 套件 | 对象 | 方法 | 运行 |
|---|---|---|---|
| 转换规则变异 | `transform` 的每条规则 | 进程内：用 `createTransformSeq(包装后的 pairFn)` 构造有缺陷的转换，L2 检查器必须对每个都找到反例 | `packages/ot/test/mutation.test.ts`（在 `pnpm test` 内） |
| 协议与适配器变异 | `Room`、`Hub`、`FileStorage`、协议解析器、WebSocket 传输、`Session`、`Capture`、`applyToUniver`、`UniverEditor`，以及 `packages/ot` 里转换规则之外的部分 | 源码文本替换：`scripts/mutants.ts` 列出每个变异体（一处替换、它破坏的要求、应当杀死它的测试文件），由 `vitest.config.ts` 里的插件在内存中应用，逐个运行测试并要求失败。分组：`S` Room、`H` Hub、`F` 存储、`P`/`W` 解析与传输（`W` 组也含 Hub 的入站积压上限）、`T` 转换的工作量计量（`ot/src/transform.ts` 的预算，经房间的测试观察）、`K` 属性测试的检查器（`testkit/src/check.ts` 的 `checkInvariants`，由 `testkit/test/check.test.ts` 逐条不变量构造违例来杀死；`K12` 是回归语料的装载检查）、`M` 转换规则之外的模型（`packages/ot` 的校验、应用、提取、差分，由 `ot/test` 的例子测试杀死）、`C` 会话、`A` 适配器 | `corepack pnpm test:mutants`；只跑某几组：`node scripts/mutants.ts S H`；改动被变异的源码之后先用 `node scripts/mutants.ts --check` 确认每个变异体的查找文本仍然恰好出现一次 |

规则：

- 变异体存活 = 测试有洞。必须补测试直到杀死；确实无法区分行为的（等价变异体）从清单移除，并把理由写在 `scripts/mutants.ts` 顶部。
- 新增或修改 `Room` 提交流水线、`Session` 状态机、适配器的检查点时，同步新增变异体。
- 清单里每个替换文本在源文件中必须恰好出现一次，否则脚本直接报错（防止变异体随重构悄悄失效）。

## 3. 回归语料库

- 目录 `regressions/`，每个用例一个 JSON：`{ id, title, source, kind, ... }`，格式见该目录的 README。`kind: "tp1"` 是状态加一对操作序列与期望，永远不允许分叉：

  | `expect` | 含义 |
  |---|---|
  | `converge` | 必须转换成功并满足 TP1 |
  | `conflict` | 必须报告冲突 |
  | `any` | 转换或冲突都可以 |
  | `rejected` | `a` 或 `b` 必须在 `state` 上被 `validateOp` 或 `precheck` 拒绝。用于"修复方式是让这个操作不合法"的缺陷：服务端拒绝它，转换看不到它（用例 0017–0021） |

- **按写下的形式重放**（`testkit/src/corpus.ts` 的 `replayForm`，R3T-9）：用例原样重放，所以必须用今天的形式写：状态是 `normalizeBook` 的不动点（02 REQ-M25），操作中新表的 `raw` 和单元格样式条目是规范形（02 REQ-M28、REQ-M35，期望 `rejected` 的用例的操作除外，它们原样重放；状态不例外）。不是今天形式的用例让运行失败（`regression <id>: state|a|b not in today's form`），而不是被悄悄改写成别的样子再重放。确有必要保留旧形式的用例标记 `"historical": true`，只有它在重放前被换成今天的形式。目前没有这样的用例：`OT_VERSION = 2` 之前写的 0001–0008、0013、0014 已于 2026-12-07 改写成规范形，各自的 `note` 写明了改写；0004 改写后原来的 B 规范化后等于初始值，不再表达标题，于是换了一个仍然表达它的 B。`regressions.test.ts` 的"cases are replayed as written (R3T-9)"检查这两点。
- `source` 记录来源：评审发现编号、模糊测试种子、缺陷报告。
- `packages/testkit/test/regressions.test.ts` 加载并重放全部用例。**用例只增不删**；语义变更使期望过时的，改期望并在 `note` 里写明原因。
- 属性测试失败时，testkit 把收缩后的反例写入 `regressions/_failures/`（不入库），人工确认后整理成正式用例。
- 不适合表达成 `tp1` 用例的缺陷（协议时序、适配器行为）以具名测试的形式固定：测试名里写评审发现编号（如 `R1P-1`），位置见 §1。
- **先失败后修复**（ENG-6）：回归用例必须在修复前失败。对事后补的用例，用"临时改回缺陷实现，确认测试失败"来证明（§2 的变异体就是这种证明的固化形式），并在评审处置记录里注明。

### 3.1 修过的缺陷的性质测试（`props` 项目）

- 每个修过的缺陷按它破坏的不变式归到一个族；每个（包，族）一个文件 `packages/<pkg>/test/props/<族>.prop.test.ts`，在 vitest 的 `props` 项目里运行（`corepack pnpm test:props`；`corepack pnpm test` 跑全部项目，也包括它），`unit` 项目不收这个目录。
- 一条性质按规范的文字写出不变式，在生成的输入上检查；被推翻时报 `violated <规范编号>` 和收缩后的反例。每个文件有自己的默认种子，`PROPS_SEED`、`PROPS_RUNS` 可改。
- 验收：把缺陷的修复改回去（它的回退变异体：`scripts/mutants.ts` 里的，或批次自己写的），这个族的文件单独运行就必须杀死它，而且是被性质的断言杀死（崩溃、超时、生成器自己的检查都不算），重跑也杀死。改的是别的包的变异体，归那个包的批次。
- 用到反射或 `process` 的共享代码放在测试一侧，不放进 `packages/<pkg>/src`：`packages/ot/test/indexed.test.ts` 守着 10 LIM-130 的精确位置清单。
- 完成的批次：`ot`（2026-12-16，修复改过 `packages/ot/src` 的 74 个缺陷：73 个被性质抓住，R3T-own1 是发布之前就换掉的草稿，结果与发布的代码相同，不是性质；11 个文件、61 条性质，整个项目约 14 s；记录 `.review-scratch/props-ot/record.md`）；`ws`（2026-12-16，修复只改过 `packages/server/src` 的 `storage.ts`、`ws.ts`、`index.ts` 的 139 个缺陷：全部被性质抓住，136 个经目录里的回退变异体，3 个没有回退变异体的由批次自己写的 PW1–PW3 抓住；23 个文件、73 条性质，单个文件 1 至 16 s，两批合起来整个项目约 1 分钟；目录里的 W141 改回去之后不能编译，不算；生成器自己的覆盖阈值只在默认的种子与次数下强制，换种子时只提示；记录 `.review-scratch/props-ws/record.md`）；`hub`（2026-12-17，修复改过 `packages/server/src` 的 `hub.ts`、`room.ts`、`identity.ts` 之一的 107 个缺陷：101 个经目录里的回退变异体被性质抓住，4 个由批次自己的新变异体 PH1–PH6 抓住，2 个写不成性质——R15P-A4 只差堆的大小，R2Q-06#8 只是类型——由类型检查与原来的测试守着；310 个变异体任务里 307 个两次都被性质的断言杀死，H168、W4 论证为等价，S230 每次都耗尽内存、不算；13 个文件，单个文件 1 至 10 s，三批合起来整个项目约 87 s；记录 `.review-scratch/props-hub/record.md`）；`session`（2026-12-17，修复只改过 `packages/client/src` 里 `univer/` 之外的文件（`session.ts` 93 个、`editor.ts` 2 个）的 95 个缺陷，清单出自第二十九轮之前的盘点：72 个经目录里的回退变异体被性质抓住，10 个由批次自己的新变异体 PS1–PS10 抓住，13 个没有覆盖，由原来的例子测试守着——R7P-B6、R12P-QB4 等价或没有可测的，R4A-own4、R5A-LIM60 要引擎，R21P-B1、R27P-A1、R28P-A4 只有引擎真实的栈耗尽才显出来，R2S-1、R2S-2、R2S-8、R18P-B1、R28P-A2、R28P-A3 生成器没有达到；194 个变异体任务里 138 个两次都被性质的断言杀死，54 个两次都存活（各有理由），C340 两次都超时、C219 一次超时一次杀死，都不算；13 个性质文件加 2 个辅助文件，单个文件 1 至 12 s，四批合起来整个项目约 103 s；记录 `.review-scratch/props-session/record.md`）；`protocol`（2026-12-17，修复改过 `packages/protocol/src`、或跨协议、会话与服务端（不含 `ot`、`univer`、testkit）的 74 个缺陷，清单出自第二十九轮之前的盘点：66 个经目录里的回退变异体被性质抓住，8 个由批次自己的新变异体 PP1–PP10 抓住，没有未覆盖的；233 个变异体任务两次都被性质的断言杀死；C510、C518、C109、C110 已不在目录里，它们的缺陷 R28P-B2、R6P-B2 由同一缺陷的别的回退变异体抓住；12 个性质文件加 4 个辅助文件，单个文件 1 至 5.4 s，五批合起来整个项目约 134 s；没有用 `session` 批的 `world.ts`、`drive.ts`：协议的性质要一个能在任何时候发任何帧的服务端，用脚本化的对端、`hub` 批的 `wire` 与真实的 Hub、Room；记录 `.review-scratch/props-protocol/record.md`）；`late-protocol`（2026-12-17，第二十九轮之后协议、会话与服务端的 7 个修复，清单出自补充盘点 `props-inventory/ledger-c.jsonl`：R29P-B3、B2、B4、A1、B1、QA3 与 RWP2-A1，全部经目录里的回退变异体被性质抓住，18 个变异体任务两次都被性质的断言杀死；R29P-A1 是真实的栈的缺陷，性质用一个不要耗尽的栈的不变量杀死它的变异体；4 个性质文件（`packages/client/test/props/late-*.prop.test.ts` 三个，`packages/server/test/props/late-dedup.prop.test.ts`），单个文件 2 至 8 s；记录 `.review-scratch/props-late/record.md`）；`adapters-capture`（2026-12-18，适配器的三批之一：修复改适配器 `packages/client/src/univer` 或 testkit 判据、属于捕获、发出、应用、宿主合约与判据一类的 78 个缺陷，清单出自三份盘点、去掉前几批已有的；74 个被性质抓住，68 个经目录里的回退变异体、6 个只经新变异体 PC1–PC10，200 个变异体任务里 194 个两次都被性质的断言杀死；没有覆盖的 4 个：R2A-14 的 A31 论证为等价，R10A-structuredClone、R13A-own5 是扫描守着的源码规则，R1P-31 是工具；性质里用真的 headless Univer；16 个性质文件与测试侧的 `adcap-world.ts`，单个文件 2 至 18 s；记录 `.review-scratch/props-adcap/record.md`）；`adapters-flow`（2026-12-18，适配器的三批之二：终止、工作量、报告时机、流量控制、监听器的生命周期、失败与拒绝的报告一类的 80 个缺陷；79 个被性质抓住，78 个经目录里的回退变异体、R2A-10 只经新变异体 PT1，244 个变异体任务里 224 个两次都被性质的断言杀死；没有覆盖的 R14A-QA4 的 A561 在现在的代码上没有区别；6 个性质文件与测试侧的 `adflow-world.ts`、`adflow-ends.ts`，单个文件 10 至 37 s；记录 `.review-scratch/props-adflow/record.md`）；`adapters-formula`（2026-12-18，适配器的三批之三：公式回声、原始形式的装载、读的分析、表名大小写一类的 80 个缺陷；58 个被性质抓住，51 个经目录里的回退变异体、6 个只经新变异体 PF1–PF10（R6A-seed12225、R7A-X1、R7A-s80314、R8A-B1、R7A-X3、R8A-s71802），R5A-A2 的 A147 两次都被另一族的 LR1 杀死，协调人算作抓住；117 个变异体任务里 95 个两次都被性质的断言杀死，22 个两次都存活；没有覆盖的 22 个：11 个的代码在第九轮撤下（REQ-AD91/109、106、107、110、113、114、92），没有可以回退的；4 个时序缺陷（R7A-seed9018、R7A-X4、R7A-X5、R8A-s630045）要在引擎自己的计算的 await 之间插入操作，性质确定地到不了；R22A-A4 的 A861 只在土耳其语的运行环境里不同，区域设置是宿主要求，论证为等价；6 个的机制被从没有状态的稳定结果的运行取代（R6A-A2、R6A-A6、R8A-A2、R6A-seed12035、R7A-B9、R12A-REQ-AD148）；4 个性质文件与 testkit 的 `props/formula-refs.ts`，单个文件 4 至 85 s，整个性质项目 102 个文件约 283 s；批次的两条发现：单独的行数缩减剪掉组的两个带公式的格之一（P26A-C1 的第二种形状，交修复 ad25）、原始 `cellData` 里的 null 行之后 Univer 自己的插列抛出（不阻塞，见 `docs/reviews/non-blocking-findings.md`）；记录 `.review-scratch/props-adform/record.md`）。

## 4. 门禁

| 命令 | 内容 | 何时 |
|---|---|---|
| `corepack pnpm typecheck` | TypeScript 严格模式 | 每次提交 |
| `corepack pnpm test` | L1–L6、静态约束、追溯、转换规则变异、L2 模糊（`FUZZ_RUNS=20000`：`fuzz` 项目的 `tp1.fuzz.test.ts` 20 000 例；`tp1.prop.test.ts`、`meter.test.ts` 按 20 000，覆盖矩阵按 40 000 对，§1.1） | 每次提交 |
| `corepack pnpm test:props` | 修过的缺陷的性质测试（§3.1），`pnpm test` 里也跑 | 改动对应的包后 |
| `corepack pnpm test:mutants` | 协议与适配器变异 | 改动 `server`、`client` 后；合并前 |
| `corepack pnpm fuzz` | L2 加大次数：只跑 `fuzz` 项目（`tp1.fuzz.test.ts`，四成用宽配置），`FUZZ_RUNS` 默认 200 000，是 `pnpm test` 里同一个文件的 10 倍，种子随时间变；不跑 `tp1.prop.test.ts`，覆盖矩阵由 `pnpm test` 检查 | 改动 `ot` 后；合并前 |
| `corepack pnpm soak` | 仿真与差分加大次数（`SIM_RUNS=3000 SIM_UNIVER_RUNS=400 DIFF_RUNS=1500`），跑 `package.json` 的 `soak` 列出的 15 个文件，也就是读这三个变量的全部测试文件：模型仿真 `packages/testkit/test/` 的 `sim`、`sim.r10`、`sim.r11`、`sim.r13`、`sim.r16`、`sim.r17`、`sim.bound`、`sim.file`（`SIM_RUNS`），Univer 仿真 `packages/client/test/sim.univer`（`SIM_UNIVER_RUNS`），差分 `packages/client/test/` 的 `apply.diff`、`load.diff`、`capture.diff`、`hostile.diff`、`adapters.r4.raw`、`adapters.r4.plain`（`DIFF_RUNS`）。`packages/testkit/test/scripts.test.ts` 检查以后读这三个变量的文件也在清单里（或在它的豁免表里写明理由），清单里的文件都读它们、`soak` 给的值大于每个文件自己的默认，以及 `fuzz` 的默认大于 `test` 的（第二轮规范评审 SR2-B6：之前 `soak` 只列 15 个里的 5 个） | 改动 `server`、`client`、适配器后；合并前 |
| 夜间 | `FUZZ_RUNS=1000000 corepack pnpm fuzz` 与 `corepack pnpm soak` | 每天 |

次数由环境变量调节：`FUZZ_RUNS`（L2 模糊）、`DIFF_RUNS`（L3/L3b/L4）、`SIM_RUNS`（模型仿真）、`SIM_UNIVER_RUNS`（Univer 仿真）。`pnpm test` 设 `FUZZ_RUNS=20000`，为的是 `fuzz` 项目（`tp1.fuzz.test.ts` 自己的默认是 1 000 000）在每次提交时短；`tp1.prop.test.ts` 的其余扫描与 `meter.test.ts` 也读它，所以在 `pnpm test` 里按 20 000 跑，不按它们自己的默认 40 000（`pnpm test:fast` 不设它，按 40 000 跑）。这一点保留：每次提交的 L2 花费不变，覆盖矩阵不受它影响（§1.1）。

合并条件：`corepack pnpm verify`（= typecheck + test）全绿；按上表追加对应的加量运行；AGENTS.md 的检查清单逐项满足。

## 5. 评审流程

### 5.1 对抗评审（必须）

以下改动合并前必须经过至少两个**独立**评审者的对抗评审：规范文档（02–08）、`ot` 包、适配器、`Room` 的提交路径、`Session` 状态机、存储实现。

- 评审者拿到的是**规范和代码本身**，不是作者的结论；任务是"找出让副本分叉、丢数据、重复提交、死锁或违反不变量的具体输入"。
- 每个发现必须是可执行的反例（状态 + 操作，或事件时序，或探针脚本），或明确指出规范与代码、规范与 Univer 源码的不一致。没有复现的只能算"疑点"，单独标注。
- 评审者还要检验测试：指出生成器产生不了的行为类别，给出现有测试杀不死的变异体。
- 评审记录存入 `docs/reviews/<日期>-<对象>-<轮次>-<主题>.md`；处置记录（每条发现的结论：确认并修复 / 设计上已规避 / 不成立 / 记为已知限制，以及对应的回归用例）存入同目录的 `<日期>-<轮次>-triage.md`。
- 确认的发现**先**变成会失败的回归用例，再修。

### 5.2 反复校验

- 修复之后重跑 §4 的全部门禁（含加量运行），并让新的评审者针对修复再攻击一轮。
- 规范与实现各自至少两轮；最近一轮没有"分叉 / 丢数据 / 重复提交 / 死锁"级别的新确认发现，才算通过。达不到时如实记录现状，不得宣称通过。
- 门槛只看两类情形：一是正常合约能达到的情形，即诚实的宿主遵守 04 §4 的宿主要求，时钟与定时器按文字的合约工作，所做的事在规范的 ASM 条目允许之内；二是不可信的网络输入，即任何对端或服务器的帧，任何时序；客户端主动的重复发送（即使在同一个连接内）、恶意的重发、断线重连、跨连接的重放都属于这一类，必须正确处理。同一个保持打开的连接上，发送方只发了一次、传输层自己违反有序且恰好一次交付的合约（擅自重复、丢失或乱序）时，属于环境失约（用户的确认，2026-12-16，协议第三十一轮）。只在环境失约时才触发的问题不阻塞一轮，也不重置"连续两轮"的计数，例如 LIM-105 声明可信的时钟违反合约、宿主替换内建、引擎自身的故障、真实的栈已经用完；这类问题记为限制或后续加固（用户的裁定，2026-12-16）。此前各轮的结论不追溯改动。
- 中间各轮按变更与关联风险增量复核，每轮仍至少两名独立评审者；连续两轮通过之后的收尾与最终全量验证不变。不阻塞的发现集中记在 `docs/reviews/non-blocking-findings.md`，不扩大评审范围。

## 6. 追溯（REQ-T4）

- 规范 00–10 中出现的每个编号（`REQ-*`、`INV-*`、`T-*`、`LIM-*`、`ASM-*`、`ENG-*`），必须在测试源码（`packages/*/test`、`packages/testkit/src`）、回归语料或 `scripts/mutants.ts` 中被引用，或者列在下面的豁免表里并说明原因。
- 测试里引用的编号必须在规范中有定义（防止引用已废弃或不存在的编号）。各文件末尾"已废弃的编号"一节列出的编号不参与第一项检查，也不允许被测试引用。
- `packages/testkit/test/trace.test.ts` 执行这两项检查，并解析下表（两个标记之间的表格行）。

### 不由自动化测试直接引用的编号

<!-- trace-exempt:begin -->
| 编号 | 原因 |
|---|---|
| REQ-G4 | 元要求（"收敛性由三层测试证明、测试由变异测试检验"）：它描述的是测试体系本身，由 §1 的分层、§2 的两套变异测试和本节的追溯检查共同体现，没有单个测试能固定它 |
| REQ-T4 | 由 `packages/testkit/test/trace.test.ts` 自身执行；该文件为避免自证而不参与扫描 |
| ENG-6 | 流程约束（缺陷先有会失败的用例）：由评审处置记录的"回退证明"列和合并前检查清单保证，不是程序行为 |
| ENG-9 | 流程约束（新增可同步的 mutation 必须更新 A1、04 与 L4）：由合并前检查清单保证；未登记的 mutation 在运行时被捕获为独占操作（LIM-9），那部分行为有测试 |
| ASM-1 | 对将来放开的插件族的假设（它们的 mutation 与模型操作、与其他族可交换）。本版本的捕获从不产生 `opaque`（04 REQ-AD20），没有任何族被放开，所以没有可以验证它的对象；T-O1 至 T-O3 本身有测试。放开一个族时，必须先为它写差分测试（03 §7），并把本条从豁免表移除 |
<!-- trace-exempt:end -->
