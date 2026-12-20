# 03 · 转换（OT）

> **规范性**。本文规定 `packages/ot/src/transform.ts` 的以下导出：`transform`、`transformSeq`、`createTransformSeq`、`dedupeName`、`sheetOf`、`isHiddenValue`、`sheetTakenOutOfView`。
>
> 模型、操作、`applyOp`、`validateOp`、`precheck` 见 [02-model.md](02-model.md)。
>
> 记号：
> - `=` 表示 `a1 = [a]`、`b1 = [b]`，返回的就是输入的原对象；
> - `[]` 表示该操作被丢弃；
> - `X(规则)` 表示冲突，并给出 `ConflictInfo.rule`；
> - `S·A` 表示在状态 `S` 上依次 `applyOp` 序列 `A`；
> - `≡` 按 02 的 `canon` 比较；
> - "结构操作""同一轴""范围 `sheetOf`"的定义见 02 §3。

## 1. 契约

```ts
interface ConflictInfo { rule: string; a: OpKind; b: OpKind; reason: string }   // a、b 是调用时两个参数的 t
type TransformResult    = { a1: Op[]; b1: Op[] } | { conflict: ConflictInfo }
type TransformSeqResult = { A1: Op[]; B1: Op[] } | { conflict: ConflictInfo }

transform(a: Op, b: Op): TransformResult
transformSeq(A: readonly Op[], B: readonly Op[]): TransformSeqResult
createTransformSeq(pair: (a: Op, b: Op) => TransformResult): (A, B) => TransformSeqResult   // transformSeq = createTransformSeq(transform)
```

- **角色**：`a`（或 `A`）是 **first**，在服务端顺序中靠前；`b`（或 `B`）是 **second**。两者定义在同一个状态 `S` 上。
  - `a1` 是 `a` 改写后、接在 `b` 之后应用的序列；
  - `b1` 是 `b` 改写后、接在 `a` 之后应用的序列。
- **冲突**：返回 `conflict` 表示这对操作没有转换规则。调用方必须拒绝 second（服务端）或重新同步（客户端），见 05、06、07。**不允许**在冲突时任选一边继续。
- **全函数**：对任何两个通过 `validateOp` 的操作，`transform` 不抛异常，不要求它们通过 `precheck`。`transformSeq` 同样如此。

**T-0 TP1**：

- **前提**：
  - `S` 是合法状态（02 §2.6）；
  - `A` 中的操作依次在 `S·A[0..i)` 上通过 `validateOp` 与 `precheck`，`B` 同理；
  - `transformSeq(A, B)` 不冲突。
- **结论**：`S·A·B1 ≡ S·B·A1`。比较的是 02 REQ-M7 的完整规范 JSON 形式，并且下面的**见证**也必须相等。单个操作是 `A = [a]`、`B = [b]` 的特例。

见证由模型之外的三部分组成。初始时，`S` 的每张表 `ids[id] = {rows: [1..rowCount], cols: [1..colCount]}`，`seen` 为空，`fresh`（检查开始之后新建的表）为空。之后每应用一个操作 `op`，按下面的规则更新。`au` 是作者标签：`A` 及 `A1` 中的操作取 `−1`，`B` 及 `B1` 中的操作取 `−2`。`rc(X) = ids[X].rows.join(",") + "/" + ids[X].cols.join(",")` 是表 `X` 的行列签名。

```
在 applyOp(op) 之前：
    rows.insert(at, n) / cols.insert(at, n)：ids[sheet] 存在时，在 rows（cols）的 at 处插入 n 个 au
    rows.remove(at, n) / cols.remove(at, n)：ids[sheet] 存在时，删除 rows（cols）[at, at+n)
    rows.move(from, n, to) / cols.move(...)：ids[sheet] 存在且不满足 from ≤ to ≤ from+n 时，
        取出块 [from, from+n)，插入到 (to > from ? to − n : to) 处
    opaque(f, X)（表 X 存在）：
        sig = rc(X) + "|" + (seen[f + "*"] ?? "")                       // 本表的行列，以及同 family 工作簿范围的链
        seen[链键] = hashStr((seen[链键] ?? "") + "|" + sig)
    opaque(f)（工作簿范围）：
        T   = ids 中不在 fresh 里的表 id，按 UTF-16 码元序
        sig = T 的每张表写成 id + ":" + rc(id)，以 ";" 连接
              + "|" + T 的每张表写成 id + ":" + (seen[f + "@" + id] ?? "")，以 ";" 连接
        seen[链键] = hashStr((seen[链键] ?? "") + "|" + sig)
    exclusive（不带 sheet，或该表存在）：
        view  = 带 sheet ? digestSheet(该表) : digestBook(book)          // 应用前的模型
        idSig = 带 sheet ? rc(sheet)
                         : 所有表按 id 的 UTF-16 码元序排列，每张写成 id + ":" + rc(id)，以 ";" 连接
        seen[链键] = hashStr((seen[链键] ?? "") + "|" + view + "|" + idSig)
在 applyOp(op) 之后：
    sheet.insert 新建了表：ids[sheet] = {rows: [1..rowCount], cols: [1..colCount]}；fresh 加入 sheet
    sheet.remove 删除了表：删除 ids[sheet]、fresh 中的 sheet，以及所有满足 sheetOfChainKey(k) = sheet 的 seen[k]
比较：canon({ book: bookToJson(book), ids: 按 id 排序, seen: 按键排序, fresh: 排序后的数组 })   // ids、seen 以自有属性写入（02 REQ-M39）
```

链键与 02 REQ-M20 相同。

> 依据：
> - 新插入的行列是空的，只比较模型时，"谁的行在前"不可观察。行列身份标签让结构转换按身份比较。
> - 模型不解释 `opaque` / `exclusive`。`seen` 记录它们执行时"看到了什么"，所以一个越过了与它不可交换的操作的 `opaque` / `exclusive` 会被发现。
> - 工作簿范围的 `opaque` 看到每张表的行列身份，所以它越过任何表上的行列插入、删除、移动都会被发现（T-O2 的工作簿范围情形）。它不看检查开始之后新建的表：并发的另一方不可能在那张表上留下插件数据，T-O3 允许它与 `sheet.insert` 交换。第 1 版的见证对工作簿范围的 `opaque` 什么也不记录，"工作簿范围的 `opaque` × 行列插入、删除放行"的变异体因此存活（R2T-8）。
> - 同 family 的表级与工作簿级 `opaque` 互相看到对方的链值，所以 T-O1 的跨范围情形也可以观察（R2T-8）。
> - 测试实现是 `packages/testkit/src/check.ts` 的 `checkTp1`。它还要求初始状态和收敛后的状态满足 02 的不变量，并且是 02 REQ-M25 的规范形（`checkInvariants`）。

**T-1 确定性与纯度**：

- `transform` / `transformSeq` 不读状态、时钟、随机数或客户端身份。
- 两次调用的输入按 `canon` 相同时，输出按 `canon` 也相同。
- 不修改输入。
- 输出可以与输入共享对象，例如 `=` 直接返回原对象，未改动的行补丁和单元格补丁按引用保留。调用方不得原地修改输入或输出。

