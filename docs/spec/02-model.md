# 02 · 模型与规范操作（COP）

> **规范性**。本文规定 `@univer-collab/ot` 的以下内容：
> - 模型状态与规范操作（COP）；
> - 应用语义与规范形；
> - 格式合法性（`validateOp`）与状态合法性（`precheck`）；
> - 文档规模上限（`limitCheck`）与原子应用（`tryApplyOps`）；
> - 与 Univer 快照的转换（`extract.ts`）和状态差异（`diff.ts`）。
>
> 本文对应 `OT_VERSION = 8`。文中的函数名指 `packages/ot/src` 中的同名导出；转换规则见 [03-transform.md](03-transform.md)。
>
> 与 `OT_VERSION = 1` 相比，第 2 版收紧了格式合法性：操作能写入的值、`sheet.insert` 的 `raw`、单元格样式都必须是规范形（REQ-M35、REQ-M38），提取把快照里不合规则的值换成默认值或丢弃（REQ-M22），保留名不能作表 id（REQ-M39），行属性不再含 `ah`。第 1 版的客户端产生的部分操作在第 2 版不合法，所以版本号随之改变（评审 2026-12-07-impl-r2-ot、2026-12-07-impl-r2-adapters）。
>
> 与第 2 版相比，第 3 版（评审 2026-12-07-impl-r3-ot、2026-12-07-impl-r3-adapters）：
> - 没有公式的内容不再保留 `ft`、`fd`（REQ-M4，R3T-4）。第 2 版的客户端会发出带它们的 `cells.set`，这在第 3 版不合法，所以版本号随之改变；
> - 表名唯一性不区分大小写，与 Univer 相同（INV-M4、REQ-M23、03 T-P3，R3T-6）；
> - 提取按 Univer 的读法处理 `h`/`w` 为 `null`（REQ-M36，R3T-5）和不合规则的 `hidden`（§2.4，R3A-3）；
> - `tryApplyOps` 改为写时复制，`MAX_APPLY_WORK` 按实测重新标定（§8、§9，R3T-2、R3T-3）。
>
> 与第 3 版相比，第 4 版（评审 2026-12-07-impl-r4-ot-a，处置记录 2026-12-07-r4-triage-ot）：
> - 含反斜杠的键不是合法的键：操作里任何深度上的对象键、表 id、`opaque` 的族名都不能含反斜杠（REQ-M41，R4T-F2）。第 3 版的客户端可以发出带这种键的操作，这在第 4 版不合法，所以版本号随之改变；
> - 提取丢弃 `"__proto__"` 与含反斜杠的键下的成员，以及 id 含反斜杠的表（REQ-M41，R4T-F2、R4T-F3）：同一份快照在两版里提取出的状态可能不同；
> - `normalizeBook` 保留 `order` 没有列出的表，追加在后面（REQ-M25，R4T-A4）；
> - 以数据为键的对象统一由 `keyedObject` 建（REQ-M40，R4T-A1..A3、R4T-F1）。状态、规范 JSON 与摘要不因此改变；
> - 转换工作量的单位变了（`ENTRY_WORK`，05 REQ-P25，R4T-A1）。转换规则没有变；计量由两端共同执行，属于协议的变化（`PROTOCOL_VERSION` 5，05 REQ-P13）。
>
> 与第 4 版相比，第 5 版（评审 2026-12-07-impl-r5-ot-a、-b，处置记录 2026-12-07-r5-triage-ot）改变了提取、规范化与校验的结果，所以版本号随之改变：
> - 提取只接纳操作能携带的值：纯 Json，并且不超过所在位置的余量（REQ-M42，R5T-A5、R5T-B1、R5T-B2、QB3）。`cells.set` 的 `x`、`rows.set` / `cols.set` 的 `custom`、各处样式的字段因此比第 4 版少容一到几层，第 4 版的客户端可以发出现在不合法的操作；
> - `normalizeBook` 只保留 INV-M6 与 REQ-M41 允许的指纹链（REQ-M25，R5T-B3）。
>
> 第 6 版（评审 2026-12-07-impl-r6-ot-a、-b，处置记录 2026-12-08-r6-triage-ot）改变了校验、提取与服务端判定的结果，所以版本号随之改变（协调者在这一波的修复都交回之后提升，2026-12-08；`PROTOCOL_VERSION` 同时由 6 提升到 7，05 REQ-P13）：
> - `-0` 与数组的空位不是纯 Json（REQ-M43）：`validateOp` 拒绝带它们的操作，提取把 `-0` 换成 `0`、空位换成 `null`。第 5 版的客户端可以发出现在不合法的操作；
> - 一个变更集的工作量多算两项：表列表上的操作按表数计（REQ-M46），写时复制要复制的条目（REQ-M48）。第 5 版的服务端接受的个别变更集（例如在四张各有 100 万行单元格的表上各改一格）现在被拒绝；
> - `tryApplyOps` 先检查上限，再检查合并是否重叠（REQ-M45）。一个既与合并重叠、又超出工作量的操作，拒绝的位置不变，说明从 `merge overlaps an existing merge` 变成上限的说明。
>
> 第 7 版（第七轮 OT 处置：评审 2026-12-08-impl-r7-ot-a、-b，处置记录 2026-12-09-r7-triage-ot）改变了转换、校验、提取与服务端判定的结果，所以版本号随之改变（协调者在这一波的修复都交回之后提升，2026-12-08；`PROTOCOL_VERSION` 不变，仍是 7：帧、字段、错误码与计量的规则都没有变，05 REQ-P13）：
> - 表名的大小写比较用模型自己的折叠表（REQ-M49），不再用引擎的 `toLowerCase()`：只差在 `ς` 与 `σ`、或差在 Unicode 15.0 之后才有小写的字符上的两个名字，第 6 版的 T-P3、`precheck`、提取、摘要与本版不同；
> - `validateOp` 拒绝带访问器、不可枚举的成员（包括隐藏的 `toJSON`）、以 Symbol 为键的成员、其他原型或多余成员的数组的操作（REQ-M43，R7T-B1）。这些只可能来自进程内交给会话的对象，不来自文本；
> - 工作量多算两项：变更集第一次写入工作簿的表映射、表列表与指纹链时复制它们（REQ-M51），`sheet.remove` 计指纹链数（REQ-M46）。第 6 版接受的个别变更集现在被拒绝（例如 10 万行上的 50 个 `cols.insert` 第 40 个被拒绝，第 6 版是第 41 个）；
> - 以下标为键的映射加盐（REQ-M50）：状态、JSON、摘要与判定都不变，本身不需要提升。
>
> 第八轮 OT 处置（评审 2026-12-09-impl-r8-ot-a、-b，处置记录 2026-12-09-r8-triage-ot）没有改变版本：`validateOp` / `validateOps` 对读的时候抛异常的值（陷阱会抛的或已撤销的 `Proxy`）返回拒绝而不是自己抛出（REQ-M52）。这样的值只可能来自进程内交来的对象，任何 JSON 文本的判定都不变，两端不必一致；REQ-M47 的陈述加了每次调用的常数项、REQ-M53 写明校验的代价，都是对代价的陈述，不是两端遵守的规则。
>
> 第九轮 OT 处置（评审 2026-12-09-impl-r9-ot-a、-b，处置记录 2026-12-10-r9-triage-ot）也没有改变版本：表名的折叠在读入状态时做（REQ-M54），REQ-M47 的陈述加了被拒绝的操作查看的表数 `R`，REQ-M53 的系数由 4 改为 8，`IndexSet` 覆盖 ES2025 的集合方法（REQ-M50）。状态、JSON、摘要、判定与说明都不变，两端不必一致。
>
> 第十轮 OT 处置（评审 2026-12-10-impl-r10-ot-a、-b，处置记录 2026-12-11-r10-triage-ot）也没有改变版本：`limitCheck` 把第一个有代价的操作的工作量数全（§8，它总被接受，判定不变，只是 `usage.work` 可以比 `MAX_APPLY_WORK` 大），REQ-M47 的陈述加了被预算拒绝的列操作数过的行数 `V`；校验与提取比较规范形时不再写出、排序两份 `canon` 文本（`canonEqual`，REQ-M1），行与列的自定义数据压缩之后不再按规则查一次、复制一次（§5）。对任何 JSON 文本的判定、状态、摘要与说明都不变，两端不必一致。
>
> 第十一轮 OT 处置（评审 2026-12-11-impl-r11-ot-a、-b，处置记录 2026-12-12-r11-triage-ot）也没有改变版本：样式的规范形一遍做出（§2.3，文字颜色压缩一次，装饰与它共用同一个对象，不再写出、排序 `canon` 文本），`s` 与 `defaultStyle` 提取之后不再按规则查一次、复制一次（§5），值是对象或数组的单元格内容在 `normContent` 之前就被拒绝（§6，它本来就不是规范形，说明相同）；REQ-M47 的陈述加了 `opaque` 与 `exclusive` 的 `muts` 的字符数 `M`（指纹链的 `canon` 省不掉）。对任何 JSON 文本的判定、状态（连同键的顺序）、摘要、指纹链与说明都不变，两端不必一致。
>
> 第 8 版（收尾处置：第十五轮适配器评审 B 的 R15A-B6，处置记录 2026-12-14-wrapup-triage-ot）改变了服务端的判定，所以版本号随之改变（`PROTOCOL_VERSION` 不变，仍是 7，05 REQ-P13）：
> - 一张表的合并的权重有界（REQ-M55）：`limitCheck` 拒绝使一张表的合并的权重增加、且增加之后超过 `MAX_MERGE_WEIGHT` = 2^20 的 `merges.add`、合并里的 `rows.insert` / `cols.insert` 与 `sheet.insert`（`too many merged cells`）。第 7 版的服务端接受的这样的操作（例如一个 81 个字符、盖住最大的表的 `merges.add`）现在被拒绝；第 7 版的客户端的捕获不知道这个界；
> - 已经超过这个界的文档（第 7 版存的，或由这样的工作簿创建的）照原样打开，可以编辑，不能再增加合并的权重（REQ-M56）：提取、读回与日志重放都不检查它。
>
> 记号：
> - `≡` 表示两个值的 `canon`（§1.1）相同；
> - "表"指子表（worksheet）；
> - `|x|` 表示数组长度；
> - "是对象"指非 `null`、非数组的对象；
> - "深拷贝"指 `cloneJson`：递归复制，丢弃值为 `undefined` 的成员。
>
> 说明文本：`validateOp`、`precheck`、`limitCheck` 失败时返回的字符串按实现原样列出，供日志、拒绝原因和测试匹配使用。是否合法只看返回值是否为 `null`。

## 1. 基本约定

### 1.1 Json、规范序列化、哈希

`Json = null | boolean | number（有限）| string | Json[] | { [k: string]: Json }`。

**REQ-M1 规范序列化 `canon(x)`**：

```
canon(undefined)                    = "null"
canon(x)，x 为 null/布尔/数/字符串    = JSON.stringify(x)     // 数按 ECMAScript Number→String；-0 输出 "0"；1e21 输出 "1e+21"
canon(数组)                         = "[" + 各元素的 canon 以 "," 连接 + "]"      // 值为 undefined 的元素输出 "null"
canon(对象)                         = "{" + 对排序后的每个键 k（跳过值为 undefined 的键）输出 JSON.stringify(k) + ":" + canon(x[k])，以 "," 连接 + "}"
```

- **键的排序**：使用 JavaScript `Array.prototype.sort()` 的默认顺序，即按 **UTF-16 码元**逐个比较的字典序，而不是码点序。例如 `"\u{10000}"` 排在 `"｡"` 之前。
- **相等**：两个 Json 值相等，当且仅当它们的 `canon` 相同。本文所有"相等""≡"都指这一点。
- **`jsonEqual(a, b)`**：当 `a`、`b` 都不是 `undefined` 时，等于 `canon(a) = canon(b)`。只要有一方是 `undefined`，就只有两方都是 `undefined` 时才相等。
- **`canonEqual(a, b)`**（`json.ts`，第十轮 OT 处置，R10T-A2）：对 Json 值（含 `undefined`，以及 `canon` 写作 `null` 的 `NaN` 与无穷大）等于 `canon(a) = canon(b)`，但不写文本、不排序：同时走两个值，对象按第一个的键在第二个里查自有可枚举的成员，再比较两边值不是 `undefined` 的成员个数。校验与提取判断一个值是否已是规范形（`isStyleValue`、`isCustomValue`、`isFreeze`、单元格内容、`sheet.insert` 的 `raw`，§6）都用它。改前它们比较两份 `canon` 文本，一个有很多短键的对象每次排序两遍（R10T-A2）。测试：`jsontext.test.ts`（"R10T-A2"：4 万对随机的值与它们稍作改动的副本，含 `undefined` 的成员与元素、`-0`、`NaN`、无穷大、键的顺序、有无原型的对象；300 个随机与规范的 `sheet.insert` 的 `raw`；2 万个自定义数据与改前的写法比较）。

**REQ-M2 哈希 `hashStr(s)`**：确定性的 64 位哈希，不是密码学哈希。

```
h1 = 0x811c9dc5; h2 = 0x01000193
对 s 的每个 UTF-16 码元 ch（按顺序）：
    h1 = imul(h1 XOR ch, 0x01000193)
    h2 = imul(h2 XOR ch, 0x85ebca6b)
    h2 = (h2 << 13) | (h2 >>> 19)                  // 32 位循环左移 13 位
返回 hex8(h1) + hex8(h2)                            // 各取无符号 32 位，小写十六进制，左补 0 到 8 位；共 16 个字符
```

`imul` 是 32 位整数乘法（`Math.imul`）。例如：

- `hashStr("") = "811c9dc501000193"`
- `hashStr("s2") = "0551b4100ad37452"`

### 1.2 下标、矩形、属性

- **下标**：行列下标是从 0 开始的整数。`MAX_INDEX = 2^24 = 16 777 216`。
- **矩形** `Rect = {r0, r1, c0, c1}`，闭区间：
  - 面积 `= (r1 − r0 + 1) × (c1 − c0 + 1)`。
  - `a`、`b` 相交，当且仅当 `a.r0 ≤ b.r1 ∧ b.r0 ≤ a.r1 ∧ a.c0 ≤ b.c1 ∧ b.c0 ≤ a.c1`。
  - 相等，当且仅当四个分量都相等。
  - 全序 `compareRect`：依次按 `r0`、`c0`、`r1`、`c1` 升序比较。
- **稀疏矩阵**：在 COP 和 JSON 中写成对象，键是十进制下标字符串。键的规范形见 §6。
- **属性**：
  - `Props = {[key]: Json}`，存储的值不为 `null`。
  - `PropsPatch = {[key]: Json | null}`。值为 `null` 表示删除该键；补丁里没有出现的键保持不变。
- **补丁应用 `patchProps(target, patch)`**：从 `target` 出发（`target` 不存在时为 `{}`），对补丁中的每个键：值为 `null` 就删除该键，否则写入该值的深拷贝。结果是空对象时记为"无"。

### 1.3 全函数

**REQ-M3**：`applyOp(book, op)` 原地修改 `book`，并满足：

- **不抛异常**：对任何通过 `validateOp`（§6）的 `op` 和任何状态，它都不抛异常。
- **目标表不存在**：`op` 指向的表不存在时是空操作；`sheet.insert` 除外。
- **深拷贝**：写入状态的值都是深拷贝。应用之后再修改 `op`，不影响状态。

相关函数：

- `applyOps(book, ops)` 依次应用每个操作。
- `applied(book, ops)` 先 `cloneBook`，再应用，不修改输入。

### 1.4 自有属性与保留名

**REQ-M39**：

- **只读自有属性**：凡是以数据为键读取对象（快照中的表、样式表中的样式 id、属性和样式的键），都只读对象的**自有**属性（`getOwn` / `hasOwn`），不读继承属性。例如样式 id `"constructor"` 在样式表中不存在时解析为"无"，而不是一个函数。
- **只写自有属性**：凡是以数据为键写入的普通对象（`bookToJson` 的 `sheets` 与 `opaque`、`bookToRaw` 的 `sheets`、属性和样式补丁的结果），都用 `setOwn` 写入（或用 `own` 的 `keyedObject` 建成，REQ-M40），键为 `"__proto__"` 时也创建自有属性而不修改原型。
- **保留的表 id**：下列名字是 `Object.prototype` 的属性名，不能作表 id：`__proto__ constructor prototype hasOwnProperty isPrototypeOf propertyIsEnumerable toString valueOf toLocaleString __defineGetter__ __defineSetter__ __lookupGetter__ __lookupSetter__`。`isSheetId(x)` 当且仅当 `x` 是长度 1–128（`MAX_SHEET_ID_LENGTH`）的字符串、不是保留名、是允许的键（不含反斜杠，REQ-M41）。`validateOp` 拒绝以保留名为 `sheet` 的操作（§6），`extractBook` 丢弃 id 不满足 `isSheetId` 的表（REQ-M23）。

> 依据：模型自己用 `Map` 保存表，但规范 JSON 形式、快照、Univer 和其他使用方都用普通对象按表 id 索引。表 id 为 `"__proto__"` 时，普通赋值会改写原型，这张表从摘要和快照里消失；`"constructor"` 等名字会读到继承的函数（R2T-3、Q2-5，回归 0020）。

**REQ-M40 以数据为键的对象怎样建**：

- **范围**：`packages/ot` 以数据为键新建的每个普通对象，都经 `keyedObject(keys, values, own)`（`keyed.ts`）建成：
  - 以行号或列号为键的：转换产生的 `cells.set` 的行对象与行内对象（`remapKeys`、`dropCells`、`remapContent`）、`rows.set` / `cols.set` 的对象（`remapKeys`、`dropIndexed`）；规范 JSON 形式的 `cells`、`rows`、`cols`（`sheetToJson`、`mapToObj`）；快照的 `cellData`、`rowData`、`columnData`（`sheetToRaw`）；`diffSheet` 与 `diffIndexed` 输出的对象；
  - 以表 id 为键的：`bookToJson` 的 `sheets` 与 `opaque`，`bookToRaw` 的 `sheets`（`own`）；
  - 复制一个 Json 值时，第一个键是下标的对象（`cloneJson`、`cleanJson`、`compact`，`own`）：单元格的 `x`、富文本、样式与属性的值可以是任意 Json。
- **语义**：结果与 `o = {}` 之后依次 `o[keys[i]] = values[i]`（`own` 时依次 `setOwn(o, keys[i], values[i])`）得到的对象不可区分：同样的自有键、同样的顺序、同样的原型、同样的值与属性描述符。不同的只有它占的内存和建它的时间。`keyed.test.ts` 用 2 万个随机键表（含 `"__proto__"`、需要转义的名字、非规范的数字串）逐一比较。
- **建法**：键里的数组下标（规范形的十进制整数 0 … 2^32 − 2）是稠密的，即最大的下标不超过 `DENSE_PER_KEY × 下标个数 + DENSE_SLACK`（4 与 16），或者键里有 `"__proto__"` 而不是 `own` 时，逐个赋值；否则先 `JSON.parse` 一个只含这些下标键的文本，再依次赋全部的值（名字键此时才创建，顺序不变）。名字键不进文本，因为写成转义形式的名字可能被读错（R4T-F2，见 REQ-M41 的依据）。
- **检查**：`keyed.test.ts` 用 TypeScript 编译器扫描 `packages/ot/src` 下任何深度上的每个源文件（`keyed.ts` 除外；第七轮之前只读顶层的 `.ts` 文件，子目录里的文件看不见，R7T-B2；扩展名不分大小写，第九轮之前 `.TS`、`.Mts` 看不见，R9T-B2），每一处都必须在它的允许表里写明为什么不必经过 `keyedObject`（键是固定的名字、对象只用一次就丢弃、展开的是名字键的属性包等）。扫描看见的写法：
  - 被写入的元素访问 `x[k]`：任何赋值（`=`、`+=`、`??=` 等）、`++` / `--`、解构赋值（`[x[k]] = …`、`({a: x[k]} = …)`、嵌套的模式、剩余元素）的目标，`for…of` / `for…in` 的目标。只有类型是数组、元组或标准库的类型化数组（`Int32Array` 等）的 `x` 不算，按类型判断，不按名字；
  - 计算键，展开索引签名类型的值，索引签名类型的对象剩余（`const { a, ...rest } = x`，声明、参数与赋值里都算；它与展开一样复制每个键）；值被断言成别的类型时按断言之前的类型看（`{ ...(x as { a?: 1 }) }`、`const { a, ...rest } = x as { a?: 1 }`：键仍是值自己的，第十二轮评审 B 的 QB5）；
  - 对 `setOwn`、`Object.assign`、`Object.defineProperty`、`Object.defineProperties`、`Object.fromEntries`、`Object.groupBy`、`Object.create`、`Object.setPrototypeOf`、`Reflect.set`、`Reflect.defineProperty`、`structuredClone` 的调用，不论调用处用什么名字（别名、`Reflect['set']`、从 `Object` 解构出的方法）：被调用者由类型检查器解析到它的声明；
  - 被调用者的类型是 `any`（包括解析不到的名字）或 `Function` 的调用：类型检查器说不出它调用什么；联合里有一个这样的成员（`Function | undefined`，可选的调用）或类型参数的约束是这样的（`<F extends Function>`）也算（第十二轮，R12T-B3）；
  - 名为 `__defineGetter__`、`__defineSetter__` 的方法的调用（`x.__defineGetter__(k, f)`、`x['__defineSetter__'](k, f)`），不论接收者的类型：标准库的类型不声明它们，按名字认（第七轮评审 B 的 QB1）；
  - 被调用者是条件表达式、`||`、`??`、`&&` 或逗号表达式（可以套括号、`as`、`satisfies`、`!`），它的某一支是上面的一种（`(c ? Object.assign : noop)(o, x)`、`(f || Reflect.set)(o, k, v)`）：逐支解析（第十轮，R10T-B5；之前类型检查器把被调用者解析成两支的合并签名，说不出它调用什么，四种写法都不报）；
  - 上面的函数（由类型检查器按符号认，不认得时按文本）或 `Reflect`、`Object` 本身出现在不调用它的地方，作为值：别名（不论写的是什么类型：写出来的函数类型、类型别名、带调用签名的接口、`Function | undefined`）、实参、对象的成员、`call` / `apply` / `bind` 的接收者、`Reflect.apply` 与 `forEach` 的实参、先存进局部变量的条件式的一支；从 `Object` 等解构出的这样的方法（声明、参数与赋值里，不论初始化式断言成什么类型）。在别的名字下调用它时调用解析到一个没有名字的签名，所以在它成为值的地方报（第十二轮，R12T-B3，评审 B 的 F1–F13；之前经 `call`、`apply`、`bind`、回调与存进局部变量的条件式都列为看不见）。

  一处由"文件 函数: 写法"命名；同一个函数里同样文本的第二处、第三处另有名字（后加 ` #2`、` #3`），允许表逐处列出，不按文本放行。扫描看不见：从 `Reflect`、`Object` 以外的值用运行时才算出的名字取到上面的函数（`globalThis['Ref' + 'lect']['se' + 't']`），以及 `packages/ot/src` 之外的调用者交进来、在这里以写出来的函数类型调用的参数（调用解析到没有名字的签名，交进来的地方不在扫描之内）（10 LIM-72；两者都是测试里列为看不见的样本，被报出时测试失败）。扫描本身由测试检查：把 `dropIndexed` 的一处依次改写成上面每种写法，在内存里扫描整个源码，每种写法都必须报出新的位置；读取（数组、对象字面量里的 `x[k]`）和上面看不见的写法不报；在 `normStyle` 里加一处与允许的一处同文本的写入，必须报出（第五轮 OT 评审之前扫描只认直接赋值和按原文匹配的函数名，五种写法都看不见，R5T-A3；第六轮评审 B 又找到对象剩余、`Object.groupBy`、类型为 `any` / `Function` 的被调用者、名字以 `Array` 结尾的接口，以及同文本的第二处，八种都不报，R6T-B3）。扫描自己读源码文件，不经过 vitest 的变异体插件；所以 `UC_MUTANT` 指向本包的源文件时，扫描读的是替换之后的文本（与插件交给其余测试的一样），新增一处的变异体也被扫描看见（09 §5）。
- **稠密界的测试**：`keyed.test.ts` 在界的两侧固定它：一个下标键到 20、五个到 36、十个到 56、四十个到 176 时赋值建（不调用 `JSON.parse`），再大一时经 `JSON.parse`；并测量界两侧各种形状的堆，`keyedObject` 的结果都不超过 `JSON.parse` 的约 2 倍（实测界上最多 1.9 倍）。性质测试默认的生成器只产生 7 × 6 以内的表，从不走 `JSON.parse` 一支；`keyed.reach.test.ts` 用下标在 0 附近和 1 000 附近的生成器（`GenOptions.far`）跑 TP1、写时复制、`diffBook` 三个性质，并数两支各走了多少次（R5T-A4、R5T-B6）。

> 依据：V8 把对象的数组下标键（"元素"）放在一个连续数组里，只要新键离数组容量不到 1 024 个槽，就把数组扩到约 1.5 倍于该键。所以一个只以接近 1 000 的下标 k 赋值的空对象占约 1.5 × k 个槽（k = 1 000 时约 12 KB），`JSON.parse` 得到的同样对象是约 200 B 的字典；三个相隔 1 000 的下标约 30 KB；展开（`{...x}`）、`Object.fromEntries`、`defineProperty` 也一样。转换、状态的 JSON 形式与差异都曾逐行这样建对象，每行一格、格在第 1 000 列附近的数据于是比它在线上的字符贵 60 倍：一个 3.7 万字符的提交占服务进程 3 分钟（R4T-A1，见 05 REQ-P25 的依据）；转换后的条目每字符占 324–332 B 堆，32 个提交让进程堆溢出（R4T-A2，06 REQ-S43）；10 万行这样的文档每次不带 `have` 的加入、每次摘要都要建 1.2 GB 的对象，40 万行时任何一次加入都让进程崩溃，重启之后依旧（R4T-A3）。单元格的 `x` 为 `{"1000": 0}` 时，状态本身每字符占 411 B（处置时发现，R4T-F1）。下标稠密时赋值建的对象至多是 `JSON.parse` 的约 1.9 倍大（界上，一个键在 16–20；第五轮处置时测量，此前写作 1.5 倍）、快一倍；超过约 8 倍时赋值在内存上更贵，超过 16 倍时 `JSON.parse` 改用字典，赋值贵 4–60 倍（node 24.13 实测）。