**T-2 合法性保持**：

- **条件**：T-0 的前提成立，且结果不冲突。
- **结论**：
  - `B1` 的操作依次在 `S·A` 上通过 `validateOp`（使用同一个 `families`）与 `precheck`；
  - `A1` 的操作依次在 `S·B` 上通过这两项检查。
- **例外**（§8）：待决问题 Q3-2、Q3-4 引起的情形。
- **不保证**：02 LIM-13 的规模上限（`limitCheck`）不在保证之内。第 8 版加的一张表的合并的权重（02 REQ-M55）也是 `limitCheck` 的一项，同样不在保证之内：两个各自不超界的并发操作（两个 `merges.add`，或一个 `merges.add` 与一个插入）转换之后可以合起来超界，T-S1c 把 `merges.add` 的矩形按并发的插入撑大也可以；服务端拒绝后到的那个（`APPLY_FAILED`，10 LIM-200），转换的规则不因此改变，TP1 与 T-2 的其余结论照旧（`merges.bound.test.ts` 的 "LIM-200 / T-2"）。

**T-3 角色是唯一的裁决依据**：所有平局都只由 first / second 决定，不使用客户端 id、时间戳。去重名用的 `hashStr(表 id)` 是数据，不是身份。

**T-4 序列转换**：`transformSeq` 按下面的网格组合计算。只要有一次 `transform` 冲突，整体结果就是 `{conflict: 该次的 ConflictInfo}`，即按下列求值顺序**第一个**遇到的冲突。

```
transformSeq(A, B):
    Bc = B 的副本; A1 = []
    对 A 的每个 a（按顺序）：
        若 Bc 为空：A1 追加 a；继续
        (an, Bc) = oneVsSeq(a, Bc)；A1 追加 an
    返回 { A1, B1: Bc }

oneVsSeq(a, B):                       // 一个 first 对一串 second
    X = [a]; out = []
    对 k = 0 .. |B|−1：
        若 X 为空：out 追加 B[k..]；跳出
        (X, bn) = (|X| = 1 ? pair(X[0], B[k]) : seqVsOne(X, B[k]))；out 追加 bn
    返回 (X, out)

seqVsOne(A, b):                       // 一串 first 对一个 second
    Y = [b]; out = []
    对 k = 0 .. |A|−1：
        若 Y 为空：out 追加 A[k..]；跳出
        (an, Y) = (|Y| = 1 ? pair(A[k], Y[0]) : oneVsSeq(A[k], Y))；out 追加 an
    返回 (out, Y)
```

其中 `pair` 就是 `transform`；`createTransformSeq(f)` 用 `f` 代替它。没有冲突时，结果与"先按行、再按列"的递归定义相同。有冲突时，按别的顺序求值可能先遇到另一个冲突，因此冲突的 `rule` 以本算法为准。

带预算时（05 REQ-P25）按同一网格、同一顺序求值，结果不变：一次调用先记 `SEQ_WORK`，每次 `pair(a, b)` **之前**记 `pairWork(a, b)`，即 `PAIR_WORK` 加上这一对的规则要遍历的 `a`、`b` 的内容（05 REQ-P34 的表；各规则遍历什么见 §4.7、§4.9 的"代价"），"追加 B[k..]"、"追加 A[k..]"、"A1 追加 a"（对面为空）里原样通过的每个操作记 1；累计超过预算立即停止。一对的单位只取决于这两个操作此刻的样子，不取决于它们从哪来（一对转换产生的操作再遇到下一个时重新数，R4P-A1）。

**T-5 冲突对称**：`transform(a, b)` 冲突，当且仅当 `transform(b, a)` 冲突。两者的 `rule` 和 `reason` 相同，`ConflictInfo.a`、`ConflictInfo.b` 随参数交换。

**T-6 拼接一致**：

- **按 first 拆分**：对任意拆分 `A = A′ ++ A″`，先算 `transformSeq(A′, B) = (A1′, B′)`，再算 `transformSeq(A″, B′) = (A1″, B1)`，所得 `(A1′ ++ A1″, B1)` 与 `transformSeq(A, B)` 相同。
- **按 second 拆分**：对 `B = B′ ++ B″`，先算 `transformSeq(A, B′) = (A′, B1′)`，再算 `transformSeq(A′, B″) = (A1, B1″)`，所得 `(A1, B1′ ++ B1″)` 与 `transformSeq(A, B)` 相同。
- **冲突**：任何一步冲突时，整体结果也是冲突；只要求"是否冲突"一致。
- **用途**：服务端对历史一次转换，客户端逐条转换，两边因此得到同样的操作和同样的判定（05、06、07）。

## 2. 裁决原则（说明性）

| 情形 | 裁决 | 规则 |
|---|---|---|
| 写同一个键（LWW） | second 生效，first 的该键被丢弃 | T-C1 T-C2 T-P1 T-P2 |
| 在同一缝隙插入 | first 的行、列、表排在前面 | T-S2 T-L1 |
| 合并矩形相交 | second 的合并保留；first 的被丢弃，second 显式删除 first 已建立的那些 | T-M2 |
| 两张不同的表要用同一个名字 | first 保留名字，second 的表改名为 `dedupeName(名字, second 的表 id)` | T-P3 |
| 目标表被对方删除 | 该操作被丢弃 | T-L5 |
| 目标行列被对方删除 | 操作中落在被删行列上的部分被丢弃 | T-S1 |
| 插入点在对方删除的范围内部 | 新行列保留，删除拆成两段 | T-S3 |
| 两张不同的表同时被隐藏或删除 | 冲突（可能导致没有可见表） | T-V1 T-L3 |

```
dedupeName(name, id) = cut(name) + "_" + hashStr(id).slice(0, 4)
cut(name) = |name| ≤ 250 ? name
          : name.charCodeAt(249) 是高位代理（0xD800–0xDBFF）? name.slice(0, 249) : name.slice(0, 250)
```

例：`dedupeName("Plan", "s2") = "Plan_0551"`。结果最长 255 个 UTF-16 码元，满足 02 REQ-M6 的 `isName`，也不会把一个代理对切成两半（R2T-2，回归 0016）。

## 3. 判定过程

`transform(a, b)` 按下列步骤依次判定，**第一个**命中的步骤给出结果。`sheetOf` 见 02 §3；`isHiddenValue` 见 02 §2.4。