**REQ-M41 允许的键**：

- **定义**：`isAllowedKey(k)`（`json.ts`）当且仅当 `k` 不是 `"__proto__"`，也不含反斜杠（U+005C）。可复制的数据（操作、状态、状态的 JSON 形式、快照）里，每个对象的每个键都是允许的键。只需要转义的键仍然允许：引号、换行、制表符、其他控制字符、`/`、孤立的代理码元。
- **检查**：`validateOp` 的通用检查拒绝任何深度上不允许的键（REQ-M26 第 2 点）。被用作键的字符串也一样：表 id 满足 `isSheetId`（REQ-M39），`opaque` 的 `family` 不含反斜杠（§6），所以链键（§4.10）也不含。
- **提取**：提取保留任意 Json 的地方，在任何深度上丢弃不允许的键下的成员。这由 REQ-M42 的遍历完成，与丢弃 Json 之外的值、截断过深的值是同一次遍历：
  - 内容组的值（富文本 `p`、`f` 等）与单元格的 `custom` 经 `cleanJson` 复制（REQ-M4、REQ-M21）；
  - 样式的字段（`fixedShape`、`normStyle` 最后的 `compact`，REQ-M35）与行列属性的 `custom`（REQ-M36）经 `cleanJson` / `compact`；`compact` 还丢弃值为 `null` 的成员和变空的对象，数组里的值按 `cleanJson`；
  - id 不满足 `isSheetId` 的表被丢弃（REQ-M23），它的指纹链也不留（REQ-M25）。

  所以提取与 `normalizeBook` 得到的状态里没有不允许的键，`diffBook` 在两个这样的状态之间给出的操作都通过 `validateOp`（REQ-M34）。值规则用的是同一个 `compact` 与 `normStyle`，所以带不允许的键的 `custom` 或样式也不满足值规则（§2.4）。检查与丢弃用同一个谓词。
- **测试**：`validate.test.ts` 与 `extract.test.ts` 中引用本条的用例；`diff.test.ts` 的性质测试，其生成器把 `"__proto__"`、含反斜杠的键和需要转义的键放进快照里每个能放键的地方（表 id、样式表、单元格与其内容、样式的各层、行列属性、`custom` 的任意深度），要求提取的状态里没有不允许的键、提取幂等、`sheetToRaw` 之后再提取不变、`diffBook` 的操作都合法，并且需要转义的键被保留。

> 依据：
> - node 24.13（V8 13.6.233.17）的 `JSON.parse` 会读错键（R4T-F2，第四轮 OT 处置时发现，协调者在新进程里复现）。它解析过一个对象、其中某个位置（前面的键相同）的键 K1 含反斜杠之后，再解析同样位置上写成转义形式的键 K2 时，只要 K2 的原文截到 K2 解码后的长度恰好等于 K1，就返回 K1 而不是 K2。例如 K1 是 `\` 时，K2 是换行、制表符、`"`、`/` 或任何长度为 1 的 `\uXXXX`；K1 是 `a\` 时，K2 是 `a` 加换行。试过的其他情形都正确：没有反斜杠的 K1（包括 `"` 和换行）、不用转义的 K2、对象的第一个键、同一个文本里的两个对象、字符串值。K1 必须含反斜杠是从机制推出来的（转义键的原文从第一个反斜杠起才与解码后的文本不同），不是对 V8 的证明。带 K1 的那个对象不必是解析出来的：协调者后来的探针里（`.review-scratch/coord/wire-*.test.ts`，每个文件单独一个进程），源码里的对象字面量 `{ a: 0, '\\': 1 }` 同样使此后的 K2 被读错，在 `{}` 上逐个赋值建成的对象在试过的一例里没有。所以准确的条件是引擎里有过那种形状的对象，而不只是解析过；哪些建法会留下那种形状，没有穷举。据说后来的版本已修正、Node 22 没有这个缺陷，没有核实。
> - 所以只要本系统存储和发送的数据里没有含反斜杠的键，这些数据就不会让本系统读错任何人的 K2。读错的帧本身由线上的往返检查拒绝（05 REQ-P28），存储读入时由同样的检查拒绝（06）；本条保证本系统自己的数据不会成为 K1。
> - `"__proto__"` 早已被 `validateOp` 拒绝，但提取保留了它：快照里自定义数据、富文本、样式值中的 `"__proto__"` 键（`JSON.parse` 把它建成自有属性）进入状态，`diffBook` 于是给出 `validateOp` 拒绝的操作。快照里试过的 14 个这样的位置都是如此（R4T-F3，第四轮 OT 处置时发现）。
> - 代价：这样的键不被复制（10 LIM-43）。

**REQ-M42 提取接纳的值**：

- **原则**：提取只接纳操作能携带的值。一个值被接纳，当且仅当它是纯 Json，并且放在它在状态中的位置上、再被任何携带它的操作携带时，都在 `MAX_JSON_DEPTH` 之内（REQ-M26 第 2 点）。不被接纳的值像其他不合值规则的值一样被丢弃（REQ-M22），在任何深度上，由丢弃不允许的键（REQ-M41）的同一次遍历完成：一个谓词，与键的检查一样。
- **纯 Json**：`null`、布尔、有限数（不是 `-0`）、字符串、没有空位的数组、原型为 `Object.prototype` 或 `null` 的对象，及其成员都是纯 Json（与 `validateOp` 的定义相同，REQ-M43）。`NaN`、`±Infinity`、`undefined`、函数、`Symbol`、`BigInt`、`Date`、`Map`、包装对象（`Object(1)`）、类的实例都不是。这些值只可能出现在作为 JavaScript 对象交给提取的快照里（例如服务端的 `create` 回调给出的 `Book`），解析出来的文本里没有。
- **层数**：一个值下面的层数，标量与空数组、空对象为 0，其余为它最深的成员的层数加 1。`validateOp` 接受深度为 `d` 的值，当且仅当 `d + 层数 ≤ 64`。
- **余量**：状态中一个位置的余量，是 64 减去携带它的最深的操作里它的深度。各位置的余量（`types.ts` 的常量）：

  | 位置 | 携带它的操作与深度 | 余量 |
  |---|---|---|
  | 单元格内容的值（`p`、`f`、`xf` 等） | `cells.set`：op、cells、行、格、c，5；`sheet.insert`：op、raw、cellData、行、格，5 | `CONTENT_ROOM` = 59 |
  | 单元格的 `custom` | `cells.set` 的 `x`：4；`sheet.insert` 的 `custom`：5 | `CELL_CUSTOM_ROOM` = 59 |
  | 行列的 `custom` | `rows.set`：op、rows、行、custom，3；`sheet.insert`：op、raw、rowData、行，4 | `AXIS_CUSTOM_ROOM` = 60 |
  | 样式的字段（颜色的 `rgb`、`th`，装饰的 `s c t`，边框的 `s`，旋转的 `a v`，内边距的 `t r b l`） | 最深是 `sheet.insert` 里单元格样式的边框颜色：op、raw、cellData、行、格、s、bd、边、cl、rgb，9 | `STYLE_FIELD_ROOM` = 55 |

  样式的余量对所有样式（单元格的、行列的、`defaultStyle`）都取 55，所以 `normStyle` 与位置无关，一个样式从单元格移到行上、从 `cells.set` 写进 `sheet.insert` 都仍是规范形。其余的值都是固定形状的标量（名字、尺寸、标志、`freeze`），没有层数问题。
- **遍历**（`json.ts` 的 `cleanJson(x, 余量)` 与 `compact(x, 余量)`）：
  - 标量是纯 Json 时保留，否则不被接纳；`-0` 换成 `0`（REQ-M43）；不是纯 Json 的数组或对象不被接纳；
  - 对象的成员：键不允许（REQ-M41）或值不被接纳时丢弃该成员；数组的元素：不被接纳时（包括空位）换成 `null`，与 JSON 文本一致，元素的位置不变；
  - 余量为 0 的数组或对象保留为空的数组或对象，即更深的部分被丢弃；成员与元素的余量是所在数组或对象的余量减 1。所以遍历从不深过余量，对任何输入（包括有环的对象）都不会栈溢出，结果的层数不超过余量；
  - `compact` 另外丢弃值为 `null` 的成员和变空的对象（数组里的元素除外，它们按 `cleanJson`），什么都不剩时为无；
  - 结果为无时，这个值所在的成员或组不存在。纯的数组或对象总是保留为数组或对象。
- **校验一侧**：`validateOp` 的通用检查已经把操作里每个值限制在 64 层之内，余量只在一个值能出现在更深的操作里时多出一条限制：`cells.set` 的 `x` 不超过 59 层（REQ-M27），行列的 `custom` 不超过 60 层（`isCustomValue`，§2.4），样式的字段不超过 55 层（`normStyle`，所以不规范的样式条目被拒绝，REQ-M35）。内容的值在两种操作里一样深，不另加限制。
- **性质**：提取与 `normalizeBook` 的结果是纯 Json，每个值不超过所在位置的余量；两个这样的状态之间 `diffBook` 给出的每个操作都通过 `validateOp`（REQ-M34），包括新表的 `sheet.insert`；状态的 JSON 形式经 `JSON.stringify` / `JSON.parse` 往返后不变（服务端内存里的状态与存储、`welcome` 里的文本是同一个状态）。
- **测试**：`extract.depth.test.ts`。

> 依据：
> - 第四轮之后提取保留任意深的值。单元格的自定义数据深 61 层时提取得到的规范形状态，`diffBook` 给出的 `cells.set` 被 `validateOps` 拒绝；深 60 层时新表的 `sheet.insert` 被拒绝（R5T-A5，第五轮 OT 评审 A；R5T-B1，评审 B），违反 REQ-M34。深过 127 层的状态 `welcome` 带不动，服务端由此在创建时拒绝它（06 REQ-S65 第 4 点，10 LIM-50）。从约 3 500 层起，`extractBook` / `normalizeBook` 栈溢出（R5T-B2），违反 REQ-M23。
> - 提取保留 `NaN`、`±Infinity`、函数、`Symbol`、数组里的空位、`Date`（变成 `{}`），单元格的值为函数时被定型成它的源码文本（QB3，评审 B 的疑点；处置时测量）。服务端 `Room.create` 把规范化的状态的 JSON 形式（对象，不经文本）读回内存，存储和 `welcome` 带的是它的文本：值为函数、`Symbol` 的成员在内存的摘要里写成 `undefined`、在文本里不存在，空位在内存里写成 `[1,,3]`、在文本里是 `[1,null,3]`，于是服务端与存储、与每个副本的摘要不同；`BigInt` 让提取、`digestBook`、`diffBook` 抛 `TypeError`。`NaN`、`±Infinity` 的 `canon` 恰好是 `null`，摘要相同但内存里的值不同。
> - 截断而不是整个丢弃：与丢弃不允许的键下的成员一样，只去掉越界的部分，其余照常复制。余量取携带该位置的最深的操作，而不是各操作分别计算，因为同一个值会被不同的操作携带（`cells.set` 写入的格，复制表时进入 `sheet.insert`）。
> - 代价：比余量深的部分不被复制，Univer 自己保留它（10 LIM-54）；遍历的开销按值展开成树计（10 LIM-55）。

**REQ-M43 JSON 文本写不出的值**：

- **定义**：`-0` 与数组的空位不是纯 Json。`isJsonNumber(x)`（`json.ts`）当且仅当 `x` 是有限数且不是 `-0`；一个数组是纯 Json，要求下标 `0 … |x| − 1` 都是它的自有属性，且每个元素是纯 Json。
- **数据成员**（R7T-B1）：`validateOp` 读到的必须就是 JSON 文本写出的。所以它还要求，在任何深度上，包括操作本身：每个对象与数组的自有成员都是可枚举的数据属性（访问器每读一次可以给出不同的值，`JSON.stringify` 跳过不可枚举的成员，并调用一个即使不可枚举的 `toJSON`）；没有以 Symbol 为键的成员；数组的原型是 `Array.prototype`（子类可以在原型上有 `toJSON`），自有属性恰是下标 `0 … |x| − 1` 与 `length`（多出的成员文本不写）。冻结的对象、原型为 `null` 的对象照常接受，它们的文本与它们相同。`Proxy` 在 JavaScript 里与它的目标分不出来，可以对每次读给出不同的值：对它这一条不成立（10 LIM-82）。
- **校验**：`validateOp` 在任何深度上拒绝带 `-0`、空位或上一点所说的成员的操作（REQ-M26 第 2 点，说明文本不变）。值规则里的数（下标 `isIndex`、尺寸 `isSize` / `isPositiveSize`、标志 0/1、`hidden`、`freeze` 的四个数，§2.4）用同一个谓词，`-0` 都不满足。
- **提取**：提取在任何深度上把 `-0` 换成 `0`（`admit` 与 `unsignedZero`），包括有固定位置的数：行列数、合并的边界、`freeze`、行高列宽与标志、表的属性、单元格的值（也包括定型为数的字符串 `"-0"`）；空位按 REQ-M42 换成 `null`。这正是 JSON 文本对它们的写法。
- **性质**：提取与 `normalizeBook` 的结果、`validateOp` 接受的操作里，没有 JSON 文本写不出的值：一个状态与读它的 JSON 文本得到的状态逐值相同（`Object.is`），不只是摘要相同；一个操作与读它的文本得到的操作也一样。
- **会话一侧**：作者本地应用的操作与其他副本读到的文本不同时，ack 的历史哈希对不上；这种情况下会话换 key 而不计入 `idChanges`，见 07 REQ-C54（第七轮协议处置记录 2026-12-08-r7-triage-protocol）。本条使它不再因 `-0` 或空位发生。
- **测试**：`jsontext.test.ts`（快照里 24 个能放数的位置、两种空位、`validateOp` 的 21 种操作、谓词本身；R7T-B1：12 种这样的值在 3 个位置、操作本身的成员、冻结与无原型的对象、LIM-82 的 `Proxy`）。

> 依据（R7T-B1，第七轮 OT 评审 B）：第七轮之前 `validateOp` 只看可枚举的自有键与它们的值：一个带不可枚举的 `toJSON` 的对象、一个访问器、一个多出成员的数组都被接受，作者本地应用的与服务端从文本读到的不同，摘要不同（由确认的哈希检查发现，07 REQ-C54；只有在进程内把这样的对象交给会话才能做到）。现在按属性描述符检查；代价是对象与粘贴的校验慢 1.1–2.5 倍，元素很小的数组慢 5–30 倍（每个成员多读一次描述符，每个数组多列一次自有名字；第八轮评审 A 测得，R8T-A2）。20 万格的粘贴（2 000 个操作，约 600 万字符）的校验约 250 ms，接近一帧的 200 万个 0 的数组约 0.34 s；代价的陈述见 REQ-M53。第七轮处置写的是"慢 1.4–2.5 倍，20 万格的粘贴约 30 ms"（`.review-scratch/r7-ot-fix/probes/isjsonbench*.mjs`），量的形状里没有很长的数组，粘贴的数也不对（第八轮协议处置在本机测得 244.8 ms，10 LIM-82）。
>
> 依据：`JSON.stringify(-0)` 是 `"0"`，`[1,,3]` 写成 `[1,null,3]`，`canon` 与摘要因此不区分它们。第六轮之前提取与 `validateOp` 都接纳 `-0`：内存里持有 `-0` 的副本（编辑器本地、`Room.create` 之后服务端的内存）与读文本的副本（`Room.open`、`welcome`、别的客户端）内容不同而摘要相等，没有检查看得见（R6T-B1，第六轮 OT 评审 B，19 个探针 18 个失败）。`validateOp` 用 `every` 检查数组，跳过空位：作者本地应用的是空位，服务端提交的文本读来是 `null`，摘要不同，会话连续四次换 id 之后永久停止（R6T-B2）。

## 2. 状态

### 2.1 结构

```ts
Book  { props: Props; order: SheetId[]; sheets: Map<SheetId, Sheet>; opaque: Map<string, string> }
Sheet { props: Props; rowCount: number; colCount: number;
        cells: Map<r, Map<c, Cell>>;   // 稀疏
        rows: Map<r, Props>;           // 行属性，稀疏
        cols: Map<c, Props>;           // 列属性，稀疏
        merges: Rect[] }               // 按 compareRect 排序
Cell  { c?: JsonObject;                // 内容组
        s?: Props;                     // 样式组（扁平，§2.3）
        x?: Json }                     // 自定义数据组（Univer 的 custom）
```

- `order` 是表的顺序。
- `merges` 按 `compareRect`（`r0`、`c0`、`r1`、`c1` 依次比较）严格递增，没有相等的两项。`merges.remove` 的二分查找依赖这一点（REQ-M37）；testkit 的 `checkInvariants` 检查它（R3T-3）。
- `opaque` 保存 `opaque` 与 `exclusive` 操作的指纹链（§4.10）。
- 表上没有其他字段。

> 依据：模型里不能有"结构操作次数"一类的计数。T-S3 会把一个删除拆成两段，T-S4 会吞掉一个删除，计数因此依赖执行路径，TP1 就不成立（R1T-4，回归 0015）。

`emptySheet(rowCount = 1000, colCount = 20)` 和 `emptyBook()` 只是构造辅助函数。`emptyBook()` 的 `props = {}`，其余字段为空。

### 2.2 单元格的三个组

| 组 | 来源（Univer `ICellData`） | 冲突粒度（03） |
|---|---|---|
| `c` 内容 | 除 `s`、`custom` 以外的所有键（`v t f si p …`），经过 `normContent` | 整组 |
| `s` 样式 | `s` 解析成样式对象后，经过 `flattenStyle`（§2.3） | 每个扁平键 |
| `x` 自定义 | `custom` | 整组 |

三个组都不存在的单元格不存储。

**REQ-M4 内容规范形 `normContent(raw)`**：

```
CONTENT_KEYS = v t f si p ref xf ft fd                 // Univer mergeCellData 写单元格时保留的内容键

normContent(raw):
    out = { k: cleanJson(raw[k], CONTENT_ROOM) | k ∈ CONTENT_KEYS，raw 有自有键 k，raw[k] ∉ {null, undefined}，结果不是无 }
                                                       // 纯 Json、不超过余量（REQ-M42），不带不允许的键（REQ-M41）
    若 (out.f 不存在 ∨ out.f === "") 且 out.si 不是非空字符串：删除 out.ft 和 out.fd     // 只有公式内容带 ft、fd（R3T-4）
    若 isFormula(out)：删除 out.v 和 out.t
    否则：typeValue(out)
    返回 out 非空 ? out : 无

isFormula(c) = (c.f 是非空字符串) ∨ (c.si 是非空字符串)

typeValue(out):
    v = out.v
    若 v 不存在：删除 out.t；返回
    t = (out.t ∈ {1, 2, 3, 4}) ? out.t : (v 是 number ? 2 : v 是 boolean ? 3 : 1)
    若 t = 2：n = (v 是数组或对象 ? NaN : Number(v))；n 有限 ? out.v = n : t = 1
    若 t = 3：out.v = (booleanOf(v) = true ? 1 : 0)
    若 t ∈ {1, 4}：out.v = v 是字符串 ? v : (v 是数组或对象 ? canon(v) : String(v))
    out.t = t

booleanOf(v):                                          // Univer extractBooleanValue（@univerjs/sheets）
    v 是字符串：大写后为 "TRUE" → true；为 "FALSE" → false
                isSafeNumeric(v) 时：Number(v) = 0 → false；Number(v) = 1 → true
    v 是数：0 → false；1 → true
    v 是布尔：v
    其余：null
isSafeNumeric(s) = s 匹配 ^-?\d+(\.\d+)?$ 且 Number(s) ≤ Number.MAX_SAFE_INTEGER      // @univerjs/core
```

- `Number`、`String`、`toUpperCase` 都是 ECMAScript 的同名转换。例如 `Number("") = 0`，`Number(" 12 ") = 12`，`Number("0x10") = 16`，`String(false) = "false"`。
- `t = 2` 的分支执行后，`t` 可能变成 1，随后进入 `t ∈ {1, 4}` 的分支。
- 不在 `CONTENT_KEYS` 中的键（`s`、`custom` 属于另外两组，其余是 Univer 不保存的键）不进入内容组。

由此，规范形的内容满足：

- 有 `v` 时，`t ∈ {1, 2, 3, 4}`，并且：
  - `t = 2` 时，`v` 是有限数；
  - `t = 3` 时，`v ∈ {0, 1}`；
  - `t ∈ {1, 4}` 时，`v` 是字符串。
- 没有 `v` 时，也没有 `t`。
- 公式单元格（`f` 或 `si` 是非空字符串）没有 `v`、`t`。`f` 为空字符串时不算公式，原样保留。
- 只有 `CONTENT_KEYS` 中的键，没有值为 `null` 的成员。
- 不是公式的内容（没有 `f` 或 `f` 为空字符串，且 `si` 不是非空字符串）没有 `ft`、`fd`。适配器写入这样的内容时给出 `f: null`，Univer 的 `mergeCellData` 在 `f` 为 `null` 或空字符串、`si` 不是公式 id 时删除 `ft`、`fd`（R3T-4）。

`normContent` 是幂等的。**`cells.set` 携带的内容必须是 `normContent` 的不动点**，由 `validateOp` 检查（§6）。

| 输入 | `normContent` |
|---|---|
| `{v: 1}` | `{v: 1, t: 2}` |
| `{v: "12"}` | `{v: "12", t: 1}` |
| `{v: true}` / `{v: false}` | `{v: 1, t: 3}` / `{v: 0, t: 3}` |
| `{v: "12", t: 2}` / `{v: "1e3", t: 2}` / `{v: "", t: 2}` | `{v: 12, t: 2}` / `{v: 1000, t: 2}` / `{v: 0, t: 2}` |
| `{v: "abc", t: 2}` | `{v: "abc", t: 1}` |
| `{v: 5, t: 1}` / `{v: 9, t: 4}` | `{v: "5", t: 1}` / `{v: "9", t: 4}` |
| `{v: "true", t: 3}` / `{v: "no", t: 3}` / `{v: 2, t: 3}` | `{v: 1, t: 3}` / `{v: 0, t: 3}` / `{v: 0, t: 3}` |
| `{v: "1.0", t: 3}` / `{v: " 1 ", t: 3}` / `{v: "1e0", t: 3}` / `{v: "+1", t: 3}` | `{v: 1, t: 3}` / `{v: 0, t: 3}` / `{v: 0, t: 3}` / `{v: 0, t: 3}` |
| `{v: {b: 1, a: 2}}` | `{v: '{"a":2,"b":1}', t: 1}` |
| `{v: 3, t: 9}` | `{v: 3, t: 2}` |
| `{t: 1}` / `{v: null, t: 2}` | 无 |
| `{v: NaN}` / `{v: Infinity, t: 2}`（快照是 JavaScript 对象时才可能，REQ-M42） | 无 |
| `{v: "NaN", t: 2}` / `{v: "Infinity", t: 2}` | `{v: "NaN", t: 1}` / `{v: "Infinity", t: 1}` |
| `{f: "=A1", v: 3, t: 2}` / `{si: "x1", v: 3}` | `{f: "=A1"}` / `{si: "x1"}` |
| `{f: "", v: 3}` / `{f: "", v: 3, ft: "x", fd: 1}` | `{f: "", v: 3, t: 2}` |
| `{f: "=A1", ft: "x"}` / `{si: "id1", ft: "x", fd: "y", v: 3}` | `{f: "=A1", ft: "x"}` / `{si: "id1", ft: "x", fd: "y"}` |
| `{v: 1, t: 2, ft: "x"}` / `{f: null, ft: "x", v: 2, t: 2}` / `{si: "", ft: "x", v: "a", t: 1}` | `{v: 1, t: 2}` / `{v: 2, t: 2}` / `{si: "", v: "a", t: 1}` |
| `{ft: "x", fd: "y"}` | 无 |
| `{v: 1, t: 2, s: {bl: 1}, custom: {k: 1}, q: 7}` | `{v: 1, t: 2}` |

> 依据：
> - 公式结果是派生状态，每个副本自己计算，不复制。不带类型的值在 Univer 里会被推断类型，而且推断结果还依赖旧值和样式。模型不做这种推断：值在进入模型之前就带上类型，于是所有副本得到同一个类型（R1P-26）。由此产生的与 Univer 的差异见 [10-limitations.md](10-limitations.md) 的 LIM-17（无类型的值按 JavaScript 类型定型）。
> - 带类型的值按 Univer `getCellValue` 保存的形式：`t = 3` 用 `extractBooleanValue` 判定，所以 `" 1 "`、`"1e0"` 是 `0`（R2T-12）。
> - 与 Univer 的两处差异，都只涉及不是由 Univer 自己产生的值（导入或手写的快照）：`t = 2` 而值不是有限数时，Univer 保存 `Number(v)`（`NaN`，不是 Json），模型改存文本、`t = 1`；对象或数组值，Univer 保存 `String(v)`（`"[object Object]"`），模型保存它的 `canon`，使结果只依赖输入的 `canon`（Q2-4）。两者同属 LIM-17。

### 2.3 样式的扁平形

**REQ-M35 样式规范形 `normStyle(style)`**：Univer 把一个样式对象写进没有样式的单元格时保存的形式（`@univerjs/sheets` 的 `mergeStyle` 与 `handleStyle`），再做 `compact`（递归删除值为 `null` 的成员、不允许的键下的成员（REQ-M41）和因此变空的对象）。模型保存的、操作携带的每个样式都是这个形式，所以 Univer 保存的正是模型所说的样式。

```
STYLE_KEYS   = ff eastAsiaFontFamily fs it bl ul bbl st ol bg bd cl va n stf tr td ht vt tb pd
BORDER_SIDES = t r b l tl_br tl_bc tl_mr bl_tr ml_tr bc_tr