```
sheetTakenOutOfView(op) = op 是 sheet.remove ? op.sheet
                        : op 是 sheet.set 且 isHiddenValue(op.props.hidden) ? op.sheet
                        : 无
工作簿范围的 opaque/exclusive：t 为 opaque 或 exclusive，且没有 sheet 字段

1  独占                                                                               §4.1
   若 a 或 b 是 exclusive：e = (a 是 exclusive ? a : b)，o = 另一个
   1.1  e 不带 sheet，或 o 是工作簿范围的 exclusive        → X(T-E2)
   1.2  o 是 sheet.remove 且 o.sheet = e.sheet            → e 变 []，o 不变（T-L5）
   1.3  o 是工作簿范围的 opaque                           → X(T-E1)
   1.4  sheetOf(o) = e.sheet                             → X(T-E1)
   1.5  否则                                             → =
2  可见性                                                                             §4.2
   va = sheetTakenOutOfView(a)，vb = sheetTakenOutOfView(b)
   va、vb 都存在且 va ≠ vb → X(a、b 都是 sheet.remove ? T-L3 : T-V1)
3  删除表                                                                             §4.3
   若 a 或 b 是 sheet.remove：
   3.1  两边都是（此时必为同一张表）                       → a1 = []，b1 = []（T-L3）
        否则 rm = 那个 sheet.remove，o = 另一个：
   3.2  o 是 sheet.insert：o.sheet = rm.sheet → X(T-L1)；否则按 T-L2 调整两边的下标
   3.3  o 是 sheet.move 且 o.sheet = rm.sheet             → rm 的 index 换成 o.to，o 变 []（T-L5）
   3.4  sheetOf(o) = rm.sheet                            → o 变 []，rm 不变（T-L5）
   3.5  o 是 sheet.move                                  → X(T-L4)
   3.6  o 是工作簿范围的 opaque                           → X(T-O4)
   3.7  否则                                             → =
4  插入表                                                                             §4.3
   若 a 或 b 是 sheet.insert：
   4.1  两边都是：a.sheet = b.sheet → X(T-L1)；否则按 T-L1 调整下标，再按 T-P3 处理重名
        否则 ins = 那个 sheet.insert，o = 另一个：
   4.2  sheetOf(o) = ins.sheet                           → X(T-L1)
   4.3  o 是 sheet.move                                  → X(T-L4)
   4.4  o 是 sheet.set                                   → renameVsRename(a, b)（T-P3）
   4.5  否则                                             → =
5  表移动
   5.1  两边都是 sheet.move（同一张表也算）                → X(T-L4)
   5.2  只有一边是                                       → =（T-L6）
6  工作簿属性
   6.1  两边都是 book.set                                → T-P2
   6.2  只有一边是                                       → =（T-I2）
7  不透明                                                                             §4.4
   7.1  两边都是 opaque：family 不同 → =；family 相同且（任一边不带 sheet 或 a.sheet = b.sheet）→ X(T-O1)；否则 =
   7.2  只有一边是 opaque（记为 p，另一个为 o）：
        o 是结构操作且（p 不带 sheet 或 p.sheet = o.sheet）→ X(T-O2)；否则 =（T-O3）
   —— 到这里，两边都带 sheet，且都属于 cells.set、rows.set、cols.set、merges.add、merges.remove、结构操作、sheet.set
8  表属性                                                                             §4.5
   8.1  两边都是 sheet.set：同一张表 → T-P1；不同表 → renameVsRename(a, b)（T-P3）
   8.2  只有一边是                                       → =（T-I2）
9  a.sheet ≠ b.sheet                                     → =（T-I1）
10 同一张表
   10.1 两边都是结构操作                                  → structVsStruct(a, b)（§4.8）
   10.2 只有 a 是结构操作                                 → a1 = [a]，b1 = remapContent(b, a)（T-S1）
   10.3 只有 b 是结构操作                                 → a1 = remapContent(a, b)，b1 = [b]（T-S1）
   10.4 cells.set × cells.set → T-C1；rows.set × rows.set、cols.set × cols.set → T-C2
   10.5 merges.add × merges.add → T-M2；merges.remove × merges.remove → T-M3
   10.6 否则                                             → =（T-M3、T-I2）
```

除 `=` 外，结果中的操作都是新对象，字段如各规则所示。用 `{...op, 字段: 值}` 构造时，其余字段保持原值。

## 4. 规则

### 4.1 独占

- **T-E2**：工作簿范围的 `exclusive` 与任何操作并发，都是 `X(T-E2)`；`exclusive` 与工作簿范围的 `exclusive` 并发也是 `X(T-E2)`。
- **T-E1**：设 `exclusive` 的范围是表 `X`：
  - 与 `sheetOf = X` 的任何操作并发（`sheet.remove(X)` 除外）→ `X(T-E1)`，包括 `sheet.insert(X)`、同表的 `opaque` / `exclusive`；
  - 与工作簿范围的 `opaque` 并发 → `X(T-E1)`；
  - 与 `sheet.remove(X)` 并发：`exclusive` 变 `[]`，删除不变；
  - 与其他操作（其他表上的操作、`book.set`、其他表的 `sheet.insert` / `sheet.remove` / `sheet.move` / `sheet.set`）并发 → `=`。

| a | b | 结果 |
|---|---|---|
| `exclusive()` | `cells.set s1` | `X(T-E2)` |
| `exclusive(s1)` | `cells.set s1` | `X(T-E1)`，原因 "…another change on the same sheet" |
| `exclusive(s1)` | `opaque(cf)`（工作簿范围） | `X(T-E1)`，原因 "…workbook-wide plugin change" |
| `exclusive(s1)` | `cells.set s2` / `book.set` | `=` |
| `exclusive(s1)` | `sheet.remove(s1, 0)` | `a1 = []`，`b1 = [b]` |

### 4.2 可见性

- **T-V1**：两个操作分别把**不同**的两张表移出视图（删除，或 `sheet.set` 把 `hidden` 设为 `isHiddenValue` 为真的值）→ 冲突。两边都是删除时，规则号为 T-L3，否则为 T-V1。
  - 同一张表被两边移出视图时，不在这一步冲突，按后续步骤处理：两个隐藏按 T-P1，隐藏与删除按 T-L5。
  - 把表设为可见（`hidden: 0` 或 `null`）不算移出视图。

| S 的表 | a | b | 结果 |
|---|---|---|---|
| s1 s2 s3 | `sheet.set(s1, {hidden: 1})` | `sheet.set(s2, {hidden: 1})` | `X(T-V1)` |
| s1 s2 s3 | `sheet.set(s1, {hidden: 1})` | `sheet.remove(s2, 1)` | `X(T-V1)` |
| s1 s2 | `sheet.set(s1, {hidden: 1})` | `sheet.set(s2, {hidden: 0})` | `=` |
| s1 s2 | `sheet.set(s1, {hidden: 1})` | `sheet.set(s1, {hidden: 1})` | `a1 = []`，`b1 = [b]`（T-P1） |

> 依据：每个操作单独都满足"至少一张可见表"（02 INV-M5），合在一起却可能把可见表用完，而 Univer 无法表示这样的状态。

### 4.3 表列表

- **T-L1 表 id 与插入位置**：
  - 两个 `sheet.insert` 的 id 相同 → `X(T-L1)`。
  - `sheet.insert(N)` 与 `sheet.remove(N)` 并发 → `X(T-L1)`。
  - `sheet.insert(N)` 与任何 `sheetOf = N` 的其他操作并发 → `X(T-L1)`。合法客户端产生不了这样的对，因为 `precheck` 要求目标表存在、插入的 id 不存在；这条规则让错误的输入不会造成分叉。
  - 两个 id 不同的 `sheet.insert`：
    - `a1 = [{...a, index: a.index ≤ b.index ? a.index : a.index + 1}]`；
    - `b1 = [{...b, index: b.index < a.index ? b.index : b.index + 1}]`；
    - 也就是说，下标相同时 first 在前；然后按 T-P3 处理重名。
- **T-L2 插入 × 删除**：设 `sheet.insert` 的下标为 `i`，`sheet.remove` 的下标为 `j`。与角色无关：
  - 删除的 `index := (j ≥ i ? j + 1 : j)`；
  - 插入的 `index := (j < i ? i − 1 : i)`。
- **T-L3 删除 × 删除**：同一张表 → `a1 = []`、`b1 = []`；不同的表 → `X(T-L3)`（§3 第 2 步）。
- **T-L4 重排**：`sheet.move` 与 `sheet.insert` 并发、与另一张表的 `sheet.remove` 并发、与任何 `sheet.move`（同一张表也算）并发 → `X(T-L4)`。
- **T-L5 目标表被删除**：
  - `sheet.remove(X)` 与任何 `sheetOf = X` 的操作并发：那个操作变 `[]`，删除不变。这包括 `sheet.set(X)`、`opaque(X)`、`exclusive(X)`（§3 第 1 步）以及表 `X` 上的内容、结构操作。
  - 例外：`sheet.move(X)` 变 `[]`，同时删除的 `index` 换成该移动的 `to`。
- **T-L6 与表列表无关的组合**：
  - `sheet.move` 与 `sheet.insert`、`sheet.remove`、`sheet.move`、`exclusive` 以外的任何操作并发 → `=`。这包括以被移动的表为目标的操作和工作簿范围的 `opaque`。
  - `sheet.insert` / `sheet.remove` 与不以其表为目标、且不属于上述规则的操作并发 → `=`。

| S 的 `order` | a | b | `a1` | `b1` |
|---|---|---|---|---|
| s1 s2 s3 | `sheet.insert(n1, 1, {name: "A"})` | `sheet.insert(n2, 1, {name: "B"})` | `[sheet.insert(n1, 1, …)]` | `[sheet.insert(n2, 2, …)]` |
| s1 s2 s3 | `sheet.insert(n1, 2, {name: "N"})` | `sheet.remove(s1, 0)` | `[sheet.insert(n1, 1, …)]` | `[b]` |
| s1 s2 s3 | `sheet.remove(s3, 2)` | `sheet.insert(n1, 1, {name: "N"})` | `[sheet.remove(s3, 3)]` | `[b]` |
| s1 s2 s3 | `sheet.remove(s2, 1)` | `sheet.remove(s2, 1)` | `[]` | `[]` |
| s1 s2 s3 | `sheet.move(s1, 2)` | `sheet.insert(n1, 0, {name: "N"})` | `X(T-L4)` | |
| s1 s2 | `sheet.remove(s1, 0)` | `sheet.move(s1, 1)` | `[sheet.remove(s1, 1)]` | `[]` |
| s1 s2 | `cells.set s1 …` | `sheet.remove(s1, 0)` | `[]` | `[b]` |
| s1 s2 | `sheet.insert(n1, 0, {name: "N"})` | `cells.set n1 …` | `X(T-L1)` | |
| s1 s2 | `sheet.move(s1, 1)` | `cells.set s1 …` | `[a]` | `[b]` |

> 依据：
> - T-L5 中删除的 `index` 跟随移动，是因为另一条路径上该表已经移到 `to`，而 `precheck` 要求 `index` 与实际位置一致（回归 0003）。
> - 重排与其他列表变化的完整转换（尤其是多张表的相对次序）规则多、容易出错，所以显式拒绝。

### 4.4 不透明

- **T-O1 `opaque × opaque`**：
  - `family` 不同 → `=`；
  - `family` 相同，且至少一边是工作簿范围或两边是同一张表 → `X(T-O1)`；
  - `family` 相同、表不同 → `=`。
- **T-O2 `opaque` × 结构操作**：`opaque` 是工作簿范围或与结构操作同表 → `X(T-O2)`；否则 → `=`。
- **T-O3 `opaque` × 其他**：与 `cells.set`、`rows.set`、`cols.set`、`merges.*`、`sheet.set`、`book.set`、`sheet.insert`（id 不同）、`sheet.move`，以及其他表上的结构操作并发 → `=`。
- **T-O4 `opaque` × `sheet.remove(X)`**：
  - 工作簿范围的 `opaque` → `X(T-O4)`；
  - `opaque(X)` → `opaque` 变 `[]`（T-L5）；
  - 其他表的 `opaque` → `=`。

| a | b | 结果 |
|---|---|---|
| `opaque(cf, s1)` | `opaque(cf, s1)` / `opaque(cf)` | `X(T-O1)` |
| `opaque(cf, s1)` | `opaque(cf, s2)` / `opaque(dv, s1)` | `=` |
| `opaque(cf, s1)` | `rows.insert(s1, 0, 1)` | `X(T-O2)` |
| `opaque(cf)` | `cols.move(s2, 0, 1, 2)` | `X(T-O2)` |
| `opaque(cf, s1)` | `rows.remove(s2, 0, 1)` | `=` |
| `opaque(cf, s1)` | `cells.set s1` / `sheet.set s1` / `sheet.move(s1, 1)` | `=` |
| `opaque(cf)` | `sheet.remove(s1, 0)` | `X(T-O4)` |

> 依据：
> - 插件数据与模型内容可交换是假设 ASM-1（§7）。
> - 插件数据里的坐标会随行列结构变化，而模型不解释插件数据，所以同表的结构操作必须冲突。
> - 工作簿范围的插件数据可能引用任何表，所以与任何结构变化、与删除表都冲突。

### 4.5 属性与名字

`dropKeys(mine, theirs) = { k: mine[k] | k ∈ keys(mine)，theirs 没有自有键 k }`。`theirs` 中值为 `null` 的键也算写入。结果为空时记为"无"。