normStyle(style):
    style 不是对象 → 无
    out = {}
    对 STYLE_KEYS 中每个 k（style 有自有键 k）：v = sanitize(k, style[k])；v ≠ undefined → out[k] = v
    若 out 有键 cl：对 d ∈ (ul, ol, st)：out[d] 是对象 → out[d] = { ...out[d], cl: 深拷贝(out.cl) }    // cl 为 null 时去掉装饰的颜色
    c = compact(out)；返回 c 是对象 ? c : 无

sanitize(k, v):                                        // sanitizeStyleValue
    k ∈ {ul, bbl, st, ol}：fixedShape(v, [s c cl t], {cl: color})
    k ∈ {bg, cl}：         color(v) = fixedShape(v, [rgb th])
    k = bd：               v = null → null；v 不是对象 → undefined；
                           对 BORDER_SIDES 中每个 side（v 有自有键 side）：b = fixedShape(v[side], [s cl], {cl: color})，b ≠ undefined → 保留
                           一个也没有 → undefined
    k = tr：               fixedShape(v, [a v])
    k = pd：               fixedShape(v, [t r b l])
    k = n：                v = null → null；v 是对象且 v.pattern 是字符串 → {pattern: v.pattern}；否则 undefined
    其余：                 v 是 null、字符串、数或布尔 → v；否则 undefined          // NaN、无穷由最后的 compact 丢弃（REQ-M42）

fixedShape(v, fields, nested?):                        // sanitizeFixedShapeObject
    v = null → null；v 不是对象 → undefined
    out = { f: cleanJson(v[f], STYLE_FIELD_ROOM) | f ∈ fields，v 有自有键 f，结果不是无 }     // 字段按提取的读法（REQ-M42）
    对 nested 的每个 f（v 有自有键 f）：r = nested[f](v[f])；r ≠ undefined → out[f] = r
    out 非空 ? out : undefined
```

- `normStyle` 是幂等的（按 `≡`：再做一次，装饰的 `cl` 可能移到它在字段里的位置），结果与键的顺序无关。
- 例：`normStyle({cl: {rgb: "#f00", x: 1}, ul: {s: 1}, ff: {x: 1}, zz: 1}) = {cl: {rgb: "#f00"}, ul: {s: 1, cl: {rgb: "#f00"}}}`。
- **一遍做出**（第十一轮 OT 处置，R11T-A1）：上面的伪代码定义结果；实现（`style.ts` 的 `shape`、`decorationWith`、`borderOf`）一遍做出同一个值，连同键的顺序：每个字段只读一次，在 `STYLE_FIELD_ROOM` 之内压缩一次（`compact(cleanJson(x, 55), r) = compact(x, 55)` 对任何 `r ≥ 55` 成立，而最后的 `compact` 给字段留的余量至少是 60）；`compact` 会丢掉的不写出来。文字颜色压缩一次，`cl` 与每个装饰的 `cl` 是**同一个**对象（模型不改写状态与操作里的值，§9），不是各自一份深拷贝；装饰自己的颜色不读（文字颜色取代它，只看它是否让装饰成为对象，以决定装饰在不在）。第十一轮之前按伪代码逐步做：清洗出副本，把文字颜色深拷贝进每个装饰，再压缩这四份副本，装饰与边框的颜色还各被读两遍（`cleanJson` 与 `color`）；一个有很多键的颜色这样被遍历约八遍。处置的等价性：`.review-scratch/r11-ot-fix/probes/eq-style.test.ts` 把新旧 `normStyle`、`flattenStyle`、`isFlatStyleEntryNormal`、`isStyleValue`、`normTextGroup` 在 50 万个野的样式上按 JSON 文本（含键的顺序）与原型比较，没有差别；`style.norm.test.ts` 在仓库里做同样的比较，参照的是按伪代码逐步做的实现。

**REQ-M5**：单元格的样式组是一个扁平映射，相关常量如下：

- `TEXT_GROUP_KEY = "$tx"`；
- 文字颜色组的成员是 `cl ul ol st`；
- 边框键的前缀是 `"bd."`。

```
flattenStyle(style):
    st = normStyle(style)；无 → 无
    out = {}; g = 无
    对 st 的每个键 k：
        k = "bd"：对 st.bd 的每个键 side：out["bd." + side] = st.bd[side]
        k ∈ {cl, ul, ol, st}：g[k] = st[k]
        否则：out[k] = st[k]
    若 g 存在：out["$tx"] = normTextGroup(g)
    返回 out 非空 ? out : 无

normTextGroup(v):
    若 v 不是对象，或 v.cl 是 undefined 或 null：返回 v
    对 d ∈ (ul, ol, st)：若 v[d] 是对象且 v[d].cl ≢ v.cl：v[d] := { ...v[d], cl: 深拷贝(v.cl) }（在副本上改，不改输入）
    返回结果                                           // ≢ 由 canonEqual 判断，不写出 canon 文本（R11T-A1）

unflattenStyle(flat):                                  // 结果与 flat 的键顺序无关
    out = {}; bd = 无; g = 无
    对 flat 的每个键 k：
        k = "$tx"：值是对象时 g = 值
        k 以 "bd." 开头：bd[k 去掉前 3 个字符] = 深拷贝(值)
        否则：out[k] = 深拷贝(值)
    若 bd 存在：out.bd = (out.bd 是对象 ? { ...out.bd, ...bd } : bd)
    若 g 存在：把 g 的每个成员深拷贝到 out 顶层，覆盖同名的键
    返回 out 非空 ? out : 无

isFlatStyleKey(k) = k = "$tx"
                  ∨ (k = "bd." + side，side ∈ BORDER_SIDES)
                  ∨ (k ∈ STYLE_KEYS 且 k ∉ {bd, cl, ul, ol, st})
isFlatStyleEntryNormal(k, v) = isFlatStyleKey(k) ∧ flattenStyle(unflattenStyle({k: v})) ≡ {k: v}
                                                       // unflattenStyle 不复制（normStyle 只读它），≡ 由 canonEqual 判断（R11T-A1）
```

- **规范形的扁平样式**：每个条目都满足 `isFlatStyleEntryNormal`。条目之间互不影响（边框按边分别清洗，相互耦合的四个键是一个条目），所以条目都规范的扁平样式就是某个样式的 `flattenStyle` 结果。`cells.set` 写入的样式条目必须满足它（§6）。
- 写入样式键 `"$tx"` 时，模型执行 `normTextGroup`（§4.1）。对规范形的条目，这一步不改变任何东西。
- 没有 `cl` 时，装饰保留各自的颜色。
- 对任何 `flattenStyle` 的结果 `flat`，都有 `flattenStyle(unflattenStyle(flat)) ≡ flat`。

> 依据：
> - Univer 写样式时，会把字体颜色 `cl` 复制进 `ul`、`ol`、`st` 的颜色（`mergeStyle`）。如果四者各自做 LWW，"删除 `cl`"与"修改 `ul`"并发时，结果就依赖顺序（R1T-5，回归 0004）。把它们作为一个整体 `"$tx"` 做 LWW 之后，结果与顺序无关。
> - 第 1 版允许扁平样式里同时出现普通键 `cl` 和 `"$tx"`，`unflattenStyle` 的结果依赖键的插入顺序，两个副本因此分叉（R2T-7，回归 0019）。现在普通键 `cl ul ol st bd` 不是扁平样式键，`unflattenStyle` 也与顺序无关。
> - 第 1 版不清洗样式值，Univer 会改写或丢弃的值（如 `ff: {x: 1}`）照样进入模型，模型与编辑器从此不同（R2A-2）。

### 2.4 可复制的属性

**REQ-M6**：只有下表中的键属于模型，即 `SHEET_PROP_KEYS`、`ROW_PROP_KEYS`、`COL_PROP_KEYS`、`BOOK_PROP_KEYS`。其余键都不复制，例如表的 `zoomRatio scrollTop scrollLeft selections rowHeader columnHeader id`，以及工作簿的 `id appVersion locale styles resources`。

表中各列的含义：

- "值规则"和"可删除"是 `validateOp` 对补丁的要求（§6 REQ-M28），也是提取时对快照值的要求（§5 REQ-M22）。两者用同一份定义（`rules.ts` 的 `PROP_RULES`）；
- "提取默认值"是快照缺少该键、或值不满足值规则时，`extractSheet` / `extractBook` 填入的值（§5）。

| 对象 | 键 | 值规则 | 可删除 | 提取默认值 |
|---|---|---|---|---|
| 表 | `name` | 字符串，长度 1–255 个 UTF-16 码元（`isName`，`MAX_SHEET_NAME_LENGTH = 255`） | 否 | `"Sheet1"` |
| 表 | `hidden` | `0`、`1`、`2` | 否 | `0`（缺少时）；其他不合规则的值提取为 `1`（见下） |
| 表 | `tabColor` | 字符串，长度 ≤ 1024 | 否 | `""` |
| 表 | `freeze` | 恰好四个键 `xSplit ySplit startRow startColumn`，各为 `[−1, MAX_INDEX]` 内的整数，且是 `normFreeze`（§5）的不动点 | 否 | `{xSplit: 0, ySplit: 0, startRow: −1, startColumn: −1}`，并经过 `normFreeze` |
| 表 | `showGridlines` | `0`、`1` | 否 | `1` |
| 表 | `gridlinesColor` | 字符串，长度 ≤ 1024 | 是 | 无 |
| 表 | `defaultStyle` | REQ-M35 规范形的样式对象（`isStyleValue`，不扁平化） | 是 | 无 |
| 表 | `defaultRowHeight` | 有限数，`> 0`（`isPositiveSize`） | 否 | `24` |
| 表 | `defaultColumnWidth` | 有限数，`> 0` | 否 | `88` |
| 表 | `rightToLeft` | `0`、`1` | 否 | `0` |
| 行 | `h` | 有限数，`≥ 0`（`isSize`） | 是 | 无（无效值提取为 `0`，REQ-M36） |
| 行 | `hd` | `0`、`1` | 是 | 无 |
| 行 | `ia` | `0`、`1` | 是 | 无 |
| 行 | `s` | REQ-M35 规范形的样式对象（不扁平化） | 是 | 无 |
| 行 | `custom` | `compact(·, AXIS_CUSTOM_ROOM)` 的不动点（`isCustomValue`）：数组之外的对象没有值为 `null` 的成员，也不是空对象；数组的元素按 `cleanJson` 保留（可以是 `null` 或空对象，元素里的对象也保留 `null` 成员）；没有不允许的键（REQ-M41）；纯 Json，不超过 60 层（REQ-M42） | 是 | 无 |
| 列 | `w` | 有限数，`≥ 0` | 是 | 无（无效值提取为 `0`） |
| 列 | `hd` | `0`、`1` | 是 | 无 |
| 列 | `s` | REQ-M35 规范形的样式对象（不扁平化） | 是 | 无 |
| 列 | `custom` | 同行的 `custom` | 是 | 无 |
| 工作簿 | `name` | 字符串，长度 ≤ 1024（可为空串） | 否 | `""` |

- **样式值**：行列的 `s` 和表的 `defaultStyle` 以整个值为单位做 LWW。提取时，字符串样式 id 经样式表解析成对象，再取 `normStyle`（R1T-12、REQ-M35）。
- **`freeze`**：是一个整体值，行列结构操作不调整它。Univer 也不调整，见 [A1-mutation-catalog.md](A1-mutation-catalog.md) 结论 b。
- **尺寸**：`h`、`w` 的规则就是 Univer 的 `isValidSheetDimension`（有限且 `≥ 0`）；`defaultRowHeight`、`defaultColumnWidth` 的规则是 Univer `mergeWorksheetSnapshotWithDefault` 的检查（有限且 `> 0`，否则取 24 / 88）。第 1 版的上限 `10⁶` 取消：Univer 接受更大的值，模型拒绝它们只会让编辑器与模型不同（R2A-5）。
- **`defaultRowHeight`、`defaultColumnWidth`、`rightToLeft`** 可由 `sheet.set` 修改（第 1 版不能），使编辑器里的每一种修改都有对应的操作，`diffBook` 的输出也总是合法（R2A-13）。
- **`ah`**（自动行高）不复制：它是派生值，每个编辑器按自己的字体测量（08 INV-11）。提取和规范化时丢弃，操作不能写入（R2A-9）。
- **行列属性的规范形**是 `normAxisProps`（REQ-M36）。
- **隐藏值**：`isHiddenValue(v) := v ∉ {undefined, null, 0}`。一张表"可见"，当且仅当 `!isHiddenValue(props.hidden)`。
- **`hidden` 的提取**（R3A-3）：快照没有 `hidden`（或值为 `undefined`）时取 `0`；值为 `0` 或 `2` 时原样保留；其余任何值都取 `1`，包括 `null`、`"1"`、`"0"`、`""`、`true`、`false`、`3`、`0.5`、对象和数组。这是 Univer 的读法：`mergeWorksheetSnapshotWithDefault` 只给 `undefined` 填默认值 `0`，`Worksheet.isSheetHidden()` 是 `hidden === 0 ? 0 : 1`，sheets 插件也只把 `hidden === BooleanNumber.FALSE` 当作可见。因此一个所有表的 `hidden` 都是 `"0"` 的快照提取后每张表都隐藏，不满足 INV-M5（REQ-M23）。
- **由渲染决定的属性**（R3A-3）：`rightToLeft`、`tabColor`、`gridlinesColor` 在 Univer 1.6.3 中只有返回原值的读取函数（`isRightToLeft`、`getTabColor`、`getGridlinesColor`），core、sheets、engine-render 里没有解释原值的代码；`freeze` 的非数字字段与小数拆分也没有确定的读法（`freeze` 为 `null` 或原始值时 Univer 加载就抛异常）。对这些属性，不合规则的值仍取默认值或丢弃。`showGridlines` 只有值为 `0` 时隐藏网格线（core 的 `hasHiddenGridlines`、engine-render 都比较 `=== 0`），与默认值 `1` 的读法一致；`defaultRowHeight`、`defaultColumnWidth` 的默认值就是 Univer 的检查（上文"尺寸"）。

### 2.5 规范 JSON 形式与摘要

**REQ-M7**：状态的规范 JSON 形式如下：

```
bookToJson(b)  = { props: b.props, order: b.order,
                   sheets: { id: sheetToJson(b.sheets[id]) | id 按 UTF-16 码元序 },
                   opaque: { k: b.opaque[k] | k 按 UTF-16 码元序 } }
sheetToJson(s) = { props: s.props, rowCount, colCount,
                   cells:  { String(r): { String(c): Cell } | 非空的行 r，r、c 按数值升序 },
                   rows:   { String(i): Props },  cols: { String(i): Props },
                   merges: s.merges 按 compareRect 排序后的 [{r0, r1, c0, c1}] }
```

- `Cell` 原样写成 `{c?, s?, x?}`。
- 两个状态相等，当且仅当它们的 `canon(bookToJson(·))` 相同。TP1（03 T-0）、收敛检查和快照都使用这个形式。
- 结果可能与状态共享子对象，只能用于序列化和比较。

**REQ-M8 摘要**：

- `digestBook(b) = hashStr(canon(bookToJson(b)))`；
- `digestSheet(s) = hashStr(canon(sheetToJson(s)))`。

摘要覆盖全部可复制状态，包括 `order` 和指纹链。

**REQ-M9**：`bookFromJson` / `sheetFromJson` 是逆变换。对任何状态 `b`，都有 `bookFromJson(JSON.parse(JSON.stringify(bookToJson(b)))) ≡ b`。

- **缺失字段**取默认值：`props = {}`，`order = []`，`rowCount = colCount = 0`，`cells`、`rows`、`cols`、`merges` 都为空。
- **转换**：`order` 的每一项和每个链值都用 `String()` 转换；下标键用 `Number()` 转换。
- **排序**：`merges` 按 `compareRect` 排序。
- **校验**：它们不做任何校验。

`cloneBook` / `cloneSheet` 是深拷贝。

### 2.6 合法状态

满足下列不变量的状态是**合法状态**：

| 编号 | 不变量 |
|---|---|
| INV-M1 | 每张表的合并两两不相交，每个面积 ≥ 2，`r0 ≤ r1 ∧ c0 ≤ c1`（与 08 同号） |
| INV-M2 | 边界：<br>• `rowCount`、`colCount` 是 ≥ 0 的整数；<br>• 每个单元格满足 `r < rowCount ∧ c < colCount`；<br>• `rows` 的键 `< rowCount`，`cols` 的键 `< colCount`；<br>• 每个合并满足 `r1 < rowCount ∧ c1 < colCount` |
| INV-M3 | `order` 没有重复，且其元素集合等于 `sheets` 的键集合 |
| INV-M4 | 表名唯一，不区分大小写：不同表的 `props.name` 经 `foldName`（REQ-M49）后不同。不依赖区域设置，也不依赖引擎（R3T-6、R7T-B4）；在 Unicode 15.0 及更早的引擎上不比 Univer `checkSheetName` 的 `toLowerCase()` 细 |
| INV-M5 | 至少有一张表，且至少有一张表可见（§2.4） |
| INV-M6 | 稀疏表示：<br>• 不存储空单元格、空样式组、空行映射、空的行/列属性；<br>• 以表为范围的指纹链只属于存在的表 |

**REQ-M10**：对合法状态应用一个通过 `validateOp` 与 `precheck`（§7）的操作，结果仍是合法状态；对规范形状态（REQ-M25）应用这样的操作，结果仍是规范形状态。

- 没有例外：`sheet.insert` 的 `raw` 必须是规范形（REQ-M38），因此新表满足 INV-M1、INV-M2 和 §2.4 的值规则；表名由 `precheck` 检查（第 1 版的例外 Q2-1 已消除）。
- **行列至少为 1**：`rowCount ≥ 1`、`colCount ≥ 1` 不属于 `precheck`，由服务端的 `limitCheck`（§8）保证。
- **合并的权重**：一张表的合并的权重不超过 `MAX_MERGE_WEIGHT`（REQ-M55）也不属于合法状态：它是服务端的上限，由 `limitCheck` 对操作检查（INV-M7），提取与读回不检查（REQ-M56）。
- **初始状态**：文档的初始状态由创建者提供，经 `normalizeBook`（§5）规范化。规范化的结果满足 INV-M1、INV-M2、INV-M3、INV-M4、INV-M6 和 §2.4 的值规则（表名按 REQ-M23 去重）；INV-M5 不由它保证：创建文档时服务端检查它，没有表或没有可见的表的初始状态被拒绝（06 REQ-S14）。

**REQ-M49 表名的折叠**（`foldName`、`sameName`，`fold.ts`；R7T-B4）：

- **定义**：`foldName(name)` 把名字的每个码位换成它的折叠，孤立的代理码元不变：U+0130 折叠成 U+0069 U+0307（它在 Unicode 15.0 的完整小写映射），U+03C2（词尾的 ς）折叠成 U+03C3（σ），其余每个码位折叠成它在 Unicode 15.0 的小写映射（一个码位；没有映射的是它自己）。表是固定的，由引擎的 `toLowerCase` 在一个 Unicode 15.0 的引擎上生成一次，连同生成它的命令留在源码里（`foldtable.ts`，`FOLD_UNICODE = '15.0'`；生成器 `packages/ot/test/fold.gen.ts`，Node 24.13.0，ICU 73.1）。`sameName(a, b) = foldName(a) === foldName(b)`。
- **用在**：INV-M4、`precheck` 的名字占用（§7）、提取的去重（REQ-M23）、转换的 T-P3（03）；`testkit` 的生成器。适配器读 Univer 的表名、判断重名时也要用它（04，第七轮适配器处置）。
- **与引擎的关系**：`foldName` 等于"在 Unicode 15.0 的引擎上 `toLowerCase`，再把 ς 换成 σ"。`toLowerCase` 只有一处看上下文（词尾的大写 Σ 变成 ς），换掉 ς 之后它不再起作用；所以 `foldName` 不依赖区域设置、引擎和上下文，每个码位查一次表。Unicode 15.0 及更早的引擎上，`toLowerCase` 相同的两个名字折叠也相同（旧版本的映射是 15.0 的子集）：模型不会持有 Univer 自己的检查（`checkSheetName`、装载时的 `uniqueSheetName`，客户端引擎的 `toLowerCase`）认为同名的两张表。反过来，只差在 ς 与 σ 上的两个名字（例如 "ΑΣ" 与 "Ασ"）Univer 认为不同，模型认为同名：模型拒绝这样的改名，提取给后者改名（REQ-M23）。比 15.0 新的引擎可能把模型认为不同的两个名字小写成一样，见 10 LIM-84。
- **代价**：与名字的码元数成正比，每个码元查一次表：至多约 9 ns（U+0130；ASCII 约 2–4 ns，标尺约 45 ns），比 V8 经 ICU 的 `toLowerCase`（U+0130 约 14 ns）便宜。05 REQ-P37 的 `NAME_WORK = 1` 不变。
- **缓冲**：折叠写进一个 1 024 个码元的模块级缓冲（任何名字都放得下，名字至多 255 个码元）；更长的字符串（提取与编辑器在截短名字之前折叠，R8T-B6）用一个只为这一次新建的缓冲，用完即可回收。第十轮之前模块级的缓冲长到最长的那个字符串的两倍，之后一直保留：一帧的名字至多约 16 MB（第十轮评审 B 的 QB4）。
- **测试**：`fold.test.ts`（表与生成器一致；每个码位的折叠与本进程 `toLowerCase` 加 ς → σ 一致；换掉 `toLowerCase` 之后折叠不变；幂等；例子；"R10T-B6"：Σ、σ、ς 两两是同一个名字，两种顺序，经 `sameName`、改名与 `sheet.insert` 的 `precheck`、T-P3 与提取，三个判断同名的地方（`nameTaken`、`sameName`、`univerSheetNames`）在同一组名字上判定一致；只在 Unicode 规范化之后才相同的名字（é 与 e + U+0301、Å、ﬁ 与 fi、U+0958、U+1E9B + U+0323）是不同的名字；"QB4"：折叠 400 万个 U+0130 之后不留下这么大的缓冲），`transform.test.ts`、`tryapply.test.ts` 里的重名用例。第十轮之前三个判断同名的地方只由"没有代码调用 `toLowerCase`"一条测试守着，把 σ 换成 ς 或在比较前规范化都不被发现（第十轮评审 B 的 B39、B41–B43）。

> 依据：第七轮之前名字比较用引擎的 `toLowerCase()`。它跟随引擎的 Unicode 版本：U+1C89、U+1C8A 在 Node 24.13、Deno 2.9.7 与 JavaScriptCore 里小写不同，于是不同引擎上的副本对同一对改名做出不同的 T-P3、`precheck` 与提取，摘要不同；在 Node 里换掉 `toLowerCase` 之后，`UniverEditor.load` 装载服务端的快照以 `apply-mismatch` 失败，会话把它变成致命的 `LOAD_FAILED`（R7T-B4，第七轮 OT 评审 B）。客户端运行在浏览器里，引擎与服务端的 Node 不同。

**REQ-M54 表名在读入状态时折叠**（`foldOf`、`keepFold`、`carryFold`，`fold.ts`；第九轮 OT 处置，R9T-A1）：

- **规则**：每张表的名字的折叠（REQ-M49）按它的属性对象记住，连同折叠的是哪个名字。读入或建出状态的函数在那里折叠每个名字一次：`bookFromJson` / `sheetFromJson`（房间打开文档、读回快照，会话收到 `welcome`）、`extractSheet` / `extractBook`（宿主交来的工作簿、`sheet.insert` 的新表）；`cloneBook` / `cloneSheet`（会话的编辑器的副本）把原来的折叠带给副本的属性，不再折叠；`applyOp` 的 `sheet.set` 换掉属性对象时，名字没变就带着原来的折叠（例如只改了标签颜色），改了名就折叠新名字一次（它已计入改名的工作量，REQ-M46）。所以 `precheck` 查看名字是否被占用时（REQ-M30）只读记住的折叠，不折叠别的表的名字。
- **不会过期**：记住的折叠只对它记下的那个名字有效。属性对象里的名字被原地改写时（`extractBook` 给重名的表改名，宿主自己改写），下一次查看重新折叠，不用旧名字的折叠（INV-M4）；255 个码元的名字去重之后长度不变（REQ-M23 的计数器截去同样多的码元），比较的是整个名字，不是长度。
- **宿主自己建的状态**：不经上面这些函数建的表（直接放进 `sheets`，或换上一个新的属性对象），名字在第一次被查看时才折叠，这一次调用不在 REQ-M47 的陈述之内（10 LIM-132）。
- **代价**：折叠挪到读入，与名字的码元数成正比（REQ-M49：每码元至多约 9 ns）。经真实的房间，255 张名字为 255 个 U+0130 的表的 `Room.open` 从 2.0 ms 到 2.5 ms，2 000 张表从 14.6 ms 到 20.5 ms（`fold.r9ot.test.ts`，2026-12-10，负载约 30）。
- **测试**：`apply.cost.test.ts`（"R9T-A1"：四种读入的方式（`bookFromJson`、它的 `cloneBook`、`extractBook`、读入之后每张表换了标签颜色）× 五种形状（被接受的改名，被拒绝的改名、`sheet.insert`，隐藏、删除唯一可见的表）× U+0130 与 ASCII，在刚读入的状态上的第一次调用），`server/test/fold.r9ot.test.ts`（经真实的房间，255 与 2 000 张表：`Room.open` 之后的第一个提交是被拒绝或被接受的改名），`fold.test.ts`（"R9T-B6"：去重之后原地改名、宿主原地改名之后的判定）；`apply.cost.test.ts` 的同一测试里另有"R10T-A4"：宿主交来的 255 张表都叫同一个名字（255 个 U+0130 或 N），`extractBook` 给其中 254 张改名，之后的第一次调用（被拒绝的改名与 `sheet.insert`、被接受的改名）不超过陈述。第十轮之前没有测试用到改名之后的那次折叠：去掉它（第十轮评审 A 的 R10MA1），第一次调用是陈述的 1.74–3.05 倍，项目的测试都通过。

> 依据（R9T-A1，第九轮 OT 评审 A）：第六轮起折叠按属性对象缓存（R6T-A4），但缓存在第一次查看名字时才填：房间每次打开文档、会话每次收到 `welcome`，状态是新读入的，之后第一个改名或 `sheet.insert` 折叠其余每张表的名字；改名被拒绝时它不计入任何工作量。经真实的房间，打开之后第一个被拒绝的改名是 REQ-M47 陈述的 13.2 倍（255 张表），89.3 倍（2 000 张表，宿主交来的工作簿），被接受的改名 1.68 倍；任何换掉属性对象的写（例如给每张表设标签颜色）也让缓存失效。处置的测试在改前的代码上：U+0130 的被接受的改名 1.63–2.07 倍于陈述，被拒绝的改名与 `sheet.insert` 1.82–3.10 倍（陈述已含 REQ-M47 的 `R`）；经房间，255 张表上被拒绝的改名 2.24 倍、2 000 张表上 1.86 倍。

## 3. COP 一览

```ts
CellPatch    = { c?: JsonObject | null; s?: PropsPatch; x?: Json }        // 没出现的组不变；x: null 删除
CellsPatch   = { [r: string]: { [c: string]: CellPatch } }
IndexedPatch = { [i: string]: PropsPatch }
RawMutation  = { id: string; params: Json }
```

| `t` | 字段 | 类别 |
|---|---|---|
| `cells.set` | `sheet`, `cells: CellsPatch` | 内容 |
| `rows.set` / `cols.set` | `sheet`, `rows` / `cols`: `IndexedPatch` | 内容 |
| `merges.add` / `merges.remove` | `sheet`, `rects: Rect[]` | 内容（带锚点） |
| `rows.insert` / `cols.insert` | `sheet`, `at`, `n` | 结构 |
| `rows.remove` / `cols.remove` | `sheet`, `at`, `n` | 结构 |
| `rows.move` / `cols.move` | `sheet`, `from`, `n`, `to` | 结构（移动） |
| `sheet.insert` | `sheet`, `index`, `raw: JsonObject` | 表列表 |
| `sheet.remove` | `sheet`, `index` | 表列表 |
| `sheet.move` | `sheet`, `to` | 表列表（移动） |
| `sheet.set` | `sheet`, `props: PropsPatch` | 属性 |
| `book.set` | `props: PropsPatch` | 属性 |
| `opaque` | `family`, `sheet?`, `muts: RawMutation[]` | 不透明 |
| `exclusive` | `sheet?`, `muts: RawMutation[]` | 独占 |

- 字段的格式要求见 §6。
- **结构操作**指 `rows.*` / `cols.*` 的 `insert`、`remove`、`move`。**同一轴**指同为 `rows.*` 或同为 `cols.*`。
- **范围** `sheetOf(op)`：
  - `book.set` 没有范围；
  - 不带 `sheet` 的 `opaque` / `exclusive` 是工作簿范围，没有表范围；
  - 其余操作的范围是 `op.sheet`。

## 4. 应用语义（`applyOp`）

### 4.1 `cells.set`

**REQ-M11**：

```
s = sheets[op.sheet]；不存在 → 返回
对 op.cells 的每个行键 r、该行的每个列键 c：
    cell = patchCell(s.cells[r][c]（不存在为 {}）, op.cells[r][c])
    cell 为空 → 删除 (r, c)；否则存储
    行 r 变空 → 删除行 r