- **T-P1 `sheet.set × sheet.set`（同一张表）**：`a1 = dropKeys(a.props, b.props)` 非无时为 `[sheet.set(sheet, 结果)]`，否则为 `[]`；`b1 = [b]`。
- **T-P2 `book.set × book.set`**：`a1 = dropKeys(a.props, b.props)` 非无时为 `[book.set(结果)]`，否则为 `[]`；`b1 = [b]`。
- **T-P3 重名**：`nameSetBy(op)` 的定义：
  - `sheet.set` 的 `props.name`，仅当它是字符串时取该值；
  - `sheet.insert` 的 `sheetNameOf(raw)`（02 REQ-M30），即新表在模型中的名字，与 `precheck` 检查占用的名字相同；
  - 其他情况为无。

  适用的组合：两个 id 不同的 `sheet.insert`、`sheet.insert` × `sheet.set`（任一顺序）、不同表上的两个 `sheet.set`。

  若 `nameSetBy(a)`、`nameSetBy(b)` 都存在，且不区分大小写相等（`sameName`：`foldName` 后相同，02 REQ-M49 的固定折叠表，不依赖区域设置，也不依赖引擎的 Unicode 版本；与 02 INV-M4、`precheck` 的占用检查、提取的去重相同，R3T-6、R7T-B4），令 `alt = dedupeName(nameSetBy(b), b.sheet)`，即 second 保留自己的写法：
  - **两个 `sheet.insert`**：
    - `b1 = [{...b′, raw: {...b′.raw, name: alt}}]`；
    - `a1 = [sheet.set(b.sheet, {name: alt}), a′]`；
    - 其中 `a′`、`b′` 是按 T-L1 调整过下标的操作。
  - **其余组合**（`renameVsRename(a, b)`）：
    - `a1 = [sheet.set(b.sheet, {name: alt}), a]`；
    - `b1 = [withName(b, alt)]`；
    - `withName` 把 `sheet.set` 的 `props` 换成 `{...props, name: alt}`，或把 `sheet.insert` 的 `raw` 换成 `{...raw, name: alt}`。
  - 名字不同（不区分大小写也不同）或任一边没有名字 → 结果分别为 `=`，或两个插入时 T-L1 调整后的结果。

  > 依据：第 2 版比较名字时区分大小写，"Plan" 与 "plan" 的并发改名两边都生效，收敛到一个模型认为合法、Univer 却要改名的状态：从它新建的 Univer 把后者改名为 "plan1"（R3T-6，回归 0022–0026）。第七轮之前用引擎的 `toLowerCase()`，它跟随引擎的 Unicode 版本：名字里有 U+1C89、U+1C8A 时，Node 24.13、Deno 2.9.7 与 JavaScriptCore 上的两端对同一对改名做出不同的转换（R7T-B4，第七轮 OT 评审 B）。

  **代价**：比较要把两个名字都折叠，代价与两个名字的长度成正比，每个码元查一次表，至多约 9 ns（U+0130；第七轮之前经 V8 与 ICU 的 `toLowerCase()`，这类字符每个码元 15–21 ns）。两边都有名字的一对由转换工作量按两个名字的码元数计费（`NAME_WORK`，05 REQ-P37），在规则执行之前。规则本身不变。

  > 依据：第六轮之前这样的一对只计 `PAIR_WORK`：30 × 30 个长 255 个 U+0130 的改名每单位约 11–14 个标尺，一个 612 KB 的提交要 22 s CPU（R6T-A1，第六轮 OT 评审 A）。

| S | a | b | `a1` | `b1` |
|---|---|---|---|---|
| s1 "A"，s2 "B" | `sheet.set(s1, {name: "Plan"})` | `sheet.set(s2, {name: "Plan", tabColor: "red"})` | `[sheet.set(s2, {name: "Plan_0551"}), a]` | `[sheet.set(s2, {name: "Plan_0551", tabColor: "red"})]` |
| s1 "A" | `sheet.insert(n1, 0, {name: "Q"})` | `sheet.insert(n2, 0, {name: "Q"})` | `[sheet.set(n2, {name: "Q_" + hashStr("n2").slice(0,4)}), sheet.insert(n1, 0, {name: "Q"})]` | `[sheet.insert(n2, 1, {name: "Q_…"})]` |
| s1 "A"，s2 "B" | `sheet.set(s1, {name: "Plan"})` | `sheet.set(s2, {name: "plan"})` | `[sheet.set(s2, {name: "plan_0551"}), a]` | `[sheet.set(s2, {name: "plan_0551"})]` |
| s1 "A"，s2 "B" | `sheet.set(s1, {name: "X", tabColor: "red"})` | `sheet.set(s1, {name: "Y"})` | `[sheet.set(s1, {tabColor: "red"})]` | `[b]` |
| — | `book.set({name: "A"})` | `book.set({name: "B"})` | `[]` | `[b]` |

> 依据：
> - `a1` 先把 second 的表改名让路，再应用 `a`。另一条路径上 second 的表已经占用了这个名字，这样任何中间状态都不会有两张同名的表（回归 0005）。
> - `nameSetBy` 与 `precheck` 用同一个函数取新表的名字。第 1 版转换只认字符串名字，`precheck` 却把没有字符串名字的新表当作 `"Sheet1"`，两个这样的插入不去重，`b1` 不合法（Q3-1、R2T-1）。现在 `validateOp` 要求 `raw.name` 合法（02 REQ-M38），两者总是一致。

### 4.6 互不影响

- **T-I1**：经过 §3 第 1–8 步仍未判定的两个操作，若作用于不同的表 → `=`。
- **T-I2**：下列组合 → `=`：
  - `book.set` 与非 `book.set` 的操作（第 1、3、7 步先判定的情形除外）；
  - `sheet.set` 与同表的内容操作或结构操作；
  - 同一张表上不同种类的内容操作：`cells.set`、`rows.set`、`cols.set`、`merges.*` 两两之间，但 `merges.add × merges.remove` 归 T-M3。

### 4.7 结构 × 内容

结构操作不变；内容操作按结构操作的下标映射 `map`（02 REQ-M13）改写，与谁是 first 无关。改写结果为空时变成 `[]`。

```
remapContent(o, s):
    cells.set：  s 是行操作 → 行键 r 换成 map(r)；列操作 → 每行内的列键 c 换成 map(c)，变空的行删除；
                 映射为 ⊥ 的键丢弃                                                    （T-S1a）
    rows.set：   s 是行操作 → 下标键按 map 改写，⊥ 丢弃；s 是列操作 → 原样 [o]          （T-S1b）
    cols.set：   s 是列操作 → 同上；s 是行操作 → 原样 [o]                               （T-S1b）
    merges.add / merges.remove：每个矩形换成 adjustRect(s, 矩形)（02 T-M1），⊥ 丢弃       （T-S1c）
    结果为空 → []；否则 [{t: o.t, sheet: o.sheet, 改写后的字段}]
```

- **T-S1a** `cells.set`、**T-S1b** `rows.set` / `cols.set`、**T-S1c** `merges.add` / `merges.remove`（合称 T-S1）：按上面的规则改写。
- 移动的 `map` 是双射，单元格和行列属性不会因此丢失；合并可能按 02 T-M1 变成 `⊥`。
- 代价（05 REQ-P34 按它计量）：`remapContent` 遍历 `cells.set` 的每一行；`s` 是列操作时每一行都按新的列键重建，再遍历行里的每个单元格；遍历同轴的 `rows.set`、`cols.set` 的每个下标（另一轴原样，不遍历）；`merges.*` 的每个矩形。结构操作本身不被遍历。

| s（a 或 b） | 内容操作 | 改写结果 |
|---|---|---|
| `rows.insert(s1, 2, 2)` | `cells.set {2: {1: P}, 5: {0: Q}}` | `cells.set {4: {1: P}, 7: {0: Q}}` |
| `rows.remove(s1, 2, 1)` | `cells.set {2: {1: P}, 5: {0: Q}}` | `cells.set {4: {0: Q}}` |
| `cols.remove(s1, 1, 1)` | `cells.set {0: {1: P, 3: Q}}` | `cells.set {0: {2: Q}}` |
| `rows.remove(s1, 0, 2)` | `cells.set {1: {0: P}}` | `[]` |
| `rows.insert(s1, 1, 1)` | `rows.set {0: {h: 9}, 3: {h: 7}}` | `rows.set {0: {h: 9}, 4: {h: 7}}` |
| `cols.insert(s1, 0, 1)` | `rows.set {0: {h: 9}}` | 原样 |
| `rows.move(s1, 1, 2, 4)` | `cells.set {1: {0: P}, 3: {0: Q}}` | `cells.set {2: {0: P}, 1: {0: Q}}` |
| `rows.remove(s1, 0, 1)` | `merges.add [{r0: 1, r1: 2, c0: 0, c1: 1}]` | `merges.add [{r0: 0, r1: 1, c0: 0, c1: 1}]` |
| `rows.remove(s1, 1, 1)` | `merges.add [{r0: 1, r1: 2, c0: 0, c1: 1}]` | `[]`（顶行锚点被删） |
| `rows.move(s1, 5, 1, 2)` | `merges.remove [{r0: 1, r1: 3, c0: 0, c1: 1}]` | `[]` |