patchCell(cell, p):
    若 p 有键 c 且值不是 undefined：p.c 为 null 或 {} → 删除 c 组；否则 c := 深拷贝(p.c)
    若 p 有键 x 且值不是 undefined：p.x 为 null → 删除 x 组；否则 x := 深拷贝(p.x)
    若 p.s 存在：对 p.s 的每个键 k：值为 null → 删除 s[k]；否则 s[k] := (k = "$tx" ? normTextGroup(深拷贝(值)) : 深拷贝(值))   // 写自有属性（REQ-M39）
                 s 变空 → 删除 s 组
    三组都不存在 → 结果为空
```

例子，依次应用三个补丁：

1. 在空单元格上应用 `{c: {v: 1, t: 2}, s: {bl: 1, "$tx": {cl: C, ul: {s: 1, cl: C}}}, x: {q: 1}}`，得到同样的三个组。（`"$tx": {cl: C, ul: {s: 1}}` 不是规范形，不能通过 `validateOp`；`applyOp` 仍按 `normTextGroup` 存成上面的形式。）
2. 再应用 `{c: null, s: {bl: null, "$tx": null}}`，剩下 `{x: {q: 1}}`。
3. 再应用 `{x: null}`，单元格消失。

### 4.2 `rows.set` / `cols.set`

**REQ-M12**：表不存在时直接返回。否则，对补丁的每个下标键 `i`：`rows[i] := patchProps(rows[i], 补丁[i])`，结果为"无"时删除 `rows[i]`。列同理。

### 4.3 下标映射

**REQ-M13**：每个结构操作定义一个下标映射 `map(i) → i' | ⊥`，`⊥` 表示该下标被删除：

| 操作 | `map(i)` |
|---|---|
| `insert(at, n)` | `i < at → i`；否则 `i + n` |
| `remove(at, n)` | `i < at → i`；`at ≤ i < at+n → ⊥`；否则 `i − n` |
| `move(from, n, to)`，`from ≤ to ≤ from+n` | `i`（恒等。这种移动不能通过 `validateOp`；`applyOp` 把它当作恒等，以保持全函数） |
| `move(from, n, to)`，`to < from` | `to ≤ i < from → i + n`；`from ≤ i < from+n → to + (i − from)`；否则 `i` |
| `move(from, n, to)`，`to > from+n` | `from ≤ i < from+n → to − n + (i − from)`；`from+n ≤ i < to → i − n`；否则 `i` |

- `to` 是移动之前坐标系中的缝隙下标：整块放到原来第 `to` 行（列）之前。它与 Univer `MoveRowsMutation` 的 `targetRange.startRow` 含义相同。
- 例：`move(1, 2, 4)` 作用于 `[A B C D E]`，得到 `[A D B C E]`，即 `map = [0, 2, 3, 1, 4]`。

### 4.4 结构操作

**REQ-M14**：表不存在时直接返回。否则在操作所在的轴上依次执行：

1. **重定位**：
   - 行操作：`cells` 的行键和 `rows` 的键按 `map` 重定位。
   - 列操作：每一行内的列键和 `cols` 的键按 `map` 重定位，变空的行被删除。
   - 映射为 `⊥` 的条目被删除。新插入的行（列）没有单元格，也没有属性。
2. **数量**：
   - `insert` 令 `count += n`；
   - `remove` 令 `count := max(0, count − n)`；
   - `move` 不改变数量。
3. **合并**：每个合并按 T-M1（§4.5）调整，结果为 `⊥` 的被删除；之后按 `compareRect` 排序。
4. **不变的部分**：表属性（含 `freeze`）、另一条轴、指纹链都不变。

例：一张 6×5 的表，`(0,0)`、`(2,1)`、`(4,4)` 有值，`rows[2] = {h: 30}`，有合并 `{2,3,1,2}`。

- 应用 `rows.insert(2, 2)` 之后：值在行 `0, 4, 6`；`rows[4] = {h: 30}`；合并变为 `{4,5,1,2}`；`rowCount = 8`。
- 应用 `rows.remove(2, 1)` 之后：`(0,0)`、`(3,4)` 有值；`rows` 为空；合并消失（它的顶行锚点被删）；`rowCount = 5`。

### 4.5 合并的调整（锚点身份语义）

**T-M1**：一个合并由四个锚点确定，即顶行、底行、左列、右列的**身份**。

- 合并覆盖锚点之间的全部行列。
- 任一锚点被删除，合并就消失。

设合并在被操作的轴上占 `[a, b]`（`a ≤ b`）。`adjustSpan` 的结果为 `[a', b']` 或 `⊥`：

| 操作 | 结果 |
|---|---|
| `insert(at, n)` | <ul><li>`at ≤ a → [a+n, b+n]`</li><li>`a < at ≤ b → [a, b+n]`：新行落在锚点之间，被覆盖</li><li>`at > b → [a, b]`</li></ul> |
| `remove(at, n)`，`D = [at, at+n)` | <ul><li>`a ∈ D` 或 `b ∈ D → ⊥`</li><li>`at+n ≤ a → [a−n, b−n]`</li><li>`a < at` 且 `at+n ≤ b → [a, b−n]`</li><li>否则（`at > b`）`→ [a, b]`</li></ul> |
| `move`，`from ≤ to ≤ from+n` | `[a, b]` |
| `move(from, n, to)`，`B = [from, from+n)` | 令 `inA = a ∈ B`，`inB = b ∈ B`：<ul><li>`inA ≠ inB → ⊥`</li><li>同时满足以下三条时 `→ ⊥`（外面的块搬进合并中间）：`inA = inB = false`；`B` 不严格位于 `(a, b)` 之内，即 `¬(from > a ∧ from+n−1 < b)`；`a < to ≤ b`</li><li>否则 `→ [map(a), map(b)]`；若 `map(a) > map(b)` 则为 `⊥`，合法输入下不会发生</li></ul> |

`adjustRect(op, r)`：行操作调整 `[r0, r1]`，列操作调整 `[c0, c1]`；调整后面积小于 2 时为 `⊥`。从面积 ≥ 2 出发的插入、删除、移动都不会触发这一条。

例（行方向）：

| 合并 | 操作 | 结果 | 说明 |
|---|---|---|---|
| `[1, 6]` | `move(3, 1, 2)` | `[1, 6]` | 块在合并内部移动 |
| `[1, 6]` | `move(3, 1, 8)` | `[1, 5]` | 内部的行被搬出去 |
| `[1, 3]` | `move(5, 1, 2)` | `⊥` | 外面的块搬进合并中间 |
| `[1, 3]` | `move(5, 1, 1)` | `[2, 4]` | |
| `[1, 3]` | `move(5, 1, 4)` | `[1, 3]` | |

> 依据：
> - 位置语义（"矩形坐标不变"或"与范围相交就收缩"）在"插入行 ‖ 删除行"并发时不满足 TP1：同一个合并在两条路径上会覆盖不同的行。在锚点身份语义下，合并的存亡和范围只取决于锚点的身份，与操作顺序无关（回归 0008）。
> - 移动规则里的两个 `⊥` 分支用于保证 INV-M1，因为被搬动的块可能自带合并。
> - Univer 自己的命令在单人场景下的结果可能与本规则不同，例如删除合并首行后保留收缩的合并。这种差异由捕获层输出为显式的 `merges.remove/add`（04），所以单人行为不变。

### 4.6 `merges.add` / `merges.remove`

**REQ-M15**：表不存在时直接返回。

- **`merges.add(rects)`**：按顺序处理每个矩形 `R`：
  - 面积小于 2 的跳过；
  - 否则先删除所有与 `R` 相交的现有合并，再加入 `R` 的副本。

  全部处理完后，按 `compareRect` 排序。同一个操作中，靠后的矩形会删掉靠前的、与之相交的矩形；这样的操作不能通过 `precheck`。
- **`merges.remove(rects)`**：删除与 `rects` 中某个矩形**完全相等**的现有合并，不存在的忽略。

**REQ-M37 合并检查的代价**：设操作有 `n` 个矩形，表上有 `m` 个合并。`merges.add` / `merges.remove` 的 `precheck`（§7）与 `applyOp`、T-M2 / T-M3 的转换（03）、`diffMerges`（§10）的代价都是 `O((n + m) log(n + m))`，结果与逐对比较相同。

- 相交判定用 `intersectingFlags(a, b)`：对 `a` 的每个矩形，给出它是否与 `b` 的某个矩形相交（`b = null` 时，是否与 `a` 中另一个矩形相交）。实现是按行的扫描线加按列的最大值线段树；先丢弃落在对方外接矩形之外的矩形，所以一个小操作对很多合并只需 `O(m)`。
- 相等判定用 `rectKey(r) = "r0,r1,c0,c1"` 的集合。
- `merges.remove` 的 `precheck` 与应用：在已排序的 `merges`（§2.1）上用 `compareRect` 二分查找每个矩形，共 `O(n log m)`；应用时把找到的下标排序，只拼接一次，`O(m + n log n)`。结果与逐个删除相同（R3T-3）。
- `merges.add` 的应用：现有合并中与某个新矩形相交的被删除，再加入全部新矩形并排序；只有新矩形彼此相交时（这样的操作不能通过 `precheck`）才按上面的逐个语义处理新矩形之间的覆盖。
- **每个操作最多 `MAX_RECTS_PER_OP = 10 000` 个矩形**（§6）。依据：一个矩形的 JSON 约 40 个字符，10 000 个约 0.4 MB，远在 05 的变更集上限 `MAX_CHANGESET_CHARS = 2 097 152` 之内；在上述代价下，10 个这样的操作在 10 万个合并上检查和应用不到 1 秒（`perf.test.ts`）。上限之外的合并变化由 `diffBook` 拆成多个操作（REQ-M34），适配器同理（04）。

> 依据：第 1 版逐对比较，一个 10 000 个矩形的 `merges.add` 在一万个合并上要做 10⁸ 次比较；10 个这样的操作要 93 秒，服务端在此期间不处理其他消息（R2T-5）。

### 4.7 `sheet.insert`

**REQ-M16**：

- `sheets` 中已有该 id 时，是空操作。
- 否则令 `sheets[sheet] := extractSheet(raw)`（§5），并把 `sheet` 插入 `order` 的 `clamp(index, 0, |order|)` 处。
- `raw` 是 Univer `IWorksheetData` 形状的对象，并且是规范形（REQ-M38），所以 `sheetToRaw(sheets[sheet], sheet) ≡ raw`：新表就是 `raw` 所写的表，各副本和 Univer 建出同一张表。
- 调用 `extractSheet` 时不带样式表；规范形的 `raw` 没有字符串样式 id。

### 4.8 `sheet.remove` / `sheet.move`

**REQ-M17 `sheet.remove`**：

- 表不存在时，是空操作。
- 否则依次：删除 `sheets[sheet]`；从 `order` 中删除该 id；删除所有满足 `sheetOfChainKey(key) = sheet` 的指纹链（§4.10）。
- `index` 只供 `precheck` 和转换使用，不参与应用。

**REQ-M18 `sheet.move`**：

- `sheet` 不在 `order` 中时，是空操作。
- 否则从 `order` 中取出它，再插入到 `clamp(to, 0, |取出后的 order|)` 处。也就是说，`to` 是移动之后的下标。

### 4.9 `sheet.set` / `book.set`

**REQ-M19**：

- **`sheet.set`**：表不存在时是空操作；否则 `props := patchProps(props, op.props)`，结果为"无"时取 `{}`。
- **`book.set`**：`book.props := patchProps(book.props, op.props)`，结果为"无"时取 `{}`。

### 4.10 `opaque` 与 `exclusive`

**REQ-M20**：模型不解释它们携带的 Univer mutation，只维护指纹链：

```
链键：  opaque，工作簿范围      family + "*"
        opaque，表 X           family + "@" + X
        exclusive，工作簿范围   "!*"
        exclusive，表 X        "!@" + X
sheetOfChainKey(key) = key 中第一个 "@" 之后的部分；没有 "@" 则为 无（工作簿范围）

应用：  op.sheet 存在但该表不存在 → 空操作
        否则 opaque[key] := hashStr((opaque[key] ?? "") + "|" + canon(op.muts))
```

- **链键是单射**：`family` 不能含 `@ ! * |`（§6），因此（`family` 与表 id 也都不含反斜杠，所以链键是允许的键，REQ-M41）：
  - 第一个 `@` 总是范围的分隔符；
  - `opaque` 的键与 `exclusive` 的键（以 `!` 开头）不会重合；
  - 表 id 为 `*` 或含 `@` 时，也不会与其他键混淆（R1T-15）。
- **例**：`opaque(cf, s1, [{id: "m", params: {b: 1, a: 2}}])` 写入 `opaque["cf@s1"] = hashStr("|" + '[{"id":"m","params":{"a":2,"b":1}}]')`。
- **删除表**：删除表时，以它为范围的链一并删除（REQ-M17）。

> 依据：链只记录"同一个键上的操作按什么顺序发生"，不混入任何结构状态（R1T-4）。`opaque` / `exclusive` 与结构操作之间、与同表其他操作之间的顺序敏感性，由 03 的冲突规则（T-O1、T-O2、T-E1、T-E2）保证，并由测试的见证（03 T-0）检查。

## 5. 与 Univer 快照的转换（`extract.ts`）

常量：`DEFAULT_ROW_COUNT = 1000`，`DEFAULT_COLUMN_COUNT = 20`。表属性的默认值见 §2.4 的"提取默认值"列。

**REQ-M21 单元格**：

```
cellFromRaw(raw, styles?):                             // 只读自有属性（REQ-M39）
    raw 不是对象 → 无
    c = normContent(raw)
    s = flattenStyle(resolveStyle(raw.s, styles))
    x = raw.custom 不是 null/undefined ? cleanJson(raw.custom, CELL_CUSTOM_ROOM) : 无     // REQ-M42、REQ-M41；结果为无时没有 x
    三者都没有 → 无；否则 {c?, s?, x?}
resolveStyle(v, styles) = v 是字符串 ? (styles 有自有键 v ? styles[v] : 无) : v
cellToRaw(cell, copy = true) = { ...深拷贝(cell.c), s: unflattenStyle(cell.s)（存在时）, custom: 深拷贝(cell.x)（存在时） }；cell 不存在 → {}
                               // copy 为假时不复制，直接引用 cell 的值（只供 normalizeBook 读，REQ-M25）
```

**REQ-M22 `extractSheet(raw, styles?)`**：把快照读成操作能写入的值。值规则（§2.4）不接受的值，取 Univer 使用的默认值，或者丢弃。

```
rowCount = raw.rowCount 是下标 ? raw.rowCount : 1000；colCount = raw.columnCount 是下标 ? raw.columnCount : 20
props    = sheetProps(raw, styles)
cells：  对 raw.cellData（是对象时）的每个行键 rk：rk 是下标键且 < rowCount，值是对象；
         对该行的每个列键 ck：ck 是下标键且 < colCount；cellFromRaw(值, styles) 非无 → cells[Number(rk)][Number(ck)]
rows：   对 raw.rowData（是对象时）的每个键 k：k 是下标键且 < rowCount；normAxisProps(值, "row", styles) 非无 → rows[Number(k)]
cols：   对 raw.columnData 同理，用 "col" 和 colCount
merges： mergesOf(raw.mergeData, rowCount, colCount)

sheetProps(raw, styles):
    props = 深拷贝(SHEET_DEFAULTS)                       // §2.4 的"提取默认值"列
    v = raw 的自有键 hidden 的值（没有时为 undefined）
    v ≠ undefined → props.hidden = (v === 0 ? 0 : v === 2 ? 2 : 1)     // Univer isSheetHidden 的读法（§2.4，R3A-3）
    对 SHEET_PROP_KEYS 中其余每个 k（raw 有自有键 k，值不是 null/undefined）：
        k = defaultStyle：v = normStyle(resolveStyle(v, styles))
        k = freeze：      v = normFreeze(v)
        v 存在且满足 k 的值规则 → props[k] = 深拷贝(v)     // 否则保留默认值；没有默认值的键不出现

mergesOf(list, rowCount, colCount):
    list 不是数组 → []
    对每项：startRow、endRow、startColumn、endColumn 都是下标，且 startRow ≤ endRow、startColumn ≤ endColumn → Rect；否则丢弃
            面积 < 2、r1 ≥ rowCount 或 c1 ≥ colCount → 丢弃；与已取的某个矩形相等 → 丢弃
    与其余矩形相交的矩形全部丢弃（与顺序无关，intersectingFlags）
    按 compareRect 排序

normFreeze(f):  src = f 是对象 ? f : {}
    xSplit = src.xSplit 是 number ? src.xSplit : 0；ySplit 同理
    返回 { xSplit, ySplit,
           startRow:    ySplit = 0 ? −1 : (src.startRow 是 number ? src.startRow : −1),
           startColumn: xSplit = 0 ? −1 : (src.startColumn 是 number ? src.startColumn : −1) }
```

**REQ-M36 行列属性的规范形 `normAxisProps(raw, axis, styles?)`**：提取、`validateOp`（经值规则）和适配器使用的唯一定义（R2A-7）。

```
normAxisProps(raw, axis, styles?):
    raw 不是对象 → 无
    对 (axis = "row" ? ROW_PROP_KEYS : COL_PROP_KEYS) 中每个 k（raw 有自有键 k，值不是 undefined）：
        k ∈ {h, w}：  v 不满足 isSize → v = 0          // Univer mergeWorksheetSnapshotWithDefault 把无效的行高、列宽置 0，null 也是（R3T-5）
        v = null：    跳过                               // 其余键的 null 等于没有
        k = s：       v = normStyle(resolveStyle(v, styles))
        k = custom：  v = compact(v, AXIS_CUSTOM_ROOM)            // REQ-M42
        v 存在且满足 k 的值规则 → out[k] = 深拷贝(v)
    返回 out 非空 ? out : 无
ROW_PROP_KEYS = h hd ia s custom；COL_PROP_KEYS = w hd s custom
```

- 不在键表中的键（包括 `ah`）被丢弃；`hd: 2`、`ia: 5` 这样不满足规则的值被丢弃。
- `custom` 压缩之后、`s`（与 `sheetProps` 的 `defaultStyle`）取 `normStyle` 之后，得到的是一份自己的、已经满足值规则的值（`compact` 再做一次不变；`normStyle` 是幂等的），所以实现不再按规则查一次、复制一次，直接放进结果（`custom`：第十轮，R10T-A2；`s` 与 `defaultStyle`：第十一轮，R11T-A1，规则要再做一次 `normStyle` 与一次比较，复制要把装饰共用的文字颜色复制成四份）。结果与伪代码的相同，JSON 文本也相同。
- 例：`normAxisProps({h: -1, ah: 20, hd: 2, s: {bl: 1, ff: {x: 1}}, custom: {a: null, b: 1}, q: 1}, "row") = {h: 0, s: {bl: 1}, custom: {b: 1}}`。
- 例：`normAxisProps({h: null, hd: 1}, "row") = {h: 0, hd: 1}`，`normAxisProps({w: null}, "col") = {w: 0}`，`normAxisProps({hd: null, s: null}, "row") = 无`。

由此，`extractSheet` 的结果满足 INV-M1、INV-M2、INV-M6 和 §2.4 的值规则，并且 `extractSheet(sheetToRaw(结果, id)) ≡ 结果`。

> 依据：第 1 版只做形状转换。快照或 `sheet.insert` 里不合规则的值（越界或非整数的下标、重叠的合并、类型不对的属性）原样进入模型，而 Univer 会改写它们，两边从此不同；`validateOp` 又不允许把它们改回来（Q2-1、R2T-4、R2A-6）。

**REQ-M23 `extractBook(snapshot)`**：

1. `styles = snapshot.styles`（`snapshot.styles` 是对象时）。
2. `props = {name: snapshot.name}`，`name` 不满足工作簿 `name` 的值规则时置为 `""`。
3. **表名**：`keys = keys(snapshot.sheets)`（`snapshot.sheets` 是对象时，否则为空），即 Univer 建表的顺序（`_parseWorksheetSnapshots` 用 `for…in`：整数形式的键在前，按数值升序，其余按插入顺序）。按这个顺序给每个值是对象的项取名，与 Univer `uniqueSheetName` 相同：

   ```
   taken = ∅；count = 1                                // count 是整个工作簿共用的计数器，只增不减
   对 keys 中每个 id（sheets[id] 是对象）：
       base = sheetNameOf(sheets[id])                  // raw.name 满足表 name 的值规则时取它，否则 "Sheet1"
       name = base
       当 foldName(name) ∈ taken：name = withCounter(base, count)；count += 1      // REQ-M49
       taken += foldName(name)；names[id] = name
   withCounter(base, n) = base 截短后接上 String(n)，使总长 ≤ 255（不切开代理对；LIM-31）
   ```

   id 不满足 `isSheetId` 而被第 5 步丢弃的表也参与取名，因为 Univer 也创建它们。Univer 比较的是引擎的 `toLowerCase()`；`foldName` 在 Unicode 15.0 及更早的引擎上不比它细，所以 Univer 改名的表模型也改名，只差在 ς 与 σ 上的名字模型多改一个（REQ-M49）。
4. **顺序**：`order` 取 `snapshot.sheetOrder` 中的字符串项（`sheetOrder` 是数组时；数等其他项丢弃，Univer 用它们取不到表），再按 `keys` 的顺序接上 `sheetOrder` 没有列出的表（Univer 把它们追加在 `sheetOrder` 末尾）。
5. 按 `order` 依次执行 `extractSheet(sheets[id], styles)`，名字换成 `names[id]`。跳过 id 不满足 `isSheetId`（REQ-M39）的项、`sheets` 没有自有键 `id` 或值不是对象的项，以及重复的 id。
6. 插件资源（`resources`）不进入模型；指纹链为空。