### 4.8 结构 × 结构（同一张表）

- **T-S7 不同轴**：一个是行操作、一个是列操作 → `=`。
- **T-S6 移动**：同一轴上，任一边是 `move` → `X(T-S6)`。
- **T-S2 插入 × 插入**：设 `a = insert(i, n)`，`b = insert(j, m)`：
  - `a1 = [insert(i ≤ j ? i : i + m, n)]`；
  - `b1 = [insert(j < i ? j : j + n, m)]`；
  - 同一缝隙时，first 的行在前。
- **T-S3 插入 × 删除**：与角色无关。记插入为 `p = insert(i, n)`，删除为 `q = remove(j, m)`：
  - `i ≤ j`：`p1 = [p]`，`q1 = [remove(j + n, m)]`；
  - `i ≥ j + m`：`p1 = [insert(i − m, n)]`，`q1 = [q]`；
  - `j < i < j + m`（插入点在被删范围内部）：`p1 = [insert(j, n)]`，`q1 = [remove(i + n, j + m − i), remove(j, i − j)]`。先删高位段，新插入的行保留。
- **T-S4 删除 × 删除**：`x` 相对 `y` 转换的结果，是"`x` 要删、而 `y` 没删掉的那些行"在 `y` 之后的坐标：

  ```
  removeVsRemove(x, y):   xs = x.at, xe = x.at + x.n, ys = y.at, ye = y.at + y.n
      overlap = max(0, min(xe, ye) − max(xs, ys));  left = x.n − overlap
      left = 0 → []
      否则 [remove(at, left)]，at = xs < ys ? xs : (xs ≥ ye ? xs − y.n : ys)
  a1 = removeVsRemove(a, b)，b1 = removeVsRemove(b, a)
  ```

以上构造的操作都是 `{...原操作, at, n}`，保留 `t` 和 `sheet`。

| a | b | `a1` | `b1` |
|---|---|---|---|
| `rows.insert(2, 1)` | `rows.insert(2, 3)` | `[rows.insert(2, 1)]` | `[rows.insert(3, 3)]` |
| `rows.insert(5, 1)` | `rows.insert(2, 2)` | `[rows.insert(7, 1)]` | `[rows.insert(2, 2)]` |
| `rows.insert(1, 2)` | `rows.remove(1, 3)` | `[a]` | `[rows.remove(3, 3)]` |
| `rows.insert(6, 1)` | `rows.remove(1, 3)` | `[rows.insert(3, 1)]` | `[b]` |
| `rows.insert(3, 2)` | `rows.remove(1, 4)` | `[rows.insert(1, 2)]` | `[rows.remove(5, 2), rows.remove(1, 2)]` |
| `rows.remove(1, 4)` | `rows.insert(3, 2)` | `[rows.remove(5, 2), rows.remove(1, 2)]` | `[rows.insert(1, 2)]` |
| `rows.remove(2, 3)` | `rows.remove(4, 3)` | `[rows.remove(2, 2)]` | `[rows.remove(2, 2)]` |
| `rows.remove(2, 2)` | `rows.remove(2, 2)` | `[]` | `[]` |
| `rows.move(0, 1, 3)` | `rows.insert(0, 1)` | `X(T-S6)` | |
| `rows.move(0, 1, 3)` | `cols.insert(0, 1)` | `[a]` | `[b]` |

> 依据：
> - T-S3 的内部插入选择"保留新行、把删除拆成两段"。它在锚点身份语义下满足 TP1（02 T-M1）。备选方案"新行一起被删"会让插入者之后在这些行里输入的内容被静默丢弃。
> - 移动与同轴插入、删除、移动的完整转换需要处理块被拆分、块内再插入、两次移动重叠等情形，规则多且容易出错。因此这里只保证"有人拖动行列时，其他人的内容输入不受影响"（T-S1）；同一轴上的结构变化遇到移动时，显式拒绝。

### 4.9 内容 × 内容（同一张表、同种操作）

- **T-C1 `cells.set × cells.set`**：

  ```
  a1 = dropCells(a.cells, b.cells) 非无 ? [cells.set(sheet, 结果)] : []；b1 = [b]
  dropCells(mine, theirs)：对 mine 的每个行键 r：
      theirs 没有行 r → 整行原样保留
      否则对该行每个列键 c：theirs 没有 (r, c) → 原样保留；否则 dropCell(mine[r][c], theirs[r][c])，非无则保留
      行变空 → 删除；全空 → 无
  dropCell(m, t)：
      m.c 存在且 t.c 不存在 → 保留 c（t.c 为 null 也算存在，即算写入）
      m.x 同理
      m.s 存在：t.s 存在 ? dropKeys(m.s, t.s) : m.s，非空则保留
      三者都没有 → 无
  ```

  样式按扁平键（含 `"$tx"`、`"bd.<side>"`）做 LWW，内容组 `c`、自定义组 `x` 整组做 LWW（02 §2.2）。
- **T-C2 `rows.set × rows.set`、`cols.set × cols.set`**：

  ```
  a1 = dropIndexed(a.rows, b.rows) 非无 ? [rows.set(sheet, 结果)] : []；b1 = [b]
  dropIndexed(mine, theirs)：对 mine 的每个下标 i：theirs[i] 存在 ? dropKeys(mine[i], theirs[i]) : mine[i]，非无则保留
  ```

  列同理。
- **T-M2 `merges.add × merges.add`**：
  - 把 `a.rects` 分成两组：与 `b.rects` 中任何矩形都不相交的为 `kept`，其余为 `displaced`，各自保持原顺序。
  - `a1 = kept` 非空时为 `[merges.add(sheet, kept)]`，否则为 `[]`。
  - `b1 = displaced` 非空时为 `[merges.remove(sheet, displaced), b]`，否则为 `[b]`。
- **T-M3 删除合并**：
  - `merges.remove × merges.remove`：`a1` 是 `a.rects` 中不等于任何 `b.rects` 的矩形（空则 `[]`）；`b1` 同理，是 `b.rects` 去掉与 `a.rects` 相等者。
  - `merges.add × merges.remove`，以及 `merges.remove × merges.add` → `=`。