`extractBook` 是全函数，从不抛异常：快照可以是任何 JavaScript 值，任意深（包括有环的对象）、含 Json 之外的值（`NaN`、函数、`BigInt`、`Date` 等），提取都不抛异常、不溢出栈，结果是纯 Json（REQ-M42）。前提是快照是数据：读它的成员不执行代码（没有抛异常的访问器，不是 `Proxy`）。第五轮 OT 评审之前，几千层深的值让 `extractBook` / `normalizeBook` 栈溢出（R5T-B2），`BigInt` 让提取本身抛 `TypeError`（`typeValue` 的 `canon`，QB3）。结果满足 INV-M3、INV-M4，表的内容如 REQ-M22。两种快照得到不满足 INV-M5 的状态（服务端创建文档时两种都拒绝，06 REQ-S14；适配器一侧见 04 LIM-AD11）：

- **没有表**：结果没有表。Univer 这时会新建一张随机 id 的表，模型不能复现随机 id。
- **所有表都隐藏**（包括按 §2.4 读作隐藏的 `hidden` 值）：结果保留它们的 `hidden`，与 Univer 相同。

例（R3T-6）：

| `sheets`（按键顺序）/ `sheetOrder` | 结果的 `order` 与名字 |
|---|---|
| `{a: {name: "Plan"}, b: {name: "plan"}}` / `["a", "b"]` | `a` "Plan"，`b` "plan1" |
| `{a: {name: "Plan"}, b: {name: "PLAN"}, c: {name: "plan1"}}` / `["c", "b", "a"]` | `c` "plan12"、`b` "PLAN1"、`a` "Plan"（取名按键顺序，不按 `sheetOrder`；计数器到 `c` 时是 2） |
| `{a: {name: "X"}, b: {name: "Y"}, c: {}}` / `["b"]` | `b` "Y"、`a` "X"、`c` "Sheet1" |
| `{2: {name: "B"}, 1: {name: "b"}}` / `[1, "2"]` | `2` "B1"、`1` "b"（键 `"1"` 先建、先取名；数 `1` 取不到表，表 `1` 被追加） |

> 依据：Univer 由快照建工作簿时，按不区分大小写的比较给重名的表改名，并把 `sheetOrder` 没有列出的表追加到末尾。第 2 版的提取保留原名、丢弃未列出的表，于是从同一个快照建的 Univer 与模型从一开始就不同（R3T-6、04 LIM-AD11）。

**REQ-M24 回写**：

```
sheetToRaw(sheet, id, copy = true) = { ...深拷贝(sheet.props), id, rowCount, columnCount: colCount,     // copy 见 cellToRaw
                          cellData:   { r: { c: cellToRaw(cell) } }（r、c 升序）,
                          rowData:    { r: 深拷贝(rows[r]) }, columnData: { c: 深拷贝(cols[c]) },
                          mergeData:  merges 依次写成 {startRow, endRow, startColumn, endColumn} }
bookToRaw(book, base = {}) = { ...深拷贝(base), ...深拷贝(book.props), sheetOrder: order,
                               sheets: { id: sheetToRaw(sheets[id], id) | id ∈ order 且表存在 }, styles: {} }
```

样式全部内联，没有样式 id。

**REQ-M25 `normalizeBook(book)`**：

- **定义**：`normalizeBook(book) = extractBook(raw)`，再把 `book` 中 INV-M6 与 REQ-M41 允许的指纹链原样复制过去：键是允许的键（REQ-M41），并且是工作簿范围的链（`族*`、`!*`），或者所属的表在结果中存在（`族@表`、`!@表`）。其余的链随表一起丢弃。`raw` 是 `bookToRaw(book)`，只是：不复制 `book` 的值，而是直接引用（`sheetToRaw(…, false)`；提取只按余量复制它保留的部分，所以 `book` 里任意深的值也不会让 `normalizeBook` 栈溢出，R5T-B2）；`book.order` 没有列出的表也写进 `raw.sheets`（排在列出的表之后，按它们在 `book.sheets` 中的顺序），不写进 `sheetOrder`；于是 `extractBook` 像对任何快照一样，把它们追加在末尾（REQ-M23 第 4 步：按 `sheets` 的键序，下标样的 id 在前）。第五轮 OT 评审之前它复制全部指纹链，被丢弃的表（id 带反斜杠、保留名）的链留在结果里：结果违反 INV-M6，JSON 形式带反斜杠键；服务端 `Room.create` 存下这样的文档，之后每次 `Room.open` 都拒绝它（R5T-B3）。
- **作用**：填入默认值，给值定类型，把样式化为规范形并扁平化，规范化 `freeze` 和行列属性，把每个值换成满足 §2.4 值规则的值或丢弃，丢弃越界的单元格、行列属性和合并，以及相互重叠的合并。`order` 没有列出的表被保留并追加在末尾，与快照里 `sheetOrder` 没有列出的表一样；`order` 列出而不存在的表被略过；id 不满足 `isSheetId` 的表被丢弃（REQ-M39）。第四轮 OT 评审之前它丢弃没有列出的表，一个可见的表因此可能无声消失，或者只剩隐藏的表（R4T-A4）。
- **性质**：
  - `normalizeBook` 是幂等的。
  - 要共享的状态必须是它的不动点，即规范形状态。服务端在创建文档时规范化初始状态（06）。
  - 对规范形状态 `b`，`extractBook(bookToRaw(b, base)) ≡ b`（指纹链除外）。
  - **合法操作保持规范形**：对规范形状态 `b` 和在 `b` 上通过 `validateOp` 与 `precheck` 的操作 `op`，`b·op` 仍是规范形状态（REQ-M10）。原因是每个操作写入的值都已是规范形：内容（REQ-M4）、样式条目（REQ-M35）、属性值（§2.4）、新表的 `raw`（REQ-M38）。第 1 版不要求样式和属性值是规范形，合法操作会离开规范形（Q2-2、R2T-7）。

## 6. 格式合法性（`validateOp`）

`validateOp(op, opts?)` 不读状态，返回 `null`（合法）或说明文本，从不抛异常（REQ-M52）。服务端在接受变更集时调用它，客户端在接受已提交的变更集时调用它（05、06、07）；它的代价见 REQ-M53。

常量：

- `MAX_JSON_DEPTH = 64`
- `MAX_SHEET_ID_LENGTH = 128`
- `MAX_RECTS_PER_OP = 10 000`
- `MAX_INDEX = 2^24`

基本格式：

- **下标**：`[0, MAX_INDEX]` 内的整数（`number`）。
- **下标键**：匹配 `^(0|[1-9]\d{0,7})$` 且数值 `≤ MAX_INDEX` 的字符串，也就是没有前导 0、符号、指数和空白。
- **表 id**：满足 `isSheetId`（REQ-M39）：长度为 1–128 个 UTF-16 码元的字符串，不是保留名，不含反斜杠（REQ-M41）。说明文本为 `sheet must be a string of length 1-128`。
- **字段集合**：每种操作只允许下表列出的字段，多出任何字段时返回 `unknown field`。

**REQ-M26 通用检查**，按顺序：

1. `op` 必须是对象，否则返回 `op must be an object`。
2. `op` 必须是纯 Json，否则返回 `op must be plain JSON with finite numbers and bounded depth`。纯 Json 的条件：
   - 每个值是 `null`、布尔、字符串、有限数（不是 `-0`）、没有空位的数组，或原型为 `Object.prototype` / `null` 的对象（REQ-M43）；
   - 每个对象与数组的成员都是可枚举的数据属性（没有访问器，没有不可枚举的成员，所以也没有隐藏的 `toJSON`），没有以 Symbol 为键的成员；数组的原型是 `Array.prototype`，自有属性恰是它的下标与 `length`（REQ-M43，R7T-B1）；
   - 每个对象的每个键都是允许的键（`isAllowedKey`，REQ-M41）：不是 `__proto__`，不含反斜杠；
   - 深度有界：`op` 本身深度为 0，每进入一层数组元素或对象成员，深度加 1；任何值的深度都 ≤ 64。
3. `op.t` 必须是字符串，否则返回 `op.t must be a string`。
4. 按 `op.t` 执行 REQ-M27。未知的 `t` 返回 `unknown op type "<t>"`。

**REQ-M27 各类操作**。每格内的检查按列出的顺序进行；`needSheet` 指上面的表 id 检查。

| `t` | 字段 | 检查 |
|---|---|---|
| `cells.set` | `t sheet cells` | <ol><li>`needSheet`</li><li>`cells` 是非空对象（`cells must be a non-empty object`）</li><li>每个行键是下标键（`row key must be a canonical index`）</li><li>行值是非空对象（`row patch must be a non-empty object`）</li><li>每个列键是下标键（`column key must be a canonical index`）</li><li>单元格补丁是只含 `c s x` 的对象（`cell patch must be {c?, s?, x?}`），且非空（`cell patch must not be empty`）</li><li>有 `c` 时，`c` 是对象或 `null`（`cell content must be an object or null`）</li><li>`c` 是对象时，`canon(normContent(c) ?? null) = canon(c)`（`cell content is not in normal form (typed value, no nulls, no formula result)`）；`c` 的自有成员 `v` 是对象或数组时它不是不动点（`normContent` 把它写成文本，上表的 `{v: {b: 1, a: 2}}`），实现在 `normContent` 之前就以同一说明拒绝，不写出、不排序那段文本（第十一轮 OT 处置，R11T-A1：接近一帧的这样一个值每字符 4.2–5.7 个标尺，处置后约 1.3）</li><li>有 `s` 时，`s` 是非空对象，键非空且是允许的键（REQ-M41）（`style patch must be an object` / `must not be empty` / `has an empty key` / `has a forbidden key`）</li><li>`s` 的每个键满足 `isFlatStyleKey`（`style key "<k>" is not a style entry`）</li><li>`s` 的每个非 `null` 值满足 `isFlatStyleEntryNormal`（`style entry "<k>" is not in normal form`，REQ-M35）</li><li>有 `x` 时，`x` 不超过 `CELL_CUSTOM_ROOM` = 59 层（`fitsIn`，`custom data of a cell nested more than 59 levels deep`，REQ-M42）：`sheet.insert` 把它放在比这里深一层的位置</li></ol>`x` 的值本身不检查 |
| `rows.set` / `cols.set` | `t sheet rows` / `t sheet cols` | <ol><li>`needSheet`</li><li>`rows`（`cols`）是非空对象（`rows must be a non-empty object`）</li><li>每个键是下标键（`index key must be canonical`）</li><li>每个值通过 REQ-M28 的行（列）规则</li></ol> |
| `merges.add` / `merges.remove` | `t sheet rects` | <ol><li>`needSheet`</li><li>`rects` 是长度 1–10 000 的数组（`rects must be a non-empty array`）</li><li>每项是只含 `r0 r1 c0 c1` 的对象（`rect must be {r0,r1,c0,c1}`）</li><li>四个值都是下标（`rect bounds must be indexes`）</li><li>`r0 ≤ r1 ∧ c0 ≤ c1`（`rect bounds must be ordered`）</li><li>面积 ≥ 2（`a merge must cover at least two cells`）</li></ol> |
| `rows.insert` `cols.insert` `rows.remove` `cols.remove` | `t sheet at n` | <ol><li>`needSheet`</li><li>`at` 是下标（`at must be an index`）</li><li>`n` 是 ≥ 1 的下标（`n must be an integer >= 1`）</li><li>`at + n ≤ MAX_INDEX`（`at + n exceeds MAX_INDEX`）</li></ol> |
| `rows.move` / `cols.move` | `t sheet from n to` | <ol><li>`needSheet`</li><li>`from`、`to` 是下标（`from/to must be indexes`）</li><li>`n` 是 ≥ 1 的下标</li><li>`from + n ≤ MAX_INDEX`（`from + n exceeds MAX_INDEX`）</li><li>**不得**满足 `from ≤ to ≤ from + n`（`move target lies within the moved block`）</li></ol> |
| `sheet.insert` | `t sheet index raw` | <ol><li>`needSheet`</li><li>`index` 是下标（`index must be an index`）</li><li>`raw` 是对象（`raw must be an object`）</li><li>`raw.name` 满足 `isName`（`raw must have a valid name`）</li><li>`raw` 是规范形（REQ-M38，`raw is not in normal form`）；`cellData` 里有一格的自有成员 `v` 是对象或数组时它不是规范形（提取把它写成文本），实现在提取之前就以同一说明拒绝（第十一轮 OT 处置，R11T-A1）</li></ol> |
| `sheet.remove` | `t sheet index` | `needSheet`；`index` 是下标 |
| `sheet.move` | `t sheet to` | `needSheet`；`to` 是下标（`to must be an index`） |
| `sheet.set` | `t sheet props` | `needSheet`；`props` 通过 REQ-M28 的表规则 |
| `book.set` | `t props` | `props` 通过 REQ-M28 的工作簿规则 |
| `opaque` | `t family sheet muts`（`sheet` 可省略） | <ol><li>`family` 是长度 1–64 的字符串（`family must be a non-empty string`）</li><li>`family` 不含 `@ ! * \|` 中的任何字符，也不含反斜杠（REQ-M41）（`family contains a reserved character`）</li><li>给了 `opts.families` 时，`family` 必须在其中（`family "<f>" is not registered`）；没给时不限制</li><li>有 `sheet` 键时，通过 `needSheet`</li><li>`muts` 通过下面的 mutation 检查</li></ol> |
| `exclusive` | `t sheet muts`（`sheet` 可省略） | 有 `sheet` 键时通过 `needSheet`；`muts` 通过 mutation 检查 |

mutation 检查：

1. `muts` 是非空数组（`muts must be a non-empty array`）。
2. 每项是只含 `id params` 的对象（`each mutation must be {id, params}`）。
3. `id` 是长度 1–256 的字符串（`mutation id must be a non-empty string`）。
4. 有 `params` 键（`mutation params missing`）；它的值可以是任意 Json，包括 `null`。

> 依据：
> - 面积为 1 的合并在应用时被跳过，却会参与转换时的相交判断（R1T-6）。
> - `from ≤ to ≤ from+n` 的移动不改变任何东西，而 Univer 对其中大多数直接抛异常（R1T-9）。
> - 下标键必须规范，否则 `"1"` 与 `"01"` 指向同一行，结果依赖遍历顺序（R1T-10）。
> - 链键的单射性依赖 `family` 的保留字符（R1T-15）。
> - 样式条目和属性值必须是规范形：Univer 保存的就是规范形，模型若接受别的形式，模型与编辑器就会不同，而规范形之外的状态还会让转换分叉（R2T-7、R2A-2）。

**REQ-M28 属性补丁**。适用于 `rows.set` 和 `cols.set` 的每个值，以及 `sheet.set.props`、`book.set.props`：

1. 补丁是非空对象，键非空且是允许的键（REQ-M41；不允许的键已被通用检查拒绝）（`props patch must be an object` / `must not be empty` / `has an empty key` / `has a forbidden key`）。
2. 每个键必须是 §2.4 表中对应对象的、可由操作修改的键（`property "<k>" is not replicated for a <row|col|sheet|book>`）。
3. 值为 `null` 时，该键必须"可删除"（`property "<k>" cannot be deleted`）。
4. 否则，值必须满足"值规则"（`property "<k>" has an invalid value`）。

**REQ-M38 新表的 `raw`**：`sheet.insert` 的 `raw` 必须是规范形：`raw.name` 满足 `isName`，并且 `canon(sheetToRaw(extractSheet(raw), op.sheet)) = canon(raw)`。

- 由此 `raw` 中的每个值都满足 §2.4 的值规则，新表满足 INV-M1、INV-M2；样式内联且为规范形；`raw.id = op.sheet`；不含不复制的键（如 `zoomRatio`）和派生的键（如 `ah`）。
- 生成方法：`sheetToRaw(extractSheet(快照, 样式表), id)`。适配器从编辑器读出新表时用它（04）。
- 行列数的上限不属于格式，由 LIM-13 检查（§8）。
- 例：`{name: "G", rowCount: 3, columnCount: 3}` 不是规范形（缺少默认属性和空的 `cellData` 等），`sheetToRaw(extractSheet({name: "G", rowCount: 3, columnCount: 3}), "g")` 是。

> 依据：第 1 版只要求 `raw` 是对象。一个 `sheet.insert` 可以写入重叠的合并、`NaN` 行号、非字符串的名字，以及 Univer 会改写的值（Q2-1、R2T-1、R2T-4、R2A-5，回归 0017、0018、0021）。要求 `raw` 等于它自己的规范形，等于对整张表逐值执行 REQ-M28，而定义只有一处。

**REQ-M29**：

- **`validateOps(ops, opts?)`**：
  - `ops` 不是数组时，返回 `ops must be an array`；
  - 否则返回第一个不合法的操作的说明，前缀为 `ops[<i>]: `；
  - 读 `ops` 本身（它的长度、元素）时抛异常，返回 `ops cannot be read: reading them threw`（`UNREADABLE_OPS`，REQ-M52）；
  - 全部合法时返回 `null`。空数组合法。
- **`cellCount(op)`**：`cells.set` 中 `(r, c)` 条目的总数，其他操作为 0。供 05、06 的变更集规模限制使用。

**REQ-M52 校验从不抛异常**（第八轮 OT 处置，R8T-B2）：

- **规则**：`validateOp`、`validateOps` 对任何参数都返回 `null` 或说明文本，不抛异常。读操作（或操作的列表）的时候抛出的，按拒绝处理：`validateOp` 返回 `op cannot be read: reading it threw`（`UNREADABLE_OP`），`validateOps` 对列表本身返回 `ops cannot be read: reading them threw`（`UNREADABLE_OPS`），对其中的一个操作返回 `ops[<i>]: op cannot be read: reading it threw`。说明文本是固定的：抛出的东西是值自己的，写它也可能抛。
- **哪些值**：陷阱抛异常的 `Proxy`（13 种陷阱中被校验读到的：`getPrototypeOf`、`getOwnPropertyDescriptor`、`ownKeys`、`has`、`get` 等），已撤销的 `Proxy`（`Array.isArray` 对它就抛 `TypeError`），陷阱的答案违反语言的不变量时引擎抛出的（例如 `ownKeys` 列出同一个名字两次），`opts.families` 读的时候抛出的，以及校验之中的任何其他异常（栈溢出也是）。陷阱没有被读到、或读到时不抛的 `Proxy` 照旧按它给出的答案判定（10 LIM-82）。
- **为什么是拒绝**：房间与会话在消息到达的地方调用它们，那里抛异常不是拒绝：房间的队列里抛出的停止房间、断开所有成员（06），打开文档时重放日志抛出的使打开失败，会话处理消息时抛出的以 `protocol` 重新同步（07）。进程内交给 `ModelEditor.local` 的操作也一样：调用者得到说明文本，而不是异常。
- **性质**：解析出来的 JSON 文本里没有 `Proxy`，读它不会抛异常，所以对任何文本的判定与之前相同。
- **测试**：`validate.throw.test.ts`（18 个位置：操作本身、`cells` 与它的行、单元格补丁、内容、样式补丁、自定义数据与其中的数组、`rows` 与属性补丁、行的 `custom`、矩形的列表与一个矩形、`muts` 与一个 mutation、`params`、`sheet.insert` 的 `raw`、`book.set` 的 `props`；每个位置 13 种陷阱各抛一次与已撤销的 `Proxy`；陷阱读到时是拒绝，没读到时与目标本身的判定相同；违反不变量的陷阱；抛出的 `families`；作为列表与列表里的一个操作）。

> 依据：第八轮之前两者在 `Proxy` 的陷阱抛异常或 `Proxy` 已撤销时自己抛出（第八轮评审 B 的 28 个案例 28 个抛，R8T-B2），而本节开头写的是"从不抛异常"，10 LIM-82 只说接受 `Proxy`。改前 `validate.throw.test.ts` 的 42 个测试 41 个失败。

**REQ-M53 校验的代价**（第八轮 OT 处置，R8T-A2）：

- **陈述**：`validateOps(C)` 的 CPU 时间不超过 `y × 8 × |C|`，也对刚解析出来的文本上的第一次调用（房间校验一个提交就是这样）。其中 `y` 是 05 §14 的标尺（REQ-P35），`|C|` 是变更集的 JSON 文本的字符数。默认上限下服务端读到的一帧不超过 `MAX_FRAME_CHARS`（05 REQ-P27），所以一次校验至多 `y × 8 × 4 194 304`，标尺 45–55 ns 时约 1.51–1.85 s；这一项写在 05 §14。第九轮之前系数是 4（下面的"细的深嵌套"越过它，R9T-A2）。
- **谁付**：房间对每个提交付一次（提交的第 3 步，06），打开文档时对每个存储的条目付一次（重放日志，06），会话对每个远端条目付一次（07）。
- **最贵的形状**：REQ-M43 按属性描述符读每个对象与数组的每个成员，并列出每个对象与数组的自有名字；V8 列出一个数组的自有名字比它的长度增长得快（10 个元素每个约 20 ns，100 万个约 95 ns）。一个很长的、元素很小的数组每字符约 1.6–2.3 个标尺（一帧的 200 万个 0 约 0.34–0.52 s；第八轮评审 A 在负载约 100 时 2.34）。规则要多遍遍历的值是单元格的内容（`isJson`、`normContent` 的复制、与原值比较规范形）、行与列的自定义数据（`isJson`、`compact`、比较）、`sheet.insert` 的 `raw`（`isJson`、提取、写回、比较）。比较规范形第十轮起用 `canonEqual`（REQ-M1），之前是两次 `canon`，各排序一遍对象的全部键。最贵的是**一个有很多短键的对象**（第十轮评审 A，R10T-A2；键是两个 CJK 字符时最贵，第十轮评审 A 的 QA3：V8 里是双字节的字符串），放在这样的位置：每字符 3.6–5.7 个标尺（`rows.set` 的行自定义数据与单元格内容的 `p` 最贵，5.4–5.7；`sheet.insert` 的行与列自定义数据 3.6–4.6，处置时 `validate.cost.test.ts`，负载约 8–10），接近一帧的这样一个提交校验约 0.75–1.15 s。改前它们是每字符 10.4–17.0 个标尺（陈述的 1.31–2.13 倍；两个 CJK 字符的键在 `sheet.insert` 里最贵，评审 A 的三字符键 9.6–10.1，经房间 11.2）：`normAxisProps` 对压缩过的自定义数据再按规则压缩、比较一次再复制一次（§5），加上两次 `canon` 的排序。其次是**细的深嵌套**（`[[[…]]]`，每层两个字符，第九轮评审 A，R9T-A2），每一层每一遍一次调用、一次描述符读取与几次列名：每字符 2.1–2.8 个标尺（第十轮之前，比较是两次 `canon` 时 3.7–5.6）。对象、粘贴与带样式的单元格每字符 0.5–1.7 个标尺。样式里的一个颜色（`rgb` 或 `th`）是这样一个很多短键的对象时（第十一轮评审 A，R11T-A1；`STYLE_FIELD_ROOM` 55 层之内都收），处置后每字符 1.6–4.9 个标尺：`cells.set` 的背景色、边框一边的颜色、带自己颜色的装饰 3.7–4.9，文字组的规范形与缺颜色被拒绝的 2.3–3.2（三字符的键 1.6–1.7），`sheet.insert` 与 `rows.set` 的 2.0–3.5（`validate.cost.test.ts` 的两次运行，负载约 10 与约 15）；改前它们每字符 3.4–34.8 个，七种越过陈述（缺颜色被拒绝的文字组 4.35 倍，经房间 4.23–4.46 倍：`isFlatStyleEntryNormal` 与 `normTextGroup` 写出、排序 `canon` 文本，`normStyle` 把颜色深拷贝进每个装饰再压缩每一份，§2.3）。单元格的值是这样一个对象时（不是规范形，`normContent` 的 `canon` 会排序它的键）改前每字符 4.2–6.2 个，处置后在 `normContent` 之前就被拒绝（§6 的 `cells.set` 与 `sheet.insert`），每字符约 1.3–1.6 个（直接与经房间）。这个先拒绝（`objectValue`、`rawObjectValue`）只改变代价，不改变判定与说明：拿掉它，`normContent` 写出的规范形与原值也不相等，说明是同一句；拿掉之后评审 A 量到每字符约 5.9 个标尺（对陈述 0.74–0.76），仍在陈述之内，所以没有测试会因此失败（第十二轮评审 A 的 QA7，它的 R12MA2、R12MA3 存活）。它们留着是为了余量，不是规则；成本测试只守陈述（REQ-M47 的"成本测试看不见什么"）。
- **为什么不把它改快到 4**：处置时把最贵的形状拆开量了（`.review-scratch/r9-ot-fix/probes/a2-breakdown.test.ts`）：两次 `canon` 合计约每字符 1.6 个标尺，其余是 `isJson` 与提取本身的遍历；去掉一次 `canon` 也到不了 4，要去掉"对解析出来的文本也按描述符读"（10 LIM-98），那要改 `server` 与 `client` 的调用。所以改的是陈述：系数 8 比测得的最大值留出与 REQ-M47 的系数 16 相近的余量。第十轮去掉了两次 `canon` 与自定义数据的重复检查与复制（R10T-A2）；剩下的是 `isJson`、规范形的复制与一次 `canonEqual`，三遍都与键数成正比，最贵的形状每字符约 5.7 个标尺，仍不到 4 以下，系数不变。
- **为什么不改快**：处置时试了保持判定不变的两种写法（以 `Reflect.ownKeys` 一次列出名字与 Symbol；以 `propertyIsEnumerable` 与 `__lookupGetter__` 代替描述符）：最贵的形状（一个很长的、元素是数的数组）上至多快 2%，空数组的数组与大对象上快 7–20%（`.review-scratch/r8-ot-fix/probes/node/isjson-arrays.mjs`，负载约 3 与约 30 时各一次）。列出自有名字是看见隐藏成员（自有的 `constructor`、隐藏的 `toJSON`）的唯一办法，它占了大部分时间（190 万个 0 的数组，负载约 30 时：校验 726 ms，其中列名字 600 ms），所以陈述的上界不会因此变小，没有改。对解析出来的文本不需要这些检查（文本没有访问器、隐藏成员与别的原型），房间与会话可以告诉校验它读的是解析出来的文本、跳过它们（10 LIM-98），这要改 `server` 与 `client`。
- **测试**：`validate.cost.test.ts`：接近一帧的 19 种形状（一个 200 万个 0 的数组、空对象的数组、一个 0 的数组的数组、60 层的嵌套、单元格的自定义数据里空数组的数组、单元格带值与样式的 `sheet.insert`、2 000 × 100 的粘贴、每格一个边框；第九轮评审 A 的六种细的深嵌套：单元格内容里数组与对象的、粘贴的每格内容、行的自定义数据、`sheet.insert` 的单元格内容与行自定义数据，各取那个位置接受的最深层数；第十轮评审 A 与 QA3 的五种很多短键的对象：`sheet.insert` 的行自定义数据里的三字符键与两个 CJK 字符的键、`sheet.insert` 的列自定义数据、`rows.set` 的行自定义数据与 `cells.set` 的内容 `p` 里的两个 CJK 字符的键，键的顺序随机），每种在刚解析的文本上的第一次与之后的一次都不超过陈述（第十轮处置时 0.07–0.71；越过 0.8 的形状在一次完整的回收之后再量至多三次，取最好的一次）；`server/test/validate.r9ot.test.ts`：最贵的形状经真实的房间（房间的 `validateOps` 0.67，`tryApplyOps` 0.79 倍于各自的陈述）；`server/test/validate.r10ot.test.ts`：三字符键与两个 CJK 字符的键的 `sheet.insert` 各一帧经真实的房间（房间的 `validateOps` 0.41、0.47，`tryApplyOps` 0.37、0.50 倍于各自的陈述，第十轮处置时，负载约 8）。第十一轮（R11T-A1）：`validate.cost.test.ts` 加了 `keyshapes.ts` 的 `STYLE_PLACES` 的 13 个位置，每个放一个有很多两个 CJK 字符的键的对象（`cells.set` 的背景色、边框一边的颜色、带自己颜色的一个装饰、缺文字颜色的装饰（被拒绝）、规范形的文字组（颜色四份）；`sheet.insert` 的单元格样式缺颜色（被拒绝）与规范形；`rows.set` 的行样式缺颜色（被拒绝）与规范形；`cells.set` 与 `sheet.insert` 里值是对象的单元格（被拒绝）；`opaque` 与 `exclusive` 的 `params`），缺颜色与规范形的文字组另用三字符的键；被拒绝的形状还检查说明。`server/test/validate.r11ot.test.ts`：其中六个经真实的房间，房间与会话的校验与应用都不超过陈述（处置时房间的 `validateOps` 0.17–0.31，`tryApplyOps` 0.06–0.75，负载约 10）。`style.norm.test.ts` 检查一遍做出的 `normStyle` 与按 §2.3 伪代码逐步做的结果相同。CPU 时间是本线程的，与前后测的较快的标尺比。

> 依据（R8T-A2，第八轮 OT 评审 A）：REQ-M43 的依据原来写"校验慢 1.4–2.5 倍，20 万格的粘贴约 30 ms"，而数组的校验慢 5–30 倍，380 万字符的数组帧要 0.46–0.53 s（`JSON.parse` 的 36–41 倍），05 §14 的"一次提交在服务端的 CPU"里没有这一项。第九轮（R9T-A2，第九轮 OT 评审 A）：细的深嵌套每字符 4.0–5.6 个标尺，是系数 4 的陈述的 1.05–1.40 倍，经真实的房间 1.22 倍；系数改为 8，测试加了这六种形状和第一次调用（改前的测试只取预热后的最好一次，系数为 4 时这些形状 0.97–1.31 倍）。第十轮（R10T-A2，第十轮 OT 评审 A）：约 52 万个三字符键的对象每字符 9.6–10.1 个标尺（1.20–1.26 倍），经真实的房间 11.2（1.40 倍），一帧 2.27 s；处置时两个 CJK 字符的键 16.5–17.0（2.13 倍），经房间 16.6。一半是两次 `canon` 的排序，一半是 `normAxisProps` 对压缩过的自定义数据的重复检查与复制；改用 `canonEqual`、去掉重复之后 3.6–5.7，经房间 3.3–3.8（`server/test/validate.r10ot.test.ts`），系数不变。第十一轮（R11T-A1，第十一轮 OT 评审 A）：第十轮只换了提取与自定义数据里的比较，样式的位置仍写出、排序 `canon` 文本（`isFlatStyleEntryNormal`、`normTextGroup`），`normStyle` 把文字颜色深拷贝进每个装饰；测试里没有样式的位置，把那里的 `canon` 多做一遍（评审 A 的 R11MA6）不被发现。经真实的房间，颜色是很多两个 CJK 字符的键的对象、装饰缺颜色的文字组每字符 35.6 个标尺（4.46 倍），被拒绝的提交可以原样重发。处置的测试在改前的代码上：七个形状越过（被拒绝的文字组 4.35 倍，同样的三字符键 2.84，被拒绝的 `sheet.insert` 2.67，边框颜色 1.25，带自己颜色的装饰 1.25，规范形的文字组 1.21，背景色 1.12）；经房间被拒绝的文字组 4.23、规范形 1.27（会话 1.30）、被拒绝的 `sheet.insert` 2.76。改为一遍做出（§2.3）、比较用 `canonEqual` 之后 0.20–0.51，系数不变。同类的另一处（评审 A 的探针量了，发现的正文没有写）：单元格的值是对象时 `normContent` 写出、排序它的 `canon` 文本（每字符 4.2–6.2 个，在陈述之内），现在先于它拒绝。

## 7. 状态合法性（`precheck`）

`precheck(book, op)` 检查一个格式合法的操作在 `book` 上是否有意义，返回 `null` 或说明文本，不修改 `book`。

- TP1 只对在其定义状态上通过 `precheck` 的操作成立（03 T-0）。
- 服务端在提交路径和日志重放中都执行它，经由 `tryApplyOps`（§9，见 06）。
- 客户端在本地编辑之前和应用远端操作之前执行它（07）。

**REQ-M30**：按下列顺序判定。其中：

- `DEFAULT_SHEET_NAME = "Sheet1"`；`sheetNameOf(raw) = (raw.name 满足 isName ? raw.name : "Sheet1")`，即新表在模型中的名字；
- "名字被占用"指存在一张 id 不同、`props.name` 是字符串且 `foldName(props.name) === foldName(name)` 的表（不区分大小写，INV-M4，REQ-M49，R3T-6）。例：有表 "Plan" 时，把另一张表改名为 "PLAN" 被拒绝，把它自己改名为 "PLAN" 不被拒绝。每张表的名字只折叠一次，按它的属性对象记住，在读入或建出状态时折叠（REQ-M54），属性里的名字变了就重新折叠（REQ-M46）；
- "有其他可见表"指存在一张 id 不同且可见的表。

1. `book.set` → `null`。
2. `sheet.insert`：
   - id 已存在 → `sheet id already exists`；
   - `index > |order|` → `sheet index out of range`；
   - `sheetNameOf(raw)` 被占用 → `sheet name already in use`（通过 `validateOp` 的 `raw` 总有合法名字，所以就是 `raw.name`；03 T-P3 用同一个函数，R2T-1）；
   - 否则 `null`。
3. 不带 `sheet` 的 `opaque` / `exclusive` → `null`。
4. `op.sheet` 不存在 → `sheet does not exist`。
5. 其余情况按类型判定：

| `t` | 条件（按顺序） | 失败说明 |
|---|---|---|
| `cells.set` | 按行键顺序：行 `< rowCount`；该行的每个列 `< colCount` | `row out of range` / `column out of range` |
| `rows.set` / `cols.set` | 每个下标 `< rowCount`（`< colCount`） | `row out of range` / `column out of range` |
| `merges.add` | 先依次对每个矩形：面积 ≥ 2；`r1 < rowCount ∧ c1 < colCount`。然后：没有矩形与现有合并相交；矩形彼此不相交（REQ-M37，判断方法见 REQ-M44）。后两条在 `tryApplyOps` 里排在上限之后（REQ-M45） | `merge must cover at least two cells` / `merge out of range` / `merge overlaps an existing merge` / `merges in one op overlap` |
| `merges.remove` | 依次对每个矩形：等于某个现有合并；不等于前面的矩形 | `merge does not exist` / `duplicate merge in one op` |
| `rows.insert` | `at ≤ rowCount ∧ rowCount + n ≤ MAX_INDEX` | `row insert out of range` |
| `cols.insert` | `at ≤ colCount ∧ colCount + n ≤ MAX_INDEX` | `column insert out of range` |
| `rows.remove` / `cols.remove` | `at + n ≤ rowCount`（`colCount`） | `row removal out of range` / `column removal out of range` |
| `rows.move` / `cols.move` | `from + n ≤ count ∧ to ≤ count` | `row move out of range` / `column move out of range` |
| `sheet.remove` | `order.indexOf(sheet) = index`；`order.length ≥ 2`；有其他可见表 | `sheet index does not match its position` / `cannot remove the last sheet` / `cannot remove the last visible sheet` |
| `sheet.move` | `to ≤ order.length − 1` | `sheet index out of range` |
| `sheet.set` | `props.name` 是字符串时，名字不被占用；`isHiddenValue(props.hidden)` 时，有其他可见表 | `sheet name already in use` / `cannot hide the last visible sheet` |
| `opaque` / `exclusive`（带 `sheet`） | 无 | — |

> 依据：
> - 表列表的下标必须与实际位置一致，否则 T-L1/T-L2 会按错误的位置调整，副本因此分叉（R1T-7）。
> - 除 `sheet.insert` 外，操作要求目标表存在。否则"对不存在的表的空操作"与"插入同 id 的表"并发时，副本会分叉（R1T-8）。
> - 下标受 `rowCount` / `colCount` 约束（R1T-10）。
> - "至少一张可见表"是 Univer 能表示的状态的条件：隐藏或删除最后一张可见表时，Univer 抛异常（R1P-21）。

**REQ-M31 `precheckOps(book, ops)`**：在 `book` 的副本上依次执行 `precheck` 和 `applyOp`。

- 遇到失败时返回第一个失败，格式为 `ops[<i>] (<t>): <说明>`；
- 全部通过时返回 `null`；
- `book` 不变。

**REQ-M44 矩形的相交判断**（`intersectingFlags`，`struct.ts`）：`merges.add` 的 `precheck` 与应用（§4.6）、提取（REQ-M22 的重叠合并）、转换（03 T-M2、T-M3）都要知道一组矩形里哪些与另一组的某个相交，或与本组的另一个相交。

- **代价**：O((m + n) · log(m + n))，m、n 是两组的矩形数，与矩形的顺序、行列的位置和跨度无关；
- **两组之间**（`crossFlags`）：按 `r0` 扫描较大的一组一次（已按 `r0` 排好时不再排序），较小一组的列在它的每个 `c0` 与 `c1 + 1` 处切成列段，列段上用一棵区间取最大值的线段树：标记较小组时，按 `r1` 依次放入 `r0 ≤ r1` 的大组矩形（以 `r1` 为值），查询列段上的最大值是否 ≥ `r0`；标记较大组时反过来；
- **一组之内**：按 `r0` 扫描，以 `c0` 排序的两个列集合（开着的与已结束的）查找；
- 排序都是基数排序（键是小于 2^31 的整数）。`struct.test.ts` 在 3 000 个随机用例（跨度到 7 万、下标到 `MAX_INDEX`、有序与无序）上与两两比较的结果逐个对照。

> 依据：第六轮之前两组之间的扫描在矩形按随机顺序、落在随机列上时每个单位约 1.6 µs：100 万个合并（每行一个，列随机）上的一个 `merges.add` 要 7 s，是 §8 标定的最坏形状每单位代价的 6 倍；而且 `precheck` 排在工作量检查之前，被预算拒绝的变更集也要付这个代价（R6T-A5，第六轮 OT 评审 A）。转换一侧，T-M2、T-M3 在同样的矩形上每单位约 1.9 个标尺，超过 05 REQ-P35 的 K = 1.5（R6T-A2）。现在这些形状每单位 0.9 个标尺（应用）、0.2–0.5 个标尺（转换）。


## 8. 文档规模上限（`limitCheck`）

**LIM-13**（与 10 的"文档规模上限"同号，本节给出判定方法）。

常量：

- `MAX_ROWS = 1 048 576`
- `MAX_COLS = 16 384`
- `MAX_SHEETS = 256`
- `MAX_APPLY_WORK = 4 000 000`
- `MAX_MERGE_WEIGHT = 1 048 576`（2^20），`MERGE_ROW_WEIGHT = 8`（REQ-M55）

`limitCheck(book, op, usage?)` 由服务端在 `precheck` 之外、对每个将要提交的操作执行，作为 `tryApplyOps` 的 `extra`（06）：

| `t` | 拒绝条件（目标表存在时） | 说明 |
|---|---|---|
| `rows.insert` | `rowCount + n > MAX_ROWS`；之后（工作量之后）：插入使表的合并的权重增加且超过 `MAX_MERGE_WEIGHT`（REQ-M55） | `too many rows` / `too many merged cells` |
| `cols.insert` | `colCount + n > MAX_COLS`；之后同上 | `too many columns` / `too many merged cells` |
| `rows.remove` | `rowCount − n < 1` | `a sheet must keep at least one row` |
| `cols.remove` | `colCount − n < 1` | `a sheet must keep at least one column` |
| `sheet.insert` | 按顺序：<ol><li>`order.length ≥ MAX_SHEETS`</li><li>`raw.rowCount` 是数，且 `< 1` 或 `> MAX_ROWS`</li><li>`raw.columnCount` 是数，且 `< 1` 或 `> MAX_COLS`</li><li>`raw.mergeData` 的权重 `> MAX_MERGE_WEIGHT`（REQ-M55）</li></ol> | 依次为 `too many sheets` / `sheet row count out of range` / `sheet column count out of range` / `too many merged cells` |
| `merges.add` | （工作量之后）矩形使表的合并的权重增加且超过 `MAX_MERGE_WEIGHT`（REQ-M55） | `too many merged cells` |
| 其他 | 不限制 | — |

- 行列操作的目标表不存在时，返回 `null`，由 `precheck` 拒绝。
- 这些上限**不是** 03 T-2 意义上的前置条件：两个并发操作可以各自满足上限、合起来却超出。这时后到的那个在服务端被拒绝（`APPLY_FAILED`，05）。
- 上限只判操作，不判状态：提取（§3）保留 `MAX_INDEX` 以内的行列数和任意多个表。由超出上限的工作簿创建的文档照常可编辑（单元格、删除、移动、合并、表属性），但不能再变大：在超出的表里插入行列被拒绝（`too many rows` / `too many columns`），这张表按原样再插入一次（复制）被拒绝（`sheet row count out of range`），表数不少于 `MAX_SHEETS` 时插入表被拒绝（QB4）。检查：`tryapply.test.ts` 的 QB4 用例。合并的权重同样（REQ-M56）。

**变更集的工作量**：给了 `usage`（`tryApplyOps` 为每次调用给一个 `{work: 0}`）时，表中的检查都通过之后，再检查工作量：

```
applyWork(book, op, cap = ∞):                          // 应用 op 要访问的存储条目数，只取决于状态
    行结构操作：      cells 的行数 + rows 的条目数 + 合并数
    列结构操作：      所有单元格数 + cols 的条目数 + 合并数；数到单元格数超过 cap 即停，返回这时的数（REQ-M45）
    merges.add/remove：合并数 + |rects|
    sheet.insert / sheet.move：表数 |order|（REQ-M46）
    sheet.remove：表数 |order| + 指纹链数 |opaque|（REQ-M46，R7T-A2）
    sheet.set：props.name 是字符串，或 isHiddenValue(props.hidden) 时为 |order|，否则 0（REQ-M46）
    其他操作，或目标表不存在：0
copyWork(book, op, copied, whole)：                   // 写时复制要复制的条目数，取决于状态和变更集已有的操作（REQ-M48、REQ-M51）
limitCheck 在表中的尺寸检查之后：
    给了 usage 时：
        cap = usage.work > 0 ? max(0, MAX_APPLY_WORK − usage.work) : ∞     // 第一个有代价的操作数全（第十轮，R10T-A1）
        cost = applyWork(book, op, cap) + copyWork(book, op, usage.copied, usage.book)
        usage.work > 0 且 usage.work + cost > MAX_APPLY_WORK → "too many cells, rows and merges moved by one changeset"
        否则 usage.work += cost
    返回 mergeLimit(book, op)                                         // 合并的权重（REQ-M55），给不给 usage 都查
```

- 第一个有代价的操作总被接受，所以一个变更集的工作量不超过 `MAX_APPLY_WORK` 加一个操作的代价。它的工作量数全，不以预算为界：`usage.work` 是它真实的工作量，可以比 `MAX_APPLY_WORK` 大（这时以后的每个操作都被拒绝，没有代价的也是：`usage.work + 0` 已经大于 `MAX_APPLY_WORK`；恰好等于时没有代价的操作仍被接受。第十一轮评审 A 的 QA4：这里原来写"以后每个有代价的操作"，`tryapply.test.ts` 的 "QA4 (round 11)" 钉住两种情形）。第十轮之前它也以 `MAX_APPLY_WORK` 为界（数到超过就停），判定相同（超过预算的第一个操作之后反正拒绝其余的），但记下的 `W` 不是它的工作量：100 万行、每行 4 格的表上的一个 `cols.insert` 移动 4 194 304 格，记 4 000 005（第十轮评审 A 的 QA1）。
- 列结构操作数单元格时以剩余的预算为界：超过之后它和以后的操作反正都被拒绝，确切的数不改变判定，所以一个被拒绝的操作只数到剩余预算为止（REQ-M45）。数过的行不在 `W` 里，是 REQ-M47 的 `V`：每行至少一格，所以至多 `MAX_APPLY_WORK − W + 1` 行。
- 是否拒绝只取决于状态和变更集，所以服务端的判定可以重放；拒绝时变更集整体不生效（REQ-S5）。
- 不给 `usage` 时没有这项检查：日志重放（`tryApplyOps(model, ops)`，不带 `extra`）重放的都是曾被接受的变更集。
- 例：一张表存了 20 万个单元格，一个变更集含 2000 个 `cols.insert`，每个要移动全部单元格。第 0–18 个被接受，第 19 个被拒绝（`MAX_APPLY_WORK / 200 000 = 20`，但第一个还付复制表映射的 1 个单位，REQ-M51：第 19 个使总量到 19 × 200 000 + 1 + 200 000 = 4 000 001，超出；没有这 1 个单位，第 19 个恰好用满 `MAX_APPLY_WORK`、仍被接受。`tryapply.test.ts` 的 "a changeset whose column operations would move too many cells is turned down, at a position fixed by the state" 钉住 19。第二轮规范评审 SR2-A3：这里原来写"第 0–19 个被接受，第 20 个被拒绝……不改变这个位置"）。

> 依据：
> - 第 1 版没有这项限制。上例要做 4 亿次单元格移动，在服务端单线程上占用 12 秒以上，期间不处理其他消息（R2T-6）。05 的 `MAX_OPS_PER_CHANGESET` 与 `MAX_CELLS_PER_CHANGESET` 只限制变更集本身的大小，不限制它在已有状态上引起的工作量。
> - **标定**（2026-12-07，R3T-3）：`MAX_APPLY_WORK` 取"最坏的被接受变更集约占 1 秒"。脚本 `.review-scratch/r3-ot-fix/calibrate.ts` 对每种操作构造一个状态和一个总工作量刚好在预算内的变更集，计时 `tryApplyOps(S, ops, limitCheck)`。机器：Apple M3（8 核），Node v24.13.0；共享机器，运行时 1 分钟平均负载 4.5–5.1（没有空闲的时段）。每个工作量单位的代价（5 次中最好 / 中位，单位 ns）：
>
>   | 场景 | ns/单位 | 一个预算（400 万） |
>   |---|---|---|
>   | `cols.insert`，100 万行、每行 1 格（最坏） | 252 / 305 | 1.01 s / 1.22 s |
>   | `cols.insert`，10 万行、每行 1 格 | 134 / 146 | 0.54 s |
>   | `cols.remove` / `cols.move`，10 万行、每行 2 格 | 92 / 97 | 0.37–0.39 s |
>   | `rows.insert`，100 万行；`rows.move`，100 万行加 100 万个行属性 | 78 / 82 | 0.31–0.33 s |
>   | `cols.insert`，1000 行、每行 200 格 | 31 | 0.12 s |
>   | `rows.insert` / `cols.insert`，10 万个合并 | 41 / 32 | 0.16 / 0.13 s |
>   | `merges.add`，10 万个合并上每次 1 个矩形；1 万个合并上每次 1 万个矩形 | 23 / 62 | 0.09 / 0.23 s |
>   | `merges.remove`，10 万个合并上每次 1 个 / 1000 个矩形 | 3.6 / 6.5 | 0.01–0.03 s |
>
>   最坏的形状是"每行一格"的列操作：每个单元格的移动要另建一个行映射。旧的 2000 万在这个形状上是 5.2 s（最好），所以降到 400 万；公式与权重不变，因为在标定后的预算下，其余每种操作都在最坏者之内，`merges.remove` 改为二分查找后（REQ-M37）也不再是例外（第 3 版评审实测改前的 `merges.remove` 每单位约 276 ns，是单元格移动的 2 倍，一个旧预算 5.5 s）。
> - 第六轮评审 A 发现标定之外的三种形状（R6T-A4、R6T-A5）：按名字找表、合并在随机列上的 `merges.add`、写时复制。它们由 REQ-M44、REQ-M46、REQ-M48 处理，代价由 REQ-M47 写明并测试。"约 1 秒"是上面那台机器在那时的负载下的数：最坏的形状受内存限制，负载更高时更慢（第六轮与整个 OT 测试目录并行运行时每单位约 0.5 µs，一个预算约 2 s），所以 REQ-M47 以标尺写上界，不以秒写。

**REQ-M45 先查上限，再做随状态增长的检查**：

- `tryApplyOps` 对每个操作依次执行：`precheck` 中代价以操作本身的大小和表数为界的部分（`precheckBounded`）、`extra`（服务端是 `limitCheck`）、`precheck` 中随合并数增长的部分（`precheckMerges`：与现有合并相交、彼此相交，REQ-M44）。`precheck(book, op) = precheckBounded(book, op) ?? precheckMerges(book, op)`，单独调用时说明与以前相同。
- 所以一个被工作量拒绝的 `merges.add` 不付相交检查的代价，被拒绝的变更集至多付它接受的操作的工作量，加上被拒绝的那个操作的大小与表数；被拒绝的是列结构操作时，再加它数过的行数（至多剩余的预算加一行，REQ-M47 的 `V`，第十轮 R10T-A1）。
- 判定的位置与以前相同；一个操作同时与合并相交又超出上限时，说明是上限的说明（第六轮之前是 `merge overlaps an existing merge`）。
- `limitCheck` 自己的次序：表中的尺寸检查（代价以操作的大小为界，`sheet.insert` 的合并的权重在这里）、工作量、合并的权重（REQ-M55，第 8 版）。权重读这张表的合并，所以排在工作量之后：被预算拒绝的操作不读它们；被权重拒绝的操作已经通过了预算，它的工作量已经记入（REQ-M47 的 `W`）。
- 列结构操作的 `applyWork` 以剩余的预算为界（见上面的伪代码），理由相同。
- **测试**：`tryapply.test.ts`（"REQ-M45"）；`tryApplyOps` 与参考实现（逐表深拷贝、`naive`）比较判定、说明与状态时，参考实现按同样的顺序检查。

**REQ-M46 表列表上的操作**：

- `sheet.insert`、`sheet.remove`、`sheet.move`，以及改名或隐藏表的 `sheet.set`，在 `precheck` 里查看每张表（名字是否被占用、是否还有别的可见表）或移动表的列表，代价随表数增长。它们的 `applyWork` 是表数 `|order|`（见上面的伪代码），计入变更集的工作量。`MAX_SHEETS` 只限制插入，提取保留任意多张表（LIM-13），所以表数不由上限给出。
- `sheet.remove` 还要查看每条指纹链，删去这张表的（§4.8）：它的 `applyWork` 是 `|order| + |opaque|`（R7T-A2）。指纹链数只受状态大小的限制：64 个登记的族在 255 张表上可以有 16 639 条。
- 名字比较不区分大小写（INV-M4）：每张表的名字只折叠一次（REQ-M49），在读入或建出状态时，按属性对象记住（REQ-M30、REQ-M54）。
- **测试**：`tryapply.test.ts`（"REQ-M46"，"R7T-A2 / REQ-M51 / REQ-M46"）。

> 依据：第六轮之前这些操作的 `applyWork` 为 0，`precheck` 每次把每张表的名字转换一次小写。V8 对 U+0130、U+03A3 这类字符走 ICU 的慢路径（每个码元 15–21 ns）：256 张名字为 255 个 U+0130 的表上，2 000 个改名要 2.3 s，不计入任何预算（R6T-A4，第六轮 OT 评审 A）。现在 1 000 个这样的改名约 20 ms（每个字符约 1.5 个标尺，约为 REQ-M47 陈述的 0.1），256 张表时每个改名计 256 个单位。

**REQ-M47 一次提交的应用代价**：