- **代价**（05 REQ-P34 按它计量）：T-C1 遍历 `mine` 的每一行，`theirs` 也有的行里 `mine` 的每个单元格，`theirs` 也写的单元格里 `mine` 的样式的每一项（`dropCell` 读它，两边都有样式时 `dropKeys` 逐项；多于 16 项、逐项重建的样式在 V8 里成为字典，R5T-A1），并重建留下的行；`theirs` 只按键查找，不遍历。T-C2 遍历 `mine` 的每个下标，`theirs` 也有的再 `dropKeys` 一次（行列属性至多 5 项）。T-M2 把两边的矩形按行扫描比较，T-M3 为两边的每个矩形建一个键：都与两边的矩形个数成正比。`merges.add × merges.remove` 不遍历任何东西。

| a | b | `a1` | `b1` |
|---|---|---|---|
| `cells.set {0: {0: {c: V1, s: {bl: 1, it: 1}}}}` | `cells.set {0: {0: {s: {bl: null}}, 1: {x: 5}}}` | `[cells.set {0: {0: {c: V1, s: {it: 1}}}}]` | `[b]` |
| `cells.set {0: {0: {c: V1}}, 2: {0: {c: V2}}}` | `cells.set {0: {0: {c: null}}}` | `[cells.set {2: {0: {c: V2}}}]` | `[b]` |
| `rows.set {0: {h: 10, hd: 1}, 1: {h: 5}}` | `rows.set {0: {h: null}}` | `[rows.set {0: {hd: 1}, 1: {h: 5}}]` | `[b]` |
| `merges.add [R(0,1,0,1), R(3,4,0,0)]` | `merges.add [R(1,2,1,2)]` | `[merges.add [R(3,4,0,0)]]` | `[merges.remove [R(0,1,0,1)], b]` |
| `merges.remove [R(0,1,0,1), R(3,4,0,1)]` | `merges.remove [R(0,1,0,1)]` | `[merges.remove [R(3,4,0,1)]]` | `[]` |
| `merges.add [R(3,4,0,1)]` | `merges.remove [R(0,1,0,1)]` | `[a]` | `[b]` |

其中 `R(r0, r1, c0, c1)` 表示矩形，`V1 = {v: 1, t: 2}`，`V2 = {v: 2, t: 2}`。

> 依据：
> - T-M2 中 second 显式删除被它挤掉的 first 的合并：在 `S·a` 上，那些合并已经存在，`b` 的 `precheck` 要求不与现有合并重叠（回归 0001）。
> - T-M3 中两边都删的合并只删一次，因为 `precheck` 要求被删的合并存在（回归 0002）。
> - 在合法状态下，新增的合并不与任何现有合并相交，被删除的合并是现有合并，所以 `merges.add × merges.remove` 互不影响。

## 5. 规则矩阵（说明性，同一张表）

行是 first，列是 second；规则对两种角色都适用。`X·` 表示冲突，后接规则号。不同表之间、表列表操作、工作簿范围的操作见 §3 第 1–9 步。

| first ＼ second | cells.set | rows.set | cols.set | merges.add | merges.remove | rows.ins/rem | cols.ins/rem | rows.move | cols.move | sheet.set | opaque | exclusive |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| cells.set | T-C1 | = | = | = | = | T-S1a | T-S1a | T-S1a | T-S1a | = | = | X·T-E1 |
| rows.set | = | T-C2 | = | = | = | T-S1b | = | T-S1b | = | = | = | X·T-E1 |
| cols.set | = | = | T-C2 | = | = | = | T-S1b | = | T-S1b | = | = | X·T-E1 |
| merges.add | = | = | = | T-M2 | = | T-S1c | T-S1c | T-S1c | T-S1c | = | = | X·T-E1 |
| merges.remove | = | = | = | = | T-M3 | T-S1c | T-S1c | T-S1c | T-S1c | = | = | X·T-E1 |
| rows.ins/rem | T-S1a | T-S1b | = | T-S1c | T-S1c | T-S2/3/4 | = | X·T-S6 | = | = | X·T-O2 | X·T-E1 |
| cols.ins/rem | T-S1a | = | T-S1b | T-S1c | T-S1c | = | T-S2/3/4 | = | X·T-S6 | = | X·T-O2 | X·T-E1 |
| rows.move | T-S1a | T-S1b | = | T-S1c | T-S1c | X·T-S6 | = | X·T-S6 | = | = | X·T-O2 | X·T-E1 |
| cols.move | T-S1a | = | T-S1b | T-S1c | T-S1c | = | X·T-S6 | = | X·T-S6 | = | X·T-O2 | X·T-E1 |
| sheet.set | = | = | = | = | = | = | = | = | = | T-P1 | = | X·T-E1 |
| opaque | = | = | = | = | = | X·T-O2 | X·T-O2 | X·T-O2 | X·T-O2 | = | T-O1 | X·T-E1 |
| exclusive | X·T-E1 | X·T-E1 | X·T-E1 | X·T-E1 | X·T-E1 | X·T-E1 | X·T-E1 | X·T-E1 | X·T-E1 | X·T-E1 | X·T-E1 | X·T-E1 |

`sheet.set × sheet.set` 写入 `hidden` 时也适用 T-P1。`opaque × opaque` 的 family 不同时为 `=`。

## 6. 冲突一览

| `rule` | 情形 | `reason`（原样） |
|---|---|---|
| T-E2 | 工作簿范围的 `exclusive` × 任何操作 | `a workbook-wide exclusive operation is concurrent with another change` |
| T-E1 | `exclusive(X)` × 工作簿范围的 `opaque` | `an exclusive operation is concurrent with a workbook-wide plugin change` |
| T-E1 | `exclusive(X)` × `sheetOf = X` 的操作（`sheet.remove(X)` 除外） | `an exclusive operation is concurrent with another change on the same sheet` |
| T-V1 | 两张不同的表被隐藏，或一张隐藏、一张删除 | `two different sheets are hidden or deleted concurrently` |
| T-L3 | 两张不同的表被删除 | `two different sheets are hidden or deleted concurrently` |
| T-L1 | `sheet.insert(N)` × `sheet.remove(N)` | `a sheet id is inserted while it still exists` |
| T-L1 | `sheet.insert(N)` × `sheet.insert(N)` | `the same sheet id is inserted twice` |
| T-L1 | `sheet.insert(N)` × 其他 `sheetOf = N` 的操作 | `an operation targets a sheet id that is being inserted` |
| T-L4 | `sheet.move` × 另一张表的 `sheet.remove` | `a sheet is reordered while another sheet is deleted` |
| T-L4 | `sheet.move` × `sheet.insert` | `a sheet is reordered while another sheet is inserted` |
| T-L4 | `sheet.move` × `sheet.move` | `two sheets are reordered concurrently` |
| T-O4 | 工作簿范围的 `opaque` × `sheet.remove` | `a workbook-wide plugin change is concurrent with a sheet deletion` |
| T-O1 | 同 family、范围重叠的两个 `opaque` | `two "<family>" plugin changes overlap` |
| T-O2 | `opaque` × 同表（或 `opaque` 是工作簿范围）的结构操作 | `a "<family>" plugin change is concurrent with a row/column structure change` |
| T-S6 | 同表同轴，任一边是移动 | `a move is concurrent with another structural change on the same axis` |