- **陈述**：`tryApplyOps(S, C, limitCheck)` 的 CPU 时间不超过 `y × (16 × (W + R + 2) + 4 × V + 2 × |C| + 2 × M)`。其中 `y` 是 05 §14 的标尺（REQ-P35，每单位的纳秒数），`W` 是预算对它接受的操作记下的工作量（`applyWork` 与 `copyWork` 之和；第一个有代价的操作照实记下，§8；通过了预算、之后被合并的权重拒绝的那个操作也已记下，它的权重检查至多读两遍这张表的合并（`addedWeight` 一遍，加的权重不是 0 时求和再一遍），`applyWork` 为它们记了每个合并一个单位，每遍每个合并一次比较或一次乘加，在每单位 16 的系数之内，REQ-M55），`R` 是调用拒绝一个操作时那个操作遇到的状态的表数 `|sheets|`（全部接受时为 0），`V` 是调用以预算拒绝一个列结构操作时那个操作数过的行数（§8：数到单元格数超过剩余的预算为止；别的情形为 0），`|C|` 是变更集的 JSON 文本的字符数，`M` 是变更集里 `opaque` 与 `exclusive` 操作的 `muts` 的 JSON 文本的字符数之和（没有这两种操作时为 0，总有 `M ≤ |C|`；第十一轮，下面的"指纹链的哈希"），`+ 2` 是每次调用的两个单位（下下点）。对任何由 02 的函数读入或建出的状态都成立（REQ-M54；宿主自己建的状态见 LIM-132），也对任何行号、列号的选择（REQ-M50），也对一次调用是这个状态上的第一次调用。系数是测出来的（下面的实测，单张 100 万行的表）：受内存限制的形状（每行新建一个对象）每单位的代价随进程的活堆增长，标尺不随；它也随机器上同时在做的别的事而变，负载平均数预言不了它（第十轮处置负载 7–14 下 10.3–11.7，负载 19–73 的两次最后运行里 8.9–9.6）；更大的堆上它可以超过陈述，第十轮处置在 420 万行的表上测得至多约 1.3 倍（10 LIM-156）。
- **被拒绝的操作（`R`，第九轮 OT 处置，R9T-A1）**：REQ-M45 让 `precheckBounded` 先于预算运行，被拒绝的操作不计入 `W`；而 `sheet.insert`、`sheet.remove`、改名或隐藏表的 `sheet.set` 在被拒绝之前查看每张表（名字是否被占用、是否还有别的可见表），这与表数成正比（REQ-M45 写的"被拒绝的那个操作的大小与表数"）。第九轮之前式子里没有这一项：预热之后被拒绝的改名在 255 张表上是陈述的 1.38 倍，2 000 张表上 9.96 倍（第九轮评审 A）。现在经真实的房间：2 000 张表上打开之后第一个被拒绝的改名 0.18，再来一次 0.09（`fold.r9ot.test.ts`）。默认上限下 `R ≤ 256`（`MAX_SHEETS`），多出的只来自提取，一次至多 `y × 16 × |sheets|`。
- **被预算拒绝的列操作（`V`，第十轮 OT 处置，R10T-A1）**：列结构操作数单元格数到超过剩余的预算才被拒绝（§8），这一段不在 `W` 里（被拒绝的操作不计），也不在 `R` 里。一个很小的第一个操作之后剩余的预算几乎是整个预算，所以 1 048 576 行 × 4 格的表上被拒绝的 `cols.insert` 数 100 万行（约 25–90 ms），第十轮之前是陈述的 1 404–1 728 倍（第十轮评审 A 的 a1），被拒绝的提交可以原样重发。`V ≤ MAX_APPLY_WORK − W + 1`（每行至少一格），所以加上 `4 × V` 之后每次提交的上界只多 4 个标尺（下下点）。系数 4：评审 A 在逐行建的状态上量到每行约 0.4 个标尺；经真实的房间，在 `Room.create` 规范化之后的状态上第一次这样的调用每行 1.7 个（约 90 ns），之后 0.7–1.0 个（`.review-scratch/r10-ot-fix/a1-room.test.ts`，负载约 9）。为什么不让每张表记住单元格数、O(1) 读出：矩阵是可变的 `IndexMap`，宿主与测试直接写它，记住的数只有每一处写都经过 `applyOp` 时才对，错了就是判定的分叉；有上界的计数更安全。
- **指纹链的哈希（`M`，第十一轮 OT 处置，R11T-A2）**：应用 `opaque` 与 `exclusive` 把指纹链换成 `hashStr(旧值 | canon(muts))`（§4.1）。`canon` 给每个对象的键排序，代价比键数增长得快：接近一帧的、一个有很多两个 CJK 字符的键（V8 里是双字节的字符串，第十轮的 QA3）的对象作 `params` 时，应用每字符约 2.15 个标尺，是第十一轮之前的陈述的 1.07–1.36 倍（第十一轮评审 A 1.357，协调者复测 1.16，处置时 1.07–1.12）。处置量了 13 种接近一帧的 `muts`（`.review-scratch/r11-ot-fix/probes/opaque-canon.test.ts`，负载约 8）：三字符的键 1.39，一个元素是一个 CJK 键的对象的数组 0.71–0.84，细的深嵌套 0.50–0.93，很长的数组、长字符串、要转义的字符串、很多小的 mut 0.05–0.57 个标尺每字符；第一次调用（刚解析的文本）与之后的相同。链的值是规则的一部分（两端的链要相同），`canon` 的排序省不掉，所以改的是陈述：`2 × M` 让测得最贵的形状在陈述的 0.54–0.60（`apply.cost.test.ts`），经真实的房间 0.75（`server/test/validate.r11ot.test.ts`，每字符 3.0 个标尺，负载约 10）。文字组的写入（`patchCell` 的 `normTextGroup`）与带样式的 `sheet.insert` 在第十一轮之前也越过了陈述（2.08–2.26 倍、2.83 倍，第十一轮评审 A）：它们的 `canon` 文本与重复的复制随 R11T-A1 去掉了，现在在原来的陈述之内（文字组 0.39–0.58，经房间 0.66；`sheet.insert` 0.05–0.07），没有加项。`sheet.insert` 便宜的原因：应用时 `applyOp` 再提取一次 `raw`（`extractSheet`，没有缓存），提取里一遍的 `normStyle` 只走一份颜色（R11T-A1）；第十一轮这里写的"它用校验时提取的结果"不对，代码里没有这样的结果（第十二轮评审 A 的 QA4；一行的自定义数据很大的 `sheet.insert` 应用时付一次真实的提取，评审 A 经房间量到 0.51）。
- **每次调用的固定代价**：调用本身在接受第一个操作之前不做随状态增长的事（REQ-M51）；剩下的固定代价预热后约 80 ns（空变更集 `[]`），而在刚读回的状态上的第一次调用（房间打开文档或读回快照之后的第一个提交，状态的对象都不在处理器的缓存里）要 0.36–0.62 µs（`[]`，7–13 个标尺），超过 `2 × |C|`（`[]` 是 4 个标尺）：第八轮评审 A 测得 480 ns，是没有常数项的陈述的 2.4 倍（QA1）。所以陈述给每次调用 2 个单位（32 个标尺）。第八轮之前这里写的是"没有不随 `W`、`|C|` 增长的项，固定代价约 70 ns"，只量了预热之后。
- **代码的预热不在陈述之内**（第九轮评审 A 的 QA5）：陈述对的是 V8 已经编译过的代码。进程里第一次走一条路径时引擎先解释执行再编译它，这一次比陈述慢（`server/test/seed.r8.test.ts` 打印而不检查的第一次运行：1 900 个同桶行号上的 `cols.insert` 是陈述的 1.14–1.24 倍）；它每个进程每条路径只有一次，不随状态与提交增长，测试取预热后的测量。"第一次调用"说的是刚读入的**状态**上的第一次调用（对象不在处理器的缓存里，名字的折叠，REQ-M54），那是陈述之内的。`apply.cost.test.ts` 的主循环丢掉每个形状的第一次运行（第十一轮评审 A 的 QA5）：那一次同时是代码的预热，分不开；刚读入的状态上的第一次调用由"刚读回的状态"一节（50 个状态上各一次）与 REQ-M54 的测试量，它们不丢第一次。受内存限制的大形状（100 万行的 `cols.insert`）在刚建的状态上的第一次调用没有单独检查：评审 A 量到四张编辑散开的这样的表第一次 1.10 倍、之后 0.99 倍（10 LIM-156）。
- **每次提交的上界**：默认上限下 `W ≤ MAX_APPLY_WORK +` 第一个操作的工作量，`R ≤ |sheets|`；服务端应用的是转换之后的条目，它的 JSON 文本不超过 `MAX_FRAME_CHARS`（05 REQ-P27；服务端不检查 `MAX_CHANGESET_CHARS`），`M` 不超过它，所以一次提交的应用至多 `y × (16 × (4 000 000 + 第一个操作的工作量 + R + 2) + 2 × 4 194 304 + 2 × 4 194 304)`（`R` 在默认上限下至多 256，即至多约 0.2 ms）。标尺 45–55 ns 时，第一个操作之外约 3.6–4.4 s（第十一轮加 `M` 之前约 3.3–4.0 s）。第一个操作的工作量只受状态大小的限制（它总被接受，R3T-7），第十轮起 `W` 照实含它（§8，第十轮评审 A 的 QA1）。被预算拒绝的列操作的 `4 × V` 与 `16 × W` 合起来至多 `16 × (MAX_APPLY_WORK + 第一个操作的工作量) + 4`，所以 `V` 只让这个上界多 4 个标尺。这个上界与 05 §14 的转换上界一起写在 05 §14。
- **测试**：`apply.cost.test.ts` 逐个形状测量，要求不超过上面的陈述：§8 标定的最坏形状（100 万行、每行一格上的 `cols.insert`）与它的邻居、被预算拒绝的 50 个 `cols.insert`、写时复制的三种复制（REQ-M48）及其被拒绝的变更集、20 万格的粘贴、评审 A 的形状（随机列上的合并：10 万个合并上被接受的 `merges.add`，40 个这样的操作里第 40 个被预算拒绝；25 万与 100 万个合并已经超过合并的权重的界，那里的 `merges.add` 与 6 个这样的操作的第一个被它拒绝，第 8 版之前它们被接受、被预算拒绝，REQ-M55、REQ-M56；100 万个合并上的 `merges.remove`；256 张长名字的表上的 1 000 个改名，ASCII、U+0130、U+03A3；200 个 `sheet.insert`；1 000 次隐藏与显示）；第七轮评审 A 的形状：255 张表、16 639 条指纹链上的 `book.set`、一格修改、`opaque`、`sheet.remove` 与被预算拒绝的 1 000 对 `sheet.insert` / `sheet.remove`（R7T-A2，REQ-M51），评审选出的、在 V8 的哈希表里落进同一个桶的 1 900 个行号上的 7 种形状，与同样多的随机行号比（R7T-A1，REQ-M50）；第八轮评审 A 的形状：很多操作反复写同一个已经复制过的结构（16 639 条链上 200 个 `opaque`，一行 16 000 格里 500 个一格修改，20 万行上 100 个一格修改，20 万个行属性上 100 个行高，R8T-A3，REQ-M48），与 50 个刚读回的状态上各一次的第一次调用（`[]`、`book.set`、一格修改、`tabColor`，QA1）；第九轮评审 A 的形状（R9T-A1）：刚读入的状态上第一次查看名字的调用，见 REQ-M54 的测试；第十轮评审 A 的形状：100 万行、每行 4 格的表上先一个标签颜色或一个行高、再一个被预算拒绝的 `cols.insert`（R10T-A1，陈述含 `V`）与单独一个被接受的 `cols.insert`（`W` 是每一格，QA1），接近一帧的 `sheet.insert`、它的一行的自定义数据是一个有很多三字符键或两个 CJK 字符的键的对象（R10T-A3）；第十一轮评审 A 的形状（R11T-A2）：`keyshapes.ts` 的 `STYLE_PLACES` 里被接受的每个位置一帧（`cells.set` 的背景色、边框颜色、带自己颜色的装饰、规范形的文字组，`sheet.insert` 与 `rows.set` 的规范形样式，`opaque` 与 `exclusive` 的 `params`），颜色或 `params` 是一个有很多两个 CJK 字符的键的对象，规范形的文字组、样式与 `params` 另用三字符的键，陈述含 `M`；`server/test/validate.r11ot.test.ts` 经真实的房间量其中三个（规范形的文字组、规范形样式的 `sheet.insert`、`opaque`），房间与会话的应用都不超过陈述。CPU 时间是本线程的，每个形状取预热后的最好一次（几微秒的调用成批计时：线程的时钟以微秒计），与它前后测的较快的标尺比；比值越过 0.8 的形状在一次完整的回收之后再量，至多三次，取最好的一次（第十轮：协调者在负载约 39 的一次整个单元项目的运行里见到这个测试失败一次，单独跑 6 次都通过；再量不改变陈述，只让一次被别的进程拖慢的测量不定结论）。
- **成本测试看不见什么**（第十二轮评审 A 的 QA5、评审 B 的 QB6）：一个形状的结论是预热之后的几次与至多三次再量里最好的一次，再量在一次完整的回收之后，而房间里的真实调用紧跟着一帧的 `JSON.parse`、不做回收（经房间的第一轮与最好一轮之比：应用 1.00–1.17，校验 1.00–1.38，评审 A）。所以真实代价在陈述的 1.0–1.1 倍、回收之后在 1.0 以下的形状能通过；评审 A 没有找到这样的形状。另一边，测得最贵的形状离陈述还有约 1.5–2.5 倍，同一形状两次运行之间相差可到 0.1，所以小于约 1.5–2.5 倍的回退（例如多走一遍颜色，评审 B 的 CS2、CS5）不会使测试失败；回到上一轮的代码形状（2–4 倍）会（评审 A 的 R12MA1、评审 B 的 CS1、CS3、CS4）。成本测试守的是陈述，不是今天的代价：陈述之内的回退不是它们的事。
- **实测**（2026-12-08，同 §8 的机器，Node v24.13.0，标尺 45–48 ns）。每单位的标尺数随负载变：最坏的形状每行新建一个映射，受内存限制，标尺不受，所以与整个 OT 测试目录并行运行（20 个文件，1 分钟平均负载 10–14）时它从 6.4–6.9 升到 10.2。系数 16 是按并行时的值留出余量取的（第一版取 10，并行运行时这个形状是陈述的 1.02 倍）：

  | 形状 | 每单位（标尺），单独 / 并行 | 对陈述的比值（两者中较大的） |
  |---|---|---|
  | `cols.insert`，100 万行、每行 1 格（§8 的最坏） | 6.4–6.9 / 10.2 | 0.64 |
  | 50 个 `cols.insert`，10 万行、每行 1 格，第 41 个被拒绝 | 2.7–3.0 / 3.9 | 0.24 |
  | `rows.insert`，100 万行 | 1.6–1.7 / 2.7 | 0.17 |
  | 写时复制：100 万行上的一格、100 万个行属性上的一个行高、122 行 × 16 000 格里每行一格 | 0.9–1.9 / 0.9–3.0 | ≤ 0.19 |
  | 随机列上 25 万 / 100 万个合并的 `merges.add`，被拒绝的 6 个 | 0.86–0.90 / 0.90–0.99 | ≤ 0.07 |
  | 256 张表上 1 000 个改名（U+0130 最贵） | 0.8–1.9 / 0.9–1.7 | ≤ 0.11 |
  | 255 张表、16 639 条链上的 `book.set`、一格修改、`opaque`、`sheet.remove`、1 000 对插入与删除（2026-12-09，R7T-A2） | 0.5–1.3（`book.set` 不记单位，5.6 个标尺） | ≤ 0.08 |
  | 评审 A 选出的 1 900 个同桶行号上的 7 种形状（2026-12-09，R7T-A1） | 与随机行号的 0.5–1.1 倍 | ≤ 0.18 |
  | 100 万行 × 4 格上一个小操作之后被预算拒绝的 `cols.insert`（`V` 100 万）；单独被接受的（`W` 4 194 305）（2026-12-11，R10T-A1，负载约 7） | 每行 0.6–0.7；每单位 3.1 | 0.16–0.17；0.20 |
  | 接近一帧的 `sheet.insert`，一行的自定义数据是很多三字符键 / 两个 CJK 字符的键的对象（2026-12-11，R10T-A3） | 每字符 0.8–0.9（`W` 3） | 0.40 / 0.46（改前 2.45 / 4.23） |
  | 接近一帧的样式与 `muts`，颜色或 `params` 是很多两个 CJK 字符 / 三字符的键的对象（2026-12-12，R11T-A2，负载约 10）：`cells.set` 的背景色、边框颜色、带自己颜色的装饰；规范形的文字组；规范形样式的 `sheet.insert`；`rows.set`；`opaque` 与 `exclusive` | 每字符 0.72–0.73；1.11 / 0.78；0.14 / 0.10；0.51 / 0.36；2.39 / 1.41–1.51 | 0.36–0.37；0.56 / 0.39；0.07 / 0.05；0.26 / 0.18；0.60 / 0.35–0.38（处置的最后一次运行，负载约 15：0.46–0.49；0.85 / 0.52；0.08；0.32 / 0.26；0.72–0.80 / 0.46–0.53）（改前，经房间：文字组 1.67、`sheet.insert` 2.21；`opaque` 与 `exclusive` 对没有 `M` 的陈述 1.07–1.36） |
| QA2（2026-12-11，每次之前一次完整回收）：提取来的 420 万行、每行一格（多于 `MAX_ROWS`）上被预算拒绝的 `cols.insert`（`V` 400 万）；单独被接受的（`W` 420 万，负载 8–10）；四张各 100 万行一格的表上被接受的（负载 40–55） | 每行 0.6–0.7；每单位 14.2–15.4，单独一次 20.1；11.9–13.6 | 0.15–0.21；0.89–1.03，单独一次 1.26；0.74–1.11（LIM-156） |

  改前（同一测试，系数为 10 时，改前的代码）：写时复制的三种形状 230–15 700 倍于陈述，随机列上的 `merges.add` 2.3–3.2 倍，U+0130 名字的改名 38 倍。第七轮改前（系数 16）：R7T-A2 的形状 1.02–267 倍于陈述（`book.set` 267、一格修改 141、`opaque` 148、`sheet.remove` 7.5），R7T-A1 的同桶行号 1.54–3.26 倍于陈述、随机行号的 3.7–39.6 倍。

**REQ-M48 写时复制计入工作量**（`copyWork`，`validate.ts`）：

- 写时复制（§9）第一次写一张表的单元格时复制它的行映射（有单元格的行数），第一次写一行时复制这一行（行内的单元格数），第一次写行（列）属性时复制这张表的行（列）属性映射。这些代价随状态增长，不随操作增长。
- `limitCheck` 把它们计入工作量：`copyWork(book, op, copied)` 按下面的规则算，`copied`（`usage.copied`）按表记下这个变更集已经付过的：
  - `cells.set`：这张表第一次时加上它有单元格的行数；每个被写的行，自上一次这张表上的结构操作以来第一次时，加上这一行的单元格数（结构操作移动或重建行，之后再写要重新付）；
  - `rows.set` / `cols.set`：这张表第一次时加上它的行（列）属性条目数；
  - `sheet.remove`：忘掉这张表的记录；其他操作为 0；
  - 另加工作簿一级的复制（表映射、表列表、指纹链），见 REQ-M51。
- 这只取决于状态和变更集，不取决于写时复制的实现，所以逐表深拷贝的参考实现得到相同的判定。它不少于实际复制的条目数：结构操作或新建的表让实际的复制更少，这里不减。
- **只复制一次**：写时复制（§9）在一个变更集里对每个结构（表映射、表列表、指纹链、一张表、它的行映射、一行、行或列属性）至多复制一次，之后的操作写那份副本；`copyWork` 对每个结构只计一次，正以此为前提（第八轮，R8T-A3：每次写都复制时，反复写同一结构的变更集是陈述的 7–18 倍，测试原来看不出）。
- **测试**：`tryapply.test.ts`（"REQ-M48"；"R8T-A3"：8 种结构，每个变更集的后续操作遇到的都是第一个操作做的那份副本，结果里也是它），`apply.cost.test.ts`（含 R8T-A3 的四种反复写的形状）。

> 依据：§9 的写时复制让一格修改的代价与表的大小基本无关，例外是第一次写一张表时复制行映射：100 万行、每行一格的表上一格修改约 75 ms，变更集里有几张这样的表就付几次，都不计入 `MAX_APPLY_WORK`；一行有 16 000 格时，在 122 行里各改一格要复制 200 万格（约 80 ms）。按"每单位工作量"的标定，这些修改每单位是无穷大（处置时测量，`apply.cost.test.ts` 在改前的代码上）。

**REQ-M51 工作簿一级的复制**（`copyWork`，`validate.ts`；R7T-A2）：

- `tryApplyOps` 开始时，结果与输入共享工作簿的表映射 `sheets`、表列表 `order` 与指纹链 `opaque`；一个变更集第一次写入其中之一时才复制它（写时复制的 `w.sheets`、`w.order`、`w.opaque`，§9）。所以一次调用在接受第一个操作之前不做随状态增长的事（REQ-M47 的"每次调用的固定代价"）。
- `copyWork(book, op, copied, whole)` 对这些复制计费，`whole`（`usage.book`，`BookCopied`）记下这个变更集已经付过的：
  - 第一个写入表映射的操作（`sheet.insert`、`sheet.remove`，或写入一张存在的表的任何操作；`book.set`、`sheet.move`、`opaque`、`exclusive` 不写它）：加表数 `|sheets|`；
  - 第一个 `sheet.insert` 或 `sheet.move`：加 `|order|`。`sheet.remove` 新建列表（由 `applyWork` 计 `|order|`，REQ-M46），之后的操作原地写入它，不再付；
  - 第一个 `opaque`、`exclusive` 或 `sheet.remove`：加指纹链数 `|opaque|`。
- 这只取决于状态和变更集；它不少于实际复制的（逐表深拷贝的参考实现得到相同的判定）。
- **测试**：`tryapply.test.ts`（"R7T-A2 / REQ-M51 / REQ-M46"；"R8T-B4"：按上面的规则手算的账，第一个 `sheet.move` 付 `|order|`，`sheet.remove` 之后的 `sheet.move`、`sheet.insert` 不再付表列表的复制，且原地写入 `sheet.remove` 新建的列表），`apply.cost.test.ts`（R7T-A2 的形状），`bounds.test.ts`（§8 的工作量上界）。

> 依据：第七轮之前 `tryApplyOps` 每次调用先复制 `order`、`sheets` 与 `opaque`，`sheet.remove` 遍历全部指纹链只计 `|order|`，这些都不计入工作量。255 张表、64 个族的 16 639 条链上，一个 39 字符的 `book.set` 要约 0.9 ms，是 REQ-M47 陈述的 267 倍（R7T-A2，第七轮 OT 评审 A 测得 286 倍）。代价：判定多算这些复制，第 6 版接受的个别变更集现在被拒绝（§8 的例子不变；10 万行、每行一格上的 50 个 `cols.insert` 第 40 个被拒绝，以前是第 41 个）。

**REQ-M50 以下标为键的映射**（`IndexMap`、`IndexSet`，`indexed.ts`；R7T-A1）：

- **结构**：状态里以行号、列号为键的映射（单元格矩阵的行映射与每行的列映射、行列属性 `rows` / `cols`）是 `IndexMap`，以下标为键的集合（`copyWork` 记的行、`diffBook` 的行列集合）是 `IndexSet`。它们是 `Map` / `Set` 的子类，键在进入 V8 的哈希表之前与一个 30 位的随机数（盐）异或，读出时再异或回来：键、值、迭代顺序（插入顺序）都与 `Map` / `Set` 相同，状态、JSON 形式、摘要与判定不变。迭代器也与 `Map` / `Set` 的一样：没有自有成员（它持有的内部迭代器与盐在私有字段里；第十二轮之前是自有的可枚举属性，`JSON.stringify(m.keys())` 给出盐本身，R12T-B2），原型的原型是引擎的 %IteratorPrototype%，`Object.prototype.toString` 给出 `[object Map Iterator]` / `[object Set Iterator]`；`IndexMap` 的 `[Symbol.iterator]` 就是 `entries`，`IndexSet` 的 `keys` 与 `[Symbol.iterator]` 就是 `values`，与 `Map` / `Set` 一样是同一个函数（R12T-B2）。迭代器与引擎的迭代器的差别：原型不是 %MapIteratorPrototype% / %SetIteratorPrototype% 本身（它们的 `next` 只认引擎自己的迭代器），`util.inspect` 打印一个迭代器时列不出剩下的条目，只打印类名与标签（`MapKeys [Map Iterator] {}`；引擎的迭代器打印 `[Map Iterator] { 5 }`）。`Map` 与 `Set` 每个取或给键的方法都被覆盖，包括 ES2025 的集合方法（`union`、`intersection`、`difference`、`symmetricDifference`、`isSubsetOf`、`isSupersetOf`、`isDisjointFrom`：在读回的下标的一个普通 `Set` 上调用引擎自己的方法，结果、错误与对参数的读取都与对一个 `Set` 相同，R9T-A4；这一组方法里只有一种例外：参数的 `has` / `keys` 在调用当中改了接收者时，方法算的是调用开始时的副本，看不见这次修改，普通 `Set` 看得见。模型里没有这样的参数，第十轮评审 B 的 QB1；第十二轮评审 B 的 2 万个随机案例里没有别的差别）；引擎有一个既没有被覆盖、也不在"不读键"的名单里的方法时测试失败。不经这些方法读 V8 的表的（`structuredClone`、`node:v8` 的序列化、对它们调用 `Map.prototype` / `Set.prototype` 的方法）看到的是存储的键（10 LIM-130）。
- **盐**：每个映射记住建它时的盐；复制（`copyIndexed`、写时复制）与重映射（`IndexMap.remap`、`replaceEach`）沿用源映射的盐与存储的键。盐由宿主在启动时给出一次：`seedIndexKeys(随机数)`（`ot` 是纯的，不读随机源，09 的纯度测试）。服务端与会话（以及编辑器的副本）都必须在建任何状态之前调用它；不调用时盐是 0，键原样进入哈希表，与第七轮之前一样（10 LIM-83；第七轮 OT 处置不改 `server`、`client`，它们要做的写在处置记录里）。
- **保证**：REQ-M47 的陈述对任何行号、列号的选择成立，前提是盐不为攻击者所知（LIM-83）。
- **数以外的键**：`[0, 2^30)` 的整数键与盐异或，别的数原样存入（两个范围不相交，读出不变）；不是数的键（`bigint`、`Symbol`、字符串、对象、`null`、`undefined`、布尔）原样存入、读出，从不被读：与普通的 `Map` / `Set` 一样，对象键的 `valueOf` 不被调用，`bigint` 与 `Symbol` 不抛（第十二轮，R12T-B2：之前对每个键算 `k >>> 0`，对象键的 `valueOf` 被调用，`bigint` 与 `Symbol` 抛 `TypeError`）。模型里的键都经校验（`isIndex`、`isIndexKey`）或由下标算出，没有路径让这样的键到达这些映射（宿主直接写矩阵时自己负责）。
- **测试**：`apply.cost.test.ts`（"R7T-A1 / REQ-M50"：评审 A 的 1 900 个同桶行号上的 7 种形状不超过陈述、不超过随机行号的 3 倍；对本进程的盐构造的同桶行号仍然慢，证明是盐在起作用；装载与复制的路径 `bookFromJson`、`extractBook`、`cloneBook`、`diffBook`），`keyed.test.ts`（扫描所有源文件，`indexed.ts` 设在原型上的迭代器的标签与 `[Symbol.iterator]` / `keys`），`indexed.test.ts`（"R12T-B2"：迭代器的自有成员、`JSON.stringify`、`util.inspect` 与 `Object.prototype.toString` 与 `Map` / `Set` 的迭代器相同，`[Symbol.iterator]` / `keys` 与 `entries` / `values` 是同一个函数，不是数的键与 `Map` / `Set` 存得一样、对象键的 `valueOf` 不被调用；"R10T-B7"：在一个盐下建的映射与集合，换了盐之后的读、写、删、迭代、`forEach`、复制与重映射都按它自己的盐，与同样条目的 `Map` / `Set` 比较，五组盐；第十轮之前把 `IndexMap` 的 `set`、`delete`、`forEach`、`keys` 与 `IndexSet` 的 `delete`、`forEach`、`entries` 及其迭代器里的盐换成"当前的盐"都不被发现，第十轮评审 B 的八个变异体）。