`ConflictInfo = {rule, a: a.t, b: b.t, reason}`。`transformSeq` 返回第一个冲突（T-4）。

### 6.1 保守的冲突

上表的规则只看两个操作，不看状态。其中一部分在许多具体情形下会拒绝本来可以交换的一对操作。这是有意的取舍：每条规则对应一类本版本没有可靠转换的组合，冲突的代价是 second 未确认的修改被丢弃、作者客户端重新同步（05、07），而不是静默分叉。已知的保守情形如下（评审 R2T-11 的 N1–N9；状态为 10 张 1000×20 的表，`s10` 隐藏）：

| 规则 | 被拒绝的可交换情形 | 不放开的原因 |
|---|---|---|
| T-S6 | 拖动第 2–3 行到第 5 行之后 × 在第 900 行插入一行（N1）：两者的区间不相交 | 移动与同轴插入、删除的下标规则要处理块被拆分、块内插入、两次移动重叠；只放开"区间不相交"也要证明 T-M1 合并调整在两条路径上一致 |
| T-L4 | 把 `s1` 移到 3 × 把 `s7` 移到 8（N2）；把 `s1` 移到 3 × 在末尾新建表（N3）；`sheet.move` × 删除另一张表 | `sheet.move` 的 `to` 是移动之后的下标，与其他列表变化组合时，多张表的相对次序要按列表移动重新推导 |
| T-V1、T-L3 | 隐藏 `s2` × 删除已隐藏的 `s10`（N4）；删除 `s2` × 删除 `s5`（N5，还有 8 张可见）；把已隐藏的 `s10` 改成 `hidden: 2` × 隐藏 `s3`（N6） | "至少一张可见表"（02 INV-M5）是状态性质；与状态无关的规则只能在两边都可能拿走最后一张可见表时一律拒绝 |
| T-E1 | `exclusive(s1)` × 在标签栏移动 `s1`（N9） | `exclusive` 的含义是"与本表上的任何并发修改都不交换"，`sheet.move(X)` 的范围是 `X` |
| T-O1 | 同 family 的工作簿范围 `opaque` × 任何表上的该 family 的 `opaque` | 工作簿范围的插件数据可能引用任何表上的同族数据 |
| T-O2 | 数据验证（`dv`）的修改 × 同表任意位置插入行（N7）；工作簿范围的 `opaque` × 任何表的任何行列插入、删除、移动（N8） | 模型不解释插件数据，不知道其中的坐标在哪里（ASM-1） |

- 必须转换、不得冲突的组合由测试 `commuting pairs are transformed, not refused (R2T-10)` 的表（`packages/ot/test/cases.ts` 的 `MUST_NOT_CONFLICT`，两种角色都测）固定；把其中任何一对判为冲突的变异体会被发现（变异体 `overconflict-disjoint-merges`）。T-O1、T-O2 在全部范围组合上的结果由 `T-O1 and T-O2 for every pair of scopes (R2T-8)` 固定。
- 冲突率（项目的生成器，`FUZZ_RUNS = 300 000`）：单对约 6%，每边至多 4 个操作的序列约 30%。
- 评审给出的放宽方案（T-S6 的区间规则，T-L4 按列表移动转换，T-V1/T-L3 让"隐藏/删除"携带一张必须保持可见的表）不在本版本中实现。

## 7. 设计说明

- **ASM-1（假设）**：每个注册的插件族（`opaque` 的 `family`），其 Univer mutation 满足以下交换性：
  - 与模型的 `cells.set`、`rows.set`、`cols.set`、`merges.*`、`sheet.set`、`book.set`、`sheet.insert`、`sheet.move` 可交换；
  - 与其他族可交换；
  - 与同族、其他表上的 mutation 可交换。

  插件数据（条件格式规则、数据验证规则、批注等）存放在各自的模型里，不读写单元格内容。T-O1 至 T-O3 依赖这个假设。每个族在放开之前，必须有差分测试验证（09）。未注册的 mutation 如何归类见 04。
- **冲突而不是猜测**：§6 中每一种冲突都对应一个没有可靠转换的组合：移动、重排、可见性、插件数据与结构。冲突时服务端拒绝 second，作者客户端回滚并重新同步，不会出现静默分叉（05、07）。

## 8. 待决问题

以下行为会使 T-2 不成立。本文按实现描述它们，没有替实现修正。在服务端，失效的 `b1` 由 `precheck` 拒绝（`APPLY_FAILED`）；在后到者的会话里，失效的 `a1` 由 `editor.apply` 的检查发现（07 REQ-C13 第 7 步），会话以 `apply-failed` 重新同步（第 5 步的 `validateOps` 只查形状、不读状态，发现不了它；第二轮规范评审 SR2-A1：这里原来写"或由客户端的 `validateOps` 发现"）。所以不会造成静默分叉；但合法的并发编辑会被拒绝或引起重新同步，`b1` 也可能通过而 `a1` 失败（Q3-2 的两种情形见 10 LIM-18）。两项都是已接受的限制。

**Q3-2 去重后的名字可能与第三张表重名。**（已接受，见 10 的 LIM-18）

- **位置**：`transform.ts` 的 `dedupeName`、`renameVsRename`，以及两个插入时的同一处理。
- **为什么像错**：`dedupeName` 不检查结果是否已被占用（R1T-16）。转换不读状态（T-1），所以无法知道第三张表的名字。
- **最小例子**：`S` 有 `s1 "A"`、`s2 "B"`、`s3 "P_0551"`（即 `dedupeName("P", "s2")`）；`a = sheet.set(s1, {name: "P"})`，`b = sheet.set(s2, {name: "P"})`。`b1 = [sheet.set(s2, {name: "P_0551"})]` 在 `S·a` 上返回 `sheet name already in use`；`a1` 在 `S·b` 上的第一个操作也一样。

**Q3-4（低）两个插入合起来可能超过 `MAX_INDEX`。**（已接受）

- **位置**：`transform.ts` 的 T-S2，以及 `validate.ts` 中 `precheck` 的插入条件 `count + n ≤ MAX_INDEX`。
- **为什么像错**：每个插入单独满足 `rowCount + n ≤ MAX_INDEX`，转换后的第二个插入可能不满足。服务端在此之前先由 LIM-13（`MAX_ROWS = 2^20`）拒绝，所以服务端上不可达；只有不经 `limitCheck` 的调用方会遇到。
- **最小例子**：`rowCount = 1`；`a = b = rows.insert(s1, 0, 2^23)`。`b1 = [rows.insert(s1, 2^23, 2^23)]` 在 `S·a` 上返回 `row insert out of range`。

已解决的待决问题：

| 编号 | 问题 | 解决 |
|---|---|---|
| Q3-1 | 没有字符串名字的 `sheet.insert` 不参与去重名 | `validateOp` 要求 `raw.name` 合法（02 REQ-M38）；`nameSetBy` 用 `sheetNameOf`（T-P3）；回归 0017、0018 |
| Q3-3 | 去重后的名字可能超过 255 个字符 | `dedupeName` 先把名字截到 250 个码元（§2）；回归 0016 |

## 9. 已废弃的编号

无。T-S5 未定义，不使用。