> 依据：V8 的 `Map` / `Set`（OrderedHashMap）对小整数键用不带种子的 `ComputeUnseededHash`，知道代码的人可以选出落进同一个桶的行号：1 900 个这样的行号（一格一行）上，`cols.insert` 是同样多的随机行号的 23 倍、陈述的 3.3 倍；这些行留在文档里，之后这张表上的每次提交、每次装载都付这条链（R7T-A1，第七轮 OT 评审 A）。现在这些行号与随机行号一样快（0.5–1.1 倍）；对本进程的盐构造的同桶行号仍是随机行号的 20–27 倍，所以保护来自盐。盐对 2^24 以内的所有差值做过统计（每个差值让多少对键在不同的盐下同桶，`.review-scratch/r7-ot-fix/probes/differential*.mjs`）：没有不论盐是多少都同桶的差值，命中数符合泊松分布。但个别差值让两个键同桶的概率比随机键高（第八轮评审 B 对每个差值估计了概率，R8T-B3）：256–4 096 个桶时找到的最高是随机键的 1.49 倍（256 个桶，差值 8 389 376）、1.80 倍（1 024 个桶，1 048 672）、1.93 倍（4 096 个桶，524 336）。大的表更高（第九轮评审 A 对全部 2^30 个盐精确计算，R9T-A3）：相差 256 的两个行号在 2^18 / 2^19 个桶里是 4.40 / 8.81 倍，差值 1 048 576 是 4.91 / 9.82 倍，8 389 376 在 2^16 / 2^18 / 2^19 个桶里是 3.00 / 11.99 / 23.98 倍（V8 每两个条目一个桶，2^18 个桶是 26–52 万个条目的映射）；这些是找到的，不是证明的最大值。所以对**一对**下标，没有"至多约两倍"：随表变大可以到 24 倍。对**一个集合**这不改变链的长短：一个差值 `e` 在 n 个下标里至多出现 n/2 对（异或差值为 `e` 的对互不相交），而 V8 的表里 n ≤ 2B（B 个桶），所以一个比随机键高 r 倍的差值让同桶的对数的期望至多多出 `(r − 1) × n / (2B) ≤ r − 1` 对，而随机键约有 n²/(2B) 对（2^18 个桶时约 13–52 万对）；只有大部分差值都更可能的集合才会明显变差，处置时测的结构化集合没有一个是这样的：连续的行、每 2^k 行一行（k = 1、2、4、6、8）、n/2 对差值为 256、1 048 576、8 389 376 的行，13 万到 100 万个下标，同桶的对数是随机键的 0.997–1.002 倍，最长的链 9–14（随机键 9–13，`.review-scratch/r9-ot-fix/probes/node/a3-sets.mjs`，各 8 个盐）。链仍然很短，REQ-M47 的陈述不受影响；对任意集合的上界没有证明（10 LIM-83 ④）。`indexed.ts` 的文件头原来写"没有一个差值更可能"，第八轮改为"至多约两倍"，都只对 4 096 个桶以内的一对成立。代价：读写多一次异或，复制与重映射走 `Map.prototype` 的原始方法，100 万行上的 `cols.insert` 262–294 ms（改前 288 ms），10 万行上的 50 个 `cols.insert` 慢约 30%，写时复制的形状快 15–30%，都在陈述的 0.4 以内。

**REQ-M55 一张表的合并的权重有界**（`mergeWeight`、`mergeLimit`、`MAX_MERGE_WEIGHT`、`MERGE_ROW_WEIGHT`，`validate.ts`；收尾处置，R15A-B6）：

- **权重**：一个合并 `{r0, r1, c0, c1}` 的权重是 `(r1 − r0 + 1) × (c1 − c0 + 1 + MERGE_ROW_WEIGHT)`，即它盖住的格数加上它跨的每一行 8；一张表的权重是它的合并的权重之和。
- **规则**：`limitCheck` 拒绝使一张表的权重增加、且增加之后大于 `MAX_MERGE_WEIGHT` 的操作，说明 `too many merged cells`。增加的权重：
  - `merges.add`：它的矩形（面积 ≥ 2 的，§4.6）的权重之和；
  - `rows.insert(at, n)`：每个 `r0 < at ≤ r1` 的合并（§4.5 里被插入撑大的）加 `n × (c1 − c0 + 1 + 8)`；`cols.insert(at, n)`：每个 `c0 < at ≤ c1` 的合并加 `n × (r1 − r0 + 1)`；
  - `sheet.insert`：新表的权重，即 `raw.mergeData` 里每个读得成合并的范围（`rectFromRange`，面积 ≥ 2）的权重之和；规范形的 `raw`（REQ-M38）的这些范围就是新表的合并。它没有"之前"，所以权重大于 `MAX_MERGE_WEIGHT` 即拒绝；
  - 别的操作不增加权重：删除行列、移动行列只缩小、保持或删掉合并（§4.5），`merges.remove` 只删，从不因此被拒绝，表已经超过界时也不（REQ-M56）。
  - 判定是精确的：对通过 `precheck` 的操作，被拒绝当且仅当应用之后表的权重大于之前且大于 `MAX_MERGE_WEIGHT`（`merges.bound.test.ts` 的 "INV-M7" 与按应用前后的权重算的参考实现比较）。
- **位置**（REQ-M45）：`sheet.insert` 的一项在表中的尺寸检查里（代价以 `raw` 的大小为界）；`merges.add` 与插入在工作量之后：被预算拒绝的操作不读合并；预算接受、权重拒绝的操作已经记入工作量（REQ-M47 的 `W`），权重的检查至多读两遍这张表的合并：`merges.add` 一遍（求和），`rows.insert`、`cols.insert` 先在 `addedWeight` 里一遍，加的权重不是 0（插入落在合并里）时求和再一遍；`applyWork` 已经为它们计了合并数（每个合并一个单位），每遍每个合并是一次比较或一次乘加，在 REQ-M47 每个工作量单位 16 的系数之内（收尾整理，评审 wrapup-a 的 RW-A7：它的 `a5-reads` 在 2 000 个合并的表上量到合并里的 `cols.insert` 读 4 000 次、`applyWork` 记 2 000；之前这里写的是至多读一遍）。没有 `usage` 时（捕获在影子上的检查，04 REQ-AD62）也检查。在 `tryApplyOps` 里排在 `precheckMerges` 之前：一个既超界、又与现有合并相交的 `merges.add` 的说明是 `too many merged cells`，`precheck` 单独调用时仍是 `merge overlaps an existing merge`。
- **为什么是这个量**：Univer 的 `SpanModel` 为合并盖住的每个格在一个映射里放一项，为合并跨的每一行建一个映射，之后每个合并的 mutation 重建整个缓存（04 LIM-AD55）；模型的合并不带 Univer 的 `rangeType`，整行整列的合并也逐格缓存，不例外。收尾处置在本机量（`.review-scratch/otw-fix/probes/univer-merge-cost.test.ts`，裸的 Univer 由同一本书建出，减去没有合并的同一本书，`gc` 之后；Node 24；时间是在机器有别的负载时量的，只看量级）：每格约 28 字节，每行约 100–184 字节；2^20 格的正方形、64 整行、4 096 × 256 的块 +28.6 至 29.8 MB；2^20 格排成一整列（1 048 576 × 1）+222 MB，重建 155 ms。之后每次重建（收尾评审 A 的 a4、a7 在界上量的，改正这里原来写的"一个两格的合并重建 15–33 ms"）：块 13–14 ms，63 整行 25–28 ms，一列 116 508 行约 7 ms，10 万个两格的合并 83–96 ms；适配器每个远端条目对每张表至多重建一次（04 REQ-AD174、LIM-AD61，RW-A1）。权重把每行算作 8 个格（184 / 28 ≈ 6.6），所以界上的任何一个矩形或矩形的组合，缓存至多约 `MAX_MERGE_WEIGHT` × 28 字节 ≈ 30 MB。很多小合并另有每个约 750 字节（合并对象本身），不计入权重：它与操作的大小成正比（一个矩形的 JSON 至少约 30 个字符），界之内至多约 10 万个两格的合并，约 +100 MB（10 LIM-201）。
- **为什么是这个数**：2^20 让常见的合并都在界内：一整行（16 392）、一张表上 63 整行、一列至多 116 508 行、1 024 × 1 016 的块；第十五轮适配器处置建议的每表 2^20 个格（记录第 7 节）在格数上相同，多出的是每行的 8。界是每张表的，一个文档至多 `MAX_SHEETS` 倍（10 LIM-201）。
- **不是前置条件**（03 T-2）：两个并发的操作可以各自不超界、合起来超界，后到的那个在服务端被拒绝，与本节的其他上限相同（10 LIM-200）；转换的规则不变。T-S1c 把并发插入撑大的 `merges.add` 的矩形照样撑大，服务端判断的是转换之后的矩形。
- **测试**：`merges.bound.test.ts`（界上与界外各一格、一行、一列；整行、整列、最大的表；合并里与合并边上的插入；`sheet.insert` 与复制；删除与移动从不被拒绝；位置与说明的顺序；被预算拒绝的操作不读合并；变更集里逐个判断；重放不判断；两种并发的次序；"INV-M7"）；`server/test/merges.otw.test.ts`（经真实的房间）；`client/test/merges.otw.test.ts`（经真实的 Univer、会话与 Hub）；`client/test/adapters.r15b.test.ts` "R15A-B6"。

**REQ-M56 界之外的文档照原样打开，可以编辑，不能再增加合并的权重**：

- 提取（§5）、`bookFromJson`、`normalizeBook` 不检查合并的权重，日志重放（`tryApplyOps(model, ops)`，不带 `extra`，06 REQ-S3）也不检查。所以由合并超界的工作簿创建的文档、第 8 版之前存的文档（快照里或日志里的条目使权重超界）照原样打开，每个客户端照原样应用它们（代价照 Univer，04 LIM-AD55）。
- 之后不增加权重的操作照常被接受：单元格、在合并之外插入行列、删除与移动行列、`merges.remove`、别的表上的操作；增加权重的被拒绝：合并里插入行列、加合并、按原样复制这张表（`sheet.insert` 的 `raw` 带着这些合并）。删掉合并使权重回到界内之后又可以增加。与尺寸上限的 QB4 相同（§8）。
- 为什么不裁剪或丢掉：裁剪会使同一份存档在两个版本里读成不同的状态，日志重放不再得出存的快照的摘要；拒绝打开会使文档不能用，而它在第 7 版能打开的客户端上仍能打开。代价见 10 LIM-199。
- **测试**：`merges.bound.test.ts`（"REQ-M56"）；`server/test/merges.otw.test.ts`（第 7 版存的文档：快照超界、日志里有使权重超界的插入与合并，`Room.open` 重放它们，加入者收到它们，之后的编辑与增加）；`client/test/merges.otw.test.ts`（加入者的 Univer 装着超界的合并，编辑与删掉它被提交）。

**REQ-M57 两端**：

- 服务端在提交的 `tryApplyOps` 里检查（`limitCheck`，06 REQ-S6），捕获在影子上检查（`emit` 的 `limitCheck`，04 REQ-AD62）。客户端对已提交的条目不检查：07 REQ-C13 第 5 步是 `validateOps`，它不读状态，不能判断状态上的界；服务端的顺序就是每个客户端应用的顺序，一个客户端拒绝服务端接受了的条目只会使它与别的客户端不同（与 `rowCount + n ≤ MAX_ROWS` 相同）。
- 超界的远端条目不会到达第 8 版的会话：第 8 版的服务端在提交时拒绝它；别的版本的服务端在握手时被拒绝（05 REQ-P13）；能到达的只有第 8 版之前存的文档里的，按 REQ-M56 照原样应用。
- 适配器在 Univer 执行之前拒绝这样的本地编辑（04 REQ-AD79）需要适配器的改动，收尾处置没有做（不在它可以改的范围）：今天 Univer 先执行，`merges.add` 由服务端拒绝、会话重新装载，插入由捕获的 `limitCheck` 拒绝、捕获失败、会话重新装载；之后 Univer 与文档都没有它（`client/test/merges.otw.test.ts`，04 LIM-AD55）。

**INV-M7**：每张表的合并的权重都不超过 `MAX_MERGE_WEIGHT` 的状态上，`tryApplyOps(S, C, limitCheck)` 接受的变更集得到的状态，每张表的合并的权重仍不超过它。所以第 8 版起，初始状态在界内的文档的每个状态都在界内；界外的只来自提取、宿主自己建的状态与第 8 版之前（REQ-M56）。**测试**：`merges.bound.test.ts` 的 "INV-M7"（3 000 × 3 000 的表上 300 次各 40 个随机操作：加合并、删合并、合并里与别处的插入、删除、移动、复制与新建带合并的表；每个操作的判定与参考实现相同，每个被接受的之后每张表都在界内；三种越界的方式都出现）。

## 9. 原子应用（`tryApplyOps`）

**REQ-S5**（与 06 同号，06 规定服务端整体接受或整体拒绝一个变更集；本节给出函数语义）：

```
tryApplyOps(book, ops, extra?):
    next = { props: book.props, order: book.order, sheets: book.sheets, opaque: book.opaque }   // 共享，第一次写入时复制（REQ-M51）
    w = copyOnWrite()；usage = { work: 0 }            // 整个序列共用一个 usage（LIM-13）
    对 i = 0 .. |ops|−1：op = ops[i]
        why = precheckBounded(next, op) ?? extra?.(next, op, usage) ?? precheckMerges(next, op)   // REQ-M45
        why 非 null → 返回 { ok: false, index: i, why }
        applyOp(next, op, w)
    返回 { ok: true, book: next }

copyOnWrite()：记下本次调用新建的对象（own），applyOp 写入之前经它取得可写的对象：
    w.sheets(book) / w.order(book) / w.opaque(book)：表映射、表列表、指纹链不在 own 中 → 换成它的浅拷贝，记入 own（REQ-M51）
    w.sheet(book, id)：表不在 own 中 → 换成它的浅拷贝（字段相同，cells/rows/cols/merges 仍共享），记入 own
    w.cells(sheet)：   单元格矩阵（外层的行映射）不在 own 中 → 换成它的浅拷贝（沿用它的盐，REQ-M50），记入 own
    w.row(cells, r)：  第 r 行的映射不在 own 中 → 换成它的浅拷贝，记入 own
    w.axis(sheet, 轴)：rows / cols 不在 own 中 → 换成浅拷贝，记入 own
    sheet.insert 新建的表、结构操作新建的映射直接记入 own
applyOp(book, op) 不给 w 时原地写入（w = IN_PLACE）。
```

- **全有或全无**：失败时 `book` 没有任何变化，序列中已检查过的操作也不留下痕迹。
- **不修改输入**：`book` 和它的任何部分都从不被修改。结果与 `book` 共享序列没有写入的一切：表对象、单元格矩阵、行映射、行列属性映射、合并数组、属性对象、单元格对象。写入属性或单元格总是换成新对象（`patchProps`、`patchCell`），合并数组总是整个替换。
- **代价**：与写入的东西成正比，与被触及的表的大小无关；第一次写入工作簿的表映射、表列表、指纹链时复制它们（REQ-M51）；还有一处例外：一个变更集第一次在某张表上写单元格时，要复制这张表的外层行映射，代价是 O(有单元格的行数)；第一次写某一行时复制这一行；`rows.set` / `cols.set` 第一次写入时复制该表的行（列）属性映射。实测（2026-12-07，同 §8 的机器）：10 万行 × 20 列（200 万格）的表上一格修改 5–10 ms，100 万行 × 2 列（200 万格）的表上约 80 ms；`opaque`、`exclusive`、`sheet.move`、`sheet.set`、`sheet.remove` 不复制表（< 1 ms）。第 2 版对每张被触及的表做深拷贝，前者要 0.24–0.95 s（R3T-2）。这些复制从第 6 版起计入变更集的工作量（REQ-M48）。
- **等价性**：结果与"先 `cloneBook`，再对每个操作依次 `precheckBounded`、`extra`、`precheckMerges`、`applyOp`"的结果相同：状态 `≡`，失败的位置和说明也相同。
- **调用方的义务**：必须把输入和结果都当作不可变的值，或者在原地修改（`applyOp` 不给 `w`）之前先 `cloneBook`。`cloneBook` / `cloneSheet` 仍是深拷贝。

> 依据：第 2 版第一次碰到某张表时整表深拷贝，不计入 LIM-13，而且只要操作带 `sheet` 字段就拷贝，不碰单元格的 `opaque`、`sheet.move` 也一样。200 万格的表上，任何人的每次提交都占用服务进程 0.25–0.95 s（R3T-2）。测试（`tryapply.test.ts`）用三种方法核对写时复制：与逐表深拷贝的参考实现（`test/oracle.ts`）比较判定和状态；把输入整个冻结（包括 `Map`）后应用，任何写入都会抛异常；对一格修改等操作计时，要求远小于一次 `cloneSheet`。

## 10. 状态差异（`diff.ts`）

**REQ-M32 基本差异**：

```
diffProps(from, to, keys?):            // keys 缺省为 from、to 的键的并集（先 from 后 to 的出现顺序）
    对每个 k：a = from 的自有键 k 的值，b = to 的自有键 k 的值
        b 不存在：a 存在 → out[k] = null
        否则 a 不存在或 canon(a) ≠ canon(b) → out[k] = b
    out 非空 ? out : 无
diffCell(from, to):
    canon(from?.c) ≠ canon(to?.c) → out.c = to?.c ?? null
    canon(from?.x) ≠ canon(to?.x) → out.x = to?.x ?? null
    s = diffProps(from?.s, to?.s)；s 存在 → out.s = s
    out 非空 ? out : 无
diffMerges(from, to) = { remove: from 中不等于 to 的任何矩形者, add: to 中不等于 from 的任何矩形者 }（各为副本，保持原顺序；用 rectKey 的集合判定相等，REQ-M37）
```

**REQ-M33 `diffSheet(id, from, to)`**（两边都是表 `id`）依次输出：

1. 调整数量：
   - `to.rowCount < from.rowCount` → `rows.remove(at: to.rowCount, n: 差)`；
   - `to.colCount < from.colCount` → `cols.remove(at: to.colCount, n: 差)`；
   - `to.rowCount > from.rowCount` → `rows.insert(at: from.rowCount, n: 差)`；
   - `to.colCount > from.colCount` → `cols.insert(at: from.colCount, n: 差)`。
2. 令 `base` 为在 `from` 的副本上应用第 1 步各操作的结果。
3. 计算 `diffMerges(base.merges, to.merges)`：`remove` 非空时输出 `merges.remove`，`add` 非空时输出 `merges.add`；超过 `MAX_RECTS_PER_OP` 个矩形时，按原顺序每 10 000 个拆成一个操作，先输出全部 `merges.remove`。
4. 对 `base`、`to` 中出现的每个 `(r, c)` 计算 `diffCell`，把结果非无的条目合成一个 `cells.set`；没有这样的条目时不输出。
5. 依次输出：
   - `rows.set`：各下标的 `diffProps(base.rows[i], to.rows[i])`；
   - `cols.set`：同理；
   - `sheet.set`：`diffProps(base.props, to.props)`。

   没有差异的不输出。

**REQ-M34 `diffBook(from, to)`** 依次输出：

0. **先取消隐藏**：对 `from.order` 中每个在 `to` 里也存在的表，如果它在 `from` 中隐藏、在 `to` 中可见，就输出 `sheet.set(id, {hidden: to 中的 hidden ?? null})`，并记下该表。
1. **插入**：令 `order := from.order 的副本`。对 `to.order` 的每个 `(i, id)`，如果 `id` 不在 `from` 中：
   - 令 `index = min(i, |order|)`；
   - 输出 `sheet.insert(id, index, sheetToRaw(to.sheets[id], id))`；
   - 在 `order` 的 `index` 处插入 `id`。
2. **删除**：对 `from.order` 中每个不在 `to` 里的 `id`，输出 `sheet.remove(id, order.indexOf(id))`，并从 `order` 中删除它。
3. **排序**：对 `to.order` 的每个 `(i, id)`，如果 `order[i] ≠ id`，就在 `order` 中把 `id` 移到 `i`，并输出 `sheet.move(id, i)`。
4. **内容**：对 `to.order` 中每个两边都有的 `id`，输出 `diffSheet(id, from 的表, to 的表)`。对第 0 步取消隐藏过的表，起点是把 `hidden` 换成 `to` 中的值后的 `from` 表（`to` 没有该键时删除 `hidden`），因此不会重复输出 `hidden`。
5. **工作簿属性**：`diffProps(from.props, to.props)` 非无时，输出 `book.set`。

指纹链不是操作，不参与比较。

保证：

- 对两个规范形状态（REQ-M25），每个操作都通过 `validateOp`，按顺序 `applyOp` 之后结果与 `to` 相等（指纹链除外）；中间的 `precheck` 失败只可能是名字被占用、最后一张（可见）表（R2A-13）。
- 对合法而不是规范形的状态，不保证结果与 `to` 相等：只有 `to` 有的表经 `sheet.insert` 建成，`applyOp` 用 `extractSheet` 建它（§4.7），所以它是规范形的，例如 `to` 的一格内容是没有 `t` 的 `{v: 1}`，插入后是 `{v: 1, t: 2}`；两边都有的表，差异按 `to` 中的值原样写出（`diff.test.ts` 固定了这两点）。第四轮 OT 评审之前这里写的是"对两个合法状态，按顺序 `applyOp` 之后结果与 `to` 相等"，说宽了（R4T-A5）；实际使用中两边都是规范形（会话把编辑器的状态改成服务端的快照）。
- 两个状态相等时，结果为空。
- `from`、`to` 都有可见表时，每个中间状态都至少有一张表和一张可见表。这是因为取消隐藏在最前、插入在删除之前、隐藏在最后。

不保证：

- 中间状态都能通过 `precheck`。例如两张表互换名字时，中间会出现重名。
- 对不是规范形的状态，每个操作都能通过 `validateOp`。

因此，结果只能在本地应用（客户端就地重新同步，07），不能提交。

## 11. 待决问题

当前没有待决问题。第 1 版的待决问题都已在第 2 版解决：

| 编号 | 问题 | 解决 |
|---|---|---|
| Q2-1 | `sheet.insert` 的 `raw` 内容不受检查 | `raw` 必须是规范形（REQ-M38）；提取把值换成合规则的值（REQ-M22）；REQ-M10 不再有例外 |
| Q2-2 | `validateOp` 只对内容组强制规范形 | 样式条目（REQ-M35）、属性值（§2.4：`freeze` 是 `normFreeze` 的不动点，样式是 `normStyle` 的不动点，`custom` 是 `compact` 的不动点）都要求规范形；合法操作保持规范形（REQ-M25） |
| Q2-3 | `ah` 被复制 | 不再复制，与 08 INV-11 一致（§2.4） |
| Q2-4 | `typeValue` 用 `JSON.stringify` 把对象值转成文本 | 改用 `canon`（REQ-M4） |
| Q2-5 | 提取会读到继承属性 | 只读自有属性；保留名不能作表 id（REQ-M39） |
| Q2-6 | 注释与实现的排序不一致 | 注释改为 UTF-16 码元序（`json.ts`），与 REQ-M1 一致 |

## 12. 已废弃的编号

无。
