# 06 · 服务端

> **规范性**。本文件规定 `@univer-collab/server`：`Hub`（`hub.ts`）、`Room`（`room.ts`）、`Storage` 契约及 `MemoryStorage`、`FileStorage`（`storage.ts`）、WebSocket 传输（`ws.ts`）、client id 的推导 `clientIdOf`（`identity.ts`），都由 `index.ts` 导出。线上消息的格式见 [05-protocol.md](05-protocol.md)。
> 服务端只使用 `@univer-collab/ot`（模型、格式校验、前置条件、转换）和 `@univer-collab/protocol`，从不运行 Univer（REQ-A2，01）。

## 1. 组成

```
传输（serveWebSocket，或测试里的内存网络 testkit/net.ts）
   │  Sink{send, close}  ◄──►  Peer{message, closed}
Hub      解析帧、版本检查、hello 限频、鉴权、按 unit 打开/创建/卸载 Room、引用计数、停机
   │  Connection{send(ServerMessage), close()}
Room     每个文档一个；串行队列；握手与补发判定、提交流水线、快照、presence、心跳摘要
   │
Storage  load / create / append / saveSnapshot     （MemoryStorage、FileStorage）
```

## 2. Hub

### 2.1 选项

| `HubOptions` 字段 | 类型 | 默认 | 含义 | 可取的值 |
|---|---|---|---|---|
| `storage` | `Storage` | 必需 | | |
| `authenticate` | `(token: string \| undefined, unit: string) => Identity \| null \| Promise<…>` | 每个连接都是 `{user: 'anonymous', role: 'reader'}`；`anonymousWriters: true` 时是 `{user: 'anonymous', role: 'writer'}`（REQ-S169，ASM-3，05） | 鉴权，见 §2.4：返回任何假值都是 `AUTH`（REQ-S85）；身份只读一次（REQ-S82） | |
| `anonymousWriters` | boolean | `false` | 没有 `authenticate` 时人人可写（REQ-S169）。打开时每个连接都是匿名的 writer，所有写者是一个身份：一个追加一直失败的写者使别人一直存不下，任何写者都能使房间一再停机（REQ-S168 第 4 点；10 LIM-146 照它写的成立）；不打开时没有 `authenticate` 的 Hub 里人人是读者。有 `authenticate` 时不起作用 | `true`、`false` 或不给（`undefined`）；别的值（包括字符串 `"true"`、`"false"`）抛出 `TypeError`（REQ-S55） |
| `room` | `RoomOptions` | `{}` | 传给每个 `Room`（§3.1）；`limits.MAX_FRAME_CHARS` 由 Hub 定为 `maxFrameChars` | 不是数组的对象或不给，`limits` 也是（第二十一轮，REQ-S55）；两者的自有成员各读一次，不可枚举的也读（`room` 的：第二十三轮，REQ-S55）；`limits` 的名字：05 `LIMITS` 的限制（REQ-S55）；`limits` 的值：非负安全整数或 `Infinity`，`undefined` 等于不给（取默认值）；`limits.MAX_FRAME_CHARS` 不给或等于 `maxFrameChars`（REQ-S55）；`limits.APPEND_WAITER_MS` 不给或是不小于 60 000（`APPEND_WAITER_LEAST_MS`）的整数（REQ-S178）；`families`：合乎 05 的 families 谓词（至多 `MAX_FAMILIES` 个 id，没有空位；REQ-S76、REQ-S86） |
| `create` | `(unit, identity) => Book \| null \| Promise<…>` | 不创建 | 不存在的文档的初始内容；返回 `null` 表示不创建 | |
| `maxFrameChars` | number | `MAX_FRAME_CHARS` | 客户端帧的长度上限（REQ-P8），按 UTF-16 码元计 | 1 到 0x1fffffe8（536 870 888，V8 最长的字符串的码元数）的整数。更大的值曾被接受（上限 2^29），却不多收任何东西：那么长的文本消息变不成字符串，WebSocket 传输以 1009 关闭连接（REQ-S69；第七轮存储处置记录 §4 第 2 条） |
| `maxPendingFrames` | number | `1024` | 一个连接已交来、尚未处理完的帧数上限（REQ-S40；放进了房间队列的 `presence`、`ping` 也算到处理完，REQ-S186） | 1 到 2^53 − 1 的整数。不接受 `Infinity`：没有字符的帧不计入 `maxPendingChars`，只有这个上限约束它们 |
| `maxPendingChars` | number | `2 × maxFrameChars` | 这些帧合计的字符数上限（REQ-S40） | 1 到 2^53 − 1 的整数，或 `Infinity`（只按帧数限制，至多 `maxPendingFrames × maxFrameChars` 个字符） |
| `now` | `() => number` | `performance.now` | 单调的毫秒时钟：`hello` 限频（REQ-P14 第 5 点）、追加失败后的等待（REQ-S44）；`room.now` 没有给出时也传给每个房间（摘要的间隔，REQ-S45）。用墙上时钟（`Date.now`）时，时钟被往回拨一小时，期间每个连接的 `hello` 都被当作超出频率而拒绝（R3P-5） | |
| `onError(unit, message, error)` | 函数 | 无（不记录） | 客户端只得到固定文字的那些失败的原因，交给运维（REQ-S56）。它抛出的异常、它返回的 thenable 的拒绝都被忽略（REQ-S30） | 函数或不给；别的值抛出 `TypeError`（REQ-S55） |

`Identity = { user: string; role: 'writer' | 'reader' }`。

**REQ-S55 选项检查**：`new Hub(opts)` 和 `serveWebSocket(hub, opts)`（§7）在创建任何东西之前检查数值选项。给了不在"可取的值"里的值（`NaN`、负数、非整数、超出范围、字符串、`null` 等）时抛出 `RangeError`，消息以 `Hub: <选项名> must be` 或 `serveWebSocket: <选项名> must be` 开头；`undefined` 等同于没有给。第二十轮（评审 R20P-A2）：消息里给的值由 05 REQ-P53 的 `shownValue` 写（它不读值里会抛出的东西）；之前用 `String`，符号、撤销的 `Proxy`、没有原型的对象、`toString` 或 `Symbol.toPrimitive` 抛出的对象使 `new Hub` 抛出引擎的 `TypeError` 或那个对象抛出的东西，不是这里的 `RangeError`（评审 A 的 a2-options；`hub.r20.test.ts` 的 "R20P-A2"；`serveWebSocket` 的在 §7，`ws.ts`，不在第二十轮协议的修改之内；收尾修正：`serveWebSocket` 的数值选项与 `host`、`FileStorage` 的数值选项（§6）的消息也由 `shownValue` 写，之前用 `String` 时同样的值使它们抛出引擎的 `TypeError` 或那个对象抛出的东西，`ws.tidy.test.ts`、`storage.tidy.test.ts` 的 "REQ-S55"）。`onError` 给了而不是函数时抛出 `TypeError`。`authenticate` 与 `create` 也是（第十八轮评审 R18P-A4）：给了而不是函数（`null`、`false`、`0`、`''`、对象、字符串……）时抛出 `TypeError`，消息以 `Hub: authenticate must be a function or left out` 或 `Hub: create must be a function or left out` 开头；之前假值当作没有给（没有 `authenticate` 的 Hub，REQ-S169），不是函数的真值使每个 `hello` 得到不致命的 `INTERNAL`（会话一直重连），`create` 的使每个新文档的加载失败（`hub.r18.test.ts` 的 "R18P-A4"）。第十九轮（评审 R19P-A3）：消息说给的值是不是数组时，`Array.isArray` 经 `attempt` 调用（05 REQ-P50）：撤销的 `Proxy` 之前得到引擎自己的 `TypeError`，不是这里的（`hub.r19.test.ts` 的 "R19P-A3"）。类、生成器函数、撤销的函数代理的 `typeof` 是 `'function'`，通过检查，调用时失败，与任何抛出的部署函数一样：`hello` 得到不致命的 `INTERNAL`，`onError` 得到原因（评审 A 的疑点 QA1）；在 `new Hub` 时分辨它们要调用它，或读 `Function.prototype.toString`，而这条只查给的是不是函数。第二十轮（评审 A 的疑点 QA1）：`now`、`room.clientId`、`room.now`、`room.onEvent` 也是：给了而不是函数时抛出 `TypeError`，消息以 `Hub: <名字> must be a function or left out` 开头；之前字符串的 `room.clientId` 使每个 `hello` 得到不致命的 `INTERNAL`（会话一直重连），`now` 或 `room.now` 的每次读数都是故障（REQ-S142：时间一直停着），`room.onEvent` 的每次调用都抛出而被忽略（REQ-S30）（`hub.r20.test.ts` 的 "QA1"）。`anonymousWriters` 给了而不是 `true` 或 `false` 时抛出 `TypeError`，消息以 `Hub: anonymousWriters must be` 开头（REQ-S169：从设置读来的字符串 `"false"` 不能成为"是"）。`room.limits` 的每个值也在这时检查：须是非负安全整数或 `Infinity`，否则 `RangeError`，消息以 `Hub: room.limits.<名字> must be` 开头（`APPEND_WAITER_MS` 只按它自己的规则，REQ-S178：第二十轮之前先按这一条查，-1 的消息说 "0 or more, or Infinity"，两个它都不收的值；评审 A 的疑点 QA2）；给出 `undefined` 的限制等于没有给出，房间、Hub 的追加失败账本和会话都取默认值（`limitsWith`，R7SB-3：展开在默认值之上的 `undefined` 曾取代默认值，`MAX_OPS_PER_CHANGESET`、`SNAPSHOT_EVERY`、`MAX_BEHIND` 等的比较全部为假，例如第一次快照就让房间停机）。`room.families` 也在这时检查（REQ-S76）。`hub.maxFrameChars`（只读）是生效的帧长度上限，传输据此取 `maxPayload` 的默认值（§7）；它也是 Hub 的每个房间的 `MAX_FRAME_CHARS`（条目的上限，05 REQ-P27）。`room.limits.MAX_FRAME_CHARS` 只能不给或等于它，否则 `RangeError`（`Hub: room.limits.MAX_FRAME_CHARS must be left out or equal maxFrameChars …`）。第二十一轮（评审 A 的疑点 QA1）：`room` 与 `room.limits` 本身也在这时检查：须是不是数组的对象或不给，读一次（复制自有的成员，REQ-S128），否则（`null`、字符串、数组、撤销的 `Proxy`、陷阱或 getter 抛出的对象）抛出 `TypeError`，消息以 `Hub: room must be an object or left out` 或 `Hub: room.limits must be an object or left out` 开头；之前撤销的 `Proxy` 得到引擎的 `TypeError`，字符串的字符与数组的下标被当作限制的名字（`[5]` 被接受）。`room.limits` 的每个名字须是 05 `LIMITS` 的一个限制，否则 `RangeError`（`Hub: room.limits must name only limits of the protocol's LIMITS, got "…"`）：拼错的名字、会话自己的限制（07 §1.1）之前被收下而从不起作用。继承来的成员不读（展开只取自有的），与之前一样。第二十二轮（评审 R22P-A2）：(R9) 名字按 `LIMITS` 的自有成员认（`Object.hasOwn` 的那种），`toString`、`constructor`、`valueOf`、`hasOwnProperty`、`isPrototypeOf`、`__proto__` 不是限制的名字（`in` 会认它们）；代码一向如此，补了测试。(R10) `room` 或 `room.limits` 给的是函数（包括类）时抛出 `TypeError`（`… must be an object or left out, got function`）：函数没有可读的限制，给它是配置错误；代码一向如此，这里写下来并补了测试。(QA3) `room.limits` 的自有成员全部读一次，不可枚举的也读（`Reflect.ownKeys`），按上面的规则检查并生效（之前展开只取可枚举的，不可枚举的 `MAX_BEHIND: 0` 被默默忽略）；有符号键的成员时抛出 `RangeError`（`Hub: room.limits must name only limits of the protocol's LIMITS, got a symbol`），之前被默默忽略。getter 读一次（REQ-S128）。`hub.r22.test.ts` 的 "R22P-A2"。(QA2) `onError` 给了而不是函数时的消息与别的函数选项相同：`Hub: onError must be a function or left out, got …`（之前是 `must be a function, got <typeof>`，`null` 写成 `object`）。`hub.r21.test.ts` 的 "QA1, QA2"。第二十三轮（评审 R23P-B2，评审 A 的疑点 QA2）：`room` 本身也照 `room.limits` 那样读：它的自有成员由一次 `Reflect.ownKeys` 列出，每个读一次，不可枚举的也读，复制成副本的可枚举数据成员（`__proto__` 是副本自己的成员）；之前展开只取可枚举的，不可枚举的 `limits`、`families`、`now`、`clientId`、`onEvent` 被默默忽略，无效的从不检查（评审 B 的 q10：五种无效的配置被 `new Hub` 收下）。符号键的成员不读（`room` 没有以符号命名的选项，与不认识的名字一样被忽略；`room.limits` 的照旧是 `RangeError`，那里每个名字都要检查）；继承来的照旧不读。`hub.r23.test.ts` 的 "R23P-B2"（B 的五种：不可枚举的与可枚举的得到同一个错误；不可枚举的有效成员生效、getter 读一次、符号键不读、继承的不读；数组、函数、`null`、字符串不是 `room`，B 的 W06）。Hub 的别的选项按名字各读一次（`opts.<名字>`，REQ-S128），读到的就是那个名字给的，可枚举与否都一样（同一个文件：不可枚举的 `maxFrameChars` 照样检查、生效）。`opts` 本身是调用者给的参数，不检查。

> 依据：房间曾用 `room.limits.MAX_FRAME_CHARS`（默认 4 Mi），Hub 用 `maxFrameChars`：Hub 收 1 Mi 的帧时，房间仍提交、广播到 4 Mi 的条目，客户端按 1 Mi 拒绝它们；Hub 收 8 Mi 的帧时，一个没有转换、5.8 Mi 的变更集被拒绝为 `too large after the transform`（R5P-A3）。同一个限制只有一个来源；两处都给而不相等是配置错误，在启动时说出来。

> 依据（第五轮评审 R5SA-6）：Hub 和传输的选项曾原样使用。`maxFrameChars`、`maxPendingFrames`、`maxPendingChars` 为 `NaN`（例如从不存在的环境变量 `Number(undefined)` 得来）时 REQ-S40 的比较全部为假，评审者在鉴权返回之前排进了 3 000 个帧、约 1.68 亿个字符；`maxPayload` 为 0、`NaN`、2^31 或 2^32 时 `ws` 不再限制帧的大小；`idleTimeoutMs: 0` 让每个连接约 20 ms 后被断开。FileStorage 的选项此前已经这样检查（R4S-4，§6）。`maxFrameChars` 的上限 0x1fffffe8：V8（13.6）的字符串至多这么多个码元，更大的值与"不限"无异；它的 3 倍字节数仍在 `ws` 执行的 `maxPayload` 范围之内（§7）。第六轮之前上限是 2^29，比最长的字符串还长 24 个码元（第七轮存储处置记录 §4 第 2 条）。

### 2.2 与传输之间的契约

**REQ-S32 传输契约**：`hub.accept(sink: Sink): Peer` 为每个新连接调用一次。
- `Sink.send(raw: string)` 发出一个文本帧；`Sink.close()` 关闭连接。两者都不得抛出异常：连接已经断开时，`send` 什么也不做。Hub 仍防着抛出的情形：`send` 抛出 → 这个连接被当作已经断开，Hub 报告（REQ-S56）并调用一次 `Sink.close()`，此后不再向它发送任何东西；`close` 抛出 → 报告，连接照样算作已关闭。这些异常不进入房间，也不从 `Peer.message()` 抛出。两者返回的值 Hub 不等，但返回的 promise 被拒绝时与抛出一样（REQ-S155）；`send` 返回 `false`（立即，或返回的 promise 兑现为 `false`）说这一帧没有发出：Hub 不报告，调用一次 `Sink.close()`，此后不再向它发送（REQ-S155，第十六轮）。传输仍须在连接关闭时调用 `Peer.closed()`。
- `Peer.message(raw)` 交给 Hub 一个收到的帧，返回的 promise 在该连接的下一个帧可以交给房间时 resolve（在它之前交来的帧也都如此），不会被拒绝：`hello`、`submit` 是房间处理完它的时候，`presence`、`ping` 是它放进了房间的队列的时候（REQ-S186，第二十一轮；之前也是处理完的时候），只要接下来的帧不论是什么都会被 REQ-S40 收下，否则也是处理完的时候（REQ-S188，第二十二轮），被拒绝或忽略的帧是那时。传输必须按到达顺序调用它。能暂停读取的传输，在这个 promise resolve 之前不应再从该连接读取（REQ-S41）：这样一个帧一个帧交来的传输从不因 REQ-S40 被拒绝（REQ-S188）；做不到的传输交来的帧仍受 REQ-S40 的上限约束。`serveWebSocket` 一次读到的几个完整的帧也一个一个交来，每个等前一个的 promise resolve（REQ-S41，收尾修正；第二十三轮里它们一起交来，REQ-S188 第 1 点）。
- `Peer.closed()`：传输必须在它这一侧的连接关闭时调用它，包括 Hub 自己调用了 `Sink.close()` 之后。重复调用无害；调用之后再交来的帧被忽略。

> 依据（第五轮评审 QB3）：契约曾没有说 `send` 能不能抛出。一个在管道关闭后抛出的 `send` 让 `Peer.message()` 返回的 promise 被拒绝（没有人处理就是未处理的 rejection），超长帧的拒绝在 `message()` 里同步抛出；房间广播时它抛出，房间停机，所有成员被断开。`serveWebSocket` 的 `send` 先检查套接字的状态，不会抛出。

**REQ-S155 传输返回的被拒绝的 promise**（第十三轮评审 R13P-B5）：`Sink.send`、`Sink.close` 返回的值经 05 REQ-P51 的 `whenRejected`（05 REQ-P57 的规则）：`send` 返回的 promise（写成 `async` 的 `send`）被拒绝时，连接还开着就与 `send` 抛出一样：报告（`the transport could not send: <原因>`，REQ-S56）并调用一次 `Sink.close()`，此后不再向它发送；连接已经关了的不再报告。`close` 返回的被拒绝时报告（`the transport could not close: <原因>`）。兑现的是一次成功的发送，兑现为 `false` 的除外。第十五轮评审 R15P-A2：`send` 返回的值可能是 thenable（对象或函数）时，Hub 给房间的连接的 `send` 回答一个 promise，按 05 REQ-P57 的规则（`settle`）随它：兑现时是 `true`（交出了），被拒绝时是 `false`（没有交出：报告、关闭，如上）；房间据它告诉账（REQ-S154 第 1 点，§3.1）。第十六轮（评审 R16P-A5，10 LIM-139）：`send` 立即返回 `false`，或它的 promise 兑现为 `false`，也是没有交出：Hub 的连接回答 `false`，房间不告诉账，Hub 调用一次 `Sink.close()`、不报告（传输自己说了没发出，不是一个错误）；之前这两种都算交出了，LIM-139 却说回答 `false` 的传输没有交出（`hub.r16.test.ts` 的 "R16P-A5"）。之前回答是立即的 `true`，被拒绝的 `send` 也算把 `reject` 交给了作者，记录腾出位置，变更集从头被试（评审 A 的 `r15a-told`：账满时被试 6 次，MAX 是 3）。所以写成 `async`、在连接断开时拒绝的 `send` 不再使 Node 进程以退出码 1 结束（修正前是这样：评审 B 的 w1b；会话对 `Wire` 一向这样做，07 REQ-C63）。`Sink` 的两个方法仍声明返回 `void`：返回值不是契约的一部分，Hub 只是不放过它（`hub.r13.test.ts` 的 "R13P-B5"，`thenable.r12.test.ts` 在 `Sink.send`、`Sink.close` 两处）。

### 2.3 一个连接

每个连接的状态：`room`（已加入的 `Room` 或 `null`）、`unit`（第一个 `hello` 的 `unit`）、`open`、一条 promise 链（串行处理）、`finished`、`hellos`（当前时间窗内各 `hello` 的到达时刻）。交给 Room 的 `Connection`：`send(msg)` 仅当 `open` 时 `sink.send(JSON.stringify(msg))`，它抛出时报告并 `close()`；`close()` 仅当 `open` 时置 `open = false` 并 `sink.close()`，它抛出时报告（REQ-S32）。

**REQ-S15 帧的处理**：同一连接的帧严格按到达顺序处理：一个帧（包括它放进房间队列的任务）处理完之后才处理下一个；`presence` 与 `ping` 例外，它们放进房间的队列之后就处理下一个（REQ-S186，第二十一轮），只要接下来的帧不论是什么都会被 REQ-S40 收下（REQ-S188，第二十二轮），它们在队列里的次序就是到达的次序（同一个连接接连的两个 `presence`，后一个取代还在队列里的前一个的状态，REQ-S187）。轮到它时 `open` 已为假的帧不被处理：`open` 为假之后到达的，也包括之前到达、在链里等着、轮到它时连接已关闭（`closed()`、`refuse`）的（第二十二轮，评审 A 的疑点 QA2：这里之前只说前一种，代码一向是后者；与 `closed()` 在同一轮交来的 `submit`、`presence` 不进房间，`hub.r22.test.ts` 的 "QA2"）。处理一个帧：

```
handle(raw):
  if !open: return
  msg = parseClientMessage(raw, maxFrameChars)                       // REQ-P7, REQ-P8
  if 解析失败: refuse(PROTOCOL, 原因, fatal=false); return
  if msg.type ≠ 'hello':
      if room = null: refuse(PROTOCOL, 'hello must come first', false); return
      q = room.receive(conn, msg)                                        // 放进房间的队列（或 REQ-S181 的外面）
      if msg.type = presence:                                            // REQ-S189：这个帧的计数交给它的位置
          if q 是这个连接上一个位置的 q:                                  // REQ-S187：合进了还在队列里的那个
              那个位置不再算被取代的帧，改算这个帧（REQ-S40）
          else: 一个新的位置，算这个帧，到 q 结算为止
          // 帧本身（它的文本）Hub 不再留着
          if early(): return                                             // REQ-S186、REQ-S188：下一个帧不等它处理完
          await q; 这个位置不再算; return                                  // REQ-S188：Peer.message 的 promise resolve 之前
      if msg.type = ping 且 early(): return 跟着 q                       // REQ-S186、REQ-S188；REQ-S40 算它到 q 结算
      await q; return                                                    // REQ-S188：Peer.message 的 promise resolve 之前它不再算
  early() = waiting < maxPendingFrames 且 waitingChars + maxFrameChars ≤ maxPendingChars     // REQ-S188
  // hello
  if unit 已定 且 msg.unit ≠ unit: refuse(PROTOCOL, 'a connection serves one document', false); return
  if closing: refuse(UNAVAILABLE, 'the server is shutting down; reconnect', false); return     // §2.7
  if msg.v ≠ PROTOCOL_VERSION 或 msg.ot ≠ OT_VERSION:
      refuse(VERSION, 'server speaks protocol ' + PROTOCOL_VERSION + ', transform ' + OT_VERSION, true); return   // REQ-S16
  t = now(); hellos = hellos 中满足 t − x < HELLO_WINDOW_MS 的
  if |hellos| ≥ MAX_HELLOS: refuse(PROTOCOL, 'too many hellos', false); return                // REQ-P14
  hellos.push(t)
  if unit 未定: unit = msg.unit; refs[unit] += 1                      // 在任何 await 之前（§2.6）
  identity = authenticate ? await authenticate(msg.token, msg.unit) : {user:'anonymous', role: anonymousWriters ? 'writer' : 'reader'}   // REQ-S169
      抛异常 → refuse(INTERNAL, 'authentication is unavailable', false); return            // 原因交给 onError（REQ-S56）
  if !identity: refuse(AUTH, 'not allowed', true); return                 // 任何假值（REQ-S85）
  identity = identityOf(identity) 读到的副本                          // 只读一次（REQ-S82）
      不合格 → refuse(INTERNAL, 'authentication is unavailable', false); return   // REQ-S74；原因交给 onError
  for tries = 0, 1, 2:                                                // REQ-S17
      if closing: refuse(UNAVAILABLE, 'the server is shutting down; reconnect', false); return     // REQ-S29
      p = roomFor(msg.unit, identity); target = await p              // §2.5
      if target = null 或 target 未停机: break
      if rooms[msg.unit] 仍是 p: 从 rooms 中删除                      // 判断与删除之间没有 await
      if tries = 2: refuse(UNAVAILABLE, 'the document cannot be served right now', false); return
  （roomFor 抛异常 → refuse(INTERNAL, 'the document could not be loaded', false); return；原因交给 onError（REQ-S56））
  if !open: return
  if closing: refuse(UNAVAILABLE, 'the server is shutting down; reconnect', false); return     // 在 NOT_FOUND 之前
  if target = null: refuse(NOT_FOUND, 'no such document', true); return
  if room ≠ null 且 room ≠ target: await room.leave(conn)
  room = target
  await room.join(conn, msg, identity)                               // §3.7

refuse(code, msg, fatal): conn.send(error{code, msg, fatal}); conn.close()
```

`handle` 中任何未预期的异常 → `refuse(INTERNAL, 'unexpected error', false)`，原因交给 `onError`（REQ-S56）。

**REQ-S186 `presence` 与 `ping` 不使它们的连接等一次经过**（第二十一轮评审 R21P-A2）：Hub 把一个连接的 `presence` 或 `ping` 交给房间（`room.receive`），房间在到达时把它放进队列（REQ-S181 第 3 点：它们不放在外面），Hub 就处理这个连接的下一个帧，不等房间处理完它；`hello`、`submit` 照旧等房间处理完（`submit` 放在外面的时间也算，REQ-S181）。
1. **为什么**（评审 A 的 b4-presence、b2-pings）：之前 Hub 等每个帧处理完。房间在一个任务完成时把另一个身份放在外面的下一个变更集放进队列的末尾（REQ-S181），这发生在 Hub 交出这个连接的下一个帧之前，所以一个连接的每个 `ping`、`presence` 都排在别的身份一个变更集的后面，各花一次经过队列（一次追加的时间），它的下一个 `submit` 又排在它们后面。07 的会话每 15 s 一个 `ping`、光标动时每 100 ms 一个 `presence`（07 REQ-C41），在一个身份有两个以上连接、追加要几秒的文档里，诚实的写者的变更集等过 60 s（`ACK_TIMEOUT_MS`）、重连：A 的世界里光标在动的 H0 一小时重连 48 次，旁边是同一个用户的两个标签页（每次追加 5 s）；2 个连接、每次 20 s 的 Z 旁边 31 次（`hub.worlds.r21.test.ts` 里旧代码的数）。
2. **仍然成立的**（与为什么）：(a) 一个连接的帧按到达的顺序生效：`presence`、`ping` 在到达时放进队列，下一个帧在它们之后才交给房间，进的是同一个先进先出的队列（或 REQ-S181 的外面，之后放进末尾），所以在它们之后；`hello`、`submit` 处理完之前下一个帧不交给房间，所以一个放在外面的变更集之后的 `presence`、`ping` 照旧在它之后（REQ-S181 第 4 点 (a)）。(b) `hello` 之后的帧看得到加入：`join` 完成之后才交下一个帧（`hub.r21.test.ts`："a hello is followed only once the room is done with it"）。(c) 离开在连接交给了房间的帧之后：`closed()` 置 `open = false`、把 `leave` 接在连接的链的末尾，链在它之前的帧都走过之后才走到它，所以 `leave` 放进队列在交给了房间的帧之后（"a connection that goes after its presence went into the queue"）；在链里等着、轮到时 `open` 已为假的帧不交给房间（REQ-S15；第二十二轮更正，评审 A 的疑点 QA2：这里之前说"每个已到的帧"）。(d) REQ-S40：`presence`、`ping` 在房间处理完它之前照旧算一个等着的帧（`waiting`、`waitingChars`），放进了队列也算，所以上限、错误与之前相同（`too many frames waiting`、`too much waiting`）。第二十二轮：被后一个取代的 `presence` 不再算（REQ-S187）；Hub 只在接下来的帧会被收下时才不等它处理完（REQ-S188），所以一个帧一个帧交来的传输不再因它们被拒绝。第二十三轮：`presence` 算的是它的位置（REQ-S189），一个位置一个帧，到房间处理完为止。(e) 卸载、停机、`close()`、账、轮次、`seen`、冷却：都在房间的队列与账里，不看 Hub 什么时候交下一个帧（REQ-S181 第 4 点 (c)–(i) 照旧）。
3. **传输**：`Peer.message` 返回的 promise 在下一个帧可以交给房间时 resolve（§2.2），所以暂停读取的传输（REQ-S41）在 `presence`、`ping` 放进队列之后接着读，在 `hello`、`submit` 处理完之前照旧停着；不能暂停的传输照旧受 REQ-S40 约束。考虑过而没有用的：让 `Peer.message` 照旧在处理完时 resolve、只让 Hub 的链不等（暂停读取的传输仍然一个帧一次经过，A 的世界里 H0 一样重连）；Hub 自己回答 `ping`（`pong` 要在房间的队列里，带的是那时的修订号与摘要，05 REQ-P21）；在房间里把一个连接还没处理的 `presence` 合成最新的一个（改变 05 REQ-P20 第 2 点，每个 `presence` 都转发；第二十二轮用了它的一部分：接连的两个，REQ-S187）。第二十二轮（评审 R22P-A1）：这一条使暂停读取的传输把队列繁忙时诚实的会话的每个 `presence` 都读进队列，REQ-S40 数它们到处理完为止，队列繁忙超过约 `maxPendingFrames` × 100 ms 时诚实的会话被以 `too many frames waiting` 拒绝、从快照重新开始（A 的 c3-waiting：`maxPendingFrames` 128、写者追加 15 s 时读者被拒 33 次、编辑的写者 27 次；默认的上限、诚实的拥塞 30 分钟 10–11 次）。现在由 REQ-S187 与 REQ-S188 修正，这一条的目的（不调用存储的帧不各花一次经过）不变。
4. **代价**（10 LIM-186）：一个连接在队列里可以同时有至多 `maxPendingFrames` 个 `presence`、`ping`（之前至多一个帧在房间里，别的作为文本在 Hub 的链里等，REQ-S40 的依据）。它们是解析过的对象：诚实的会话的状态小，节流到每 100 ms 一个；一个通过鉴权、刻意造状态的连接（4 096 个字符的状态全是空对象）1 024 个约 85 MiB（文本约 4 MiB）。房间里它们是不调用存储的任务，一个 `hello` 也排在它们后面（REQ-S181 第 6 点）。第二十二轮：接连的 `presence` 合成一个（REQ-S187），所以一个连接在队列里的 `presence` 至多比它在队列里的别的帧（`ping`）多一个：诚实的会话每 15 s 一个 `ping`，队列卡住一分钟时它在队列里约 5 个 `presence` 与 4 个 `ping`（之前约 600 个 `presence`）；交替送 `ping` 与 `presence` 的连接至多 `maxPendingFrames` / 2 个 `presence`（约 43 MiB，同样的状态）。
5. **版本**：帧与它们的意义不变，只改 Hub 何时交下一个帧；旧的会话照常工作。不改变 `PROTOCOL_VERSION`（05）与 `OT_VERSION`（02）。

`hub.r21.test.ts` 是各部分（一个连接的 `ping`、`presence`、`submit` 在 Z 的一个变更集之后进队列，次序，`hello`，离开，REQ-S40 的两个上限，`Peer.message` 何时 resolve）；`hub.worlds.r21.test.ts` 是评审 A 的 b4 的七个、b2 的两个与协调者的六个世界（真实的 07 会话、光标、两种传输：直接交帧的与暂停读取的），各一小时，加一个随机的性质（`R21_RUNS`，默认 6，每个 30 分钟）。

**REQ-S188 一个帧一个帧交来的传输不因 REQ-S40 被拒绝**（第二十二轮评审 R22P-A1；REQ-S186、REQ-S40、REQ-S41）：Hub 只在接下来的帧不论是什么都会被 REQ-S40 收下时，才在 `presence` 或 `ping` 放进队列时就交下一个帧（`Peer.message` 的 promise resolve）：`waiting < maxPendingFrames` 且 `waitingChars + maxFrameChars ≤ maxPendingChars`（`waiting`、`waitingChars` 含这个帧与它之前还在算的帧）；否则等房间处理完它，与第二十一轮之前一样。Hub 等过的帧（`hello`、`submit`、这样等过的 `presence`、`ping`）在 `Peer.message` 的 promise resolve 之前就不再算（之前晚三个反应才减去，`maxPendingFrames` 为 1 时暂停读取的传输交来的每个下一个帧都是 `too many frames waiting`）。
1. **保证**：按到达顺序、在前一个帧的 promise resolve 之后才交下一个帧的传输（REQ-S41 的暂停读取，一次只有一个完整的帧时）从不被 REQ-S40 拒绝，不论两个上限多小：不等的帧之后下一个帧由上面的条件收下；等过的帧处理完时它之前的帧都处理完了（同一个先进先出的队列），它们与它都不再算，下一个帧面对的 `waiting` 是 0。之后的计数只会减少。暂停之前已经读进来的几个完整的帧，不等前一个的 promise 就交来的传输照旧受 REQ-S40 约束（10 LIM-36）；`serveWebSocket` 等（REQ-S41，收尾修正，见下）。第二十三轮更正（评审 A 的疑点 QA1）：这个保证只对一次交一个帧的传输成立。`serveWebSocket` 把一次读到的数据里的完整的帧同步地一起交来，之后才暂停（REQ-S41）；诚实的会话的帧相隔至少 100 ms（07 REQ-C41），服务进程及时读时每次读到的是一个帧（A 的 `a4-ws-honest`：同时没有结算的至多一个），但服务进程的事件循环被同步的工作占住 T 秒时，其间到的帧在下一次读里一起交来、一起算：诚实的会话约 10 × T 个 `presence` 加上它的 `ping`、`submit`。默认的 `maxPendingFrames`（1 024）要约 100 s 的停顿才碰到；部署把它调低到 n 时，事件循环停顿约 n / 10 s 就可能以 `too many frames waiting` 拒绝诚实的会话（它重连、从快照重新开始，修改照 07 §8 交代）。所以 n 不应低于最长的停顿要的数（10 LIM-186）。没有改代码：`ws.ts` 不在本轮协议的修改之内，按块之内的帧数暂停要改传输（A 的 `burst` 模型是这种情形的悲观的样子：`a3-burst-honest`）。收尾修正（第二十四轮评审 A 的疑点 QA2：默认值要的约 100 s 是悲观的估计）：改了传输。`serveWebSocket` 把一次读到的几个完整的帧按到达顺序留着，前一个帧的 promise resolve 之后才把下一个交给 Hub（REQ-S41），它是一次交一个帧的传输，这个保证对它成立，上面依赖停顿的下界不再有：事件循环停多久，其间到的帧都一个一个交来，同时在 Hub 里算的至多是一个（`ws.tidy.test.ts` 的 "REQ-S41"：`hello` 与 20 个 `ping` 在一次写里到达，`maxPendingFrames` 2，20 个 `pong`、没有错误，同时交给 Hub 的至多一个；修正前它们一起交来，连接以 `too many frames waiting` 被拒绝）。A 的 `a3-burst-honest` 是 Hub 层的模型，不经过传输，照旧说明一起交来的传输会怎样。
2. **REQ-S40 照旧**：上限与错误不变；不暂停读取的传输（直接交帧、一次交来许多）照旧在 `maxPendingFrames` 个帧或 `maxPendingChars` 个字符之后以 `too many frames waiting`、`too much waiting` 关闭（`hub.r22.test.ts`：上限 3 时直接交来的一串 `presence` 被拒绝）。
3. **代价**：条件不成立时一个连接的 `presence`、`ping` 又各等一次经过（REQ-S186 第 1 点的那种）；只在它已经有 `maxPendingFrames` − 1 个帧在算、或在算的文本超过 `maxPendingChars` − `maxFrameChars`（默认 4 Mi 个字符）时，诚实的会话（`presence` 合成之后，REQ-S187）在默认的上限下碰不到。
4. **为什么不是 A 建议的 (b)，"只提前交几个"**：一个固定的数在 `maxPendingFrames` 比它小时仍使诚实的会话被拒绝，比它大时与这里相同；这里的条件就是 REQ-S40 本身。

`hub.r22.test.ts` 的 "REQ-S188"（上限 1 时等过的 `presence` 之后下一个帧被收下；在等过的帧的 promise resolve 的那一反应里交来的 `submit` 与 `presence`；上限 3 时四个 `ping` 只有前两个不等；`maxPendingChars` 的条件）；`hub.worlds.r22.test.ts`：A 的 c3-waiting 的十个世界（真实的 07 会话、光标，A 的暂停读取的传输：新代码诚实的会话被拒 0 次，旧代码 7 个世界 10–33 次）、`maxPendingFrames` 1、2、4、8 时的读者与编辑的写者、一次交来几个帧的传输（REQ-S41 的那种）、第二十一轮的五个世界改用暂停读取的传输（H0 一个连接，存下的与对照相同）。

**REQ-S189 一个连接让 Hub 与房间留着的东西以 REQ-S40 的上限为界**（第二十三轮评审 R23P-A1；REQ-S40、REQ-S187、REQ-S188，10 LIM-186）：Hub 把一个 `presence` 的计数交给它在房间队列里的位置（`room.receive` 返回的 promise 认出位置，REQ-S187）。一个位置是 Hub 的一个记录：那个 promise、一个字符数（它记着的状态所来自的帧的长度）与"还算不算"。新的位置算它的第一个帧（一个帧，那么多字符），到那个 promise 结算为止（在它上面挂一个反应，在 `message` 与 `handle` 之外造的，所以不留帧的文本）；合进那个位置的帧（同一个 promise）取代被取代的帧的计数：`waiting` 不变，`waitingChars` 减去被取代的、加上新的（新帧在 `Peer.message` 时已照 REQ-S40 检查过），位置的字符数改成新帧的。这个 `presence` 交给房间之后 Hub 不再留着它的任何东西：`handle` 不给出房间的 promise（`ping` 照旧给出，它的帧算到房间处理完），所以 `message` 的那一串、帧的文本与闭包在下一个反应里就放掉。REQ-S188 等它时（条件不成立），房间处理完那个位置时 Hub 先让位置不再算、再让 `Peer.message` 的 promise resolve。房间给的 promise 被拒绝时（第二十四轮评审 A 的疑点 QA3）：真实的 `Room` 不会（`enqueue` 接住一切，拒绝的原因先交给 05 REQ-P62 的 `handled`），Hub 的房间总是这个 `Room`；万一被拒绝，REQ-S188 不等的那条路上位置照样不再算，拒绝交给 `handled`、不报告，等的那条路上 `await` 抛出，连接以 `INTERNAL` 关闭并报告。两条路不同而碰不到，收尾决定只写下来、不改代码：为碰不到的情形加一个报告的分支，只有替换了 `Room.prototype.receive` 的测试走得到（A 的 `q2-outside`）。
1. **为什么**（评审 A 的 a1、a2）：第二十二轮被取代的帧不再算，Hub 却为每个合进来的帧留着它的闭包（帧的文本、`release`）与跟着那个位置的 promise 的三个 promise，到房间处理完那个位置为止。房间的队列等着存储时（LIM-107：可以一直等），一个通过鉴权的连接（读者也行）一个帧一个帧送 `presence`，计数一直是 1，REQ-S188 一直交下一个帧，堆没有上限地长：30 万个 `null` 的状态 148.9 MiB（每个约 520 字节加帧的文本），4 万个 4 000 个字符的 174.6 MiB，`serveWebSocket` 上一个读者 1.3 s 送的 20 万个约 100 个字符的 124 MiB。现在 0.1 MiB（`hub.r23.test.ts` 的有界的样子：5 万个 `null` 的 24.8 → 0.1 MiB，5 000 个 4 000 个字符的 21.9 → 0.1 MiB，`serveWebSocket` 上 3 万个 18.9 → 0.3 MiB；A 自己的探针见处置记录）。
2. **界**：一个连接让 Hub 留着的：链里的帧的文本，每个都算着，至多 `maxPendingChars` 加一个帧（REQ-S40 的依据，又成立了）；每个还在队列里的位置一个记录，每个算一个帧，所以至多 `maxPendingFrames` 个，加上最后一个位置的记录（`lastPlace`，结算之后也留着，一个，到下一个 `presence`）；放进了队列的 `ping` 照旧算到处理完。让房间留着的：这个连接的位置与 `ping`（都在算），至多 `maxPendingFrames` 个任务；每个位置一个解析过的状态（最后合进来的），它所来自的帧的长度算在 `waitingChars` 里，所以这些状态所来自的帧合计至多 `maxPendingChars` 加一个帧的字符，每个至多 `MAX_PRESENCE_CHARS` 个字符（规范化的，05 REQ-P68）；解析过的对象比文本大（10 LIM-186 的数）。连接关闭之后，它已交给房间的位置与 `ping` 照旧留到房间轮到它们（那时什么也不做），仍在这个界之内，不再增加：新的连接的帧要等它的 `hello` 处理完才交给房间（`join` 也在这个队列里，REQ-S186 第 2 点 (b)），所以队列卡住时重连放不进新的位置。
3. **次序**（照旧，为什么）：Hub 把帧交给房间的时刻与次序没有变：`early()` 是第二十二轮的同一个条件，在同一个时刻求值（合成之后），`presence` 在条件成立时与之前在同一个反应里交下一个帧，不成立时同样等房间处理完那个位置；位置只改计数与 Hub 留着的东西，不改 `room.receive` 被调用的时刻。所以 REQ-S181 第 4 点（一个连接自己的帧按到达的顺序处理，(a)；`leave` 在交给了房间的帧之后，(b)；别的点不看 Hub 什么时候交下一个帧）、REQ-S186 第 2 点（(a)–(c) 是交帧的时刻与次序；(d) 的计数：一个位置一个帧，取代时减去被取代的，与第二十二轮相同的数；(e) 不看 Hub）与 REQ-S187（合成在房间里，Hub 的改动不碰它；第 2 点的次序是房间的队列的）都照旧成立。计数的数与第二十二轮相同（合成时放掉被取代的、留下新的），只有结算时减去的从"每个帧自己的"变成"位置的"：同一个数（`hub.worlds.r23.test.ts`，A 的 b1-merge-prop 的 400 个世界：P1–P6，包括计数回到 0 与暂停读取的连接从不被拒绝；A 的 b1 3 000 个、round 22 的 `c3-waiting`、round 21 的世界与协调者的 `c4-presence-extreme` 见处置记录）。
4. **考虑过而没有用的**：A 的一行草图（合并时放掉新帧、返回 `undefined`）：位置照旧算被取代的帧的字符，不是留下的状态的（A 自己的 H2 那一类：REQ-S187 说新的帧算），A 建议的方向就是这里做的（把新帧的计数与字符留在位置上）。让房间告诉 Hub 合成（换 `receive` 的返回）：promise 相同已经足够认出，改房间的接口没有必要。
5. **版本**：帧、它们的意义与 Hub 何时交下一个帧都不变，只改 Hub 留着的东西：不改变 `PROTOCOL_VERSION` 与 `OT_VERSION`；旧的会话照常工作。

`hub.r23.test.ts` 的 "R23P-A1"：2 000 个合进一个位置的帧在那个位置的 promise 上只挂一个反应（第二十二轮 2 000 个）；A 的 a1 与 a2 的有界的样子（`gc` 之后的堆）；位置算的是它记着的状态所来自的帧，结算之后一点也不算（只减一次）；交替送 `presence` 与 `ping` 时队列里至多 `maxPendingFrames` 个；"R23P-A2"：A 的 d1 的两个（R4、H2）。

**REQ-S56 告诉客户端的与告诉运维的**：以 `INTERNAL` 拒绝时，`error.msg` 是固定的文字，不含异常的内容：`authentication is unavailable`（`authenticate` 抛异常）、`the document could not be loaded`（装载或创建抛异常，REQ-S17）、`unexpected error`（`handle` 中未预期的异常）。原因以 `onError(unit, message, error)` 交给运维：`message` 是同一句文字加上 `': '` 和原因（05 REQ-P46 的 `reasonOf`：异常的 `message`；不是 `Error` 时是 `String(异常)`，转不成字符串时是它的类别；至多 `REASON_CHARS` 个码元，更长的截断并注明长度，05 REQ-P56），`unit` 是这个 `hello` 的 `unit`（未预期的异常：连接的 `unit`，还没有定下时为 `undefined`），`error` 是异常本身。传输的 `send`、`close` 抛出的异常也这样报告（`the transport could not send: <原因>`、`the transport could not close: <原因>`，REQ-S32）。`onError` 抛出的异常、它返回的 thenable 的拒绝都被忽略，不改变客户端得到的回答，也不影响 Hub（与房间的 REQ-S30 相同）。没有配置 `onError` 时这些原因不被记录。

**REQ-S104 捕获的值不一定是 `Error`**（第九轮评审 R9P-B5）：房间与 Hub 把捕获的异常、拒绝的理由写进消息、事件或运维的报告时，一律用 05 REQ-P46 的 `reasonOf`，不读 `(e as Error).message`。存储、`authenticate`、`clientId` 抛出或以 `undefined`、`null`、字符串、没有原型的对象、`toString` 会抛出的对象拒绝时，行为与 `Error` 相同：保存不了的快照不使房间停机（REQ-S10），失败的追加使房间以 `UNAVAILABLE` 停机（REQ-S2、REQ-S4），装载、鉴权、`clientId` 的失败给客户端 `INTERNAL`、给运维 REQ-S56 的文字。

> 依据（R9P-B5）：读 `undefined.message` 在 `catch` 里面又抛出 `TypeError`：以 `undefined` 拒绝 `saveSnapshot` 的存储使房间停机（REQ-S10 说它不该停），失败的追加以"unexpected error"停机，`toString` 抛出的值使运维看到的是 `unexpected error` 而不是 REQ-S56 的文字（`room.protocol.r9.test.ts`，改前 46 个里 14 个失败）。

**REQ-S123 部署的函数经 `settle` 调用**（第十轮评审 R10P-B1 的服务端一侧，05 REQ-P51）：Hub 调用 `authenticate` 与 `create` 经 `settle`：同步抛出与拒绝一样（`authenticate` 的：报告、`INTERNAL` `authentication is unavailable`；`create` 的：报告、`INTERNAL` `the document could not be loaded`，REQ-S56）；返回 thenable 时它的 `then` 读一次、调用一次，调用抛出是失败，`then` 返回的 promise 有处理；兑现的值不再被读 `then`。`clientId` 抛出时照旧（REQ-S74），它返回的 promise 不是 id，拒绝有处理（REQ-S74）。`authenticate` 返回的身份按 05 REQ-P50 读（`identityOf`：`Array.isArray` 也经 `attempt`）：撤销的代理、成员的 getter 抛出，都是会话读不了的身份（REQ-S74 的 `INTERNAL`）。一直不回调的 thenable 使这个 `hello` 一直等（10 LIM-107、LIM-45）。

> 依据（R10P-B1）：`await` 一个 `then` 写成 `async` 方法的 thenable 时，`then` 返回的 promise 没人处理，它的拒绝在 Node 里结束进程；身份的 getter 抛出时异常进入 `handle` 的兜底，运维看到的是 `unexpected error`。

**REQ-S128 Hub 的选项只读一次**（第十一轮评审 R11P-A4）：`new Hub(opts)` 把 `storage`、`authenticate`、`anonymousWriters`（REQ-S169）、`create`、`onError`、`now`、`room`（一个副本，它的自有成员各读一次、不可枚举的也读，第二十三轮，REQ-S55：`limits` 也是副本，REQ-S55 检查的就是它；`families` 是检查过的副本，REQ-S86；`clientId`）各读一次；之后的 `hello`、房间的打开与报告只用这些副本，部署之后对 `opts`、`opts.room`、`opts.room.limits` 的改动（以及 getter 之后给出的别的值）不改变 Hub 的任何行为。

> 依据（R11P-A4）：Hub 留着 `opts`，每个 `hello` 再读 `opts.authenticate`、每个房间再展开 `opts.room.limits`：一个之后会抛出的 getter 使 `hello` 得到 `unexpected error` 而不是 REQ-S123 的回答；构造之后改成 `NaN` 的限制绕过了 REQ-S55，之后打开的每个房间在第一次快照时停机（评审 A 的 `r11a-outside`）。只读一次之后，getter 抛出的那次 `hello` 照常由构造时读到的函数鉴权（`hub.r11.test.ts`）。

**REQ-S124 房间经 `settle` 调用存储**（第十轮评审 R10P-B4、R10P-B5，05 REQ-P50、REQ-P51）：房间调用存储的 `load`、`create`、`append`、`saveSnapshot` 都经 `settle`：同步抛出与拒绝一样。`saveSnapshot` 同步抛出时快照没存下，房间照常（REQ-S10；带标记时停机，REQ-S57）；`append` 同步抛出是追加的失败，账得知（REQ-S44）；`load`、`create` 同步抛出是装载或创建的失败（REQ-S17）。拒绝的理由的 `reload` 按 05 REQ-P50 读一次（自有的，`=== true`，`asksForReload`）：读不了（getter 抛出、撤销的代理）就是没有标记。理由要是对象（`typeof` 为 `'object'`，REQ-S57 说的"带自有属性"就是这个意思）：带 `reload: true` 的函数不是标记（第十一轮评审 B 的 QB4：没有哪个存储以函数拒绝）。

> 依据（R10P-B4、R10P-B5）：读理由的 `reload` 在处理函数里抛出时，追加的失败没有告诉账（REQ-S71 的 strike、文档的 `fails` 都不变）、房间以 `INTERNAL` `unexpected error` 停机，快照的失败使房间停机；不是 `async` 的存储同步抛出的 `saveSnapshot` 在提交流水线第 10 步之外抛出，房间在变更集已经确认之后以 `INTERNAL` 停机（REQ-S10 说没存下的快照什么也不停）。

> 依据（第五轮评审 QB4）：装载失败的原因曾截到 200 字符后原样发给客户端，例如 `EACCES: permission denied, open '/var/folders/…/root/doc/log.jsonl.tmp'`：任何通过鉴权的客户端都能看到服务器的目录布局。对 `INTERNAL` 客户端只能重连（05 REQ-P17），原因对它没有用处；运维需要它，而鉴权失败的原因此前根本没有被记录。房间停机的原因本来就只经 `failed` 事件报告，发给成员的是固定的文字（§3.4）。

`closed()`：置 `open = false`；只执行一次：在链的末尾，若 `room` 非空则 `room.leave(conn)` 并置 `room = null`；若 `unit` 已定则 `release(unit)`（§2.6）。其中的异常被吞掉。

**REQ-S40 入站积压上限**：`waiting` 是该连接已交来、尚未处理完的帧数，`waitingChars` 是它们的字符数之和。`Peer.message(raw)` 在把帧排进这条连接的 promise 链之前依次检查：

1. `finished` 或 `open` 为假 → 忽略（不保存这个帧）。
2. `raw` 不是字符串 → `refuse(PROTOCOL, 'frame is not text', false)`；长度 > `maxFrameChars` → 会话每次都会重发的帧（05 REQ-P40）按 REQ-S84，其余 `refuse(PROTOCOL, 'frame too large', false)`。
3. `waiting ≥ maxPendingFrames` → `refuse(PROTOCOL, 'too many frames waiting', false)`。
4. `waiting > 0` 且 `waitingChars + 长度 > maxPendingChars` → `refuse(PROTOCOL, 'too much waiting', false)`。
5. 否则 `waiting += 1`，`waitingChars += 长度`，排进链；该帧处理完（无论结果如何）之后再减去（Hub 等过的帧：在 `Peer.message` 的 promise resolve 之前，REQ-S188）。`presence`、`ping` 放进房间的队列之后 Hub 就处理下一个帧（REQ-S186；只在接下来的帧会被收下时，REQ-S188），它们照旧算到房间处理完它们为止；被后一个取代的 `presence` 在被取代时减去（REQ-S187，第二十二轮）。第二十三轮（REQ-S189）：`presence` 的计数交给它在队列里的位置，位置算一个帧，字符数是它记着的状态所来自的那个帧的；合进来的帧的计数取代被取代的帧的，帧本身 Hub 不再留着。

第 2–4 步拒绝之后连接已关闭：这个帧不排队；已经排在链里的帧轮到时因 `open` 为假而不被处理（REQ-S15），它们占用的内存至多是上限所允许的那么多，链走到时释放。没有东西在等待时，一个不超过 `maxFrameChars` 的帧总是被接受，不论 `maxPendingChars` 多小。

> 依据：帧曾经无条件地挂在连接的 promise 链上。鉴权是异步的（向身份服务核对令牌），评审者在鉴权返回之前发了 150 个 4 MiB 的帧，服务端为这个最终被拒绝的连接保留了 723 MiB（R3P-10）；通过鉴权的连接在房间的队列繁忙时同样可以灌入帧。超长的帧也曾要等轮到它时才被拒绝。诚实的客户端同一时刻只有一个变更集在途（07），等待中的帧是一个 `submit` 加上若干 `ping`、`presence`，远在上限之内。`presence` 曾经每次调用发一帧，服务端长时间不读某个连接之后一次送达的帧可以超过 1 024 个（第四轮评审的疑点 Q3，第五轮评审在传输层确认：900 帧通过，1 100 帧被拒绝）；现在会话对它节流，服务端不读也不回时一个连接上至多约 754 帧（07 REQ-C41，余下的情形见 10 LIM-36）。服务端自己仍不限制 `presence` 的频率（§9）。上限之内的突发仍按到达顺序全部处理。不是字符串的东西没有可以计入 `waitingChars` 的长度：它曾按 0 个字符计，一个把 `Buffer` 交来的传输因此绕过了字符数上限（第四轮评审的疑点 Q4）；`serveWebSocket` 交来的总是字符串。一个连接在 Hub 里占用的入站内存因此不超过 `maxPendingChars` 加一个帧，即默认 `3 × MAX_FRAME_CHARS` 个字符；传输层自己的缓冲见 REQ-S41 和 LIM-28（10）。第二十一轮（REQ-S186）：这是文本的界；放进了房间的队列的 `presence`、`ping`（至多 `maxPendingFrames` 个）是解析过的对象，见 10 LIM-186。第二十二轮（评审 R22P-A1）：第二十一轮之后暂停读取的传输把诚实的会话在队列繁忙时的每个 `presence` 读进队列，这一条数它们到处理完，诚实的会话被拒绝；现在接连的 `presence` 合成一个（REQ-S187），Hub 只在接下来的帧会被收下时才不等（REQ-S188），一个帧一个帧交来的传输不再被拒绝，这一条对滥用的连接的上限与错误不变。第二十三轮（评审 R23P-A1）：第二十二轮的 REQ-S187 使被取代的帧不再算，Hub 却仍留着它（文本、闭包、等那个位置的 promise）到房间处理完那个位置：上面说的"不超过 `maxPendingChars` 加一个帧"不成立了（队列等着存储时一个读者一个帧一个帧送 `presence`，30 万个留下 149 MiB）。现在由 REQ-S189 恢复：Hub 为一个位置只留一个小的记录，合进来的帧什么也不留下。

**REQ-S84 `maxFrameChars` 小于会话每次都会重发的帧**（第七轮评审 R7P-B8，05 REQ-P40）：REQ-S40 第 2 步的帧长于 `maxFrameChars`、而按 05 的 `unshrinkable` 是 `hello` 或 `presence` 时，Hub 回答 `error{VERSION, 'frame too large: this server takes frames of at most <maxFrameChars> characters', fatal:true}` 并关闭，同时 `onError(连接的 unit, "a session's <hello|presence> of <长度> characters is larger than maxFrameChars (<maxFrameChars>), and the session would send it again on every attempt: it is stopped (REQ-S84)", undefined)`（`unit` 还没有定下时为 `undefined`）。会话停止（05 REQ-P17），不再重连。别的超长帧照旧是不致命的 `PROTOCOL`，不报告。

> 依据（R7P-B8）：`maxFrameChars` 曾经可以小于会话的 `hello`（Hub 接受 1 到 0x1fffffe8 的任何整数，REQ-S55），每次尝试都得到不致命的 `PROTOCOL`，会话无止境地重连，应用只看到一串不致命的错误，运维什么也不知道；比会话可以设的在线状态小时同样如此（会话在每个 `welcome` 之后重发它，07 REQ-C27）。不在构造时要求更大的 `maxFrameChars`：`hello` 的长度取决于会话的选项（token、族），通常只有一两百个字符，而小的上限是合法的设置（测试用 1、200、1 000）。所以在帧到达时判断：这个帧会原样再来，答复让会话停下，原因交给能改设置的人。

### 2.4 版本、鉴权与检查顺序

**REQ-S16 鉴权与检查顺序**：
1. 每个通过了版本检查和限频的 `hello`（包括同一连接上的再次 `hello`）都以 `(hello.token, hello.unit)` 调用一次 `authenticate`。返回的 `Identity` 决定这次加入的 `user` 和 `role`；返回 `null` 或别的假值（REQ-S85）→ `error{AUTH, fatal:true}` 并关闭；抛异常，或返回的身份不合格（REQ-S74）→ `error{INTERNAL, fatal:false}` 并关闭。没有配置 `authenticate` 时每个连接都是匿名的 `reader`，Hub 以 `anonymousWriters: true` 创建时是匿名的 `writer`（REQ-S169，ASM-3）。
2. 一个 `hello` 的检查顺序是：解析（字段不合格时按 05 REQ-P31 的错误码）→ `unit` 一致 → 未在停机 → 协议与转换库版本（REQ-P12）→ 限频（REQ-P14 第 5 点）→ 鉴权 → 身份与 client id（REQ-S74）→ 装载或创建文档 → 未在停机 → 加入（房间内再次检查版本，然后检查 opaque 族，REQ-S9，再次检查身份与 id）。

**REQ-S169 没有 `authenticate` 时，匿名的写要部署明说**（第十五轮，用户读了 10 LIM-146 之后的决定）：没有配置 `authenticate` 的 Hub 把每个连接当作 `{user: 'anonymous', role: 'reader'}`：它能读，收到别人的提交与 presence；它的变更集以 `reject{FORBIDDEN, 'this connection is read-only'}` 拒绝，不追加，也不问账。部署以 Hub 的选项 `anonymousWriters: true` 打开匿名的写：每个连接都是 `{user: 'anonymous', role: 'writer'}`（第十五轮之前的默认）。这时所有写者是一个身份：一个追加一直失败的写者使别人一直存不下，任何写者都能使房间一再停机（REQ-S168 第 4 点，10 LIM-146 照它写的成立）。有 `authenticate` 时这个选项不起作用，身份是 `authenticate` 给的。选项在 `new Hub` 时读一次（REQ-S128）并检查（REQ-S55）：只有 `true` 打开，`true`、`false`、不给之外的值抛出 `TypeError`。
1. **读者照旧放进来**：LIM-146 的伤害都来自追加（失败的追加使房间停机、占满账、在轮次里排在前面），读者不追加。没有鉴权时谁都能读每个文档，这与之前一样，是 05 ASM-3 第 1 点（只适用于可信网络）的事；把读者也拒绝，没有鉴权的 Hub 就什么也不能做，却不多挡住任何 LIM-146 的伤害。`create`（不存在的文档的初始内容）照旧以连接的身份调用，读者也是：部署的 `create` 看 `identity.role` 决定。
2. **读者的变更集不问账**（提交流水线第 1c、1d 步只对 writer）：直接在第 2 步以 `FORBIDDEN` 拒绝。之前读者的变更集也问账：文档的等待里它被送走（`UNAVAILABLE`），并且按 REQ-S168 第 2 点登记为在等文档的轮次；它从不被试，在尝试的次序里永远最早，失败过的身份都让给它，直到轮次结束（文档最后一次失败之后 2M + `APPEND_WAITER_MS`）。有 `authenticate` 的部署里任何读者身份都能这样挡住失败过的写者。第十五轮作者在定这一条时发现，改了（变异体 S204）。

`hub.r15.test.ts` 的 "REQ-S169" 六条：没有选项时是读者、`FORBIDDEN`、存储没有追加；`anonymousWriters: true` 时是写者、存下；有 `authenticate` 时选项不起作用（`true`、`false`、不给都一样）；不是布尔值的抛出 `TypeError`；只读一次；读者的变更集不问账（房间的 `appendGuard.verdict` 没有被调用）。

**REQ-S74 部署的函数返回的东西在进入帧之前检查**（第六轮评审 R6P-B6，10 LIM-51）：`authenticate` 返回的身份进入这个连接的每个 `welcome` 与 `presence`，`clientId`（`RoomOptions.clientId`，默认 `clientIdOf`）返回的 id 进入关于这个客户端的每一帧和快照的 `seqs`。Hub 在鉴权之后、装载文档之前检查它们，用客户端解析函数的谓词（05 REQ-P30）：
- 身份是对象，`user` 是字符串，`role` 是 `'writer'` 或 `'reader'`（依次检查；不合格的 `user` 与随后不再看的 `role`、不合格的 `role` 都经 05 REQ-P51 的 `whenRejected`，被拒绝的 promise 有了处理，05 REQ-P60，第十三轮评审 R13P-B3）；否则 `error{INTERNAL, msg:'authentication is unavailable', fatal:false}` 并关闭，`onError(unit, 'authentication returned an identity no session could read: <哪个字段是什么>', identity)`，不装载、不创建文档。
- client id 是 id（1 到 `MAX_ID_LENGTH` 个码元的字符串），且是快照的键可以是的（`isAllowedKey`：不是 `__proto__`，不含反斜杠）；否则 `error{INTERNAL, msg:'the client id is unavailable', fatal:false}` 并关闭，`onError(unit, 'clientId returned what is no client id: <它>', id)`。`clientId` 抛异常时同样回答，`onError` 的消息是 `clientId failed: <异常的消息>`。`clientId` 返回 thenable（写成 `async` 的函数返回 promise）时同样以 `the client id is unavailable` 拒绝，并给它挂上拒绝的处理（第八轮评审 R8P-B3）：它被拒绝时 `onError(unit, 'clientId returned a promise that was rejected: <原因>', 原因)`；读它的 `then` 或调用它时抛出的东西不管（与观察者一样，`observe`）。此前没有人等它，每个 `hello` 一个无人处理的拒绝，Node 默认因此结束进程。
Hub 把检查过的 id 交给 `Room.join`。房间在加入时再次检查身份和 id（没有 Hub 的场合同样安全），不合格时同样回答，原因以房间的 `error` 事件给出（`the identity of a join is one no session could read: …`、`clientId returned what is no client id: …`、`clientId failed: …`；thenable 被拒绝时另有一个 `clientId returned a promise that was rejected: …`）；合格时房间保存 `{user, role}` 的副本：之后鉴权函数的调用方改动那个对象，不改变发出的任何东西。身份的每个字段只读一次（REQ-S82）。会话看到的是不致命的 `INTERNAL`：它带退避重连，运维从 `onError` 得知原因（不把原因发给客户端，REQ-S56）。
3. 因此版本不一致的客户端在服务端为它调用鉴权函数、查找、装载或创建文档之前就被拒绝；族的检查需要房间的 `caps`，在装载之后。

> 依据：版本检查曾只在房间里进行，一个最终会被 `VERSION` 拒绝的客户端仍会让服务端装载文档，在配置了 `create` 时甚至以它的身份创建一个新文档。房间里保留的第二次检查不改变结果，只让 `Room.join` 在没有 Hub 的场合（测试、工具）同样安全。

**REQ-S82 身份只读一次**（第七轮评审 R7P-B3）：Hub 对 `authenticate` 返回的对象、房间对交给 `Room.join` 的身份，各自只读一次 `user` 与 `role`（`identityOf`，返回读到的值建成的新对象，或说出哪个字段不合格）。检查的是读到的值，此后只用这个副本：Hub 把它的副本交给房间，房间保存自己的副本。一个每次读都给出不同值的身份（getter、`Proxy`）因此不能让检查与帧看到不同的东西。

> 依据（R7P-B3）：Hub 检查时读一次 `identity.user`，房间检查时再读一次，保存副本时又读一次；一个第一次读是 `'u'`、之后是 7 的 getter 通过了 Hub 的检查，`welcome` 带着 `user: 7` 发出（或房间的检查读到 7，以 `INTERNAL` 拒绝），每个会话都拒绝这样的 `welcome` 并重连，永远如此。部署的鉴权函数通常返回普通对象；但 REQ-S74 说的是"检查过的就是发出的"，不能依赖它。

**REQ-S85 鉴权返回假值即拒绝**（第七轮评审 QB6）：`authenticate` 返回（或兑现为）任何假值——`null`、`undefined`、`false`、`0`、`NaN`、空串——都是"不允许"：`error{AUTH, 'not allowed', fatal:true}` 并关闭，不告诉运维（这是鉴权的正常结果）。别的不是合格身份的值（非零的数、非空的字符串、缺少字段的对象）是 `INTERNAL`（REQ-S74）。

> 依据（QB6）：规范曾说返回 `null` 是 `AUTH`，代码对任何假值都这样做（`!identity`），没有测试固定哪一种（评审者 B 的变异体 H02 把它改成 `=== null` 后存活）。`undefined` 是一个忘了写 `return` 的鉴权函数最可能的结果：当作 `INTERNAL`，会话无止境地重连；当作 `AUTH`，会话停下，应用看到原因。规范改为与代码一致，`hub.protocol.r7.test.ts` 固定它。

### 2.5 房间的加载

**REQ-S17 加载、创建与替换**：`roomFor(unit, identity)`：
1. `rooms: Map<unit, Promise<Room | null>>` 中已有该 `unit` 的 promise（包括尚未完成的）→ 返回它。
2. 否则开始加载：`Room.open(unit, storage, opts.room)`；结果为 `null`（文档不存在）、Hub 不在停机（`closing` 为假）且配置了 `create` 时，`initial = await create(unit, identity)`，`initial` 非空且 Hub 仍不在停机时 `Room.create(unit, storage, initial, opts.room)`，否则结果为 `null`。把这个 promise 放进表中。
3. 该 promise 解析为 `null` 或被拒绝时，若表中仍是它，就把它从表中去掉。
4. 一个 `hello` 得到的房间已停机（`dead`）时，若表中仍是给出它的那个 promise，就把它去掉（判断与去掉之间没有 `await`），再取一次；连续三次都得到已停机的房间 → `error{UNAVAILABLE}` 并关闭。
5. 加载或创建抛出异常时，等待它的 `hello` 得到 `error{INTERNAL, 'the document could not be loaded', fatal:false}` 并被关闭，不含原因；原因只交给 `onError`（REQ-S56，第五轮评审 QB4）。

由此：同一文档的并发 `hello` 共用一次加载；加载失败在下一个 `hello` 时重试；已停机的房间在下一个到达它的 `hello` 时被替换，新房间从存储重新加载；两个同时发现房间已停机的 `hello` 只去掉一次，第二个拿到第一个开始的新加载。`create` 收到的是触发创建的那个 `hello` 的身份。

> 依据：替换曾不检查表中是否仍是旧的 promise：两个同时到达的 `hello` 各自把表项换成新的加载，同一文档有了两个房间，日志里出现重复的 rev（R2P-1）。三次的上限使一个刚装载就停机的文档（例如存储在追加时总是失败）不会让 `hello` 无限循环。

### 2.6 引用计数与卸载

**REQ-S18 引用计数**：`refs[unit]` 是第一个 `hello` 指向该文档、且尚未 `closed()` 的连接数。连接的第一个 `hello` 在任何 `await` 之前加 1；`closed()` 时减 1（`release`）：

```
release(unit):
  if refs[unit] > 1: refs[unit] −= 1; return
  删除 refs[unit]
  卸载留下的房间里到期的（REQ-S102）
  p = rooms[unit]; if p 不存在: return
  room = await p（被拒绝时视为 null）
  heldBack = 账 W 之内送走过写者                      // REQ-S207：在 flush 之前读（它存下的快照可以使账为空、被忘掉）
  if room: unloading[unit] = room.flush(); await 它  // §3.12；文档 down 时不存快照（REQ-S101）；这期间的 hello 等它（REQ-S127）
  if refs[unit] 仍不存在 且 rooms[unit] 仍是 p:     // 这一判断与删除之间没有 await
    if room 没有停机 且 (文档 down 或 heldBack 或 账 W 之内送走过写者) 且 留下的不到 64 个: 留下这个房间，从此刻（flush 结束时）算（down：M，REQ-S102；否则 W，REQ-S206）; return
    从 rooms 中删除 unit
```

`flush` 在这里保存卸载的快照：房间里已经没有成员，`head > lastSnapshotRev` 就保存（第七轮评审之前没有测试固定这一点，只在有成员时保存的变异体存活，R7P-A5；`hub.ledger.r7.test.ts`），文档 down 时除外（REQ-S101）。它被拒绝时不是账的一次尝试（REQ-S77）。

保证：只有在没有任何连接绑定、也没有连接正在绑定到某文档时，它的 `Room` 才会从 Hub 中移除；卸载期间（`flush` 时）到达的 `hello` 等 `flush` 结束，房间没有停机就加入同一个房间（REQ-S127）。在同一个 `Hub` 里，一个文档同一时刻至多有一个能提交的 `Room` 对象（已停机的房间不提交，§3.4）。

> 依据：如果计数在鉴权之后才加，或判断与删除之间有 `await`，一个在卸载期间开始的加入会留在一个已被移出表的房间上，下一个 `hello` 又打开一个新房间，同一文档就有两个房间各自提交。

**REQ-S101 文档 down 时卸载不存快照**（第九轮评审 R9P-A3、R9P-A4）：房间的 `flush()`（§3.12）在它的文档 down 时（账的 `fails > 0`：最后一次存下之后有尝试失败过；Hub 经 `appendGuard.down()` 告诉房间，没有 Hub 的房间没有这一问）不保存快照。文档 up 之后的卸载照旧保存。`close()`（REQ-S29）照旧保存。

> 依据：故障中卸载的快照几乎总被拒绝，它什么也不留下（日志里有一切），却要算一次摘要、写一次 `bookToJson`；它被拒绝不是尝试（REQ-S77），带标记时却使房间停机。慢的存储里带标记的拒绝 40 s、70 s 才回来时，写者在快照还没结算时重新连上、加入同一个房间（`flush` 期间房间仍在表里），随后回来的拒绝使它加入的房间停机：一小时 59–60 次、41–42 次有人连着的停机，REQ-S72 (1) 的界是 22（R9P-A4；`hub.ledger.prop.test.ts` 的 marked-slow-40、marked-slow-70 模型，改前 12 次运行里各 6、7 次不成立 L3）。不存这个快照不丢任何东西：下一次装载照样从最后存下的快照重放日志。

**REQ-S102 留下 down 的文档的房间**（第九轮评审 R9P-A2、R9P-A3）：引用计数降到 0 时，房间没有停机、文档 down 的，Hub 不卸载它，留下 M（`APPEND_RETRY_MAX_MS`，按房间的限制；从 `release` 的 `flush` 结束时算，第二十七轮改正文字：这里原来写"从这一刻起"，代码一向在 `flush` 之后算，见 REQ-S206 第 2 点）：这期间来的 `hello` 加入同一个房间，不重新装载（不重放、不读回）；文档有房间，它的账照 REQ-S92 留下。留下的期满，或文档 up 之后再有人离开，房间照旧卸载（期满时文档还 down，不存快照：REQ-S101；文档 up、账 `APPEND_WAITER_MS` 之内送走过写者时见 REQ-S206）。至多留下 64 个（`MAX_KEPT_ROOMS`，REQ-S206 留下的也算在内）：已经留下 64 个时，之后离开的房间照旧卸载（不存快照），留下的不为它卸载（第十轮评审 R10P-A1；之前卸载留得最久的）。多于 64 个文档 down 时，没有留下的房间的文档的代价见 REQ-S125 与 10 LIM-106。到期是顺便查的：每次清扫账（REQ-S44 第 4 点）、每次为 `hello` 找房间、每次 `release` 时卸载到期的；没有人来的 Hub 把它们留到下一个 `hello` 或 `close()`（LIM-95）。`hub.close()` 关闭留下的房间（REQ-S29 第 2 步，它们在房间表里）。

> 依据：故障中独自一人的写者每次重连（LIM-58 (1)：约每小时 160 次）都使文档整个装载一次（重放、REQ-S81 的整份读回），卸载时又存一次快照：10 万格的文档一次重连 228.6 ms CPU，有读者时 0.06 ms（评审 A 的 `r9a-cycle`，本机；评审 A 量得 290 ms 与 0.12 ms，R9P-A3）。改后独自一人 0.03 ms、有读者 0.08 ms（同一探针），故障中的装载至多每次停机一次（`hub.ledger.prop.test.ts` 的性质 L8，outage-alone 模型改前 12 次运行里 7 次不成立）。读者在两次来访之间断线一次时，卸载的清扫曾删掉已过 2M 的账，下一次来访重走文档等待的斜坡：一小时 23–24 次停机，界 22（R9P-A2，marked-visits-blip 模型）；房间留下 M，读者几秒后回来加入同一个房间，账一直有房间。M 是 REQ-S70 的强制追加间隔：留得更久，账也不会因此更早被用到。

**REQ-S206 文档 up 时为被送走的写者留下房间**（第二十五、二十六轮的收尾，评审 R26P-A1 = R26P-B1；REQ-S102、REQ-S168、REQ-S176）：引用计数降到 0 时，房间没有停机、文档 up、它的账在 `APPEND_WAITER_MS`（W，按房间的限制，默认 60 s）之内以判定送走过一个变更集（`verdict` 的 `wait`，不论为什么：身份的冷却 REQ-S176、文档的轮次 REQ-S168、记录自己的等待、满了的账 REQ-S154）时，Hub 也不卸载它，从 `release` 的 `flush` 结束时起留下 W（不是 M）：被送走的写者在 W 之内回来（07 REQ-C82，REQ-S178），加入同一个房间，不重新装载。"在 W 之内送走过"在引用计数降到 0、房间的 promise 结算之后，`release` 的 `flush` 之前读（REQ-S207）。留下的期满之后卸载，不存快照（`release` 的 `flush` 在文档 up 时已存过，其间没有人加入）；到期与 REQ-S102 留下的一样是顺便查的：每次清扫账、为 `hello` 找房间、`release` 时卸载到期的，没有人来的 Hub 把它留到下一个 `hello` 或 `close()`（10 LIM-95；收尾之后的修复，评审 B 的 RWP-B6：这里原来写"期满时卸载"，读起来是按时卸载，代码一向是顺便查的；按时卸载要给 Hub 一个定时器，代价与 LIM-95 相同、至多 64 个，所以改文字）；期间有人加入、再离开时按这一条或 REQ-S102 重新判断。它与 REQ-S102 留下的共用至多 64 个的上限：满了时文档 up 的房间照旧卸载（10 LIM-106）。REQ-S125 不变：文档 up 时 `hello` 照常装载（第十一轮 R11P-A2：欢迎清除存下了却报告为拒绝的记录，REQ-S130）。
1. **为什么**：存储恢复之后（文档 up），轮次（REQ-S168："不论文档 down 还是 up"）与冷却（至多 M）还在送走写者，而房间在每次离开时卸载：这样的写者独自在文档里时每次重连都整个装载一次文档（重放、REQ-S81 的读回）、又被送走。评审 A 的 a1（两个各有身份的写者，存储恢复之后 40 s 里 A 重连 10 次）：10 次装载、没有停机；评审 B 的 `l8.test.ts`（各有身份，故障 1–20 分钟）：存储恢复之后 2、3、4 个写者最多 26、71、140 次装载；`hub.ledger.prop.test.ts` 在 `LEDGER_IDENTITY=own` 下性质 L8 不成立（slow-120、2 个写者、卸载：种子 1047 装载 9 次、停机 3 次，界 5；种子 2047 12 次）。所有写者是一个身份时不出现（轮次只让给别的身份），默认的性质测试因此没有看见。现在 a1 0 次、B 的世界 0 次（1–3 个写者一个身份、1–4 个写者各有身份），性质测试在两种身份下都成立（种子 1000–1059 与 2000–2119，`LEDGER_IDENTITY=own`）。
2. **有界**：文档 up 时只有冷却、轮次、记录自己的等待与满了的账会送走变更集（文档的等待只在 down 时），没有一个晚于文档最后一次失败之后 2M + W（轮次：REQ-S168 的界；记录在它最后一次失败之后 2M 过期，满了的账那时也不满；冷却与记录的等待至多 M）。最后一个成员可以在最后一次送走之后至多 W 才离开（其间别的成员在，`holdsBack` 仍为真），留下又从那次离开的 `release` 的 `flush` 结束时算 W：所以为此留下房间至多到最后一次送走之后 2W + D，D 是那次 `flush` 的时长（存下快照、等房间队列里还没做完的追加，REQ-S180；其间房间本来就装着，`hello` 等它，REQ-S127），最晚是文档最后一次失败之后 2M + 3W + D（默认 F + 780 s + D）。第二十七轮（评审 A 的 R27P-A2）改正：这里原来写 2W，没有算 D：REQ-S207 在 `flush` 之前读，W 却从 `flush` 结束时算（A 的 h1：D = 30 s 时留到送走之后 149 s，旧的界 120 s）。改文字，不改代码：从读的时候算，长于 W 的 `flush` 一结束房间就已经到期、当场卸载，被送走的写者回来照样装载，正是 REQ-S207 要防的；W 是写者回来要的时长，从房间可能被卸载的那一刻算才有意义。`hub.p27.test.ts` 的 "R27P-A2"（D = 0 与 30 s：留到离开 + D + W，在送走之后 2W + D 之内；那之前读者加入它不装载，之后装载）。每次留下 W，期满（顺便查的，见上）或下一次离开时重新判断。收尾之后的修复（评审 A 的 RWP-A2）：这里原来写"至多到那时再加 W"（2M + 2W），少算了离开可以晚到送走之后 W：A 的 p1 B1（M = 30 s，一连串让给彼此的轮次）留到 241 s，原来的界 186 s、现在的 246 s；B2（默认限制，读者在送走之后 W − 1 s 离开）留到送走之后 2W − 1 s。`hub.pw2.test.ts` 的 "RWP-A2" 固定两者。
3. **时钟往回跳**（REQ-S153 第 2 点）：送走的时刻与账的别的时刻一样，晚于跳回到的读数时改为它；留下的房间的到期按它留下的时长（M 或 W）改：`until` 晚于现在加上它的时长时改为现在加上它的时长。
4. 只改服务端何时卸载房间：帧、它们的意义与次序不变，`PROTOCOL_VERSION`、`OT_VERSION` 不变，不是两端都要遵守的规则。`hub.pwrap.test.ts` 的 "R26P-A1"（A 的 a1、W 之后照旧卸载、留下 W 而不是 M、冷却、时钟往回跳）；`hub.ledger.prop.test.ts` 的默认运行里的 `OWN_L8`（各有身份的 23 个有故障的世界，含种子 1047、2047 与 1010）。收尾之后的修复（评审 A 的 RWP-A3、RWP-A4）：`hub.ledger.prop.test.ts` 的性质 L8R 在每个有故障的世界里数存储恢复之后的装载（至多 1 + 那之后的停机，有没有成员都算），默认运行与 `OWN_L8` 都查，两种身份下都是（L8 只数故障窗口里的；`holdsBack` 恒为假时（目录的 H340）`OWN_L8` 的 23 个世界里 L8 不成立 5 个、L8R 不成立 6 个，其中 5 个只有 L8R 看得到）；`hub.pw2.test.ts` 的 "RWP-A4" 钉住窗长 W（A 的 B2）、满了的账算送走（A 的 MA2，新造的：账里 1 024 条各属一个身份的记录，文档 up）、64 个的上限（K3）、时钟往回跳时从没送走过的账不算送走（K2）、W 留下的到期按 W 改（K1）。

**REQ-S207 "W 之内送走过写者"在 `release` 的 `flush` 之前读**（第二十五、二十六轮收尾之后的修复，评审 A 的 RWP-A1；REQ-S206、REQ-S44，10 LIM-58 (1)）：`release` 在引用计数降到 0、房间的 promise 结算之后、调用房间的 `flush` 之前读账的 `holdsBack()`（账 W 之内以判定送走过一个变更集）；`flush` 之后判断留下时，账还在就再读一次（两者取或），文档是否 down 照旧在 `flush` 之后读（其间房间队列里还没做完的追加可能失败）。第二十七轮（评审 B 的疑点 QB3、A 的 QA3）：(1) 读在房间的 promise 结算之后，比计数到 0 晚一个 `await`（房间还在装载时有人连上又离开的窄窗）；`hub.ts` 的注释原来写"计数到 0 时读"，已改成代码做的。"送走过"记在账里，账在最后一个成员离开之前就没有了时读到的是"没有账"：清扫（REQ-S44 第 4 点：任何失败、装载一个房间、卸载一个房间时）删除文档 up 的过期的账，不看它 W 之内送走过写者（轮次可以在最后一次失败之后 2M + W 还送走写者，REQ-S168，那时账已过期）；这个 `await` 只是多一个这样的窗口。那时房间不为被送走的写者留下，它回来时装载一次；账与它的轮次已经没有了，它的变更集照常存下，所以每本账至多一次；要别的文档的失败、装载或留下的房间到期来清扫，所以只在多个文档的 Hub 上（性质测试的世界只有一个文档，看不到它；A 的疑点 QA2 说的 L8R 的余量是另一回事，见处置记录）。作者的探针 `.review-scratch/p27-fix/probes/qb3-sweep.test.ts`（hub.pw2 的 B1 世界：150 s 时另一个文档装载，账被清扫，181 s 读者离开时房间不留下，B 在 182 s 回来装载 1 次、`ack`；不清扫的对照留到 241 s、装载 0 次）；`hub.p27.test.ts` 的 "QB3" 固定这一点。不改：清扫或存下时为 `holdsBack` 留下账，会让账的轮次也活得更久，回来的写者可能被同一个轮次再送走，这比一次装载贵，要的是另一组性质（10 LIM-58 (1)）。(2) 第二次读不是多余的："送走过"在 `flush` 期间只有时钟往回跳才能由假变真（REQ-S153 第 2 点：晚于跳回到的读数的送走时刻改为它，账在那一刻送走过写者），那时按这条规则房间应当留下；去掉它（A 的变异体 MH1）就卸载。`hub.p27.test.ts` 的 "QA3, QB3"（`flush` 期间时钟往回跳 100 s：留下 W；不跳的对照卸载）。之前只在 `flush` 之后读：文档 up 时 `flush` 存一个快照，存下是一次存下（`success`），账里没有剩下什么时（记录过期、最后一次失败的追加在 2M 之前、`latestStop` 过期）它被忘掉（REQ-S44 第 4 点），`ms` 按"没有账"取 0：几秒前被轮次送走的写者的房间照样卸载，它回来时再装载一次（A 的 p1 B3：M = 30 s，B 在 65 s 被送走，最后一个成员 D 在 65.5 s 离开，B 在 66 s 回来装载；性质世界里 M = W = 60 s 时 440 个里 2 个 L8R 不成立）。现在房间留下 W，B 加入它；账已经忘掉，轮次也随它没有了，B 的变更集照常存下（之前回来时装载的新房间里也是这样）。只改服务端何时卸载房间：帧不变，版本号不变，不是两端都要遵守的规则。`hub.pw2.test.ts` 的 "RWP-A1"（旧代码上 `expected undefined to be 60000`：没有留下）。

**REQ-S125 留下的房间满了时，等着的写者不装载文档**（第十轮评审 R10P-A1）：留下了 64 个房间（REQ-S102）时，一个文档 down、没有房间，写者的 `hello`（鉴权与 client id 之后，REQ-S16 第 2 点）在账说它下一个变更集现在要等（`wait`）时，以 `error{UNAVAILABLE, 'the document cannot store anything right now; reconnect later', fatal:false}` 拒绝并关闭，不装载文档。它下一个变更集是它在途的那个（07 REQ-C16：会话以同一个 seq 重发，直到存下或被拒绝），即账里这个 client 的 seq 最大的记录；没有记录时是一个没有失败过的变更集，它只在文档的等待挡住一切、强制追加还没到时等（这时文档什么也存不下，内容也就不会变），或者账的记录满了、没有可以忘的、也没有可以拿走的时等（REQ-S154、REQ-S168），或者在文档的轮次让给别人时等（REQ-S168；被这样送走的写者也在等文档的轮次）。第十五轮评审 R15P-A5：这个 client 的 seq 最大的记录已经以 `UNSTORABLE` 拒绝、告诉过作者（REQ-S154 第 1 点）时，会话不再发它（07 REQ-C16），它的下一个变更集没有记录，回答按没有记录的算（之前按那条记录回答，`refuse` 不是 `wait`，于是每次重连都装载文档，下一个变更集再被送走：评审 A 的 `r15a-kept`，2 分钟 30 次装载；`hub.r15.test.ts` 的 "R15P-A5"）。反过来，一条记录不再在途、却没有告诉过作者（以别的原因被拒绝，或会话放弃了它）时仍按它回答（第十五轮疑点 QA2，没有改）：多送走的只在那条记录自己的等待里（REQ-S44 第 3 点第 2 项，至多 M），带标记的故障里至多到它过期（REQ-S91，2M），所以有界；Hub 分不出它是不是在途。读者照常装载（账不打发它走），变更集会被试（探测、强制追加）或被拒绝（`UNSTORABLE`）的写者也照常装载。文档 up（账里自上次存下以来没有失败）时不适用，即使写者的记录还在它自己的等待里：装载照常（第十一轮评审 R11P-A2：代码此前不看文档是否 down，与这里的原文不一致；现在两者一致，`hub.r11.test.ts`）。存下了却被报告为拒绝的追加留下的记录由 REQ-S130 清除（文档再有房间时；之前 Hub 分不出它与一次真的失败，10 LIM-112）。

> 依据（R10P-A1）：多于 64 个文档 down 时，留下的房间轮流互相卸载，每个写者几乎每次重连都整个装载一次文档（重放、REQ-S81 的读回），却只为了让它的变更集被账送走：评审 A 量得 256 个文档时每个连接 0.94 次装载，10 万格的文档一次重连 139.6 ms 而不是 0.18 ms。改后（同一世界，30 分钟、每个文档一个独自的写者）每个连接的装载：不带标记的故障 64、128、256 个文档时 0.035、0.091、0.12（之前 0.035、0.922、0.944），带标记的 0.112、0.107、0.104（之前 0.112、0.913、0.952）；10 万格的文档没有留下房间时一次重连的中位数 0.02 ms（之前 119–124 ms），只在账让它的变更集被试时装载（每 60 次重连 6 次）。

**REQ-S126 有连接的写者的账不被忘掉**（第十轮评审 R10P-A2）：清扫（REQ-S44 第 4 点）也跳过文档 down、有连接（计了引用的，包括还在鉴权、在等 REQ-S127 的），或 M 之内有过连接的账：Hub 为每个有账的文档记下它最后一次 `release` 的时刻（`seen`），有引用时、或那之后 M 之内留着（清扫时删除过了的）。第十三轮之前 `hello` 也记，但有引用时 `seen` 不被读，引用归还时 `release` 又记一次，所以那一次没有用处（疑点 QA2，评审 A 的 Z5 等价地存活），去掉了（REQ-S152）。所以一个一直回来的写者的账不被忘掉，无论它的文档有没有房间（REQ-S92 只看房间）。

> 依据（R10P-A2）：多于 64 个文档 down 时，没有房间（留不下）的文档的账在它的写者一直回来的时候被别的文档的清扫删掉，之后的停机从头计数：带标记的故障里 REQ-S72 (1) 的界（30 分钟 16 次）被超过，80、128、256 个文档时 3、35、89 个文档（评审 A；同一世界被删的 down 的账 14、125、340 本），改后都是 0。一本账与一个时刻比一个房间小得多；记下的时刻只给有账的文档，清扫时删除过了 M 的。

**REQ-S129 账的上限不删 REQ-S126 留下的账**（第十一轮评审 R11P-A1）：清扫的最后一步（REQ-S44 第 4 点）在账多于 `MAX_LEDGERS`（1 024）本时，从最早的起只删除文档没有房间、也不受 REQ-S126 保护（文档 down，且有连接或 M 之内有过连接）的账；受保护的账即使使总数超过 1 024 也留下。所以 REQ-S72 (1) 与 10 LIM-106 在任何个数的 down 的文档下都成立。代价是内存：账的本数至多是 1 024、有房间的文档数、文档 down 且有连接或 M 之内有过连接的文档数三者之和（后者受连接数与 `hello` 的频率限制，05 REQ-P14）；每本账至多 `APPEND_LEDGER_SIZE`（1 024）条记录，本机量得只有一条记录（16 个字符的 client id）的账约 2 KiB，记满（128 个字符的 id）约 410 KiB（10 LIM-110）。清扫不因此看每一本账：受保护的账被放到一边，一次清扫的工作有界（REQ-S141，第十二轮；这里原来写的"每次清扫看每一本账（REQ-S44 第 4 点本来如此）"不对：上限使一次清扫至多看约 1 024 本加有房间的文档数，而受保护的账留在上限之外之后，每次清扫走遍它们，R12P-A1）。

> 依据（R11P-A1）：06 自相矛盾：REQ-S44 第 4 点的上限删最早的、没有房间的账，不看 REQ-S126；多于 1 024 个文档 down 时，每个回来的、没有账的写者都使另一个文档的账被删，它的写者回来时又从短的等待开始。评审 A 的世界（30 分钟，每个文档一个独自的写者，`r11a-ledgers`），改前 → 改后：1 200 个文档带标记的故障每个连接 0.892 → 0.108 次装载、最坏的文档有人连着时停机 86 → 10 次（界 16）、超过界的文档 1 089 → 0、有连接或 M 之内有过连接时被删的 down 的账 34 863 → 0；不带标记的 0.871 → 0.145、43 → 3 次（界 8）、1 100 → 0；1 500 个文档带标记 0.959 → 0.108、88 → 10、1 375 → 0，不带标记 0.908 → 0.146、78 → 3、1 375 → 0；1 000、1 100 个文档（账没有超过 1 024 本）前后相同（带标记 0.108–0.109、不带 0.144）。1 500 个文档时账有 1 375 本。这个世界的线程 CPU 1 200、1 500 个文档带标记时 25.1 s、36.2 s → 11.8 s、16.9 s（装载少了）。删除的速率（评审 A 的疑点 QA2：30 分钟 34 863 次，每秒约 19 次，而不是估计的 3.5 次）：被删的是最久没有失败过的账，而被 REQ-S125 送走、不再失败的写者的账正好最久没有失败，它们回来时没有账、装载、失败、又使别的账被删，约每 4 s 一轮；改后这个循环没有了。

第十九轮（评审 R19P-A1）：(1) 放到一边的账（REQ-S141 的 `parked`：REQ-S126 保护的）不算进上限（评审 A 的 F1）。之前算：1 025 个被一个攻击身份弄得失败一次、又各留着一个连接的文档使总数一直超过上限，于是任何别的文档的账在文档 up、没有房间时（最后一次失败之后一两分钟）就被删掉，攻击身份的每次失败都成了"第一次"：冷却从 R 起（REQ-S176），停机不登记谁在等（REQ-S177）。有 `create` 的 Hub 里一个身份自己就造得出那 1 025 个文档。(2) 超过上限时也不删文档 2M 之内有过失败的追加（账的 `latestStop`）的账：只有 (1) 时，攻击者在每次停机之后让 1 025 个新文档各失败一次、再各存下一次使它们 up（不受保护），它们起的作用与 (1) 之前放到一边的一样（作者的探针（同样的攻击，一小时，另一个身份的诚实写者 H0 在 D 上）：只有 (1) 时 D 的账被重新做了 28 次、H0 存下 0 次；(1) 与 (2) 时 0 次、158 次；`hub.worlds.r20.test.ts` 的 "churn"（第十九轮在 `hub.r19.test.ts`）（9 分钟，没有 H0）断言 D 的账没有被重新做）。所以超过上限时留下的有三种：有房间的、受 REQ-S126 保护的、2M 之内有过失败的追加的；上限只删最后一次失败的追加早于 2M（之后有被拒绝的探测，账才没有过期）、没有房间、不受保护的。代价是内存：账的本数至多是 1 024、有房间的文档数、受保护的文档数、2M 之内有过失败的追加的文档数四者之和；最后一项与受保护的一样不受文档数限制，受失败的追加的速率限制（每一次要一个 `hello`，05 REQ-P14，一次房间的装载与一次存储的拒绝）。本机量得一本只有一次失败的账约 2.6 KiB（之前 2.4 KiB），2M 里 10 万个文档各失败一次约 250 MiB（10 LIM-110）。第十九轮每本账另记在那里从未失败过的身份（10 LIM-166 (1)）：1 023 个只存下过一次的身份的账 154 KiB（之前 134 KiB），记满的账不变（1 084、1 178 KiB；`.review-scratch/r19-protocol-fix/probes/memory.test.ts`）。第十一轮、第十二轮的测试（`hub.r11.test.ts` 的 "R11P-A1"、`hub.r12.test.ts` 的 "R12P-A1"）断言的正是 (1)、(2) 改掉的删除（受保护的账在、一本 2M 之内失败过的账就在下一次清扫时被删），改成断言它留下、在它的失败的追加过了 2M 之后上限照旧删它；它们保护的（REQ-S72 (1)、LIM-106 在任何个数的 down 的文档下成立；一次清扫的工作有界）照旧由它们检查。

**REQ-S127 卸载的快照结算之前的 `hello` 等它**（第十轮评审 R10P-A6）：一个文档的最后一个连接离开、`release` 正在等房间的 `flush`（卸载的快照，文档 up 时存，REQ-S18、REQ-S101）时，这个文档的 `hello` 在找房间之前等它结束：之后先是 `release` 决定房间的去留（有了新的引用就不卸载），然后 `hello` 加入留下的房间；`flush` 的快照被带标记拒绝、房间因此停机（REQ-S57）时，`hello` 装载一个新房间（REQ-S17）。所以迟迟回来的拒绝停下的只是没人在的房间。

> 依据（R10P-A6，评审 A 的 N7）：卸载的快照被带标记拒绝、40 s 后才回来时，写者在它离开 5 s 后回来，加入还在等快照的房间（`flush` 期间房间仍在表里），回来的拒绝使房间带着它停机：LIM-58 (4) 说的"没有人连着的房间"不成立。代价：这样的 `hello` 多等存储回答的时间（LIM-58 (4)）。

**REQ-S130 已经存下的变更集的记录被清除**（第十一轮评审 R11P-A2）：房间得知一个变更集已经在文档的日志里（例如一次被报告为拒绝、其实存下了的追加，REQ-S21）时告诉账（`AppendGuard.known(client, seq)`），账删除这个变更集的记录，别的不变（存下它的是那次失败的追加，它不说明存储现在怎样，文档 down 与否、文档的等待都不变）。房间在两处得知：(1) 提交流水线第 1 步（§3.10）发现一个变更集的 seq 不大于房间记下的这个 client 的最后一个 seq；(2) 房间给一个 client 的 `welcome` 带着它记下的这个 client 的最后一个 seq（大于 0 时）：会话由此（或由补发里它自己的条目，07 REQ-C16）知道它在途的变更集已提交，不再发它，所以第 1 步见不到它。所以文档有房间以后，REQ-S125 的"这个 client 的 seq 最大的记录"总是它下一个要发的变更集，不是一个已经存下的；文档没有房间时 Hub 分不出，见 10 LIM-112。

> 依据（R11P-A2）：这样的记录一直留到过期（那次失败之后 2M），这期间 REQ-S125 按它（而不是会话接着发的、没有失败过的变更集）把写者送走：评审 A 的世界里一个从没失败过的修改到 605 s 才存下，REQ-S70 的界 T + M + B 是 335 s（`r11a-ghost`，种子 1）。第一版只有 (1)，`r11a-ghost` 照旧 605 s：会话从 `welcome` 得知变更集已提交，不重发。加上 (2) 之后种子 1 是 309 s（对照 309 s）；种子 3 在那次失败与记录过期之间文档一次也没有装载，仍是 577 s（LIM-112）。


**REQ-S141 一次清扫的工作有界，与 down 的文档数无关**（第十二轮评审 R12P-A1，疑点 QA4）：清扫（REQ-S44 第 4 点、REQ-S92、REQ-S126、REQ-S129，每次失败、装载、卸载时）的结果不变，做法是：
1. `seen`（REQ-S126 的时刻）按时刻排成一列；清扫从最早的起删除过了 M 的（每一项只删一次，由记下它的 `release` 付出）；时刻晚于现在的改记现在、移到队尾（REQ-S153）。
2. 账按最后一次失败的时刻排成一列（REQ-S44 第 4 点的"最早的"；不是失败的拒绝不移动它，REQ-S91）。清扫从最早的起看（最后一次失败晚于现在的，它的时刻当作现在、移到队尾，REQ-S153），直到遇到一本不过期、总数（不算放到一边的，第十九轮）也不超过 `MAX_LEDGERS` 的账：可以删的删掉；REQ-S126 留下的放到一边，不再看它，直到它可能不再受保护：它的 `seen` 过了 M（第 1 步删掉它的时候）、它的文档又 up 了（存下了东西）、或者它又失败了，那时放回队尾；它的房间留下的（REQ-S92：过期、文档 down、有房间；或超过上限、有房间）移到队尾，一次清扫至多移 `SWEEP_STEPS`（32）本，之后这次清扫结束；超过上限、没有房间、因文档 2M 之内有过失败的追加而留下的（REQ-S129，第十九轮），这次清扫在它这里结束，不移动它：它后面的最后一次失败都更晚；移到队尾的话次序就不再按最后一次失败，过期的账排在没有过期的后面，上限不再适用时它们留下（作者的第一版，`hub.r19.test.ts` 的 "the 2M rule"，变异体 H266）。
所以每本账、每个 `seen` 在每个使它变化的事件（失败、连接的计数与离开、存下）之后至多被删、被放到一边、被放回一次，一次清扫的工作摊下来有界，不随 N 增长；之前每次清扫走遍每一本受保护的账与 `seen` 的每一项，Hub 的 CPU 随同时 down 的文档数 N 按 N² 增长（R12P-A1）。代价：一本放回之后已经不受保护的账要排到队首才被删：排在它前面的都是更早移动过的，它们挡住它只到它们过期为止，所以至多在放回之后 2M（或在一次超过上限的清扫轮到它时）；这期间只多占内存（10 LIM-110），不会更早删掉任何账；由房间留下的账超过 32 本时，排在它们后面的可删的账在之后的清扫里才删。`hub.r12.test.ts` 的 "R12P-A1"：1 000 与 8 000 个 down 的文档，受连接保护或由房间留下，一次清扫至多看 `SWEEP_STEPS` + 2 本账（之前每次 N 本以上）。

> 依据（R12P-A1）：REQ-S129 之后受保护的账留在上限之外，而清扫走遍它们：每个连接引起的清扫次数与 N 无关（故障开始的头两分钟约 2.8 次，稳态约 0.25–0.38 次），每次约 100 ns × N。评审 A 的 `r12a-sweep`（不带标记的故障，每个文档一个每 15–30 s 回来的写者，本机线程 CPU，每个连接的清扫微秒数），改前 → 改后：故障头两分钟 1 000、4 000、8 000 个文档 86.9、1 283.1、3 757.6 → 4.5、4.1、5.4；稳态（12 分钟之后的 5 分钟）9.0、128.9、309.5 → 1.2、1.0、0.9。8 000 个文档时故障头两分钟 Hub 的线程 CPU 179.4 s → 3.2 s，稳态 37.4 s → 1.8 s；每个连接的装载次数前后相同（0.903、0.941、0.947 与 0.12、0.086、0.079：删的、留的都没有变）。QA4（饱和之后心跳超时与重连的正反馈）：一次清扫的代价不再随 N 增长，清扫本身不再能使事件循环饱和，这个反馈没有了起点。

**REQ-S152 Hub 的两个队列有界，不靠清扫**（第十三轮评审 R13P-A2、R13P-A6，疑点 QA1、QA2）：REQ-S141 的两个队列（`seen` 的与账的次序）每记一次就在末尾加一个位置，原来的位置留下作废，由清扫从队首去掉。现在每次改动之后（记、删、从队首取；第十四轮评审 R14P-A4：之前只在记的时候，清扫从队首取走、删掉的项留下位置，0 项 5 000 个位置、1 024 项 5 016 个），位置多于 2 × 队列里的项数 + 64 时，把还有效的位置复制成一个新的数组（摊下来每次 O(1)），所以每次改动之后每个队列至多 2 × 项数 + 64 个位置，不论清扫多久没有来、时钟给出什么；项数受账的本数与有账的文档数限制（REQ-S44 第 4 点）。`hello` 不再记 `seen`（QA2，REQ-S126）。`hub.r13.test.ts` 的 "R13P-A2, R13P-A6"：不清扫的 Hub 里，一个有账的文档的 5 000 个在找房间之前被拒绝的 `hello`、一本失败 5 000 次的账，两个队列都短；评审 A 的 Z1（从不截短）被杀死。`hub.r14.test.ts` 的 "R14P-A4"：5 000 个项从队首全部取出或删掉之后只剩几个位置；随机的改动对照一个模型，项与次序相同，每次之后都查界。

> 依据（R13P-A2、R13P-A6、QA1）：每个 `hello` 与 `release` 留下一个位置，只有清扫截短。不清扫的 Hub（没有失败、装载与卸载）里没有通过鉴权的 `hello` 每个 47–191 字节、没有上限，30 万个 54.6 MiB（评审 A）；有清扫时位置随 `hello` 的速率 × M 增长（QA1）。Z1 在 922 个项目测试下存活（R13P-A6）。

**REQ-S142 时钟抛出时**（第十二轮评审 R12P-A5，疑点 QA3）：Hub 的 `now` 与房间的 `now`（`room.now`，没有给出时是 Hub 的；给出 `undefined` 与没有给出一样，第十五轮评审 R15P-A6：之前 `{ now: undefined }` 盖掉 Hub 的时钟，房间用 `performance.now`，`hub.r15.test.ts` 的 "R15P-A6"）都经一个保护读：调用经 05 REQ-P55 的 `unawaited`；抛出时，它上一次给出的时刻（还没有给出过时是 0）代替这一次，所以抛出期间时间停住；第一次与之后每第 1 024 次抛出告诉运营者（Hub 的经 `onError`，房间的以 `error` 事件，§3），带着原因与已抛出的次数。连接离开时（`release`）先减引用再读时钟。`finish`（连接离开之后的清理）里任何地方抛出的异常告诉运营者（`letting the connection go failed: …`），不再被吞掉。所以一个抛出的时钟不使连接的引用永远不还（房间永不卸载、down 的账永远受 REQ-S126 保护），不使房间在回答 `ping`（摘要的间隔，REQ-S45）或存快照时以 `INTERNAL` 停机，运营者知道它在抛出（`hub.r12.test.ts` 的 "R12P-A5"）。时钟给出的不是有限的数时与抛出一样，晚于现在的时刻被看到时当作现在（REQ-S153，第十三轮；之前照样使用）。

> 依据（R12P-A5、QA3）：`release` 先读时钟再减引用：时钟在那里抛出一次，连接的引用就永远不还，一小时之后 `refs` 仍是 1，房间一直装载，异常被 `finish` 的 `.catch(() => {})` 吞掉；房间的时钟在 `pong` 或快照的计时里抛出时，房间以 `INTERNAL` 停机。

**REQ-S153 一次坏的读数在时钟恢复之后不再有代价**（第十三轮评审 R13P-A5）：
1. Hub 与房间的时钟给出的不是有限的数（`NaN`、`±Infinity`、字符串、带自己的 `valueOf` 的对象）时，与抛出一样：上一次给出的时刻代替它，按 REQ-S142 告诉运营者（`the clock gave NaN, which is no finite number; …`，05 的 `clockReading`）。这样的值不进入任何记下的时刻，也不在比较里运行别人的代码。
2. 时钟往回跳留下的、晚于现在的时刻不再使用。Hub 的时钟一次读数小于 Hub 上一次取得的时刻（上一次的读数，或 REQ-S142 的代替：还没有读到过时是 0，它也可能记进了账）时是往回跳了"一步"：Hub 记下步数与跳回到的读数 `back`。每一本账在一步之后第一次被用到时（判定、失败、存下、快照、`waits`，或清扫看到它；`told` 不读也不比较任何时刻，不算，下一个读时钟的方法先改，第十五轮疑点 QA3），把晚于 `back` 的时刻都改为 `back`：最后一次失败、down 与停机的时刻（`failedAt`、`downAt`、`stoppedAt`）、每条记录的 `at`、等着的写者被送走的时刻（REQ-S168，第十五轮；身份的尝试的次序是一个计数，不是时刻，不改）（第十四轮评审 R14P-A1、R14P-A5：之前只在判定看到一条记录时改那一条，在被看到时当作那时的现在）。此后的读数都不小于 `back`（再小就是又一步），所以账里没有晚于现在的时刻，记录仍按时刻排列（每条的时刻是它最后一次失败，改成 `back` 的也不小于排在它前面的），REQ-S154 找可以忘的记录只看第一条。账的每个方法只读一次时钟。时钟不往回跳时这什么也不做；跳回之后每本账至多走一遍它的记录（至多 1 024 条），只在有记录晚于 `back` 时。别的时刻在被看到时当作现在：`seen` 的时刻（清扫看到时，REQ-S141 第 1 点）；留下的房间的到期（`until` 晚于现在 + M 时改为现在 + M；每次看全部留下的房间，REQ-S102）；房间的摘要时刻（REQ-S45：回答 `ping` 时晚于现在的改为现在，第十四轮；之前在那个时刻之前 `pong` 不带新的摘要）。
3. 所以时钟恢复之后、存储能存下之后，2M 之内一切都过期：界见 REQ-S167。

所以一次跳到一天之后的读数，在时钟恢复之后不再挡住队首（账照常被删，队列照常截短），受它影响的等待从时钟恢复时起算，而不是多等一天，也不是从之后第一次被看到时起算。剩下的见 10 LIM-105。`hub.r13.test.ts` 的 "R13P-A5"，`hub.r14.test.ts` 的 "R14P-A1"、"R14P-A5"、"REQ-S45"。

> 依据（R14P-A1，评审 A 的 `r14a-spare`）：满了的账的第一条记录在时钟读到一天之后时失败，它的作者走了，没有人再判定它：它一直不被当作现在，`spare` 只看第一条是否过期，于是一天之内文档的每个新的变更集都得到 `wait`（协调者重测：5 次里存下 0 次）。时刻只在被看到时改，看不到的就一直挡着；第一次被看到时改成那时的现在，又比时钟恢复晚。R14P-A5：`settle` 把晚于现在的 `downAt`、`stoppedAt` 当作现在的两行没有测试杀死（评审 A 的 m1、m2）。性质测试的 1 000 次运行里种子 520（第十四轮修复时）：时钟先抛出，代替的 0 记进了一条记录，之后第一次读数在 0 之前四个小时，只与读数比就不算一步，那条记录在时钟恢复之后让它的作者等了 90 分钟；改为代替的时刻也算（`hub.r14.test.ts` 的 "what the hub takes before the clock has given anything is a reading too"）。

**REQ-S167 时钟说谎之后账的界**（第十四轮评审 R14P-A1，作为性质）：Hub 的时钟从 T_c 起给出正常的读数（有限、不减、随真实的时间前进），Hub 在 T_c 之后第一次读它是 T_r（有人用的 Hub 里几乎就是 T_c；没有人用的 Hub 在下一个连接来、或别的事读时钟时，10 LIM-105）；每个文档的存储从 T_s 起存下一切（追加与快照）：T_s 之后存储的每个回答都是存下，所以一个在 T_s 之前开始、之后才被拒绝的追加（慢的存储，10 LIM-45）使 T_s 不早于那次拒绝（第十五轮疑点 QA4：之前没有说这样的写入算在哪一边）。T = max(T_r, T_s)。那么不论之前时钟给出什么（`NaN`、`±Infinity`、抛出、字符串、一天之后、10¹²、几个小时之前，或被往回、往前拨了几个小时）、存储怎样故障（拒绝带不带标记、只收追加、只收快照）、账满没满（多于 `APPEND_LEDGER_SIZE` 个变更集轮流失败、作者走了）：
1. T + 2M 之后（不含 T + 2M：记录在它最后一次失败 2M 之后才过期，REQ-S44）没有写者被送走：每个判定都是 `go`、`probe` 或 `refuse`，REQ-S125 的 `waits` 回答否。写者不只一个身份时（REQ-S168）是 T + 2M + `APPEND_WAITER_MS` 之后（不含）：T + 2M 之后只有文档的轮次还送走写者，而轮次在文档最后一次失败之后 2M + `APPEND_WAITER_MS` 结束，那次失败不晚于 T（T_s 之后存储的回答都是存下）。为轮次被送走的写者也在等轮次（REQ-S168 第 2 点），它们一个接一个地送走别人，到这时为止，不连成更长的一串（第十五轮作者的再运行之前是"T + 2M + `APPEND_WAITER_MS` 起（含）"，为轮次被送走的写者那时不算在等）；
2. 每 B 之内回来一次的写者的变更集在 T + 2M + B 之时或之前（含）被存下，或以 `UNSTORABLE` 告诉了作者；写者不只一个身份时是 T + 2M + `APPEND_WAITER_MS` + B；
3. 每一步之后每本账至多 `APPEND_LEDGER_SIZE` 条记录，两个队列各至多 2 × 项数 + 64 个位置（REQ-S152）；每次清扫（REQ-S44 第 4 点：失败、装载一个房间、卸载一个房间时）之后 Hub 至多 `MAX_LEDGERS` 本账（REQ-S129 留下的除外）。两次清扫之间账不增加（新账只在失败时记，失败带来一次清扫），但上一次清扫时受保护、之后过了 2M 的账留到下一次清扫（第二十二轮更正，评审 A 的疑点 QA6：这里之前写"每一步之后……至多 `MAX_LEDGERS` 本账"，A 的 f10-sweep 在没有失败的 10 多分钟里有 1 324 本，多于 1 024 加当时受保护的 150 本；下一个失败的清扫删到 151 本。改的是原文：内存不增长，10 LIM-110 的界按上一次清扫算）。

成立的原因：T_r 的读数不小于 Hub 之前取得的时刻（读数与代替）时，那些时刻都不晚于真实的时间；小于时是一步（REQ-S153 第 2 点），每本账在下次被用到时把晚于它的时刻改为它。所以 T_r 之后账里没有晚于 T_r 的时刻，到 T_r + 2M 时之前的一切都已过期（REQ-S44 的 2M）；T_s 之后的尝试都存下。`hub.clock.r14.test.ts`：真实的 Hub，它的账经每个文档的房间拿到的 `appendGuard` 与 REQ-S125 的 `waits` 驱动，随机的时钟、故障、文档（至多 30 个，另有满了的账），三分之一的运行在 T_c 之后至多 2M 里没有人读时钟；`CLOCK_RUNS`（默认 120）次运行，`CLOCK_FIRST` 是第一个种子。旧代码上 120 次里 5 次不成立：种子 74、79 第 1 点（满了的账的第一条记录在时钟读到将来时失败，T + 2M 之后 1.0 s 新的变更集仍被送走，那条记录的时刻在 113 分钟、214 分钟之后），种子 6、39、92 第 3 点（队列 66–68 个位置、0–1 项）。`hub.clock.r14.test.ts` 的写者都是一个身份（`who` 不给出）；不只一个身份的部分是 `hub.r15.test.ts` 的 "R15P-A3"（第十五轮：恰好在 T + 2M 时仍送走、T + 2M + 1 ms 不再；恰好在 T + 2M + B 存下；T + 2M 之前被送走又离开的写者在 `APPEND_WAITER_MS` 之后不再挡住别人；为轮次被送走的写者也等轮次，T + 2M + `APPEND_WAITER_MS` 之后谁也不被送走）与 `hub.hostile.r15.test.ts`（REQ-S168 的界）。第十五轮评审 R15P-A3：代码的过期一向是严格的"之后"（`now − at > 2M`），原文写的"T + 2M 起""之前"与它差一毫秒，改的是原文（改代码的 `≥` 使 6 个已有的边界测试与 `hub.ledger.r9.test.ts` 的参考账不一致）。

> 依据（R13P-A5）：一次 `NaN` 记进 `seen` 之后它永不过期（与它的比较全部为假），很晚的读数要到那个时刻才过期；它在队首挡住后面的一切，时钟恢复之后账不再被删、队列不再截短（评审 A）。带自己的 `valueOf` 的值在每次比较里运行它的代码。

### 2.7 `close`、`idle`、`peek`

**REQ-S29 停机**：`hub.close()`：
1. 置 `closing = true`。此后每个 `hello` 在检查顺序的第二步得到 `error{UNAVAILABLE, 'the server is shutting down; reconnect', fatal:false}` 并被关闭；已经越过这一步的 `hello` 在每次取房间之前（等过鉴权或一个已停机的房间之后）和加入之前再检查一次（REQ-S15），所以 `close()` 开始之后 Hub 不再为 `hello` 装载或创建文档；正在进行的装载被 `close()` 等待（第 2 步之前它已在房间表里），它发现文档不存在时也不再创建（REQ-S17 第 2 点），等待它的 `hello` 得到同样的 `UNAVAILABLE`，而不是 `NOT_FOUND`。`close()` 返回之后，Hub 不再为任何 `hello` 调用存储。
2. 对此刻表中的每个房间（按顺序，逐个等待）调用 `Room.close()`（§3.12）：保存快照（有新 rev 时），然后向全部成员发 `error{UNAVAILABLE, 'the server is shutting down; reconnect', fatal:false}` 并关闭它们，此后这个房间不再接受任何东西。
3. 清空房间表。

`hub.close()` 不关闭传输；调用方随后关闭它（`serveWebSocket` 的 `close()`）。

> 依据：`close()` 曾只清空房间表并逐个 `flush()`，既不关闭连接，也不拒绝新的 `hello`：被遗忘的房间继续为已有连接提交，新的 `hello` 从存储打开第二个房间，日志出现重复的 rev，文档再也打不开（R2P-10）。停机的检查曾只在鉴权之前和加入之前：在鉴权里等待的 `hello` 在 `close()` 返回之后仍然装载、调用 `create`、在存储里创建文档；与接替它的 Hub 共用存储时，接替者先建好了文档，旧 Hub 向运维报告 `document doc exists`、把 `INTERNAL` 发给客户端（R5P-B4，评审的 Hub 生命周期随机测试里仅有的两个失败）。

`hub.idle()`：等待每个已加载房间的队列变空（测试用；第二十轮起也等放在队列外的变更集，REQ-S181）。`hub.peek(unit)`：已加载的房间或 `null`（测试、工具）。

### 2.8 追加失败的账本

**REQ-S44 追加失败之后**：追加失败使房间停机（REQ-S2、REQ-S4），房间随后被替换，所以记住失败的是 Hub：每个文档一本账，跨房间的重新装载与卸载保留。Hub 把账以 `RoomOptions.appendGuard` 交给它为该文档打开或创建的每个房间（`roomOptions(unit)`；房间在调用时才按文档找账，所以先后两个房间用同一本）。账要做到 REQ-S70–S72 三条性质；做不到的情形在 10 LIM-30、LIM-58。下文 M = `APPEND_RETRY_MAX_MS`（默认 5 分钟），R = `APPEND_RETRY_MS`（1 s），MAX = `MAX_APPEND_FAILURES`（3），B = 会话的最长重连间隔（07 的默认 30 s）。性质由 `hub.ledger.prop.test.ts`（每种存储模型 × 1、2、65 个写者 × 有无读者 × 有无卸载，`LEDGER_RUNS`）与 `hub.ledger.test.ts`、`hub.ledger.r7.test.ts` 检查。第七轮起性质测试另有评审 A 的模型（带标记拒绝快照加一次偶然的追加失败，带标记与不带；同样的存储、连接三秒里断三次；失败要 70 s 或 120 s 才返回的故障），检查故障的代价（该文件的性质 L7，10 LIM-58 (1)）；它的网络不等 Hub 空闲（存储可以按测试的时钟慢慢回答），修改发出的提交当场送到。第八轮起（评审 R8P-A1、R8P-A2）性质测试另有只给一部分拒绝带标记的模型（标记交替、按硬币，带标记的拒绝快照加一次偶然的追加失败：marked-alt-chance、marked-coin-chance；故障中的拒绝一部分带标记：outage-mixed），L5（账被忘掉）改为在文档又一次装载、卸载之后检查（REQ-S92）；`hub.ledger.r8.test.ts` 在账本身上穷举探测的标记的每一种排列（10 次以内），在随机的世界里查各条界，并以会话重现评审 A 的两个世界（标记交替；读者一直在、写者来来去去）。第九轮起（评审 R9P-A1–A4）性质测试另有：每次都带标记拒绝某一个变更集、存下别的写入（poison-marked，L2 带标记）；带标记的故障里拒绝 40 s、70 s 才回来（marked-slow-40、marked-slow-70）；带标记的故障里写者来来去去、读者在每两次来访之间断线一次（marked-visits-blip）；独自一人的写者在不带标记的故障里（outage-alone）；以及该文件的性质 L8（故障中文档只在停机之后才再装载，卸载不存快照：REQ-S101、REQ-S102）。`hub.ledger.r9.test.ts` 有按本节原文写的参考账（3 000 个随机世界 × 400 步，与 Hub 的账逐个判定比较）。

**REQ-S70 存储收追加之后每个变更集都被提交**：从存储收下每个追加的时刻 T 起（它对快照怎样都行：收下、拒绝、带 REQ-S57 的标记拒绝），作者在线的每个待提交的变更集在 T + 2M + B 之前被提交；最后一次存下之后没有失败过的变更集在 T + M + B 之前，它（或者任何快照）被存下之后，其余的在又一个 B 之内。有没有读者、房间是否被卸载过都一样：卸载的快照（以及周期快照）被拒绝不是尝试，不开始也不加长文档的等待，不推迟强制追加（REQ-S77；第七轮之前它带标记时是计时的失败，独自一人的写者被送走、房间卸载、快照被拒、等待重新开始，三小时里一个也没提交，R7P-A1）；存储带标记地拒绝快照时，两次探测带标记被拒绝之后失败过的变更集也直接追加（REQ-S78；之前每次被拒绝的探测都推迟强制追加，这样的写者要约 3M，R7P-A2）；只有一部分拒绝带标记时也一样：带标记被拒绝的探测自最后一次失败的追加或存下起累计，中间不带标记的拒绝不清零（REQ-S78），而一次带标记的拒绝之后不再做被拒绝时会把文档的等待推到它 down 之后 M 以外的探测（REQ-S91；第八轮之前标记交替时独自一人的写者 811 s 才被追加，从未失败过的变更集在 T 之后至多 511 s，R8P-A1）。写者来来去去也一样：文档有房间、还 down 时它的账不被忘掉（REQ-S92）。例外：存储带标记地拒绝每个快照、写者又多时，房间每次装载只提交一个变更集（LIM-30 (6)：原因在房间的快照时机，不在账）。

**REQ-S71 存储一直拒绝的变更集**：存储一直拒绝某个变更集、同时存下别的写入时（拒绝带不带 REQ-S57 的标记都一样，REQ-S103）：(1) 它至多被试 MAX 次，之后的下一次提交以 `UNSTORABLE` 拒绝，作者在 `resync` 里得知（07）。它的第 2 次及以后的每次尝试之前，存储都存下了别的东西（探测的快照，或别人的变更集），所以别人在写（每 B 之内有一个别人的变更集）时，它在第一次失败之后 M + (2·MAX − 1) × B 之内被拒绝（强制追加之后，每次 strike 要它自己的一次尝试和别人的一次存下）；存储收快照时 MAX × B 之内。一本账里同时失败的变更集多于 `APPEND_LEDGER_SIZE` 个时同样：多出来的变更集在有记录被拒绝或过期之前等着、不被试（REQ-S154），它的 MAX 次从被试起算。(2) 别的写者的变更集在第一次送出之后 M + MAX × B 之内被存下（那个变更集的每次失败都使房间停机，别人重连，至多多等一个 B）；存储收快照时 MAX × B 之内。(1)、(2) 说的是一个这样的变更集（或几个，作者不再送新的）。每次尝试之前还有作者的身份的冷却（REQ-S176，第十六轮；第十七轮评审 A 的疑点 QA1）：一个变更集第 i 次失败之后，它自己的等待与它的身份的冷却都是 R × 2^(i − 1)、从同一个时刻算起，一起结束，所以 (1) 的界不变（`hub.r17.test.ts` 的 "QA1"）；同一个身份有 c 个这样的变更集时，冷却数的是它们所有的失败，比各自的等待长：(1) 的界加上至多 R × (2^(c × MAX − 1) − 1)（默认 c = 2 时 31 s）。有写者不断送出新的、存储一直拒绝的变更集（新的 seq，或新的 client id：两者都不花什么）时，别的写者的界见 REQ-S168：它的身份与那些写者不同时，在 max(2, k + 1) × M + (j + 1) × B 之内（k 是那些写者的身份的个数，j 是同时也想存下东西的别的身份的个数）；同一个身份时没有界（10 LIM-146）。

**REQ-S72 存储拒绝一切时**：(1) 长度为 D 的故障里，有人连着的房间至多停机 2 + ⌊D / M⌋ 次（默认第一个小时 14 次，以后每小时 12 次），与写者的个数无关。存储的拒绝带 REQ-S57 的标记时（全部带，或故障中只有一部分带：第八轮评审 R8P-A1），每次带标记的尝试（探测或追加）都使房间停机，由文档的等待限速：至多 2 + J + ⌊D / M⌋ 次，J = ⌈log₂(M / R)⌉ − 1 是文档的等待里短于 M 的个数（默认 8，第一个小时 22 次）。写者来来去去、读者一直在时也一样（REQ-S92；第八轮之前写者每 20 分钟来 9 分钟时一小时 30 次、四小时 120 次，R8P-A2），读者的连接在两次来访之间断一次、几秒后回来时也一样（REQ-S102 留下的房间；第九轮之前 23–24 次，R9P-A2）；带标记的拒绝慢慢回来时也一样（REQ-S101；第九轮之前 40 s 时 59–60 次，R9P-A4）；多于 64 个文档同时 down 时也一样（REQ-S126；第十轮之前 128 个文档时 35 个文档超过界，R10P-A2）；多于 1 024 个时也一样（REQ-S129；第十一轮之前 1 200 个文档带标记的故障里 1 089 个文档超过界，最多 86 次，R11P-A1）。所有人都离开 M 以上、文档没有房间的时间里账可能被忘掉，之后的停机见 LIM-86。(2) 没有变更集因为故障中的失败而被以 `UNSTORABLE` 拒绝：故障中一个变更集至多得到一次 strike（故障开始时它的那次尝试），所以只有故障之前已有 MAX − 2 次 strike 的变更集会在故障中被拒绝（LIM-30 (3)）；`MAX_APPEND_FAILURES` 小于 3 时也至少要一次 strike。(3) 与 REQ-S70 的取舍：强制追加的间隔 M 同时是 REQ-S70 的界与 (1) 的停机间隔；部署把 M 加倍，停机减半，等待加长 M（LIM-58）。

账的状态（每一项为哪条性质而设，见第六轮账本处置记录）：每个失败过的变更集（client id 与 seq）一条记录 `{tries, strikes, storedSince, at}`：`tries` 它失败的次数（带标记的也算），`strikes` 在它上一次失败之后存储存下过东西的失败次数（带不带标记都算，REQ-S103），`storedSince` 它最后一次失败之后存储存下过东西，`at` 它最后一次失败的时刻；文档的 `fails`（最后一次存下之后失败的尝试的个数，大于 0 时文档 down）、`failedAt`（最后一次失败的尝试的时刻）、`stoppedAt`（强制追加从它计时：最后一次停机的时刻，文档 up 时的 strike 除外）、`downAt`（文档 down 的时刻：最后一次存下之后第一次失败的时刻，REQ-S91）、`markedSince`（最后一次存下之后有尝试带 REQ-S57 的标记被拒绝）、`markedProbes`（最后一次失败的追加或存下之后，带标记被拒绝的探测的个数；中间不带标记被拒绝的探测不清零，REQ-S78）。`now() − at > 2M` 的记录当作不存在。第十五轮（REQ-S168）：每条记录另记下作者的身份 `who`（房间给出的 `identity.user`）；账另记每个身份的记录数、每个身份在这个文档上最后一次尝试（失败或存下）的次序（一个计数，不是时刻）与它失败过没有（至多 `APPEND_LEDGER_SIZE` 个身份，多了忘掉最久没有被试的），与等文档轮次的写者和它们被送走的时刻（至多 64 个，`MAX_WAITERS`）。第十六轮（REQ-S176、REQ-S177）：每个身份的那一项另记它在这个文档上接连失败的追加的个数 `stops` 与最后一次的时刻 `stopAt`（冷却），账另记最后一次失败的追加的身份在那之前是否在这里失败过。
1. 失败。记一次失败（F）：`fails = 0` 时 `downAt = now()`；`fails += 1`，`failedAt = now()`；这次失败带标记时 `markedSince = true`；这次是追加时 `markedProbes = 0`，是带标记被拒绝的探测时 `markedProbes += 1`，是不带标记被拒绝的探测时不变（R8P-A1）；"计时的 F"另外 `stoppedAt = now()`（强制追加从它计时）。
   - 第 7 步的 `append` 被拒绝（房间停机）：找到它（未过期的）记录，或新建 `{tries: 0, strikes: 0, storedSince: false}`；记录移到末尾；`tries += 1`，`at = now()`。若 `storedSince` 则 `strikes += 1`（带不带 REQ-S57 的标记都一样，REQ-S103）；`storedSince = false`。作者的身份（REQ-S176）：`now() − stopAt > 2M`（或没有）时 `stops = 1`，否则 `stops += 1`；`stopAt = now()`。然后计时的 F；例外：是 strike、并且失败之前 `fails = 0`（文档 up）时是 F（房间照常停机，但失败的是这个变更集，不是存储，强制追加不因它推迟：REQ-S71 (2)；带标记的也一样）。
   - 探测（第 5 点）的快照被拒绝：不带标记时 F（房间不停机），带标记时计时的 F（房间停机，REQ-S57）。例外（REQ-S91）：带标记、`markedSince` 还为假（最后一次存下之后第一次带标记的拒绝），而这次探测是晚的（`late()`，第 3 点第 7 项）时不是失败：只 `markedSince = true`、`markedProbes += 1`，房间照常停机。
   - 不是探测的快照（周期快照、`flush`、`close`）被拒绝，带不带标记都一样：账不记，也不为它建账（REQ-S77）。带标记时房间照常停机（REQ-S57）。
2. 存下。`append` 成功 → 删除该变更集的记录；然后，任何快照（周期、探测、`flush`、`close`）保存成功也一样：`fails = 0`，`markedSince = false`，`markedProbes = 0`，过期的记录删除，其余 `storedSince = true`。账空了（没有记录、`fails = 0`）就删除。房间只在存下之后才再试一个有记录的变更集（第 3 点的第 3、4、6、8 项），所以它在第一次之后的每次失败都是 strike；例外是第 6 项在 `markedProbes ≥ 2` 时（此后没有存下过东西）追加它，那次失败不是 strike。
3. 提交流水线第 1c 步（`seq` 去重之后、其他检查之前）问它的去向，l 是这个变更集未过期的记录，按以下次序：
   1. l，且 `strikes ≥ max(1, MAX − 1)` → `refuse`：`reject{UNSTORABLE, 'the storage keeps refusing this changeset'}`（REQ-S71）；房间把这个 `reject` 交给了作者的连接时告诉账（`told`），账记下 l 已经告诉过作者（REQ-S154 第 1 点）。否则作者的身份在冷却中（REQ-S176，第十六轮：`now() − stopAt < min(M, R × 2^(stops − 1))`）→ `wait`（不试；不算在等轮次，第 3 项）。没有 l，而记录满了、没有可以忘的（第 4 点），也没有它的身份可以拿走的（REQ-S168）→ `wait`（REQ-S154；第十六轮起也不算在等轮次：它在满了时不能被试，别人让给它，没有记录走到它的拒绝，也就没有记录腾出位置）。
   2. 变更集的等待：l，且 `now() − at < min(M, R × 2^(tries − 1))` → `wait`。
   3. 文档的轮次（REQ-S168，第十五轮）：文档最后一次失败之后 2M + `APPEND_WAITER_MS` 之内（不论 `fails`），作者的身份在这个文档上失败过，而一个别的身份在 `APPEND_WAITER_MS` 之内被送走（为什么被送走都算，为轮次也算；冷却与满了的账送走的不算；第十六轮起探测被拒绝之后送走的、一个之前失败过的身份失败的追加使房间停机时断开的写者也算，REQ-S177）、它不在冷却中、它最后一次尝试比作者的身份的早 → `wait`（让给它）。否则 `fails = 0` → `go`。
   4. 强制追加（REQ-S70）：没有 l 或 l 的 `storedSince`，且 `now() − stoppedAt ≥ M` → `go`。
   5. 文档的等待：`fails > 1`，且 `now() − failedAt < min(M, R × 2^(fails − 1))` → `wait`（第一次失败之后为 0，之后每次失败的尝试加倍）。
   6. 没有 l 或 l 的 `storedSince` 时 `markedSince`、有 l 而它不是 `storedSince` 时 `markedProbes ≥ 2` → `go`：存储带标记拒绝过，被拒绝的探测会再停一次，与追加的代价一样；两次探测带标记被拒绝之后，探测再也发现不了什么，有记录的变更集也追加（REQ-S78）。第八轮之前这一项看的是最后一次失败是否带标记（`marked`）：标记交替时一次不带标记的拒绝就让没有失败过的变更集回去探测，带标记的探测又停机、推迟强制追加（R8P-A1）。
   7. `markedSince`，且 `late()`：`fails > 0` 且 `now() + min(M, R × 2^fails) > downAt + M`（现在做的探测被拒绝时，文档的等待要到它 down 之后 M 以后才结束）→ `wait`（REQ-S91）。
   8. 否则 `probe`。

   `wait` → 只把作者送走：从成员中删除它，发 `error{UNAVAILABLE, 'this changeset could not be stored; try again later', fatal:false}`，关闭它，向其余成员发它的离开通知；其余成员与房间不受影响。
4. 一本账至多 1024 条记录（`APPEND_LEDGER_SIZE`）。满了时，一次新的失败忘掉一条可以忘的：最久没有失败过的那条已过期时是它，否则是最早告诉过作者的一条（REQ-S154），否则是它的身份可以拿走的一条（REQ-S168）；判定之后、失败之前别的失败占满了的，忘掉最久没有失败过的一条（它下次失败时从头开始）。Hub 的账按最后一次失败排列（失败时移到末尾；REQ-S91 的不算失败的拒绝不移动它），在任何失败、装载一个房间、卸载一个房间时清扫：删除每一本 `now() − failedAt > 2M` 的账（其中的一切都已过期），但文档 down（`fails > 0`）且有房间（已装载、正在装载，或 REQ-S102 留下的）、有连接、或 M 之内有过连接的账跳过、留下（REQ-S92、REQ-S126）；按这个次序看到第一本没有过期、总数也不超过上限的账为止，跳过的账怎样不被每次重看见 REQ-S141（第九轮疑点 QA2：不算失败的拒绝曾把账移到末尾，却不移动 `failedAt`，次序因此不全是最后一次失败的次序，一本过期的账曾被排在它前面的没有过期的挡住，多留至多约 M；那时改成每一本都看，第十二轮改成不移动它，R12P-A1）；失败时找到的账即使已过 2M 也接着用，不换成新的（REQ-S92）；然后不算放到一边的（REQ-S141），账的本数超过 1024（`MAX_LEDGERS`）时，从最早的起删除文档没有房间（已装载或正在装载）、也不是上面因为文档 down 而有连接或 M 之内有过连接而留下的、文档 2M 之内也没有失败的追加的账，直到不超过或没有可删的（REQ-S129）；遇到一本只因 2M 之内失败的追加而留下的账时这次清扫结束（第十九轮）。账只在进程内存里：进程重启后是空的。
5. 探测（R4P-A3、R5P-A2）：判定为 `probe` 的变更集照常经过第 2–6 步，在第 6b 步（第 6 步之后、第 7 步的追加之前）房间保存一个当前状态的快照（`snapshot('probe snapshot', true)`，§3.11；`rev` 可以等于已存快照的 rev，§4），结果按第 1、2 点记入账本。保存成功 → 第 7 步追加（再失败就是一次 strike）。保存失败（不带标记）→ 房间发 `error` 事件 `probe snapshot failed: <原因>`，只把作者送走（与第 3 点相同，消息为 `the storage is unavailable; try again later`），房间不停机。保存之后房间已停机（带标记，REQ-S57）、或作者已不是成员时，这次处理到此为止。在第 6b 步之前被拒绝的变更集（权限、格式、base、转换、超出计量、`tryApplyOps`）从不引起快照。

> 依据：存储拒绝某一个条目而接受别的条目时，作者的会话每次重连都重发它，每次失败都使房间停机（评审测得 30 分钟 86 次，R3P-9）：所以有变更集的等待与 `UNSTORABLE`；"失败之前存储存下过别的东西"把它与整个存储的故障分开（R2P-7）。故障中每个写者各自失败、各自停机（R5P-A2）：所以文档一失败就 down，此后先探测，失败的探测按文档加倍等待。第五轮之前账是逐个发现补出来的，第六、七轮评审仍在几种存储里找到它失效：收追加不收快照的存储里一次偶然的追加失败之后，所有写者被不会成功的探测永远挡住，房间卸载也不解除（R6P-A2、R7SA-3、R7SB-5）；用来对付它的 `appendsOnly`（一次被拒绝的快照之后又存下过追加）猜错存储的种类，渐满的磁盘随后整个坏掉时每次尝试都追加、都停机（R6P-A3、R7SA-2，一小时 9–15 次）。第六轮先写出性质，用存储模型检查（`hub.ledger.prop.test.ts`；改写之前 15 种模型 180 次运行里 REQ-S70 在四种模型里不成立 38 次，REQ-S71 4 次，REQ-S72 4 次），机制只留性质要的状态，不再猜存储的种类。强制追加是 REQ-S70 的关键：探测只能发现存储收快照，收追加不收快照的存储只能由追加本身发现。它按停机计时，所以也决定了故障中的停机次数（REQ-S72）。存储带标记地拒绝快照、却收追加时（一个为了稳妥、任何写入失败都要求重新装载的存储），探测每次都使房间停机，而追加本可以存下：带标记的失败之后下一次尝试就是追加（第 3 点第 6 项；没有这一项时，这种存储里 12 次运行 12 次不成立 REQ-S70）。失败过、此后什么也没存下的变更集不做强制追加，否则存储一直拒绝的那个会一再占去这个名额、别人永远等着（REQ-S71 (2)）；所以独自一人的写者要等它的记录在 2M 后被忘掉（REQ-S70 的 2M + B）。strike 在文档 up 时不推迟强制追加：那次失败是那个变更集的，不推迟才有 REQ-S71 (2) 的 M + B（否则它每失败一次，别人多等 M）；文档已 down 时推迟，才有 REQ-S72 (1) 的界与写者个数无关。默认限制下（`hub.test.ts`）：故障中存储被试的间隔是 1、2、4 … 256 s，之后每 5 分钟（测试里加上重连间隔，实测 1、2、6、18、23、46、69、138、276 s，之后约 300 s）；20 分钟的故障里，2 个与 65 个写者都停机 4 次、9 次探测；存储一直拒绝的变更集在 0、1、3 s 的 3 次失败之后被拒绝。

**REQ-S77 没有判定要的快照不是尝试**（第七轮评审 R7P-A1）：周期快照、`flush`（卸载）与 `close` 的快照不是为哪个变更集保存的。它们被拒绝时，带不带 REQ-S57 的标记，账都不记，也不为它建账：不开始、不加长文档的等待，不移动 `stoppedAt`，不改 `markedSince`、`markedProbes`。带标记时房间照常停机（REQ-S57）、下一个 `hello` 重新装载。它们存下时是一次存下（REQ-S44 第 2 点）。只有探测（第 6b 步，判定要的快照）被拒绝才是文档的一次失败。

> 依据：第七轮之前"任何快照带标记被拒绝"都是计时的失败。收追加、带标记拒绝每个快照的存储（为了稳妥、任何写入失败都要求重新装载，文档的快照超过它的单条上限）里，一次偶然的追加失败之后，独自一人的写者被文档的等待送走，房间空了、被卸载，卸载的 `flush` 快照带标记被拒绝，`failedAt` 与 `stoppedAt` 移到此刻，写者总在等待之内回来，强制追加永远不到：三小时 503 次停机、2 次追加、0 次提交；连接在三秒里断三次、一次追加也没失败时也一样（R7P-A1，`hub.ledger.prop.test.ts` 的 marked-chance、marked-chance-marked、marked-blips 模型，修改之前 12 次运行里各 5、5、2 次不成立 REQ-S70）。卸载的快照不是谁的变更集的尝试，也不说明追加能不能存下；周期快照是在一次追加刚存下之后保存的，被拒绝同样不说明追加（LIM-30 (6) 的存储里它每次提交之后都带标记被拒绝，账照旧让每个变更集一到就追加）。

**REQ-S78 两次探测带标记被拒绝之后，失败过的变更集也追加**（第七轮评审 R7P-A2，第八轮评审 R8P-A1）：REQ-S44 第 3 点第 6 项。最后一次存下（或失败的追加）之后有两次探测带 REQ-S57 的标记被拒绝（`markedProbes ≥ 2`；不必接连，中间不带标记被拒绝的探测不清零）时，有记录、此后没有存下过东西的变更集也判为 `go`（在第 1、2、4、5 项之后）。一次不够：第一次被拒绝使房间停机、重新装载，只要求重新装载的存储（`FileStorage` 的 REQ-S52）此后收下探测；第二次是装载之后的房间做的，说明这个存储装载之后也带标记拒绝快照，探测再也发现不了什么。中间有不带标记的拒绝时这仍成立：带标记的拒绝使房间停机，后一次带标记被拒绝的探测是之后装载的房间做的（不带标记的拒绝不停机，不带来装载以外的东西）。所有尝试仍按文档的等待限速（第 5 项在前），所以 REQ-S72 (1) 带标记的界不变。

> 依据：之前这样的变更集只被探测。存储带标记拒绝每个快照时探测永不成功，每次被拒绝都使房间停机、移动 `failedAt` 与 `stoppedAt`；它的记录要 2M 才过期，之后强制追加还要等最后一次探测之后的 M：独自一人（有读者，房间不卸载）的写者在偶然失败之后 861–883 s 才提交，REQ-S70 写的是 2M + B（630 s）。改为"记录过期即强制追加"或"带标记的探测不移动 `stoppedAt`"都会让带标记的故障里探测与强制追加各按自己的钟停机，停机次数约加倍（REQ-S72 (1)）；改为"一次带标记的探测之后就等记录过期"会让只要求重新装载的存储里的写者等 2M。现在这样的写者在几次文档的等待之内提交（`hub.ledger.r7.test.ts`；性质测试 marked-chance 与 marked-chance-marked）。第八轮（R8P-A1）：计数曾是"接连"的，一次不带标记被拒绝的探测把它清零；存储只给一部分拒绝带标记时（交替：带、不带、带……）它永远到不了 2，带标记的探测又每次停机、推迟强制追加：独自一人的写者 811 s（评审 A 的确定性探针；有读者的会话世界 861–908 s），2M + B 是 630 s。代价：一个存储一直拒绝的变更集在这种存储里每三次尝试有一次是追加，与之前的探测一样使房间停机，次数不变。


**REQ-S91 带标记的拒绝之后不做晚的探测**（第八轮评审 R8P-A1）：REQ-S44 第 3 点第 7 项与第 1 点的例外。存储自最后一次存下以来带标记拒绝过（`markedSince`）时，不做被拒绝时会让文档的等待在它 down 之后 M 以后才结束的探测（`late()`：`now() + min(M, R × 2^fails) > downAt + M`）：有记录、此后没有存下过东西的变更集等它的记录过期（它最后一次失败之后 2M），之后它没有记录，在第 4 或第 6 项成为追加（REQ-S70 的 2M + B）；没有记录的变更集不受影响（第 6 项在前）。还没有带标记拒绝过时照常探测（REQ-S71 要它：收快照、一直拒绝某一个变更集的存储只能由探测认出），而这样的晚的探测第一次带标记被拒绝不是失败（只记下 `markedSince`、计入 `markedProbes`；房间照常停机）。

> 依据（R8P-A1）：带标记被拒绝的探测使房间停机（REQ-S57）、移动 `stoppedAt`（强制追加从它计时）并加长文档的等待；不带标记被拒绝的探测把探测的计数清零。存储的标记交替时，独自一人、偶然失败过一次的写者要 811 s 才被追加，与它同时、从未失败过的变更集在存储收追加之后 T + 511 s（REQ-S70 写的是 2M + B 与 M + B，630 s 与 330 s）。只改计数（REQ-S78 累计）不够：故障开始 M 之后的探测一被带标记拒绝，文档的等待就到了 M，强制追加又推迟 M。`downAt + M` 是 REQ-S70 允许的最晚：此后的探测只会推迟，不会让谁更早。界的检查：`hub.ledger.r8.test.ts` 对 10 次探测的 1 024 种标记排列（独自一人；加上一个从未失败、在三个时刻之一开始提交的变更集，先后两种次序，共 6 144 种）都在界内，改前分别有 110 种与 526 种超界；随机的 3 000 个世界（标记随机，1–4 个写者各按自己的间隔），REQ-S70 的两句与 REQ-S72 (1) 都成立（改前 3 000 个里 444 个不成立；改后本机另跑了 4 万个，没有不成立的）。代价：带标记的长故障里有记录的变更集不再被探测，等它的记录过期（在 REQ-S70 的界内）。

**REQ-S92 有房间、还 down 的文档的账不被忘掉**（第八轮评审 R8P-A2）：清扫（REQ-S44 第 4 点）跳过文档 down（`fails > 0`）且有房间（已装载、正在装载，或 REQ-S102 留下的）的账，失败时找到的账即使最后一次失败已过 2M 也接着用。文档没有房间、也没有连接、M 之内也没有过连接（REQ-S126）时，过了 2M 的账照旧在下一次清扫时删除（LIM-86），文档 up 的账照旧。

> 依据（R8P-A2）：读者一直在、写者每 20 分钟来 9 分钟、带标记的故障里，写者都走了的 11 分钟里账的最后一次失败过了 2M，下一次失败时它被换成新账：文档的等待从 R 重新开始，等待短于 M 的 J 次尝试各使房间停机，一小时 30 次、四小时 120 次（界 22、58；评审 A 的会话世界 27 次）。有房间的文档本来就占着比账多的内存，所以留下账不增加上界（Hub 的账至多 1024 本，超过时删的仍是没有房间的文档的，REQ-S44 第 4 点）。不改成"失败时把旧账的 `fails` 搬到新账"：那样过期的记录与已过去的停机时刻也得一起搬，等于留下账。

**REQ-S103 存下之后的失败是 strike，带不带标记**（第九轮评审 R9P-A1）：一个变更集的失败，只要它上一次失败之后存储存下过东西（别人的变更集、探测或任何快照），就是一次 strike（REQ-S44 第 1 点），理由带不带 REQ-S57 的标记都一样；文档 up 时的 strike 不推迟强制追加，带不带标记也一样。第九轮之前带标记的失败从不是 strike。第六轮的 R6SA-3 要保护的存储（发现损坏之后带标记拒绝一切、直到重新装载，被试的变更集没有过错）由"之间存下过东西"分开：它在重新装载之前什么也不存，所以这个变更集两次尝试之间没有存下（它下一次的尝试是探测：探测被拒绝，或存下之后追加跟着存下），不论被拒绝多少次都没有 strike（`hub.test.ts`：每次装载之后都立刻又坏的存储，MAX + 4 轮之后照样提交，没有 `UNSTORABLE`）。分不开的情形见 LIM-94。

> 依据（R9P-A1）：存储每次都带标记拒绝某一个变更集、同时存下别的写入（每次装载之后），它永远不被以 `UNSTORABLE` 拒绝：第一个小时被试约 20 次、此后每小时 12 次，每次都使房间停机，作者此后的修改在会话里排在它后面，既不提交也不报告（评审 A 三个种子 71 分钟里各 22–24 个）。REQ-S71 (1) 与 LIM-30 (4) 都不成立。现在它至多被试 MAX 次，在 REQ-S71 (1) 的界内被拒绝（`hub.ledger.r9.test.ts` 的四种标记排列；性质测试 poison-marked，改前 12 次运行里 12 次不成立 L2）。带标记的故障里什么也存不下，一个变更集至多一次 strike（故障开始时它的那次尝试），REQ-S72 (2) 不变（`hub.ledger.r9.test.ts` 一小时的带标记故障，没有 `UNSTORABLE`）。`FileStorage` 给不出这种形状：它的标记（REQ-S52）跟着文档的状态，不跟着某个条目，带标记拒绝之后的装载使它再收东西。

**REQ-S154 记录满了时，变更集不互相挤掉**（第十三轮评审 R13P-A3）：一本账里同时失败的变更集多于 `APPEND_LEDGER_SIZE`（1 024）个时，满了的账曾忘掉最久没有失败过的记录，它的变更集下次从头计数，永远到不了 MAX 次：REQ-S71 (1) 与 10 LIM-30 (2)、(5) 不成立。现在：
1. 满了时，一次新的失败忘掉的只能是已过期的记录（最久没有失败过的那条过期了），或已经以 `UNSTORABLE` 拒绝、告诉过作者的。"告诉过"是房间把这个 `reject` 交给了作者的连接：`Connection.send` 没有回答 `false`（§3.1），房间随后调用 `AppendGuard.told(client, seq)`（第十四轮评审 R14P-A2：之前判定 `refuse` 时就记下，作者已经走了的也算：它的记录照样腾出位置，变更集之后再发来时从头被试，第一轮 2 × MAX 次里没有 `UNSTORABLE`）。回答可能是 thenable 时（Hub 的连接在传输的 `send` 返回可能是 thenable 的值时就这样回答，REQ-S155），房间在它兑现为 `false` 以外的值之后才告诉账；被拒绝或兑现为 `false` 时不告诉（第十五轮评审 R15P-A2：之前立即的回答 `true` 使被拒绝的 `send` 也算告诉过）。`told` 到来时记录已经不在了的（在 `send` 的 promise 兑现之前存下或过期），什么也不记（一个没有记录的"告诉过"会是一条可以忘、却忘不掉任何东西的记录，账就超过它的大小：评审 B 的 T6，第十五轮起不再等价）。第十六轮（评审 R16P-A4）：`told` 只记判定说过 `refuse` 的那条记录（判定 `refuse` 时记录记下它被拒绝了）；之前记录走了之后同一个键又失败、有了新的记录，迟到的 `told` 把这条没有被拒绝过的新记录记作告诉过，它就成了可以忘的（评审 A 的 `r16a-told-late`；`hub.r16.test.ts` 的 "R16P-A4"）。第十七轮（评审 R17P-A2）：`told` 只算它回答的那一次拒绝：判定说 `refuse` 时账给这次拒绝一个号（每本账递增），经 `verdict` 的第四个参数 `out` 交给房间（`out.refusal`，§3.1），房间在 `told(client, seq, refusal)` 里交回；账只在记录最近一次被拒绝的号与它相同时记下，没有号的 `told` 什么也不记。之前新的记录自己也被拒绝了、而它的 `reject` 没有交出（`send` 被拒绝，REQ-S155）时，旧的拒绝迟到的 `told` 把它记作告诉过（评审 A 的 `r17a-told-again`；`hub.r16.test.ts` 的 "round 17, R17P-A2"，`hub.r17.test.ts` 的 "R17P-A2"）。第十八轮（评审 R18P-A2）：号是 Hub 的，在 Hub 的一生里每次拒绝一个（所有账共用一个计数）：之前每本账从 1 数起，账被删去（REQ-S44 第 4 点）、同一个变更集又失败到被拒绝时，新账的第 1 号与旧账的第 1 号相同，旧的拒绝迟到的 `told` 把新的、`reject` 没有交出的那次记作告诉过，与 R17P-A2 同样的后果（评审 A 的 `r18a-told-reborn`；`hub.r18.test.ts` 的 "R18P-A2"）。计数是 Hub 的一个数，每本账多记的只是对它的引用（10 LIM-110）。判定与 `waits` 不记。传输说不出交没交出时按交出了算，回答 `false`（立即，或 promise 兑现为 `false`）的是没有交出（10 LIM-139，REQ-S155）；
2. 都没有时，一个身份的记录比作者的身份多至少两条时，作者的变更集被试，失败时拿走那个身份最早的一条（REQ-S168）；也没有这样的身份时，没有记录的变更集在判定时得到 `wait`（第 1d 步，只送走作者），不被试，也就不挤掉别人的记录；REQ-S125 的 `waits` 对它同样回答；
3. 找可以忘的记录是常数时间：记录按时刻排列（REQ-S153 第 2 点），过期的只能先是第一条；告诉过作者的另记在一个集合里，存的是记录自己的键（同一个字符串；第十五轮评审 R15P-A4：之前另存一份，满了、都告诉过的账在 16 字符的 id 时 382 KiB、128 字符时 822 KiB，而 10 LIM-110 第十四轮写的 280 与 480 KiB 是没有告诉过的账；现在一个身份下 345 与 673 KiB，10 LIM-110）。REQ-S125 的 `waits` 按 client 记下的 seq 找它的记录，不走遍记录的键（第十四轮，评审 A 的疑点 QA2：满了的账上每个 `hello` 对 1 024 个键各做一次 `indexOf` 与 `slice`，本机 10.5 µs，现在 81 ns；没有记录的变更集的判定 3.1 µs，现在 63 ns）；
4. 追加是异步的：判定之后、失败之前别的失败占满了的，仍忘掉最久没有失败过的一条（REQ-S44 第 4 点）。

所以有记录的变更集照常走到 MAX 次被拒绝（REQ-S71 (1)），拒绝之后它们的记录腾出位置，等着的变更集依次被试。代价：多于 1 024 个变更集同时失败时，没有记录的那些要等到有记录被拒绝或过期（至多 2M）才被试，这期间它们的作者每次重连都被送走（10 LIM-30）。"至多 2M"只对不再送新的失败的变更集的写者成立：一个写者每个变更集只送一次、新的 seq（或新的 client id），在它的记录一过期就送下一个，账就一直满着（第十五轮评审 R15P-A1：评审 A 的一个模拟小时里另一个写者来访 116 次、存下 0 次、等了 3 480 s，房间约 6 100 次停机）；这种写者之下别的写者的界见 REQ-S168。`hub.r13.test.ts` 的 "R13P-A3"：1 100 个写者，没有一个被试多于 MAX 次，个个被拒绝；2 000 个写者，记录之外的等（不被试），记录被拒绝之后每个被试 MAX 次；记录满了、没有可以忘的时 `waits` 与判定一致；过期的记录腾出位置。`hub.r14.test.ts` 的 "R14P-A2"：判定 `refuse` 与 `waits` 不算告诉，记录在账满时留下；`told` 的那条腾出位置；房间在连接的 `send` 回答 `false` 时不告诉账；Hub 的连接关了之后、传输抛出时（包括抛出一个被拒绝的 promise）回答 `false`。

> 依据（R13P-A3）：2 000 个写者轮流失败 30 分钟：0 个被拒绝，166 627 次停机（评审 A）；协调者重测 2 分钟：11 169 次来访，11 169 次停机。记录互相挤掉，每个变更集都从第一次失败重新计数。

**REQ-S168 追加一直失败的写者挡不住别的身份的写者**（第十五轮评审 R15P-A1，作为性质）：身份是 `authenticate` 给出的 `identity.user`（§2.4；没有 `authenticate` 时人人都是 `anonymous`，一个身份，只在 `anonymousWriters: true` 时是写者，REQ-S169）。房间把它交给账（`verdict`、`failed`、`stored` 的 `who`），Hub 在 REQ-S125 的 `waits` 里用 `hello` 的身份；没有给出的是 `''`，也是一个身份。账：
1. **记录按身份分**：账满了、没有可以忘的记录（REQ-S154 第 1 点）时，持有记录最多的身份比作者的身份至少多两条，作者的没有记录的变更集就照常判定（不因满了而 `wait`），失败时拿走那个身份最早的一条记录（拿走之后它持有的仍不少于作者的身份，所以两个身份不会轮流互相拿走）。按持有数分组，常数时间。
2. **文档的轮次**：文档最后一次失败之后 2M + `APPEND_WAITER_MS` 之内（文档 down 或 up 都一样），一个在这个文档上失败过的身份的变更集让给另一个身份（`wait`，REQ-S44 第 3 点第 3 项）：后者在 `APPEND_WAITER_MS`（05，60 s，07 最长的重连间隔的两倍，REQ-S178；第十六轮之前 30 s）之内被送走（为什么被送走都算：变更集的或文档的等待、REQ-S91，为轮次也算；第十六轮起还有探测被拒绝之后送走的与停机断开的，REQ-S177；冷却中的与满了的账送走的不算，REQ-S176、REQ-S44 第 3 点第 1 项），它不在冷却中，而它最后一次尝试（失败或存下）比作者的身份的早（没有被试过的算最早）。尝试的先后是一个计数，不是时刻：时钟的一步不改变它。所以想要文档下一次尝试的写者之中，最久没有被试的那个得到它，不论别人来得多勤；存下也是一次尝试，存下了的身份排到最后、不再等；没有失败过的身份不让给任何人（存储慢时，先到的写者因此一再先存下；第二十轮起每个身份至多一个变更集在房间的队列里，REQ-S181，所以一个身份的许多连接不再一再先到）。轮次在文档最后一次失败之后 2M + `APPEND_WAITER_MS` 结束：到 2M 时一切记录都已过期、强制追加可能正好到期，轮次多留一个 `APPEND_WAITER_MS`，等着的写者在这之内回来；之后谁也不为轮次被送走（REQ-S167 第 1 点）。等着的至多 `MAX_WAITERS`（64）个，多了忘掉最近被试的；每个身份的尝试至多记 `APPEND_LEDGER_SIZE` 个，多了忘掉最久没有被试的（它就算没有被试过、没有失败过）；第十九轮（10 LIM-166 (1)）起先忘掉在这里从未失败过的身份里最久没有被试的，都失败过时才忘掉一个失败过的。第十五轮作者的再运行（种子 1 001–5 000）之前，次序是最后一次失败的时刻，存下不改变它，轮次只在文档 down 时起作用，为轮次被送走的写者不算在等（第十五轮协议处置记录 §0.4）。
3. **界**：一个文档的存储存下别的写者所写的东西。k 个身份下的写者（任意多的连接与 client id，追加总被拒绝，不带或带 REQ-S57 的标记，偶尔存下；送新的 seq、按它们自己的记录与文档的等待定时、随意重连）之外，另一个身份的写者的每个变更集在 S + c + r × (max(2, k + 1) × M + (j + 1) × B + k × L_k) + L_k + (min(n, q) + 1) × L_j + e × ((k + 1) × L_k + B) 之内被存下，或以 `UNSTORABLE` 告诉了作者（第十七轮起有 L、n 与 r，第十八轮起有 e，第二十轮起 n 换成 min(n, q)）；S 是 T（REQ-S167；没有故障时 0）、它第一次送出、它的写者在一次长于 B 的离开之后回来，三者中最晚的（从没有送出过的变更集，即它的写者一直没有被欢迎的：用它的写者有了它、并已为一个连接发出 `hello` 的最早时刻代替"第一次送出"；第十九轮评审 A 的疑点 QA4。`hub.slow.r17` 的性质从写者取下它的时刻量起，不晚于这个 S）；c 是 S 时它自己的身份余下的冷却（REQ-S176：它的身份 2M 之内在这个文档上没有失败的追加时是 0，至多 M）；j 是这个文档上在它等着的期间（S 到它被存下）也想存下东西的别的身份（那 k 个以外）的个数；写者在有东西要存时每 B 之内回来一次（B 是 07 最长的重连间隔 `RECONNECT_MOST_MS` 30 s 加两次往返，REQ-C82）。L_k 是存储为那 k 个身份的一次尝试花的最长时间（为它做的探测的快照、它的追加、它使房间停机之后下一个房间的装载；它偶尔被存下时，追加与之后的快照），L_j 是存储为别的写者的一次存下花的最长时间（探测的快照、追加、之后的快照或装载）；两者都是会结算的调用的时间（存储的契约之内，10 LIM-180）。n 是它等着的期间存下的、那 k 个身份以外的写者的变更集的个数；r 是轮数：1，加上其中它自己的身份的（同一个身份的别的写者的）个数。q = 2 × (j + 1) × (r × (j + 1) + e + 1)（第二十轮，REQ-S181）：作者的写者在关键路径上经过房间的队列的次数是每次回来一个 `hello` 与一个 `submit`，回来至多 r × (j + 1) + e + 1 次（每轮 j 个身份各一次轮次与它自己的一次，e 次重新开始各一次，加上 S 时的一次）；每次经过至多等队列里那 j 个身份与它自己的身份各一个变更集。第二十一轮更正（评审 R21P-A2）：第二十轮这个论证不对：Hub 等一个连接的每个 `ping`、`presence` 处理完才交下一个帧，每个也是关键路径上的一次经过（07 的会话每 15 s 一个 `ping`，光标动时每 100 ms 一个 `presence`），所以 q 不界 n。REQ-S186 之后它们放进队列就交下一个帧，不再是经过，论证成立（两种传输都是：暂停读取的传输在它们放进队列时接着读，§2.2）。之前一个身份的 c 个连接在队列里有 c 个变更集，n 没有界（10 LIM-181，评审 A 的 a7-busy）。一个有时失败、有时存下的身份算在 k 里（它的尝试，L_k），它的存下也算在 j 与 n 里（L_j）。e 是它等着的期间（S 之后）那 k 个身份失败的追加里，离这个文档上一次失败的追加（谁的都算）超过 2M 的个数（文档第一次失败的追加不算）：2M 之内没有失败的追加时，账的记录都已过期，账在下一次存下时被忘掉（REQ-S141），轮次在最后一次失败之后 2M + `APPEND_WAITER_MS` 结束（REQ-S167 第 1 点），之后那 k 个身份又各有一次不使别人在等的失败（REQ-S177），再一次失败才登记作者，而作者这时可能离开着，至多 B。第十八轮这里写"只在别人的存下填满了那 2M 时 e 不是 0"，以为账只在 2M 没有失败的追加之后才被删；第十九轮（评审 R19P-A1）这不对：上限可以更早删它（1 025 本放到一边的账算进上限时，文档 up、没有房间就删，一两分钟一次），这样的重新开始 e 不数，界不成立（评审 A 的 `a1-reset`：拒绝要 45–120 s、两个攻击身份时诚实的写者两个小时一次也没有存下；没有那 1 025 个文档时同样的世界存下 462 次）。第十九轮起没有哪条路在文档最后一次失败的追加之后 2M 之内删它的账（REQ-S129；`hub.slow.r17.test.ts` 在每个世界里查 Hub 删的每一本账）：清扫删的过期的账 2M 没有失败；为空而删的（REQ-S44 第 4 点）要最后一次失败的追加已过 2M；房间的结束、卸载、`seen` 过期只把账放回清扫的次序。删掉账的一部分、使 e 不数的重新开始只剩 10 LIM-166 列的：一个文档上多于 1 024 个失败过的身份（k 已大于 1 024，LIM-146 (2)），进程重启（界从重启起算：k 个身份又各有一次第一次失败，与开始时一样），时钟（LIM-105）；等着的写者至多 64 个（LIM-167）。所以 e 不是 0 只在作者等着的时候文档 2M 没有失败的追加：别人的存下填满了那 2M（存储慢、一个没有失败过的身份的写者一直有东西要存；第二十轮起它每次至多一个变更集在队列里，REQ-S181）。A 的世界（`hub.r19.test.ts`，第二十轮起在 `hub.worlds.r20.test.ts`；拒绝要 120、70、61、45 s，1 025 个受保护的文档）现在 H0 存下 461–967 次，最长的等待是这个界的 8.5–12.4 %，D 的账没有被重新做过；一个攻击身份时 878 次、13.7 %。别的身份各存下一个、它的身份没有别的变更集存下、没有这样的重新开始时（n = j，r = 1，e = 0），界是 S + c + max(2, k + 1) × M + (j + 1) × B + (k + 1) × L_k + (j + 1) × L_j；存储立即回答时（L_k = L_j = 0）与第十六轮的相同。k ≤ 1、j = 0、c = 0、L 为 0 时是 2M + B（REQ-S70 的界）。那 k 个身份的写者怎样来都算：每 20 ms 来一次、`hello` 与 `submit` 一起送而不等 `welcome`，或一直连着、看见别人加入（在线状态）就提交（第十六轮评审 R16P-A1）。成立的原因：每条记录在 2M 之后过期，账满时作者的身份可以拿走记录（第 1 点）；作者被送走一次之后它就在等轮次，每个排在它前面的身份在它之前至多再得到一次尝试（之后那个身份排到最后）：那 k 个身份的每次尝试至多把强制追加推迟 M；j 个身份中的一个得到轮次时，作者等它回来，至多 B。停机断开的写者（第十六轮）：它的 `hello` 已到、`submit` 还在路上时房间停机，它没有被判定，也就没有被送走，轮次从来不到它：评审 A 的情形（攻击者每 20 ms 来一次，诚实的写者往返 50 ms）12 分钟存下 0 次，等了 719.9 s（界 630 s），房间每小时停机约 13.5 万次。现在每次失败的追加之后那个身份冷却（REQ-S176），冷却期间没有它的停机；一个之前失败过的身份失败的追加停机时，断开的写者在等轮次（REQ-S177），在 `APPEND_WAITER_MS`（≥ 2 × 最长重连间隔，REQ-S178）之内回来时失败过的身份都让给它。每个身份第一次失败的追加不使别人在等：k 个身份各一次，每次至多使作者多等一个 B，算在 max(2, k + 1) × M 里（B < M）。第十七轮（R17P-A1）：存储的调用在途时房间的队列停着（REQ-S33），谁的帧也得不到回答：那 k 个身份的每次尝试使队列停至多 L_k，一轮里它们各至多一次，加上 S 时可能已经在途的一次；每次存下停至多 L_j，别人的 n 次加上它自己的一次。轮次按身份：它自己的身份存下一个别的变更集之后，它排到最后，那 k 个身份（与 j 个身份）又各有一次排在它前面，所以按 r 轮算。没有失败过的身份不让给任何人（第 2 点），它的写者的 `submit` 先到房间就先存下：存储慢时 n 可以远大于 j；第二十轮之前一个身份的许多连接一直有东西要存、总是先到时没有界（10 LIM-181），现在作者每次经过队列至多等这个身份一个（REQ-S181），所以是 min(n, q)。这个界要两件事：停机断开的写者里也算 `join` 还在队列里等着的（REQ-S179：会话在 60 s 没有回答时放弃连接、重连，新的 `hello` 排在在途的追加后面，停机时它不是成员），存储调用在途时等着的写者的时间不走（REQ-S180：被登记的写者在能回来之前没有被忘掉）。第十八轮（评审 R18P-A1）：评审 A 的 `r18a-slow` 与 `r18a-z-sweep`：一个从不失败的身份 Z 的写者（3 或 4 个连接，每次追加 20–55 s）一直有东西要存，两个攻击身份的拒绝要 120 s；Z 的存下填满了攻击者两次失败之间的 2M，账被忘掉、轮次结束，之后它们又各有一次第一次失败。A 的世界里诚实的写者 H0 三小时等了 7 122.9 s 还在等（第十七轮的界 5 942.7 s），四小时 14 322.9 s（10 625.1 s）。第十七轮的界把每个身份第一次失败的追加算了一次（上面），轮次重新开始时的那些没有算。加上 e 之后这两个是界的 86.0 % 与 91.2 %（e = 6、13；界 8 284.1 s、15 698.1 s），A 的世界的 81 行里 19 行超出第十七轮的界，0 行超出这个界（`.review-scratch/r18-protocol-fix/probes/a1-a-world.test.ts`）。A 的 H0 在 60 s 整放弃一次提交；07 的会话在 `ACK_TIMEOUT_MS` 之后的那一次 15 s 的检查才放弃，项目的模型里 A 的主要情形（4 个连接、20 s）H0 存下 8 次，最长等了 2 440.8 s（这个界的 65.6 %，第十七轮的界的 83.0 %），而 3 个连接、30 s 与 4 个连接、40 s 两个情形超出第十七轮的界（3 435.0 s 还在等，界 3 331.5 s；4 358.3 s，界 4 281.6 s），在这个界之内（76.2 %、89.8 %）。改界，不改代码：轮次在文档最后一次失败之后 2M + `APPEND_WAITER_MS` 结束是 REQ-S167 第 1 点要的；让账在被忘掉之后仍记着哪些身份失败过（每个身份几十字节，失败过的账多留 2M）只把 (k + 1) × L_k 变成约 L_k，那个 B 与 e 本身仍在，界的形状不变，而 Z 的写者一直先到时 n 本身就没有界（10 LIM-181；第二十轮起界里是 min(n, q)，REQ-S181）。性质 `hub.slow.r17.test.ts` 的 "R18P-A1"：A 的情形（十个：k 为 1–3，Z 2–4 个连接、追加 20–55 s，有一个没有攻击者）与有 Z 的随机世界（默认 6 个）都在这个界之内，A 的主要情形里账被重新做过、e > 0；种子 1–40 最长的等了界的 73.9 %，账重新做了 42 次，没有一个超出第十七轮的界（随机的部分找不到 A 的情形，那十个是它的点测试）。第十七轮之前界里没有 L，也不成立：评审 A 的 `r17a-slow`，拒绝要 120 s、两个攻击身份轮流、各在冷却一结束就来，诚实的写者等了 1 561.4 s（当时的界 930.2 s），三个身份 1 817.5 s，拒绝要 300 s 时 1 995.0 s（三小时只存下 1 次），(k − 1) × L ≥ M 时没有界；改后 364.0 s、496.3 s、920.9 s（存下 17 次），都在这个界之内（1 290.4 s、1 710.5 s、1 830.4 s）。性质 `hub.slow.r17.test.ts`（存储的每种调用快或慢，10 s 到 400 s，总是或有时；攻击者、诚实的写者与读者按 07 定时）：种子 1–100 里没有一个诚实写者超出这个界，最长的等了界的 87.2 %；同样的世界在第十七轮之前的代码上，种子 1–20 里 3 个超出（种子 8：一个写者 1 354.2 s 还在等，界 1 351.9 s；种子 10：2 596.9 s，界 2 591.2 s；种子 11：1 877.3 s，界 1 830.5 s）。第十五轮作者的再运行之前界是 S + max(2, k + 1) × M + B：种子 1–5 000 里它 3 次不成立（种子 639，五个写者，最多过了 32.7 s），超出的都是先被试的诚实的写者的 B，所以界加上 j × B；这个代价见 10 LIM-147。第二十轮（评审 R20P-A1，用户的决定，REQ-S181）：评审 A 的 a7-busy 的世界（一个从不失败的身份 Z 的 2–70 个连接各在 ack 时送下一个，追加 1–40 s）里 H0 与读者一小时没有被欢迎；按身份公平排队之后它们第一次连接就被欢迎，H0 每次至多等 Z 的一次追加（`hub.worlds.r20.test.ts`）；a1 的有 Z 的世界 H0 存下 149 次，最长的等待是这个界的 25.4 %（之前 0 次，界的 189.2 %）；`hub.slow.r17.test.ts` 的 "R20P-A1 as a property"（Z 4–70 个连接）在旧代码上种子 1–12 里 1 个超出这个界（种子 7，Z 70 个连接、n 731："still waiting 738.5 s after S = 42.1 s (bound 736.5 s)"），新代码上 0 个，最长的诚实等待是界的 75.5 %。
4. **不成立的**：与那些写者同一个身份的写者没有界（它们的记录就是它的身份的记录，轮次在一个身份之内不起作用，冷却按身份，那个身份冷却时它也被送走）：这是信任模型的限制，10 LIM-146，第十六轮起只剩这一种。没有 `authenticate` 的 Hub 只在 `anonymousWriters: true` 时有写者，那时人人是同一个身份（REQ-S169）。

`hub.hostile.r15.test.ts`：真实的 Hub，账经每个文档的 `appendGuard` 与 `waits`（一半文档的 `hello` 问它）驱动；一到三个攻击身份、各在一到三个文档上（五个身份），一般、带标记或混合的拒绝，有的偶尔存下，送新的 seq（同一个或新的 client id）、有时重发旧的，被送走时在下一个可能变化的时刻（最早的记录过期、文档的等待结束、强制追加到期）之后立即回来，或者按自己的间隔，会暂停；诚实的写者来来去去，多数各有身份，有的共享；三分之二的运行先有一场故障与 `hub.clock.r14.test.ts` 的说谎的时钟。查第 3 点的界（j 由测试按每个诚实的变更集数出）与 REQ-S154、REQ-S129 的大小；`HOSTILE_LEDGER_RUNS`（默认 40）、`HOSTILE_LEDGER_FIRST`。另有评审 A 的情形在 Hub 的层面（房间、存储、连接）：一个身份的写者 X 的追加一般地或带标记被拒绝，新的 seq 按它的记录过期定时，另一个身份的写者 H 每 30 s 来一次。旧代码上性质 40 次运行里 22 次不成立（种子 1："h2 (h2) on d0 (k 2, j 8) still waiting 1290.1 s after T"）；Hub 的层面 H 在半小时里存下 0 次、最长等了 1 680 s（界 630 s）。改后性质种子 1–5 000 0 次不成立（最长的诚实等待是界的 96 %）；Hub 的层面一般的拒绝 H 存下 56 次、最长等 0 s，带标记的 28 次、最长 30 s。`hub.r15.test.ts` 的 "R15P-A1" 是各部分，"the author's further runs" 四条是第 2 点的次序与它何时起作用（尝试的计数、存下也算、文档 up 时也让、为轮次被送走的也在等）。第十五轮的改动没有改变攻击者能使房间停机的次数（一般的拒绝每小时 6 144 次：它每个变更集失败一次，每次失败使房间停机，REQ-S2；带标记的 28 次，改后 294 次，因为 H 的存下使文档 up，X 的下一个变更集就被试）。第十六轮更正（R16P-A3）：6 144 次是按记录过期定时的写者，不是最快的：每 100 ms 来一次的 27 330 次（评审 A），每 20 ms 一次的 135 505 次（本轮在 Hub 的层面重测，`hub.flood.r16.test.ts` 的 A 的情形在第十五轮的代码上）。第十六轮起由冷却限制：每个身份每个文档每小时至多 45 次（REQ-S176）。

> 依据（R15P-A1）：一个追加总被拒绝的写者（它的条目超过存储的单条上限，LIM-30 (4) 承认有这样的存储；或配额满了）每个变更集只送一次、新的 seq，在每条记录过期的那一刻送下一个，账就一直满着（REQ-S154 第 2 点），别的写者的每个变更集都 `wait`：评审 A 的一个模拟小时里诚实的写者来访 116 次、存下 0 次、等了 3 480 s，REQ-S154 写的是"至多 2M"、REQ-S71 (2) 写的是 M + MAX × B = 390 s；房间约 6 100 次停机重载。协调者把它归为活锁：LIM-22 允许写者改文档的内容，不允许它使别人存不下。考虑过而没有用的：按 client id 分记录（client id 不花什么，05 REQ-P22）；同样原因失败过的写者的新变更集一律拒绝（存储的拒绝说不出原因的种类，会误伤一次偶然失败的诚实写者）；只用第 1 点（攻击者在文档的等待结束时先到，仍然每次都先被试，强制追加每次被推迟：没有第 2 点时性质 40 次运行里 34 次不成立，最长的诚实等待是界的 138 %；评审 A 的情形带标记时 H 存下 0 次、最长 1 680 s，一般的拒绝 56 次，变异体 H207）。

**REQ-S176 追加失败的身份冷却**（第十六轮评审 R16P-A1，用户的决定）：每次失败的追加都使房间停机（REQ-S2），停机断开每个成员。账为每个身份记下它在这个文档上接连失败的追加的个数 s 与最后一次的时刻 `stopAt`（REQ-S44 第 1 点：上一次失败的追加在 2M 以前、或没有时 s = 1，否则 s + 1）；从 `stopAt` 起 min(M, R × 2^(s − 1)) 之内这个身份在冷却中（默认 1 s、2 s、4 s……第 10 次起 5 分钟）。冷却中它的每个变更集（新的、重发的，任何 client id、任何连接）在判定时被送走（REQ-S44 第 3 点第 1 项：`wait`，与别的 `wait` 一样发 `error{UNAVAILABLE, 'this changeset could not be stored; try again later', fatal:false}` 并关闭连接；会话按 07 退避重连，不需要新的错误，版本号不变），不被试，不使房间停机，不算失败，也不算在等文档的轮次，别的身份不为它让路（REQ-S168 第 2 点）。冷却只在这个身份 2M 之内没有失败的追加时结束（s 从 1 重新开始）；存下不结束它（偶尔存下一次的攻击者否则每次从 R 重新开始）。冷却留在账里，跨房间的停机与重新装载；一本账在它最后一次失败的追加之后 2M 之内不因为空了而删去（REQ-S44 第 4 点；之前最后一条记录存下时账就删了，攻击者把它被拒绝的 seq 换上存储收的内容送一次，就从 R 重新开始：`hub.r16.test.ts`）。第十九轮（评审 R19P-A1、R19P-A2）：超过 `MAX_LEDGERS` 时账也不在这 2M 之内删去（REQ-S129；之前 1 025 本受保护的账使上限一直超出，账在文档 up、没有房间时就被删，冷却随之没了：评审 A 的情形一个身份一小时停机 3 189 次，现在 20 次，`hub.worlds.r20.test.ts` 的 "fast refusals"（第十九轮在 `hub.r19.test.ts`））。身份至多记 `APPEND_LEDGER_SIZE` 个（REQ-S168 第 2 点），多了先忘掉在这里从未失败过的身份里最久没有被试的，都失败过时才忘掉最久没有被试的，它的冷却从头开始（10 LIM-166；第十九轮之前不论失败过没有都忘掉最久没有被试的：1 024 个各存下一次的身份就拿走一个攻击者的冷却）。内存见 10 LIM-110。只有失败的追加使身份冷却（第十七轮评审 A 的疑点 QA2）：带 REQ-S57 的标记被拒绝的周期快照（10 LIM-30 (6) 的存储）也使房间停机，但它不是谁的尝试（REQ-S77），它之前那个变更集已经存下；把停机算给提交它的身份，就是让诚实的写者为存储的毛病冷却。这种停机每次装载至多一次（装载之后要一次提交才有下一个周期快照），由提交的速度限着；被拒绝的探测按文档的等待限速（REQ-S72、REQ-S78、REQ-S91）。`hub.r17.test.ts` 的 "QA2"。

一个身份在一个文档上以失败的追加能使房间停机的次数（默认 R、M；穷举每一种时刻的选择，`.review-scratch/r16-protocol-fix/probes/stops-bound.mjs`）：任何 600 s 里至多 10 次，任何一小时至多 45 次，两小时 84 次（一阵约 8 次、再安静 2M，长期约每小时 40 次）；每次一冷却完就来的第一个小时 20 次、以后每小时 12 次。k 个身份每小时至多 45k 次一个文档。之前见 REQ-S168 第 3 点之后（每 20 ms 一次的写者每小时 135 505 次）。

存储对谁都拒绝时（REQ-S72）照旧 fail-stop：冷却只少试，不多试；故障里失败的追加是第一次与每次强制追加（REQ-S70，至多每 M 一次），使它失败的身份冷却至多 M，强制追加按 `stoppedAt` 照旧到期（下一次强制追加多半是另一个身份的，同一个身份的冷却不晚于它）。存储恢复之后（REQ-S70 的 T）每个身份的冷却不晚于 T + M 结束（它最后一次失败的追加不晚于 T），所以 REQ-S70 的 T + 2M + B 与 REQ-S167 的界不变。诚实的身份的代价（10 LIM-147）：它的一次追加偶然失败，它的变更集要等 R（之前只有失败的那一个等它自己的等待，别的当即被试）；2M 之内再失败一次等 2R，……，至多 M。

`hub.flood.r16.test.ts`（第十六轮的性质，真实的 Hub、房间、停机、往返，测试的时钟）：一到三个文档；每个文档一到三个攻击身份（有的在几个文档上），每个一到三个代理：每 10 ms 到 3 s 来一次、`hello` 与 `submit` 一起送的，或一直连着、看见别人加入就提交的；送新的 seq、有时重发、有时换 client id；追加一般地、带 REQ-S57 的标记、或两者随机地被拒绝，有的偶尔存下；有的按 REQ-S176 最好的方式来（一阵之后安静 2M）。诚实的写者每个文档一到四个，多数各有身份、有的共享，单程 2–100 ms，07 允许的每一种退避（`maxMs` 1 000–30 000，`minMs` 1 到大于 `maxMs`），在线 4–24 分钟，来来去去；读者零到两个。查 REQ-S168 第 3 点的界（c = 0：诚实的身份的追加都被存下），没有诚实的变更集被拒绝，打印每小时的停机。第十五轮的代码上 12 个世界里 1 个不成立（种子 3："h6 (H6) on d2 (k 2, j 3, one way 100 ms, backoff 250/15000): still waiting 1021.8 s after S = 22.4 s (bound 1021.6 s)"），每个文档每小时至多 69 075 次停机；评审 A 的情形 H 存下 0 次（"still waiting 630.8 s after S = 1.0 s (bound 630.4 s)"），每小时 135 505 次停机。改后见第十六轮协议处置记录（`FLOOD_RUNS`、`FLOOD_FIRST`）；评审 A 的情形 12 分钟 H 存下 36 次、最长等 0 s，房间停机 10 次（X 每次一冷却完就来：第一个 600 s 10 次，一小时 20 次）。`hub.r16.test.ts` 的 "R16P-A1 / 06 REQ-S176" 是各部分。

> 依据（R16P-A1）：第十五轮的轮次只管被判定为 `wait` 的写者。攻击者每 20 ms 来一次，每次是一次探测、一次失败的追加、一次停机；诚实的写者（另一个身份，往返 50 ms）每次加入都在它的 `submit` 到达之前被停机断开，从来没有被判定。考虑过而没有用的：冷却只算文档 up 时的失败（带标记的攻击者的失败都在文档 down 时，不被算）；存下时结束冷却（偶尔存下的攻击者每次从 R 开始）；`''`（匿名）不冷却（它是一个身份，与别的一样，REQ-S169）；按 client id 冷却（client id 不花什么，05 REQ-P22）。

**REQ-S177 停机断开的写者也在等轮次**（第十六轮评审 R16P-A1，评审 A 的建议与疑点 QA1）：REQ-S168 第 2 点意义上被送走的，除了判定说 `wait` 的，还有：(1) 探测被拒绝（REQ-S44 第 5 点）而被送走的作者；(2) 一个身份失败的追加使房间停机、而这个身份在这之前就在这个文档上失败过时，停机断开的每个写者（每个身份一次；读者不算；第十七轮起也算 `join` 还在房间的队列里等着的写者，REQ-S179）。房间经 `appendGuard.away(who, stop)` 告诉账（§3.1；(2) 在 `failed` 之后立即）。为什么：冷却给了别的身份窗口，但几个攻击身份一直连着、看见诚实的写者加入就由不在冷却中的那个提交，它的 `submit` 每次都在停机之后才到；(2) 之后它在 `APPEND_WAITER_MS` 之内回来时，失败过的身份都让给它。一个身份第一次失败的追加不算：诚实的写者偶然失败一次时，房间里别的写者可能什么也不要存，让给它们要等满 `APPEND_WAITER_MS`，它自己的冷却只是 R（第十五轮的测试 `hub.test.ts` 的 R4P-A3、R6SA-3 都是这样的世界）。代价（10 LIM-147）：一个身份第二次及以后失败的追加之后，它为当时连着的写者让路至多 `APPEND_WAITER_MS`，不论它们有没有东西要存。

**REQ-S178 `APPEND_WAITER_MS` 至少是最长重连间隔的两倍**（第十六轮评审 R16P-A2）：被送走的写者在 `APPEND_WAITER_MS` 之内回来，轮次才认它在等；回来的时间是会话的重连间隔（07 `backoff`）加两次往返。05 的默认 `APPEND_WAITER_MS` 改为 60 000（之前 30 000，等于 07 默认的最长间隔，再加一次往返就超出）；07 REQ-C82 把会话的 `backoff.maxMs` 限在 1 000–30 000（`RECONNECT_MOST_MS`，之前不限：评审 A 的 turn-gap，`maxMs` 60 s 的写者 45 s、60 s 后才回来，轮次已经忘了它）；Hub 不收小于 `APPEND_WAITER_LEAST_MS`（60 000 = 2 × `RECONNECT_MOST_MS`）的 `room.limits.APPEND_WAITER_MS`：构造时抛出 `RangeError`，`Hub: room.limits.APPEND_WAITER_MS must be a whole number, 60000 or more, got <值>`（REQ-S55）。两倍：停机正好在写者第一次重连时，它还有一次。这是两端都守的规则，不是协议的改变：旧的会话 `maxMs` 大于 30 000 时只失去 REQ-S168 的活性的界（它的变更集照常被存下或拒绝），版本号不变（05 `PROTOCOL_VERSION` 7）。`hub.flood.r16.test.ts` 的 "A's turn-gap cases" 是评审 A 的三种（`minMs` 250、60 000、1，`maxMs` 30 000）；`hub.r16.test.ts` 的 "R16P-A2"。

**REQ-S179 队列里等着加入的写者也在等轮次**（第十七轮评审 R17P-A1）：房间记下 `join` 还在它的队列里等着的写者的身份，每个身份等着的 `join` 的个数（读者不记）：`join` 放进队列时加一，轮到它时（REQ-S9 第 1 步之前，不论随后被接受还是被拒绝）减一。一个之前在这个文档上失败过的身份失败的追加使房间停机时，这些身份与成员一样经 `away(who, true)` 登记（REQ-S177 (2)，每个身份一次）：停机断开它们，与断开成员一样（排在后面的 `join` 回答 `UNAVAILABLE`，§3.4）。身份在 `join` 放进队列时读（REQ-S82：只读一次，那一份就是检查的、帧里用的）。为什么：存储调用要花时间时（拒绝要 L ≥ `ACK_TIMEOUT_MS` 60 s，或探测的快照、装载要这么久），会话在 `hello` 或在途的变更集 60 s 没有回答时放弃连接、重连（07；已经 `welcome` 的连接 45 到 60 s 就放弃：`ping` 45 s 没有回音，07 REQ-C11，第十八轮评审 A 的疑点 QA4；登记不看会话为什么重连，界不变），新连接的 `hello` 排在在途的追加后面（REQ-S33）；停机时它不是成员，REQ-S177 只走成员，它从不被登记，失败过的身份不为它让路。评审 A 的 `r17a-slow`：拒绝要 120 s、两个攻击身份轮流（各在冷却一结束就来）时诚实的写者等了 1 561.4 s（第十六轮的界 930.2 s；本轮加上 L 的界 1 290.4 s，REQ-S168 第 3 点），三个身份 1 817.5 s，(k − 1) × L ≥ M 时没有界；改后 364.0 s、496.3 s（`hub.slow.r17.test.ts` 的 "reviewer A's cases"）。`hub.r17.test.ts` 的 "R17P-A1 / 06 REQ-S179"：被登记的是排着的写者、不是读者；身份第一次失败的追加停机时谁也不登记（LIM-147）；按个数记（一个身份的一个 `join` 轮到了、它又离开，另一个还排着时，停机仍登记它）。

**REQ-S180 存储调用在途时，等轮次的写者的时间不走**（第十七轮评审 R17P-A1，评审 A 的疑点 QA4）：房间调用存储（装载、建立、追加、快照，经 05 REQ-P51 的 `settle`）之前告诉账 `busy(true)`，调用结算之后 `busy(false)`（`AppendGuard.busy`，§3.1）。账数着在途的调用：从第一个开始到最后一个结算之间，等着轮次的写者的 `APPEND_WAITER_MS` 不走：轮次看它们等了多久时以第一个调用开始的时刻为"现在"（REQ-S168 第 2 点），最后一个结算时每个等着的写者的时刻往后挪在途的时长（不晚于现在）。为什么：在途的调用挡住房间的队列（REQ-S33），被送走或被断开的写者回来时 `hello` 排在后面，得不到回答，回不来；停机之后的装载慢于 `APPEND_WAITER_MS`（评审 A 的 QA4），或者别的写者的追加慢，停机登记的写者在能回来之前就被忘了，下一个失败过的身份先被试（`hub.r17.test.ts` 的 "R17P-A1, A's QA4"：装载 90 s，或另一个写者的追加 90 s，之后 X 的变更集先到：改前它被试、房间停机，H 的没有存下；改后 X 让给 H）。轮次仍在文档最后一次失败之后 2M + `APPEND_WAITER_MS` 结束（REQ-S168 第 2 点），所以从不结算的调用（契约之外，10 LIM-107）不使轮次更长。账建立之前（或被删去、再建立之前）开始的调用账没有看见，它的结算什么也不改。第十八轮（评审 R18P-A3）：快照（周期的、探测的、`flush` 与 `close` 的）与装载、建立、追加一样经 `waitFor` 告诉账（之前代码里是这样，测试里没有：评审 A 的变异体 N11 把快照换成 `settle`，项目的每个服务端测试都通过；`hub.r18.test.ts` 的 "R18P-A3" 是 A 的 `r18a-snapshot-busy`：快照在途时账在 `busy`，结算时不再）。时钟回退时（REQ-S153）第一个调用开始的时刻与别的时刻一样取那次读数。代价见 10 LIM-168：一个失败过的身份为停机登记的写者让路，至多 `APPEND_WAITER_MS` 加上这期间存储调用在途的时间。

## 3. Room

### 3.1 选项与事件

| `RoomOptions` 字段 | 默认 | 含义 |
|---|---|---|
| `limits` | `{}` | 覆盖 `LIMITS`（05 的"限制"一节） |
| `families` | `[]` | 本部署复制的 opaque 族；至多 `MAX_FAMILIES` 个 id（REQ-S76） |
| `allowExclusive` | `false` | 是否接受 `exclusive` 操作 |
| `clientId` | `clientIdOf` | 从 `hello.key` 推导 client id 的函数（05 REQ-P22）。只供测试替换。它返回的东西在加入之前检查（REQ-S74） |
| `onEvent` | 无 | 事件观察者 |
| `now` | `performance.now`（Hub 传入 `room.now`，没有给出或给出 `undefined` 时传入它自己的 `now`，REQ-S142） | 单调的毫秒时钟，只用于摘要的间隔（REQ-S45） |
| `appendGuard` | 无（不记住失败的追加） | 追加失败的账（REQ-S44）：`verdict(client, seq, who, out)` 返回 `go`/`wait`/`probe`/`refuse`（`refuse` 时可以在 `out.refusal` 里给这次拒绝一个号，第十七轮，REQ-S154 第 1 点）；`failed(client, seq, reload, who)`、`stored(client, seq, who)` 在追加被拒绝、存下后调用（`reload`：理由带 REQ-S57 的标记；`who`：作者的 `identity.user`，REQ-S168）；`snapshot(outcome, probe)` 在任何一个快照存下（`'stored'`）、被拒绝（`'refused'`）、带标记被拒绝（`'reload'`）后调用，`probe` 说它是不是探测（Hub 的账只记存下的快照与被拒绝的探测，REQ-S77）；可选的 `down()` 说文档是否 down（`flush` 据它不存快照，REQ-S101）；可选的 `told(client, seq, refusal)` 在房间把判定 `refuse` 的 `reject` 交给了作者的连接之后调用，`refusal` 是判定给的号（REQ-S154 第 1 点；第十六轮起账只为它判定 `refuse` 的那条记录记下，第十七轮起只为号相同的那一次拒绝）；可选的 `away(who, stop)`（第十六轮，REQ-S177）在探测被拒绝、只送走作者时（`stop` 不给），与失败的追加使房间停机、紧接着 `failed` 时（`stop` 为真，每个被断开的写者的身份一次；第十七轮起也有 `join` 还在队列里等着的写者，REQ-S179）调用；可选的 `busy(on)`（第十七轮，REQ-S180）在房间调用存储之前（`true`）与调用结算之后（`false`）调用。Hub 总是给出 |

`caps = {families: [...families], exclusive: allowExclusive === true}`，随每个 `welcome` 发出。

交给房间的连接（`Connection`，Hub 给的或测试的）：`send(msg)` 回答 `false` 表示这个消息没有交给传输（Hub 的连接已经关了，或传输的 `send` 抛出，05 REQ-P62）；别的回答（`true`、`undefined`、任何别的值）表示交出了（第十四轮评审 R14P-A2，REQ-S154）；可能是 thenable 的回答（对象或函数）按 05 REQ-P57 的规则（`settle`）等它：兑现为 `false` 以外的值时交出了，兑现为 `false` 或被拒绝时没有（第十五轮评审 R15P-A2；Hub 的连接在传输的 `send` 返回可能是 thenable 的值时回答这样一个 promise，REQ-S155）。房间只在 `refuse` 的 `reject` 上看这个回答。

| `RoomEvent.type` | 字段 | 何时 |
|---|---|---|
| `commit` | `unit, rev, client, ops`（op 个数） | 一个变更集提交之后 |
| `reject` | `unit, client, seq, code, msg` | 每次发出 `reject` |
| `snapshot` | `unit, rev` | 快照保存成功 |
| `failed` | `unit, msg` | 房间停机（§3.4） |
| `error` | `unit, msg` | 快照保存失败；加入时身份或 client id 不合格（REQ-S74） |

**REQ-S30 观察者隔离**：`onEvent` 抛出的异常被吞掉，不影响房间；它返回的值是 thenable（例如 `async` 函数返回的 promise，包括另一个 realm 的）时，房间按下面的规则观察它，它的拒绝也被吞掉。Hub 的 `onError`（REQ-S56）相同；传输的 `onError` 与 `verify`（§7）、`FileStorage` 的 `onNotice`（REQ-S111）、`clientId` 返回的值（REQ-S74，它的拒绝告诉 `onError`）都按这同一条规则（`room.ts` 的 `observe`、`handleRejection`）。规则是 05 REQ-P57 的那一条（第十二轮协议处置，评审 R12P-B1、存储评审 R13SA-5：`observe` 是 `quietly`，`handleRejection` 是 `whenRejected`，房间、Hub、传输、存储与会话读到的一样）：原生 promise（任何 realm 的，包括 `Promise` 的子类的实例）以 `@univer-collab/protocol` 装载时取下的固有 `Promise.prototype.then` 挂上处理，不读它自己的 `then`（自有的 `then` 或 `then` 的取值函数会抛出的也接得住；之后有人改了 `Promise.prototype.then` 也不相干）；别的 thenable 读一次 `then`，以 `(兑现处理, 拒绝处理)` 调用一次，只有第一次回调算数，读或调用时抛出的异常是失败（与 `await` 相同，第十二轮之前被忽略）；兑现成的值按同一规则跟随，至多 8 层 thenable（之前兑现成的 thenable 不被调用，它若会拒绝或它的 `then` 抛出，拒绝没有人处理）；`then` 返回的值若是原生 promise，给它挂上一个什么也不做的处理，是别的 thenable 时不调用它（不运行没有人要求运行的代码）。失败交给这一处的报告（`clientId` 的告诉 `onError`，其余丢弃），报告本身也是观察者。所以观察一个值从不留下没有人处理的拒绝，Node 默认的 `--unhandled-rejections=throw` 不会因此结束进程：`thenable.r12.test.ts` 对 19 种自然的形状（稍后、在微任务里、立即以第一个参数兑现；稍后拒绝；以被拒绝的 promise 兑现；`async` 的 `then`；`then` 返回被拒绝的 promise、抛出、是会抛出的取值函数；被拒绝的 promise，另一个 realm 的、自有 `then` 会抛出的、`then` 的取值函数会抛出的、子类的、`then` 绑定在目标上的 `Proxy` 的；八层 thenable 之后的被拒绝的 promise；以自有 `then` 会抛出的被拒绝的 promise 兑现的 thenable；回调两次；从不落定）在十八处（`onNotice`、`verify`、`clientId`、Hub 的 `onError`、传输的 `onError`、房间的 `onEvent`；协议包的 `whenRejected`、`settle`、`unawaited`、`quietly`；会话的监听器、`editor.load`；存储的 `load`、`create`、`append`、`saveSnapshot`，`authenticate`，Hub 的 `create` 选项）各起一个子进程，断言退出码为 0 且观察者被调用（`ws.r11.test.ts`、`storage.r11.test.ts` 的较早的表仍在）。剩下的是没有代码能接住、又不改动这个值的构造出来的形状（10 LIM-113 逐个列出）。

> 依据：只用 `try/catch` 时，一个 `async` 的观察者失败成为未处理的拒绝，Node 默认因此结束进程：一个记录指标的服务暂时不可用，就让整个协作服务端退出（R5P-B3；子进程演示：修复前以退出码 1 结束，修复后照常回答）。房间不等待它，也不看它的结果。
>
> 依据（第十二轮评审 R12SB-2、R12SA-5）：规则曾是"以 `(undefined, 拒绝处理)` 调用 `then`"：一个以第一个参数兑现的 thenable（`then(resolve) { setTimeout(resolve) }`，或在微任务里、立即兑现）调用 `undefined`，`TypeError` 在定时器或微任务里抛出，进程以代码 1 退出；以一个被拒绝的 promise 兑现的，那个 promise 没有人处理；自有 `then` 会抛出的被拒绝的原生 promise，读它的 `then` 时抛出被忽略，拒绝没有人处理（评审 B 的 `p1-thenable`，评审 A 的 `a5-thenables`；修复前 `thenable.r12.test.ts` 的 96 格里 24 格以代码 1 退出，每处同样的四种）。
>
> 依据（第十二轮协议评审 R12P-B1，存储评审 R13SA-5）：协议包的 `whenRejected`、`settle`（会话与 Hub 用的）与这里的 `observe` 是两套规则，协议包的那套更弱；这里的那套也不跟随兑现成的 thenable：`then` 抛出的、`then` 的取值函数抛出的、八层 thenable 之后的、以自有 `then` 会抛出的被拒绝的 promise 兑现的，在 `whenRejected`、`unawaited`、`quietly`、会话的监听器与 `editor.load`、服务端经 `settle` 调用的各处与房间的六处使子进程以代码 1 结束（旧代码上 69 格）。合成 05 REQ-P57 的一条之后 18 × 19 格都是 0。
>
> 依据（第十一轮评审 R11SA-2）：观察者给 thenable 的 `then` 挂上拒绝处理，却丢掉了这次调用返回的值：`then` 写成 `async` 方法（它抛出时返回一个被拒绝的 promise），或者返回一个被拒绝的 promise，那个 promise 没有人处理，进程以代码 1 退出；`verify` 的写法（`new Promise((resolve) => resolve(ok))`）同样丢掉它。`verify`、传输与 Hub 的 `onError`、`onNotice`、`clientId` 都是这样（评审 A 的 `s2-notice`；修复前子进程以 1 退出）。

### 3.2 状态

| 字段 | 含义 |
|---|---|
| `head` | 最后一个已提交的 rev |
| `h` | `h(head)` |
| `model` | head 处的模型（`Book`） |
| `floor` | 房间还能从它继续的最低 rev；内存日志恰好是 `(floor, head]` |
| `floorHash` | `h(floor)` |
| `log`、`sizes` | rev 为 `floor+1 … head` 的条目，按 rev 升序；`sizes[i] = JSON.stringify(log[i]).length`（第六轮删去了 `carried`：转换之前不再估计，05 REQ-P35 第 3 点） |
| `logChars` | `sizes` 之和（REQ-S43） |
| `unsnapshotted` | 上次快照之后提交（或打开时重放）的条目的 `sizes` 之和（REQ-S42） |
| `seqs` | `client → [seq, rev, h]`：每个 client 最后一个已提交变更集的 seq、rev 和该 rev 的历史哈希（受 §3.11 的遗忘影响） |
| `forgot` | 遗忘水位（05 REQ-P23）；打开时取快照的 `forgot`（缺省为 0） |
| `digestAt` | 最近一次计算的摘要及其 rev；`digest()` 在 rev 不变时直接返回它 |
| `digestTime` | 最近一次计算摘要的时刻（`now()`），没有算过时为空（REQ-S45） |
| `members` | `Connection → {client, identity, presence, number}`；`number` 是该连接的 `hello.conn`（缺省为 0，05 REQ-P24） |
| `lastSnapshotRev` | 最近一次保存（或尝试保存）快照时的 rev |
| `genesis` | `h(0)` |
| `failed` | 是否已停机（含 `close()` 之后） |

不变量：`log[i].rev = floor + 1 + i`；`h` 等于 `log` 最后一条的 `h`（`log` 为空时等于 `floorHash`）；`model` 是 head 处的状态。

只读访问：`head`、`hash`（即 `h`）、`size`（成员数）、`dead`（即 `failed`）、`state()`（模型的副本）、`digest()`（`digestBook(model)`，每个 rev 至多计算一次）、`entries()`（内存日志）、`idle()`（队列变空时 resolve）。

### 3.3 串行队列

**REQ-S33 串行**：`join`、`leave`、`receive`、`flush`、`close` 都作为任务放进该房间唯一的先进先出队列；一个任务（包括其中等待的 `storage.append`、`saveSnapshot`）完成后才开始下一个。例外有两个：一个身份已有一个变更集在队列里时，它的下一个变更集（`receive` 的 `submit`）先放在队列外，前一个完成时才放进队列的末尾（第二十轮，REQ-S181）；取代另一个连接的 `join` 在被取代的连接在它之前送来、任务还没开始的变更集完成之后才放进队列的末尾（第二十五轮，REQ-S205）；别的都在到达时放进队列。所有读写 `head`、日志、模型、`seqs`、`members` 的操作都在任务里进行；保存快照的 `snapshot()` 是私有方法，只在任务里被调用。任务中逃出的异常使房间停机（§3.4），消息为 `unexpected error: <原因>`。

**REQ-S181 每个身份在队列里至多一个变更集**（第二十轮评审 R20P-A1，用户的决定：按身份公平排队）：房间的队列里同一个身份（`identity.user`，§2.4；读的是 `submit` 到达房间时它的连接的成员的身份）至多有一个变更集。它在队列里（等着或在处理）时，这个身份的别的变更集（任何连接、任何 client id）按到达的先后放在队列外；队列里的那个完成时，不论结果（存下、`reject`、被送走、以 `UNSTORABLE` 拒绝、追加失败而停机、它的连接已离开或被替换、意外的错误），下一个放进队列的末尾，排在这期间放进队列的一切之后。不是成员的连接的 `submit`（它在轮到时被忽略，REQ-P2）与 `presence`、`ping`、`join`、`leave`、`flush`、`close` 照旧在到达时放进队列。"公平"是按身份的（第二十一轮，评审 A 的疑点 QA3）：每个身份每次经过队列至多一个变更集，不论它有几个连接；一个身份的几个连接（同一个用户的几个标签页）一起分它的那一份，不是各得一份，也不按连接平分：它们的变更集按到达房间的先后轮流放进去。
1. **为什么**（评审 A 的 a7-busy；之前是 10 LIM-181）：一个从不失败的身份的 c 个连接各在 ack 时送下一个，队列里一直有 c 个追加，每个 `hello` 排在它们后面；c × L_j 超过 `ACK_TIMEOUT_MS`（60 s，07 REQ-C32）时会话在被欢迎之前放弃、重连，新的 `hello` 又排在 c 个追加后面。A 的七个世界里五个一小时没有别人被欢迎，读者也不能（47 个连接里 46 个在 welcome 之前结束），诚实的写者 H0 存下 0 次。现在一个 `hello` 至多等它到达时队列里的东西：每个身份至多一个变更集；那五个世界里读者与 H0 第一次连接就被欢迎，H0 每次至多等 Z 的一次追加（`hub.worlds.r20.test.ts`）。第二十一轮更正（评审 R21P-A2）："每次至多等 Z 的一次追加"只对除了 `hello` 与 `submit` 什么也不送的写者成立（那些世界的 H0 就是这样）；07 的会话还送 `ping` 与 `presence`，Hub 等它们每个处理完，每个也等了 Z 的一次追加，它之后的 `submit` 排在它们后面（REQ-S186 第 1 点）。现在它们放进队列 Hub 就交下一个帧，这一句对 07 的会话也成立（`hub.worlds.r21.test.ts`）。第二十二轮（R22P-A1）：只要接下来的帧会被 REQ-S40 收下（REQ-S188），接连的 `presence` 合成一个（REQ-S187）；暂停读取的传输上同样成立（`hub.worlds.r22.test.ts` 的第二十一轮的世界）。考虑过而没有用的（用户的决定之前协调者列的）：`join` 越过队列里的写（加入看到的状态就不是之前的写之后的了，REQ-S33 的次序要重写）；按身份限连接数而把剩下的列为限制（不解决诚实的拥塞以外的问题，A 的世界一个身份 4 个连接就锁死）。
2. **身份的规则**：按 `identity.user`，与账一样（REQ-S168）。匿名的写者（`anonymousWriters: true`，REQ-S169）是一个身份 `anonymous`，一起至多一个变更集在队列里：按连接或 client id 分，一个写者开更多的连接（client id 不花什么，05 REQ-P22）就在队列里占更多的位置，正是 a7-busy；账也把他们当一个身份（REQ-S168 第 4 点、10 LIM-146）。读者的 `submit` 也按身份排（第 2 步就被拒绝，不调用存储）。
3. **哪些在外面等**：只有变更集。`presence`、`ping` 不放在外面：它们不调用存储；同一个连接的它们照旧在它自己的变更集之后（第 4 点 (a)），别的连接的不等这个身份放在外面的变更集。第二十轮这里写"很快"，但 Hub 等每个 `presence`、`ping` 处理完才交下一个帧，而处理它们要等它们前面的队列，每个花它的连接一次经过（评审 R21P-A2）；第二十一轮起 Hub 在它们放进队列时就交下一个帧（REQ-S186），它们不花它们的连接什么；第二十二轮起是在接下来的帧会被 REQ-S40 收下时（REQ-S188），否则它们等处理完、花一次经过（只在这个连接已有 `maxPendingFrames` − 1 个帧或约 `maxFrameChars` 个字符在算时），一个连接接连的 `presence` 在队列里只占一个位置（REQ-S187）。`join`、`leave` 也不：一个 `hello` 至多等队列里每个身份一个变更集（取代另一个连接的 `hello` 另等那个连接在它之前送来的变更集，REQ-S205）；`leave` 见第 4 点 (b)。
4. **仍然成立的次序**，与为什么：
   (a) 一个连接自己的帧按到达的顺序处理：Hub 把一个连接的 `submit` 或 `hello` 交给房间之后，`receive` 结束（包括放在外面的那段时间）才处理它的下一个；`presence`、`ping` 放进队列之后就处理下一个（REQ-S15、REQ-S186），下一个放进同一个队列（或外面，之后放进末尾），在它们之后。所以一个放在外面的变更集之后的 `presence`、`ping`、`submit` 在它之后，一个 `presence` 或 `ping` 之后的帧也在它之后。第二十二轮：一个 `presence` 取代的只是同一个连接上一个还在队列里、两者之间没有这个连接的别的帧的 `presence`（REQ-S187），它的状态在被取代的那个的位置上生效，那个位置在两者之前的一切之后、在两者之后的一切之前，所以次序不变（少的只是中间的状态，05 REQ-P20）；Hub 不等的条件（REQ-S188）只决定何时交下一个帧，不改变次序。
   (b) `leave`：Hub 在连接交给了房间的帧之后才调用 `leave`（REQ-S15 的 `finish`；`hello`、`submit` 是处理完之后，`presence`、`ping` 是放进队列之后，REQ-S186，它们在 `leave` 之前处理；在链里等着、轮到时连接已关闭的帧不交给房间，REQ-S15，第二十二轮的 QA2 更正；`leave` 也结束 REQ-S187 的合成），所以放在外面的变更集在它的连接离开之前放进队列并处理（照旧：已到的变更集被处理，REQ-S15），离开在它之后；连接被替换（同一个 client id 的新 `hello`）时也一样：在它之后到达的 `hello` 等它的任务完成才取代它的连接（REQ-S205，第二十五轮评审 R25P-A1），它作为它的连接的帧处理；只有在它之前到达的 `hello` 先取代，它在轮到时被忽略（REQ-P2）；下一个照样放进去。第二十轮到第二十五轮之间替换不等它：它在轮到时被忽略，会话在新连接上的重发排到队尾（REQ-S205 第 1 点）。
   (c) 卸载、停机与重新装载：文档的连接都离开之后才卸载（REQ-S18），所以卸载时没有放在外面的变更集；停机（REQ-S2）之后放进队列的任务什么也不做，放在外面的照样一个一个放进去、立即完成；重新装载的是一个新的房间，它的队列与放在外面的从空开始，旧房间的在旧房间里完成。
   (d) REQ-S179 等着加入的写者：`join` 照旧在到达时放进队列、到达时登记；它至多等队列里每个身份一个变更集，停机时它在队列里，照旧被登记。REQ-S205 的 `join` 等被取代的连接的变更集时仍算等着加入，停机时照旧被登记。
   (e) REQ-S168 第 2 点的轮次：按账里尝试的计数，与队列的位置无关；放在外面的变更集还没有被判定，不改变它的身份的尝试的先后；轮到判定时照旧。
   (f) `seen`（REQ-S126）：在 Hub 的 `hello` 与 `release` 里，与房间的队列无关。
   (g) REQ-S176 的冷却：冷却中的变更集在判定时被送走；判定在队列里，所以同一个身份的下一个在它被送走之后才放进去、才被判定，照旧被送走或被试。
   (h) presence：照旧按到达放进队列；一个连接的 presence 与它的提交的先后是 (a)。不同连接之间，presence 与一个身份放在外面的变更集的先后是到达房间队列的先后，不再是到达 Hub 的先后（之前也只保证一个连接之内的，REQ-S15）。第二十一轮（REQ-S186）：一个连接的 presence 进队列不再等它前面的 presence、ping 处理完，所以它比第二十轮早到别人那里，次序仍是它的连接送它们的次序。第二十二轮（REQ-S187）：队列繁忙时一个连接接连的 presence 合成最后的一个，别人看到的是最后的状态，中间的看不到（05 REQ-P20 第 2 点，10 LIM-36）。
   (i) `close()`：照旧在调用时放进队列；之后放进去的变更集什么也不做（`failed`）。`idle()` 等到没有放在外面的变更集、队列也完成了（测试用，§2.7 的 `hub.idle()` 用它；REQ-S205 的等着的 `join` 在它等的变更集完成时放进队列，所以也在其中）。
5. **没有帧永远等**：队列里的任务都会完成（存储调用经 05 REQ-P51 的 `settle`；REQ-S180 的忙碌只停账的时间），完成时放进下一个，所以每个放在外面的变更集在它前面的有限个完成之后放进队列；等着的只有它自己的连接的帧，受 REQ-S40 的 `maxPendingFrames`、`maxPendingChars` 限制，超出时与之前一样以 `error{PROTOCOL, 'too many frames waiting' / 'too much waiting', fatal:false}` 关闭连接（放在外面的那个算一个等着的帧，与之前它在队列里时一样；第二十一轮起队列里的 `presence`、`ping` 也一样，REQ-S186 第 2 点 (d)；第二十二轮起被取代的 `presence` 不再算，一个帧一个帧交来的传输不被拒绝，REQ-S187、REQ-S188）。
6. **界**：一个 `hello` 至多等它到达时队列里的：每个身份至多一个变更集（那 k 个身份的一次尝试至多 L_k，别的身份的一次存下至多 L_j），加上它们之间的别的任务（`join`、`leave`、`presence`、`ping`，不调用存储；第二十一轮起一个连接可以同时有至多 `maxPendingFrames` 个 `presence`、`ping` 在队列里，REQ-S186 第 4 点，它们的 CPU；第二十二轮起接连的 `presence` 只占一个位置，诚实的会话在队列里至多约每个 `ping` 一个 `presence`，REQ-S187）与它自己的欢迎（在途的快照至多一个，L_j 之内）。超过 `ACK_TIMEOUT_MS` 时会话放弃它、重连，下一个 `hello` 又只等那时队列里的东西；j 个别的身份、k 个攻击身份时一个 `hello` 等至多 k × L_k + (j + 1) × L_j 加 CPU。一个诚实的写者的变更集：REQ-S168 第 3 点的界，(n + 1) × L_j 换成 (min(n, q) + 1) × L_j（第 3 点）。第二十一轮更正（R21P-A2）：这两句在第二十轮对 07 的会话不成立：它的每个 `ping`、`presence` 也等一次经过（第 1 点），它的 `hello` 之后的 `submit` 要等它之前的那些；REQ-S186 之后成立。第二十五轮（REQ-S205）：取代另一个连接、而那个连接在它之前送来的变更集还没处理的 `hello`，先等那个变更集在它的身份的队里轮到并完成（第 5 点：有限；与各有身份时它在队列里排在那个变更集后面一样），之后从放进队列时起才是上面的界。
7. **仍然没有界的**：许多身份（每个身份一个，身份多时队列里也多，10 LIM-28、LIM-146）；一次 L 本身超过 60 s（10 LIM-45）；诚实的拥塞：许多身份各有一个连接、各有东西要存，Σ L > 60 s（评审 A 的疑点 QA3：之前与现在一样，加入的写者有的放弃、有的被欢迎，振荡而不锁死，总的存下约等于存储的容量，第二十轮协议处置记录 §6）；一个身份的许多连接（匿名写者、一个用户的许多标签页）各有东西要存时也是这样，修改不丢，但这要 REQ-S205（第二十五轮更正，R25P-A1：之前会话每放弃一次连接，它放在外面的变更集就丢掉位置，第 4 次之后以 `undeliverable` 报告；等的时候会话不在线，10 LIM-218）；`join` 不按身份排：一个身份的许多连接的 `hello` 各花一次欢迎的 CPU（10 LIM-185）。一个身份的几个标签页一起只得到一份（上面的"公平"）：评审 A 的 b4 里同一个用户的两个标签页各每 5 s 一个变更集，两个加起来每次经过一个（第二十一轮，评审 A 的疑点 QA3）。
8. **版本**：只改服务端处理的先后，帧与它们的意义不变，旧的会话照常工作；不改变 `PROTOCOL_VERSION`（05）与 `OT_VERSION`（02）。

`room.r20.test.ts` 是各部分（次序、`hello`、每一种结果都放下一个、`close()`、`idle()`）；`hub.r20.test.ts` 在 Hub 的层面（匿名的写者一个身份、一个连接的帧的次序、REQ-S40、放在外面时离开）；`hub.worlds.r20.test.ts` 是评审 A 的 a7-busy 的七个世界（五个锁死的与两个对照，每个一秒以内的 CPU）、a1 的 Z 的世界与 Z 有时失败的世界；`hub.slow.r17.test.ts` 的 "R20P-A1 as a property" 是有许多连接的从不失败的身份、读者与别的写者的随机世界。第二十一轮：`hub.r21.test.ts`、`hub.worlds.r21.test.ts`（REQ-S186）。第二十五轮：`room.r25.test.ts`、`hub.worlds.r25.test.ts`（REQ-S205）。

**REQ-S205 取代连接的 `hello` 等被取代的连接在它之前送来的变更集**（第二十五轮评审 R25P-A1；05 REQ-P2、REQ-P24，REQ-S181）：`join` 要取代以同一个 client id 为成员的另一个连接（05 REQ-P24 第 2 点的"否则"）时，若那个连接有一个在这个 `hello` 之前到达房间、任务还没开始的变更集（为它的身份放在队列外，REQ-S181；或已放进队列、排在这个 `join` 后面：放在外面的在 `join` 进队列之后才放进去的），这个 `join` 不取代，而等那个变更集的任务完成：那个变更集作为被取代的连接的帧处理（它的连接这时仍是成员）；完成时（不论结果，REQ-S181 列的每一种），等着的 `join` 放进队列的末尾，排在这个身份的下一个变更集之前，轮到时从头再服务一次（停机、版本、05 REQ-P24 的序号都重新判断；又遇到这样的变更集时再等）。在 `hello` 之后到达的变更集它不等：取代在它之前，它在轮到时被忽略（REQ-P2），与之前一样。不取代别的连接的 `hello`（新的 client id、同一个连接再次握手）照旧在到达时放进队列。等着的 `join` 的写者仍在等着加入（REQ-S179：其间停机时它被登记）；`join` 返回的 promise 在它被服务之后才结束，Hub 在那之后才交这个连接的下一个帧与 `leave`（REQ-S15）；`idle()` 等它（REQ-S181 第 4 点 (i)）。
1. **为什么**（评审 A 的 u2b、u2）：之前取代的 `join` 在到达时进队列，只等队列里每个身份一个变更集，越过了被取代的连接放在外面的变更集；那个变更集轮到时它的连接已不是成员，被忽略（REQ-S181 第 4 点 (b)），会话在新连接上重发的同一个 `seq` 排到它的身份的队尾。会话每放弃一次载着它的连接（07 REQ-C12、REQ-C102：60·2^k s 没有回答）就丢掉一次位置，第 4 次之后以 `undeliverable` 报告它与排在它后面的修改。存储的每次追加都在 30 s 内成功时，35 个匿名写者（或一个用户的 35 个标签页）一小时丢 2 109 / 12 476 个修改；15 个、每次 70 s 的丢 866 / 5 330；各有身份时都不丢：那时变更集在队列里，`hello` 排在它后面，变更集作为旧连接的帧存下，`welcome` 的 `seq` 告诉会话它已存下（07 REQ-C16），会话不重发。15 × 70 s 的与不常编辑的（每 60–120 s，35 × 30 s：108 / 1 410）在 07 REQ-C102 之前的代码上不丢（会话从不放弃变更集），是上一波的回归；稠密的那个在 REQ-C102 之前丢得更多（积压排空时的 `TOO_OLD`）。现在共用一个身份时与各有身份时一样，都不丢（u2b：匿名 0 / 12 462，各有身份 0 / 12 454；不常编辑的 0 / 1 411 与 0 / 1 404；处置记录 2026-12-14-p25-triage-protocol §5）。`hub.worlds.r25.test.ts`：13 个写者、每次追加 70 s、每个写者每 60–120 s 一个修改、40 分钟，匿名的与一个用户的标签页在之前的代码上各丢 26 / 334 个（2 个 `undeliverable`），现在 338 个一个也不丢（381 个连接，与各有身份时的 387 个相当），各有身份时 0 / 332（之前也是 0）。
2. **REQ-P2 照旧，至多存一次**：被取代的连接的帧在取代之后一个也不处理，在取代之前到达房间的变更集（`room.receive` 收到了它：为它的身份放在队列外，或已放进队列）在取代之前处理。还在 Hub 的链里的不算（第二十六轮评审 R26P-A2，A 的 s2 P4）：Hub 把一个连接的帧一个接一个交给房间（REQ-S15：`hello`、`submit` 处理完之后才交下一个），`submit` 的处理包括它第 10 步的快照（REQ-S10、REQ-S33），所以快照还在存时，会话在同一个连接上发的下一个变更集还在链里；这时到达的取代它的 `hello` 先取代，那个变更集在取代之后才交给房间，被忽略（REQ-P2），会话在新连接上重发，排在它的身份的队尾。代价是这个变更集一次计入 07 REQ-C102 的 `timeouts` 的放弃与一次位置，每个变更集至多一次（新连接上它前面没有在存快照的变更集），而且要一个比会话的确认超时（60·2^k s）还慢的快照（10 LIM-218）。没有让快照不挡住下一个帧：REQ-S15、REQ-S40 的计数与 REQ-S33 的串行都靠 `submit` 的 promise 包括它的快照。被取代的连接在自己的变更集之后发的 `presence`、`ping` 也是这样（第二十六轮评审 A 的疑点 QA3）：它们在链里排在那个变更集的处理之后（REQ-S186 只让它们不等房间处理完它们自己），等着的 `join` 在那个变更集完成时先放进队列，它们到达房间时连接已被取代，被忽略，`ping` 没有 `pong`；无害：会话已放弃那个连接，`welcome` 之后照常重发在场状态（07 REQ-C27）。没有什么从旧连接带到新连接（位置、帧、计数都不带），新连接的帧照常检查。旧连接的那份存下时，`welcome` 的 `seq` 告诉会话（REQ-S130），会话不再发它；没有存下（被拒绝、送走、停机）时会话在新连接上重发，重发是新连接上的一个新的帧，排在它的身份的队尾，按 `seq` 在第 1 步判定（05 REQ-P4）。所以旧的那份与重发不会同时在房间里等着：等着的 `join` 被服务之前，新连接不是成员，它的帧还在 Hub 的链里（REQ-S15）。两份内容不同时（诚实的会话在新的 base 上转换过，05 R1P-1；恶意的会话随便改），先处理的是旧的那份；它存下了，同一个 `seq` 的重发按第 1 步是重复，不再存（`room.r25.test.ts` 里改过内容的重发得到与重复相同的回答，日志不变）。INV-10 不变。
3. **公平与界**：REQ-S181 的队列、放在外面的次序与每个身份一个都不变；等着的 `join` 不占队列的位置，也不占它的身份的位置；它放进队列时排在别的身份在其间放进去的东西后面。别的身份与读者的 `hello` 照旧至多等队列里每个身份一个变更集（REQ-S181 第 6 点）。等着的 `join` 至多等那个变更集在它的身份的队里轮到（REQ-S181 第 5 点：有限）、它的任务，再加上那时队列里的东西（第 6 点的界）；身份的队有多长由这个身份别的连接决定（c 个连接各有一个要存时约 (c − 1) × L，REQ-S181 第 7 点、10 LIM-146 (1)），与它共用身份的攻击者也在里面（第 4 点）。会话那一侧：`hello` 等的时候 07 REQ-C32 的超时照旧（`ACK_TIMEOUT_MS`，不加倍），会话放弃它、重连，新的 `hello` 同样等；这样放弃的连接没有载着变更集，不计入 07 REQ-C102 的 `timeouts`。所以它的变更集等多久，会话至少就离线多久（看不到别人的修改与在场状态；本地照常编辑），各有身份时 `hello` 排在队列里每个身份的一个变更集后面，也是这样；会话放弃的每个 `hello` 之后的那个要在 60 s 之内被服务，会话才回来，所以存储跟不上写者时离线可以长得多，没有以 c 与 L 写得出的界（10 LIM-218 的测得的最坏值；`hub.worlds.r25.test.ts`：一个身份的会话最长离线 865 s，之前 145 s，因为之前 `hello` 立即被欢迎、变更集却丢了位置；13 个用户时最长 2 296 s，改前改后一样）。
4. **攻击者得不到什么**：一个 `join` 只等它要取代的连接（同一个 client id）的变更集，所以同一个身份的攻击者（匿名的写者共用一个身份）拖不住别的 client id 的 `hello`（新标签页、读者、别的身份的写者），除非持有别人的密钥（那它本来就能取代别人，05 §16）。它拖得住与它共用身份的诚实会话的取代 `hello`（第二十六轮评审 R26P-A3，之前这里写的是"拖不住别人的 `hello`"）：那个 `hello` 等它自己的变更集，而那个变更集在身份的队里排在攻击者的变更集后面（REQ-S181 第 7 点，本来就是 10 LIM-146 (1)）；A 的 a3：30 个匿名的攻击连接、每次追加 10 s，诚实会话的取代 `hello` 等 250 s，同时到的新标签页 10 s（REQ-S205 之前那个 `hello` 10 s 被欢迎，变更集却丢了位置）。会话这期间离线，欢迎是快照时（其间存下的超过 `MAX_CATCHUP_CHARS`，或落后超过 `MAX_BEHIND`）离线期间的本地修改按 10 LIM-4 ① 整批丢弃并报告（INV-10 照旧）；一个用户的许多标签页、共用身份的诚实写者也一样，代价见 10 LIM-218。没有在代码里给这个等待设界：不等那个变更集就欢迎就是 R25P-A1（会话每放弃一次连接丢一次位置），让会话等时在线要一个新的帧（LIM-218 的处置）；共享身份的写者是部署可选的（REQ-S169），同一个身份里没有界是 LIM-146 写下的限制。它得不到更多的位置（等着的 `join` 不是变更集，也不在它的身份的队里）、更长的占用（它等的变更集本来就在它的身份的队里，轮到时照常一次），也不多占内存：每个等着的 `join` 一个记录，每个连接至多一个（Hub 一个连接一次只交房间一个帧，REQ-S15），与它之前在队列里时一样；每个成员连接至多一个"任务还没开始的变更集"的记录（两个数与一个列表），任务完成时删除（`room.r25.test.ts` 检查都回到空）。
5. 帧与它们的意义不变，旧的会话照常工作（05 REQ-P13）：它的 `hello` 的回答来得晚一些，与它的变更集在队列里时一样。

**REQ-S187 一个连接接连的 `presence` 在队列里合成一个**（第二十二轮评审 R22P-A1；05 REQ-P20 第 2 点，REQ-S186、REQ-S40）：房间收到一个连接的 `presence`（`room.receive`）时，这个连接上一个 `presence` 还在队列里等着（它的任务还没开始），而两者之间这个连接没有别的帧（`ping`、`submit`、`hello` 的 `join`，或 `leave`）时，新的状态给那一个，新的帧不占自己的位置：`receive` 返回那一个的 promise。Hub 由 promise 相同认出它，被取代的帧在那时不再算（REQ-S40）；新的帧算到房间处理完（第二十三轮，REQ-S189：Hub 为这个位置记一个计数，新帧的计数与字符取代被取代的帧的；帧本身 Hub 不再留着）。别的帧（`ping` 也是）与那个任务的开始结束这种合成。
1. **为什么**（A 的方向 (a)）：REQ-S186 之后队列繁忙时诚实的会话每 100 ms 一个的 `presence` 都进了队列；合成之后它在队列里至多比它在队列里的别的帧多一个 `presence`，REQ-S40 不再数到诚实的会话的上限。
2. **次序**：被取代的只有同一个连接上一个、中间没有这个连接的别的帧的 `presence`，新状态在它的位置上生效：它之前的一切之后、它之后的一切之前（REQ-S181 第 4 点 (a)）。`join` 与 `leave` 清掉记着的那一个：加入之后的 `presence`、离开之后再加入的不与之前的合成。别人收到的转发是最后的状态（05 REQ-P20 第 2 点：中间的状态可能看不到，10 LIM-36）。别的连接的帧不结束合成：两个 `presence` 之间别的连接的帧（另一个连接以同一个键的 `hello`、Hub 的 `close()` 放进队列的任务）进了队列时，后一个状态仍在前一个的位置上生效，在那个帧之前，如同它先到（不同连接的帧之间除了到达房间的次序没有别的次序，会话看不到它；评审 A 的 `c1-order` (3)：被取代的连接在新的 `join` 进队列之后送的 `P3` 在 `join` 之前被听到，`join` 之后没有它的东西；(5)：`close()` 之后送的 `P2` 在停机的错误之前被听到，错误之后什么也没有）。它不会早于发它的会话已经看到的东西：会话看到的修改是房间处理过的，那个任务开始之前队列里在它前面的 `presence` 都已开始处理，不再被合成。
3. **`ping` 不合成**：每个 `ping` 照旧得到自己的 `pong`（05 REQ-P21），会话用 `t` 配对它、用它做心跳与摘要的核对（07），所以没有 `pong` 永远欠着；诚实的会话每 15 s 一个，连接在队列里的 `ping` 不多。
4. **版本**：帧与它们的意义不变（转发的少了），旧的会话照常工作；不改变 `PROTOCOL_VERSION` 与 `OT_VERSION`。

`hub.r22.test.ts` 的 "REQ-S187"：房间层面（同一个 promise；`null` 的状态；`join`、`leave` 在中间时不合成），Hub 层面（Z 只听到最后的 `H 5`；`ping`、`submit` 在中间时不合成；两个连接各自合成；合成之后离开；队列空着时不合成；上限 2 时暂停读取的 50 个 `presence`；十个 900 个字符的 `presence` 与字符的上限）。

### 3.4 停机（fail-stop）

**REQ-S4 停机**：`fail(msg, code)` 只生效一次：置 `failed = true`；发 `failed` 事件；向每个成员发 `error{code, 'the server could not continue; reconnect', fatal:false}` 并关闭其连接；清空成员。`code` 是：
- `UNAVAILABLE`：`storage.append` 被拒绝（REQ-S2）——客户端发来的东西没有问题；
- `INTERNAL`：任务中出现未预期的异常。

此后：`join` 回 `error{UNAVAILABLE, 'the server could not continue; reconnect', fatal:false}` 并关闭；`receive` 被忽略；`snapshot`/`flush`/`close` 什么也不做；这个对象不再提交、不再发送任何东西。Hub 在下一个到达它的 `hello` 时用从存储重新加载的新房间替换它（REQ-S17）。

> 依据：`append` 失败后，存储里有没有这一条已无法知道；继续用内存里的 head 提交会让日志与内存分道扬镳。重新从存储加载让"存储里有什么"成为唯一的答案。客户端重连后通过补发或快照得知结果：在途变更集要么出现在历史里（被当作确认，REQ-P5），要么被重发（R1P-9）。存储故障用 `UNAVAILABLE` 而不是 `INTERNAL`，使会话不把这次发送计入发送次数（05 REQ-P17，R2P-7）。存储调用慢到会话先放弃了连接时（确认超时、静默：房间的队列连 `ping` 也排在存储调用后面），这个 `UNAVAILABLE` 落在已放弃的连接上，会话收不到；所以会话自己放弃的连接上的发送也不计数（07 REQ-C49，R7P-A3），而计入这个变更集的 `timeouts`：每放弃一次它的确认超时与静默加倍，第 4 次之后它以 `undeliverable` 报告（07 REQ-C102，第二轮规范评审 QSB1 起）。所以存储的调用长到一个变更集在 4 个连接上都等不到时，它丢掉（10 LIM-217）；同一个身份的会话换连接不再使它多等（REQ-S205）。

### 3.5 打开

**REQ-S3 日志是事实来源**：文档在 head 处的状态，等于存储的快照加上快照之后的全部条目按序重放。重放时每个条目经过提交时的这些检查：第 3 步的 `validateOps`（REQ-S65）、历史哈希、前置条件（`precheck`）；不经过 `limitCheck` 与第 3 步的 `UNSUPPORTED`（REQ-S65 说明为什么）。快照只是缓存。进程未经关闭就重启后，重新打开的房间的 `head`、`hash`、`digest()` 与重启前相同。

`Room.open(unit, storage, opts)`：`loaded = await storage.load(unit)`；`null` → 返回 `null`（文档不存在）。否则：
1. `snapshot.data` 在任何深度有 `isAllowedKey` 不允许的键 → 抛出 `document <unit>: the stored snapshot at revision <rev> is not valid under transform version <OT_VERSION>: it holds the key <键>, which the model does not allow`（REQ-S65）。`model = bookFromJson(snapshot.data)`，它读回的不是存储的值 → 抛出（REQ-S65 第 5 项，REQ-S81）；`head = floor = lastSnapshotRev = snapshot.rev`；`h = floorHash = snapshot.h`；`genesis = snapshot.g`；`seqs = snapshot.seqs`；`forgot = snapshot.forgot ?? 0`。
2. 前导尾部（REQ-S13，见下）。
3. 重放 `loaded.entries`，对每个条目 `e` 依次：
   - `e.rev ≠ head + 1` → 抛出 `document <unit>: log gap at revision <rev>`；
   - `validateOps(e.ops)` 给出原因（与提交第 3 步同一个调用，不带选项）→ 抛出 `… stored revision <rev> is not valid under transform version <OT_VERSION>: <原因>`（REQ-S65）；
   - `chainHash(h, e.client, e.seq, e.ops) ≠ e.h` → 抛出 `… history hash mismatch at revision <rev>`；
   - `tryApplyOps(model, e.ops)`（只做 `precheck`，不做 `limitCheck`）失败 → 抛出 `… stored revision <rev> does not apply: <原因>`；
   - 否则更新 `model`、`head`、`h`，追加到 `log`/`sizes`/`weights`，`seqs[e.client] = [e.seq, e.rev, e.h]`。

异常传给 Hub，客户端得到 `INTERNAL`（见待决问题 1、REQ-S65）。

**REQ-S13 前导尾部**：存储返回的 `tail`（快照之前的条目）只在能被证明通向快照时使用。从 `tail` 末尾向前取一段连续的条目，满足：最后一条的 `(rev, h)` 等于快照的 `(rev, h)`；每一条 `e` 都通过 `validateOps(e.ops)`（REQ-S65；先于哈希检查），且 `chainHash(前一条的 h, e.client, e.seq, e.ops) = e.h`，其中"前一条"是 `tail` 中紧挨着、rev 为 `e.rev − 1` 的条目，`e.rev = 1` 时是 `snapshot.g`；条数不超过 `MAX_BEHIND`，按 REQ-S43 的字符数（每条的 JSON 长度）合计不超过 `MAX_LOG_CHARS`（第十八轮，OT 处置转来的 10 LIM-131：靠快照的那一条总在；一条在校验之后、哈希之前算长度，使合计超过时停止，它与更老的都不用）。最早一条的前一条无法核对时停止。第十八轮之前这一段只按条数，房间先校验、哈希至多 5 000 条，再在重放之后按 REQ-S43 丢掉超出 `MAX_LOG_CHARS` 的：OT 第十二轮评审 A 量得接近一帧的条目每条 1.43 s 与 2.84 s 的 CPU，5 000 条是几个小时。现在被校验与哈希的至多是房间留下的那些（加一条只校验的），留下的条目、`floor` 与 `floorHash` 与之前在 REQ-S43 之后的相同（重放的条目只使合计更大，按 REQ-S43 留下的前导尾部的条目都在这一段里）。`room.open.r18.test.ts`。若这一段非空：`log` = 这一段，`floor` = 其第一条的 rev − 1，`floorHash` = 第一条的前一条的 `h`。这些条目不重放（快照已包含它们），也不写入 `seqs`。

> 依据：前导尾部让落后不多的客户端在服务端重启之后仍能补发，而不必收快照、丢掉在途修改；哈希核对保证不会把另一条历史上的条目当作前缀发出去（R1P-3）。

**REQ-S65 今天的规则不接受的存储文档不被打开**：`Room` 的构造（`Room.open` 与 `Room.create` 都经过它）在交出任何东西之前做五项检查（与 REQ-S73 的字段检查），任何一项不通过就抛出异常，文档不被打开，也不被改写或迁移。`Room.create` 在写入存储之前构造房间（REQ-S75），消息里的 `the stored snapshot at revision <rev>` 那时是 `the initial state`：
1. 快照：`snapshot.data` 在任何深度（对象里、数组里）有 `isAllowedKey` 不允许的键（`"__proto__"`、含反斜杠的键，02 REQ-M41）→ `document <unit>: the stored snapshot at revision <rev> is not valid under transform version <OT_VERSION>: it holds the key <键的 JSON；超过 64 个码元时截断>, which the model does not allow`。遍历用自己的栈，不递归：存储解析出的值深度没有上限，在这之前没有任何东西限制它（这之后的 `bookFromJson` 是递归的）。只查键。
2. 重放的条目（REQ-S3）：`validateOps(e.ops)`，与提交第 3 步同一个调用、同样不带选项；在哈希之前（`validateOps` 限制深度，`chainHash` 的 `canon` 是递归的）、`tryApplyOps` 之前 → `document <unit>: stored revision <rev> is not valid under transform version <OT_VERSION>: <validateOps 的原因>`。
3. 前导尾部（REQ-S13）：`validateOps(e.ops)` 不通过的条目结束这一段，与哈希接不上一样；它和更早的条目都不发给客户端，落后于它的客户端收到快照。
4. 快照的深度：`snapshot.data` 的嵌套超过 `MAX_FRAME_DEPTH − 1`（127 层；快照在 `welcome` 里比帧深一层，05 REQ-P8 第 4 点）→ `document <unit>: the stored snapshot at revision <rev> is nested deeper than 127 levels: no session could read a welcome that carries it`。用 05 的 `nestsDeeperThan`（显式栈），在第 1 项之后、`bookFromJson` 之前。`Room.create` 在调用 `storage.create` **之前**就做这些检查（REQ-S75）。
5. 读回（REQ-S81）：`model = bookFromJson(snapshot.data)` 之后，`JSON.parse(JSON.stringify(bookToJson(cloneBook(model))))`（会话收到的就是这个文本）必须与 `snapshot.data` 是同一个值：逐个值比较，数用 `Object.is`（`Infinity` 不是 `null`，`-0` 不是 `0`），数组逐个元素（长度相同），对象比较自己的可枚举成员（不论次序）。读进来、复制或写出时抛出（例如为 `null` 的表、行、合并），或两者不同 → `document <unit>: the stored snapshot at revision <rev> is not valid under transform version <OT_VERSION>: the model does not read it back as it is stored (REQ-S81): <什么>`，`<什么>` 是 `a member cannot be read: <异常的消息>`，或 `data.<路径> is <存储的值> and is read back as <读回的值>`（`has N elements and is read back with M`、`has N members and is read back with M`、`is not read back`）。

**REQ-S81 存储的快照必须原样读回**（第七轮评审 R7P-B2）：房间的状态就是存储的快照，在房间里和在每个装载它的会话里都是。`bookFromJson` 不检查形状：不认识的成员取默认值（是字符串的 `rowCount`、是数组的 `props`），行与单元格的键取 `Number`（键 `a` 成为 `NaN`）；会话装载房间发来的快照并复制它（`ModelEditor.load` 的 `cloneBook`），复制只读单元格的三组内容（单元格 `0` 成为 `{}`），遇到为 `null` 的成员（单元格、合并）抛出。所以 REQ-S65 第 5 项要求读进来、复制、写出去，得到的仍是存储的值。本版写下的快照都是某个状态的 `bookToJson`，都读回为自身：仿真每次运行结束都重新打开存储的文档（REQ-S3，`sim.test.ts`），`room.protocol.r7.test.ts` 打开同一个文档、键换了次序的文档。

第八轮（评审 R8P-B1、QB1、QB2）：比较的曾是两边的文本（`JSON.stringify`，不同时 `canon`），而文本写不出的值看不见：存储的文本里的 `1e999` 在房间里是 `Infinity`，在每个会话里是 `null`（`JSON.stringify` 把两者都写成 `null`），`NaN` 也一样，`-0` 在会话里是 `0`。评审 B 放回一份列数为 `1e999` 的备份，房间照样打开，每个会话都 `diverged`、永远重新同步；一个 63 个数的文档，把其中任何一个换成 `Infinity`、`-Infinity` 或 `NaN`，房间打开了 61 个，换成 `-0` 打开了 62 个（`room.protocol.r8.test.ts`）。现在与会话收到的文本解析出的值逐个比较。`bookFromJson` 读不了的成员（为 `null` 的表、行）曾以 `TypeError` 从构造里抛出，现在以本项的话拒绝（QB1）。代价（本机，线程 CPU 时间，7 次的中位数）：同一个 10 万个单元格、约 308 万字符的快照，`Room.open` 由约 127 ms（比较文本）到约 144 ms（逐值比较；路径只在不同时才建）。

> 依据（R7P-B2）：评审者把快照里的一个单元格换成 `null`、`0`、`"x"`，把 `merges` 换成 `[null]`，把一行换成 `{a: null}`：房间照样打开；之后要么第一次加入时房间写不出 `welcome`（`cloneBook` 抛出），要么会话装载失败（`LOAD_FAILED`，停止），要么会话装载的是另一个状态（`0` 读成 `{}`），每次 `check` 都以 `diverged` 重新同步，永远如此。§8 曾说 `bookFromJson` 对不合格的字段取默认值、不报错，当作可以接受的；但取了默认值的状态不是房间之外任何人会得到的。选择读回，而不是为每个成员写一遍严格的谓词：严格的读法要与 `bookFromJson`、`cloneBook` 分别维护，漏掉一个就又是这个缺陷；读回只依赖这两个函数本身，它们读得与存储的不同的都被拒绝。代价：读回也拒绝本版从不写出、只是读法与写法不同的东西（例如没有单元格的空行对象、多余的成员），这些只能来自别的途径写下的存储（与第 1–4 项相同，拒绝而不迁移）。本机测得（线程 CPU 时间，7 次的中位数）：10 万个单元格、约 308 万字符的快照，`Room.open`（`MemoryStorage`，包括解析与全部检查）由约 90 ms 到约 125 ms；键的次序与 `bookToJson` 不同、要比较 `canon` 的文档，检查本身约 118 ms。


**REQ-S73 存储的文档里进入帧的字段按客户端的谓词检查**（第六轮评审 R6P-A4，05 REQ-P30）：构造房间时，在 REQ-S65 的检查之前，快照里进入 `welcome` 的字段依次：`rev` 是 count，`h` 是 hash（至多 64 个码元），`forgot` 不给或是 count，`seqs` 是对象（不是 `null`、不是数组），它的每个键是可用的 client id（`isId` 且 `isAllowedKey`，与 REQ-S74 相同），每个值是 `[count, count, hash]` → 否则 `document <unit>: the stored snapshot at revision <rev> has a field no session could read in a welcome (REQ-S73): <哪个字段是什么>`（例如 `forgot is -1`、`h is a string of 65 characters`、`seqs["a"] is [1.5,0,"…"]`、`seqs has the client id ""`）。重放的每个条目，在 REQ-S3 的其他检查之前，按 `entryFault` 依次检查 `rev`、`client`、`seq`、`user`、`ops`、`h`（`op` 帧与补发的谓词），然后 `client` 还要是快照的 `seqs` 可以有的键（`isAllowedKey`，与快照的 `seqs` 和 REQ-S74 同一条规则；第八轮评审 R8P-B2）→ `document <unit>: stored revision <rev> has a field no session could read in a frame (REQ-S73): <哪个字段是什么>`（后者是 `client is "__proto__", which no snapshot may hold as a key of seqs`）。前导尾部里这样的条目结束这一段（与 REQ-S65 第 3 项一样，落后于它的客户端收到快照）。房间只以这六个字段保存与发出条目：存储给出的别的成员不进入任何帧。

> 依据（R6P-A4）：`forgot` 为 −1、`h` 为 65 个字符的快照，`seq` 为 1.5 的条目，房间照样打开、照样发出；每个会话都拒绝这个 `welcome` 或 `op` 帧，以 `PROTOCOL` 重连，又拿到同样的帧。这些值只能来自别的途径写下的存储，与 REQ-S65 的情形相同，所以同样拒绝打开，原因交给 `onError`。（R8P-B2）条目的 `client` 曾只按 `isId` 检查：快照之后一个 `client` 为 `__proto__` 的条目使房间打开，重放把它写进 `seqs` 时设的是原型而不是成员，下一个快照丢了这个客户端的记录；含反斜杠的 id 使此后的每个快照都被存储拒绝（REQ-S67）。

**REQ-S94 存储交出的字段只读一次**（第八轮评审 R8P-B5）：构造房间时，快照的 `rev`、`h`、`g`、`forgot`、`seqs`、`data`（`seqs` 的每个值的三个元素）、每个条目的 `rev`、`client`、`seq`、`user`、`ops`、`h` 各读一次，读进一个副本；REQ-S73、REQ-S65 检查的、房间保存与发出的都是这个副本。前导尾部的条目在第一次用到时复制（从末尾向前，用到哪条复制哪条）。存储交出的别的成员不读。`data` 与条目的 `ops` 内部的值不复制，见 10 LIM-85。

> 依据（R8P-B5）：构造曾读 `forgot` 三次、`rev` 六次，条目的 `user` 在检查之后又读一次；第一次读与之后读到不同值的字段（getter、`Proxy`、ORM 的延迟加载的行）通过了检查，`welcome` 带着 −1 的 `forgot`、补发带着 7 的 `user` 发出，每个会话都拒绝它并重连（`room.protocol.r8.test.ts`）。存储通常交出解析出的普通对象（本库的两个存储都是）；但 REQ-S73 说的是"检查过的就是发出的"（与 REQ-S82 一样），不能依赖它。不深复制 `data`：本机 10 万个单元格的快照 `structuredClone` 约 45 ms（一次打开约 144 ms 的三成），`JSON` 往返约 28 ms，而读回（REQ-S81）已读遍它。

**REQ-S75 创建运行打开的全部检查**（第五轮 OT 处置 R5T-B3，第六轮评审 B-R3）：`Room.create` 先用初始快照构造房间（REQ-S65 的五项、REQ-S73、REQ-S76，与 `Room.open` 完全相同），通过之后才 `storage.create`；不通过就抛出，什么也不写。此前 `create` 在写入之前只查深度，其余的检查在构造里、写入之后：`normalizeBook` 将来若漏过什么，文档就被存下、再也打不开。今天从 `Book` 到达这些检查的状态都通过（`normalizeBook` 不保留模型禁止的键，把自定义数据截到 66 层，02 LIM-54），所以测试用替换了 `normalizeBook` 的模块到达它们（`room.create.r6.test.ts`）。

**REQ-S76 房间的族**：`RoomOptions.families` 进入每个 `welcome` 的 `caps`，必须是至多 `MAX_FAMILIES` 个 id 的数组（客户端的解析函数只接受这样的 `caps`）；`new Hub` 检查 `room.families`（`RangeError`，`Hub: room.families must be …`），`Room.create` 与 `Room.open` 在构造时检查（`RangeError`，`RoomOptions.families must be …`）。第二十一轮（评审 R21P-A3）：给的值经 05 REQ-P50 的 `arrayFrom` 读（05 REQ-P39 的 `familiesOf`），消息里的值由 `shownValue` 写，所以撤销的 `Proxy`、抛出的陷阱或元素的 getter、抛出非 `Error` 的 `length` 也得到这里的 `RangeError`；之前得到引擎的 `TypeError` 或那个值抛出的东西（评审 A 的 b6-families，8 格；`hub.r21.test.ts` 的 "R21P-A3"）。

**REQ-S86 族用协议的谓词检查，保存副本**（第七轮评审 R7P-B4）：这三处检查都用 05 的 `familiesOf`（REQ-P39）：空位不是 id。房间的 `caps.families`、Hub 交给每个房间的 `families` 都是检查时读到的副本：给出的数组之后被改动，不改变任何 `welcome`。

> 依据（R7P-B4）：三处曾用 `every(isId)`，它跳过空位：`['cf', , 'x']` 通过，`JSON.stringify` 把空位写成 `null`，每个 `welcome` 的 `caps` 都带 `null`，每个会话拒绝它、重连，永远如此；检查之后保存的是给出的数组本身，之后放进去的 `null` 同样进入每个 `welcome`。

`opaque` 与 `exclusive`：重放与尾部不做第 3 步的 `UNSUPPORTED` 检查（族在不在这个房间今天的 `families` 里，`exclusive` 允不允许）。按会话怎样处理这样的条目决定：会话用自己声明的族校验条目（07 §6.4 第 5 步），它声明的族至少包括房间的（否则加入时被拒绝，REQ-S9 第 3 点），不认识的族的条目让它以 `apply-failed` 重新同步一次、收到快照，此后不会再收到这个条目；`exclusive` 的条目会话不按房间的选项检查。两者都不会让会话循环。房间的选项可以在两次启动之间改变，按今天的选项拒绝打开，会让一次配置改动使文档打不开。

打不开时与其他打不开的情形（缺口、哈希不符、不能应用）一样：异常传给 Hub，客户端得到 `error{INTERNAL, 'the document could not be loaded', fatal:false}`（§2.5 第 5 点）并按退避重连，没有 `welcome`、没有快照离开服务端；原因交给 `onError`（REQ-S56）。打不开的房间不留在 Hub 里，每个 `hello` 装载一次：一个一直重试的会话 300 s 里连接 21 次、装载 21 次，间隔从 200 ms 增长到 22.5 s（`room.stored.test.ts`）。

> 依据（R5P-F1，第五轮协议处置的跟进）：存储里可能有今天的规则不接受的东西：`OT_VERSION` 3 写下的快照或条目（那时含反斜杠的键是合法的），或别的途径写下的存储。房间曾原样装载它（`bookFromJson` 什么也不丢弃，重放不经过 `validateOps`，前导尾部只核对哈希链）并发给客户端；05 REQ-P29 之后，快照或补发里有含反斜杠的键时，每个会话都拒绝这个 `welcome`，无止境地重连（300 s 里 21 次连接，阶段一直是 `connecting`）。会话也拒绝 `validateOps` 不接受的条目（07），所以不只是键：一个第 3 版之前合法、现在不合法的条目（例如没有公式却带公式类型的内容，R3T-4）在修正之前也被重放、发出。拒绝而不迁移：改写存储的操作会改变哈希链覆盖的内容；id 被拒绝的表会带走此后所有作用于它的操作；`OT_VERSION` 4 之前的版本没有发布过，测试之外没有这样的文档。拒绝也是房间对其他不可信的存储历史的做法。快照只查键：更宽的检查（状态是 `normalizeBook` 的不动点）一旦误判，健康的文档重启之后就打不开，而且每次打开都要把整个文档规范化一遍。（第七轮起还要求读回，第 5 项，REQ-S81：它不是规范化，只问模型读进来、写出去的是不是存储的那个值，本版写下的都是。）本版写下的文档总能打开：仿真（`sim.test.ts`，包括服务端重启、快照、各种操作，`opaque` 与 `exclusive` 打开时也是）每次运行结束都重新打开存储的文档（REQ-S3），`e2e.test.ts` 在重启之后重新打开。代价（本机，线程 CPU 时间，中位数，`Room.open` 包括存储的装载与解析）：10 万个单元格、约 330 万字符的快照，遍历约 18 ms，这样一次打开约 76–83 ms；3 000 个单格条目的 `validateOps` 约 7 ms，重放它们的一次打开约 196–213 ms。第 4 项是协调者在这之后补的（第五轮协议处置记录 §13）：会话还因为嵌套过深拒绝 `welcome`，而这样的快照不只来自别的途径写下的存储。提取保留任意深度的自定义数据（`extractBook` 与 `normalizeBook` 对嵌套 125、200、5 000 层的 `custom` 都原样保留，`.review-scratch/coord/depth.test.ts`），所以由这样的工作簿创建的文档曾被存下、每个会话都打不开并无止境地重连；现在 `Room.create` 在写入之前拒绝。深度在 `MAX_JSON_DEPTH`（64）与 127 层之间的自定义数据仍然进入状态，而没有操作能携带它（02，留给 OT 的下一次修正，LIM-50）。存储在房间之前解析文本：带反斜杠的键，`FileStorage` 现在在解析之前就拒绝（REQ-S67），不在服务进程里建出带这种键的对象；`MemoryStorage`（测试用）自第六轮协议处置起也是这样。见 10 LIM-50。

### 3.6 创建

**REQ-S14 创建**：`Room.create(unit, storage, initial, opts)`：`initial = normalizeBook(initial)`（02）；子表顺序为空 → 抛出 `a document needs at least one sheet`；所有子表都隐藏（`hidden` 不是 `0`；缺省或为 `undefined` 的 `hidden` 规范化为 `0`，这样的子表也是可见的）→ 抛出 `a document needs at least one visible sheet`（两者合起来是 02 的 INV-M5；被拒绝时不向存储写任何东西）；按 05 的 genesis 定义生成 `genesis`；快照 `{rev: 0, h: genesis, g: genesis, data: bookToJson(initial), seqs: {}, forgot: 0}`；用这个快照构造房间，做 `Room.open` 的全部检查（REQ-S75；例如嵌套超过 127 层 → `document <unit>: the initial state is nested deeper than 127 levels: no session could read a welcome that carries it`，同样不向存储写任何东西）；然后 `await storage.create(unit, snapshot)`（文档已存在时失败），返回这个房间。rev 0 的快照在任何连接能加入之前已经持久化。

> 依据（INV-M5）：`normalizeBook` 不保证初始状态有可见的表（02 §4）。全部隐藏的状态任何操作都到不了，模型的规则（`precheck` 的"不能隐藏最后一张可见的表"、03 T-V1）都以它不存在为前提；从它新建的 Univer 也装载不了（04 LIM-AD11）。提取把 `"0"`、`null` 这类值读作隐藏之后（02 §2.4，R3A-3），一个只有一张表、`hidden` 写成 `"0"` 的快照就会得到这样的状态。此前只拒绝"没有表"。

### 3.7 加入与补发判定

**REQ-S9 加入**：`join(conn, hello, identity)` 任务。放进队列时房间读身份（REQ-S82），写者的 `user` 记作在队列里等着加入，任务开始时减去（第十七轮，REQ-S179）：

1. `failed` → `error{UNAVAILABLE, 'the server could not continue; reconnect', fatal:false}`，关闭，结束。
2. `hello.v ≠ PROTOCOL_VERSION` 或 `hello.ot ≠ OT_VERSION` → `error{VERSION, 'server speaks protocol <PROTOCOL_VERSION>, transform <OT_VERSION>', fatal:true}`（两个数是代码里的常量，当前的值见 05 开头的常量表），关闭，结束。
3. `caps.families` 中有不在 `hello.families`（缺省视为 `[]`）里的族 → `error{VERSION, 'client lacks features this document uses: <列表>', fatal:true}`，关闭，结束。
4. `client = clientId(hello.key)`（05 REQ-P22）；`number = hello.conn ?? 0`。`before = members[conn]`。若 `before` 存在且 `before.client ≠ client`：从成员中删除 `conn`，向除 `conn` 外的成员发 `presence{client: before.client, user: before.user, leave: true}`。
5. 若有其他连接 `c` 满足 `members[c].client = client` 且 `members[c].number ≥ number`：向 `conn` 发 `error{REPLACED, 'a newer connection holds this client id', fatal:false}` 并关闭它，结束；`c` 留下，不受影响（05 REQ-P24 第 2 点）。
6. 否则对每个其他连接 `c`，若 `members[c].client = client`：从成员中删除 `c`，向它发 `error{REPLACED, 'another connection took over this client id', fatal:false}` 并关闭它（05 REQ-P24 第 1 点）。不发离开通知。
7. `known = before 存在 且 before.client = client`。`members[conn] = {client, identity, presence: known ? before.presence : null, number}`。
8. `peers` = 其余成员的 `{client, user, state: presence}`。
9. 发 `welcome`：`rev = head`、`h`、`client`、`seq = seqs[client]?.seq ?? 0`、`forgot`、`role`、`user`、`peers`、`caps`；`hello.have` 存在且 `tailFor(have)` 不是 `null` 时带 `ops = tailFor(have)`（可以是空数组：已是最新的客户端得到不带条目的 `ops`，不是快照），否则带 `snapshot = bookToJson(model)`。
10. 若 `!known`：向除 `conn` 外的成员发 `presence{client, user, state: null}`。

**REQ-S8 补发判定**：

```
tailFor(have):
  if have.rev > head or have.rev < floor or head − have.rev > MAX_BEHIND: return null
  at = (have.rev = floor) ? floorHash : log[have.rev − floor − 1].h
  if at ≠ have.h: return null
  if sizes[have.rev − floor] + … + sizes[末尾] > MAX_CATCHUP_CHARS: return null
  return log[have.rev − floor …]                     // 可以为空数组
```

返回 `null` 时发快照。客户端的 `have` 在服务端的历史之外（服务端从备份恢复、文档被重新创建）时，哈希不等，得到快照（R1P-3）。

### 3.8 离开

`leave(conn)` 任务：若 `conn` 是成员，删除它，并向其余全部成员发 `presence{client, user, leave: true}`。

### 3.9 其他消息

**REQ-S28 receive**：`receive(conn, msg)` 任务：`conn` 不是成员（已被同一 client id 的新连接取代，或已离开）或房间已停机 → 忽略。否则：
- `submit` → 提交流水线（§3.10）；
- `presence` → `member.presence = msg.state`；向除 `conn` 外的成员发 `presence{client, user, state}`；
- `ping` → `msg.rev` 存在且等于 `head`，并且 `pongDigest()` 不为空时回 `pong{t, rev: head, digest}`，否则回 `pong{t}`（05 REQ-P19）；这个摘要是刚为它新算的时，再向除 `conn` 外的全体成员发 `check{rev: head, digest}`（REQ-S45）。

**REQ-S45 `pong` 里的摘要有间隔**：`pongDigest()`：`digestAt.rev = head` → 返回已有的摘要；否则 `digestTime` 不为空且 `now() − digestTime < DIGEST_INTERVAL_MS` → 返回空（不计算）；否则计算并返回 `digest()`（它记下 `digestTime`）。`check` 的摘要（§3.11）不受间隔约束。为 `pong` 新算出的摘要（调用之前 `digestAt.rev ≠ head`）同时以 `check{rev: head, digest}` 发给除提问者外的全体成员（R4P-A2）；每个间隔至多新算一次，所以也至多这样发一次。

> 依据：计算摘要要遍历整个状态（20 万格的文档约 131 ms），而每个连接定期发 `ping`（第三轮评审时每 25 s 一次，现在是 `PING_INTERVAL_MS` = 15 s，05 §14），每次都带着它刚收到的 rev：评审在持续提交的房间里测得每个 `ping` 让房间多花 131 ms（R3P-12）。有了间隔，一个房间至多每 `DIGEST_INTERVAL_MS` 为 `pong` 算一次摘要；收到不带摘要的 `pong` 的客户端下一次再比较（05 REQ-P19）。但"下一次"可能永远不来：两个静止会话的心跳相差不到 10 s、文档又一直有提交时，后 ping 的那个每次都落在前一个刚算过摘要的间隔里，评审测得它的分叉 996 s 后才被快照的 `check` 发现（R4P-A2）。把新算的摘要发给所有成员之后，此刻静止在这个 rev 上的会话都在同一次计算里得到核对；代价是每个间隔至多一个 `check` 帧发给每个成员，不多算摘要。每次提交本身的固定代价见 LIM-29。

### 3.10 提交流水线

**REQ-S6 检查顺序**：`submit{seq, base, ops}` 按下表顺序处理；在某一步结束的，后面的步骤不执行，状态不变。每个 `reject` 同时发出 `reject` 事件。

| 步 | 条件 | 结果 | 发给作者 |
|---|---|---|---|
| 1a | `seqs[client]` 存在且 `seq = 其 seq` | 不提交（REQ-P4） | `ack{seq, rev: 记住的 rev, h: 记住的 h}` |
| 1b | `seqs[client]` 存在且 `seq < 其 seq` | 丢弃 | 无 |
| 1c | 作者是 writer（读者的变更集不问账，在第 2 步被拒绝，REQ-S169），追加失败的账（REQ-S44 第 3 点，REQ-S71）对 `(client, seq)` 说 `refuse` | 拒绝 | `reject{UNSTORABLE, 'the storage keeps refusing this changeset'}` |
| 1d | 作者是 writer，账说 `wait`（变更集或文档的等待，REQ-S168 的轮次） | 只送走作者（REQ-S44 第 3 点），房间不停机 | `error{UNAVAILABLE, 'this changeset could not be stored; try again later'}`，关闭 |
| 2 | `role ≠ 'writer'` | 拒绝 | `reject{FORBIDDEN, 'this connection is read-only'}` |
| 2b | `head + 1` 不是 count（`head` 已是 2^53 − 1，REQ-S83） | 拒绝 | `reject{TOO_LARGE, 'the document has as many revisions as a frame can count'}` |
| 3a | `ops.length > MAX_OPS_PER_CHANGESET` | 拒绝 | `reject{TOO_LARGE, 'too many operations'}` |
| 3b | `validateOps(ops)` 返回原因（02 的格式校验；不带族表，不看族是否登记） | 拒绝 | `reject{INVALID, <原因>}` |
| 3c | 有 `op.t = 'exclusive'` 而 `!caps.exclusive`；或有 `op.t = 'opaque'` 而 `op.family ∉ caps.families` | 拒绝 | `reject{UNSUPPORTED, 'this kind of change is not available in a shared document'}` |
| 3d | 各 op 的 `cellCount` 之和 > `MAX_CELLS_PER_CHANGESET` | 拒绝 | `reject{TOO_LARGE, 'too many cells'}` |
| 4a | `base > head` | 拒绝 | `reject{INVALID, 'base is ahead of the server'}` |
| 4b | `base < floor`、`base < forgot` 或 `head − base > MAX_BEHIND` | 拒绝 | `reject{TOO_OLD, 'base is too far behind'}` |
| 5a | （第六轮删除：转换之前的估计。它不是计量的下界，会拒绝计量会接受的提交；05 REQ-P35 第 3 点。编号保留） | | |
| 5b | `base < head` 且以 `MAX_TRANSFORM_WORK` 为预算的 `transformSeq(C, ops, MAX_TRANSFORM_WORK)` 超出预算（`C` 见 REQ-S1；05 REQ-P25：每对在做之前记 REQ-P34 的单位；会话对同样的转换记同样的单位） | 拒绝 | `reject{TOO_OLD, 'too much work to transform over what has changed since base'}` |
| 5c | `base < head` 且转换冲突（03） | 拒绝 | `reject{CONFLICT, '<rule>: <reason>'}` |
| 5d | `|ops′| > MAX_OPS_PER_ENTRY`（`ops′` 是转换后的 ops，`base = head` 时 `ops′ = ops`；05 REQ-P26） | 拒绝 | `reject{TOO_LARGE, 'too many operations after the transform'}` |
| 5e | `entry = {rev: head+1, client, seq, user: identity.user, ops: ops′, h: chainHash(h, client, seq, ops′)}`；`size = JSON.stringify(entry).length > MAX_FRAME_CHARS`（05 REQ-P27；Hub 的房间用 Hub 的 `maxFrameChars`，REQ-S55） | 拒绝 | 经过转换（`base < head`）：`reject{TOO_LARGE, 'too large after the transform'}`；没有：`reject{TOO_LARGE, 'too large as an entry'}` |
| 6 | `tryApplyOps(model, ops′, limitCheck)` 失败（`ops′` 是转换后的 ops；`base = head` 时 `ops′ = ops`） | 拒绝 | `reject{APPLY_FAILED, 'operation <i> (<t>): <原因>'}` |
| 6b | 第 1c 步的账说 `probe`：`snapshot('probe snapshot')`（REQ-S44 第 5 点）被拒绝 | 发 `error` 事件，只送走作者（第十六轮起先 `appendGuard.away(user)`，REQ-S177），房间不停机（带 REQ-S57 的标记时房间停机）；保存成功时继续第 7 步（这时追加的失败是 strike，REQ-S44 第 2 点） | `error{UNAVAILABLE, 'the storage is unavailable; try again later'}`，关闭 |
| 7 | `await storage.append(unit, entry)`（`entry` 见第 5e 步）被拒绝；文档 down 时第 1c 步说 `go` 的追加（强制追加 REQ-S70，或带标记的失败之后的追加，REQ-S44 第 3 点第 6 项）也在这里试 | `appendGuard.failed(client, seq, reload, user)`（REQ-S44 第 1 点；`reload`：理由带 REQ-S57 的标记；`user`：作者的身份，REQ-S168）；停机，`code = UNAVAILABLE`（§3.4），断开之前对每个写者成员的身份调用一次 `appendGuard.away(who, true)`（REQ-S177，第十六轮；经 `attempt`，账抛出什么成员都照样被断开） | `error{UNAVAILABLE}`（发给全体成员），关闭 |
| 8 | 提交：`appendGuard.stored(client, seq, user)`；`model` ← 第 6 步的结果；`head`、`h` ← entry；追加到 `log`/`sizes`，`logChars`、`unsnapshotted` 加上它的大小（第 5e 步的 `size`）；按 REQ-S43 修剪；`seqs[client] = [seq, entry.rev, entry.h]`；发 `commit` 事件 | | |
| 9 | 广播（REQ-P1）：遍历成员，作者的连接收到 `ack{seq, rev, h}`，其他连接收到同一个 `op{…entry}` 帧，它的文本由第 5e 步写下的条目文本得出，不再写一次（REQ-S151） | | `ack` |
| 10 | `head − lastSnapshotRev ≥ SNAPSHOT_EVERY` 或 `unsnapshotted > SNAPSHOT_CHARS` → `await snapshot()`（§3.11，REQ-S42） | | |

第 0 步（在 `receive` 中）：连接不是成员或房间已停机时整条消息被忽略。

**REQ-S83 不提交客户端数不了的 rev**（第七轮评审 R7P-B5，05 REQ-P41）：第 2b 步。`head` 已是 2^53 − 1 时，下一个变更集会得到客户端的解析函数拒绝的 rev（不是 count），房间以 `TOO_LARGE` 拒绝它，什么也不提交、不追加；文档照常打开、补发、发出快照，只是不能再修改（10 LIM-76）。会话按 `TOO_LARGE` 丢弃这个变更集并报告（07 REQ-C29 的拒绝处理）。检查在第 2 步之后：只读者的提交照旧得到 `FORBIDDEN`。

> 依据（R7P-B5）：房间曾照样提交，`ack`、`op` 带着 rev 2^53，作者与其他成员的解析函数拒绝它们，重新同步，而 `welcome` 的 `rev` 同样通不过，从此没有会话能打开这个文档，房间却在运行、在写存储。这样的 rev 只能来自被写坏或伪造的存储（一秒一百万次提交也要约 285 年），但服务端发出的每一帧都要通过客户端的解析（05 REQ-P30）。`TOO_LARGE` 是现有的拒绝码里意思最近的（文档的历史太长），会话已经认识它，所以不需要新的码，也不改变协议版本。

**REQ-S1 对 base 之后的全部条目转换**：`C` 是 rev 在 `(base, head]` 内全部条目的 `ops` 按 rev 顺序首尾相接，**包括作者自己的条目**；`transformSeq(C, ops)` 中 `C` 是 first，取结果的 `B1` 作为 `ops′`。

> 依据：`ops` 定义在 base 处的状态上，base 之后提交的一切，不论作者是谁，对它来说都是并发的。跳过作者自己的条目在无故障的运行中看不出区别，但在重发与迟到副本交错时会造成分叉（R1P-5、R1P-31 第 2 点）。

**REQ-S5 整体提交或整体拒绝**：一个变更集要么作为一个条目整体提交（第 7–10 步），要么不留下任何痕迹：在第 1–6b 步结束的（第 1d、6b 步只让作者离开），`model`、`head`、`log`、`seqs` 都不变；第 6b 步保存的快照与任何快照一样可能修剪内存日志、遗忘 `seqs`（§3.11），那不是这个变更集留下的。第 6 步的 `tryApplyOps`（02，原子应用）在模型的副本上依次检查（`precheck`，再 `limitCheck`）并应用 `ops′` 的每一个 op；任何一个不通过，整个变更集被拒绝，`model` 不变；全部通过时，它返回的新模型在第 8 步才取代 `model`。服务端从不提交一个变更集的一部分。

**REQ-S2 先持久化，再告知**：第 7 步的 `append` resolve 之前，不发出该变更集的 `ack`、`op` 或任何 `check`，也不修改 `model`、`head`、`log`、`seqs`。`append` 被拒绝时房间停机（REQ-S4），不发 `ack`，也不发 `reject`。

**REQ-S7 空变更集照常提交**：第 6 步之后 `ops′` 为空（例如写入的单元格所在的行已被并发删除）时，仍然执行第 7–10 步：占用一个 rev，作者收到 `ack`，其他成员收到 `ops: []` 的 `op`。

> 依据：rev 保持连续，客户端不需要"已提交但不占 rev"的分支；作者也需要一个 `ack` 来结束在途状态。

**REQ-S151 一个消息只写一次文本**（第十三轮评审 R13P-A1，疑点 QA3）：发给多个连接的消息（第 9 步的 `op` 帧，`broadcast` 发的在线状态、成员的进出与 `check`）是同一个对象，交出之后不再改动。Hub 的 `send` 经 `frameText(msg)` 取它的文本：第一次要时 `JSON.stringify` 写一次，记在一个以消息对象为键的 `WeakMap` 里（消息不再被引用时一起回收），之后的连接用同一个字符串。第 9 步的 `op` 帧的文本由第 5e 步量大小时写下的条目文本得出（`{"type":"op",` 接上条目文本去掉开头的 `{`），与 `JSON.stringify` 写这个帧逐字相同。所以一次提交在服务端的 CPU 除了把同一个字符串交给每个传输，与成员数无关（05 §14 的"发给成员"）；每个传输怎样发送它（编码成字节、缓冲）是传输的事（10 LIM-116）。`hub.r13.test.ts` 的 "R13P-A1"：40 个读者的提交写的 JSON 不比没有读者的多；每个成员收到的文本是 `JSON.stringify` 写这个帧的样子；一个在线状态发给 40 个成员只写一次。

> 依据（R13P-A1、QA3）：第 9 步把条目交给每个成员，Hub 的 `send` 为每个成员 `JSON.stringify` 一次：4 MB 的提交、400 个读者，同步 CPU 6.95 s（没有成员时 0.46 s，评审 A）；协调者重测 200 个成员时每个成员 17.31 ms。05 §14 的界里没有这一项，也没有成员数的上限。改后评审 A 的 `r13a-fanout` 在 0 到 400 个成员都是 366–397 ms（05 §14）。

### 3.11 快照、核对、修剪、遗忘

`snapshot(what = 'snapshot', probe = false)`（私有，只在队列任务里调用；返回存储是否收下了快照）：

```
if failed: return false
rev = head
for (client, [seq, r, hh]) in seqs:
    if client 不是任何成员的 client 且 r < rev − MAX_BEHIND:                              // REQ-S12
        从 seqs 中删除 client; forgot = max(forgot, rev − MAX_BEHIND)
broadcast check{rev, digest: digest()}                                                 // 在保存之前，不论保存成败
unsnapshotted = 0                                                                      // REQ-S42
await storage.saveSnapshot(unit, {rev, h, g: genesis, data: bookToJson(model), seqs: 剩下的 seqs, forgot})
  成功: lastSnapshotRev = rev
        keepFrom = max(floor, rev − MAX_BEHIND)
        if keepFrom > floor: dropLog(keepFrom)
        appendGuard.snapshot('stored', probe)                                          // REQ-S44
        发 snapshot 事件; 返回 true
  失败: lastSnapshotRev = rev
        appendGuard.snapshot(原因带标记 ? 'reload' : 'refused', probe)                     // REQ-S44
        发 error 事件 `<what> failed: <原因>`（日志完好，再过 SNAPSHOT_EVERY 个 rev 或在 flush/close 时重试）
        原因带标记（REQ-S57）→ 停机，code = UNAVAILABLE（§3.4）
        返回 false

dropLog(keepFrom):    floorHash = log[keepFrom − floor − 1].h; 丢弃 log/sizes 中 rev ≤ keepFrom 的条目（logChars 减去它们的大小）; floor = keepFrom
```

**REQ-S10 快照时机与核对**：房间在提交流水线第 10 步（`head − lastSnapshotRev ≥ SNAPSHOT_EVERY`，或 `unsnapshotted > SNAPSHOT_CHARS`，REQ-S42）、`flush()` 和 `close()`（`head > lastSnapshotRev`）时调用 `snapshot()`，提交流水线第 6b 步探测存储时以 `snapshot('probe snapshot', true)` 调用它（REQ-S44 第 5 点，不论 `head` 是否大于 `lastSnapshotRev`），都在队列任务里、并等待它完成。每次 `snapshot()` 先向全体成员发 `check{rev: head, digest}`（REQ-P19），再保存。保存失败不影响服务：只发 `error` 事件（探测的快照另见 REQ-S44 第 5 点）；例外是拒绝的理由带 REQ-S57 的标记：存储在重新装载之前不再收这个文档的任何东西，房间停机（`UNAVAILABLE`），下一个 `hello` 重新装载。每次保存的结果都告诉追加失败的账（REQ-S44 第 1、2 点）：保存成功是一次存下；被拒绝的探测是文档的一次失败；不是探测的快照被拒绝，带不带标记，账都不记（REQ-S77：它不说明追加能不能存下；带标记时房间照常停机）。

**REQ-S11 内存日志的修剪**：只有快照保存成功之后才修剪，且只丢弃 rev ≤ `快照 rev − MAX_BEHIND` 的条目（`floor` 已经更高时什么也不丢）。由于 `head ≥ 快照 rev`，满足 `head − have.rev ≤ MAX_BEHIND` 的 `have.rev`（以及满足 `head − base ≤ MAX_BEHIND` 的 `base`）不会落入被丢弃的范围：修剪不会使一个原本可行的补发或转换变得不可能。内存日志因此至多保存约 `MAX_BEHIND + SNAPSHOT_EVERY` 条（快照保存失败时更多），在字符数上另由 REQ-S43 约束。

**REQ-S42 按大小保存快照**：`unsnapshotted` 是上次 `snapshot()` 之后提交的条目的大小之和；打开房间时，重放的条目（快照之后的 `entries`）也计入。提交之后 `unsnapshotted > SNAPSHOT_CHARS` 时，第 10 步也调用 `snapshot()`，不论过了多少个 rev；`snapshot()` 在广播 `check` 之后把它归零（保存失败时也归零，与 `lastSnapshotRev` 一样，过一段再试）。

**REQ-S43 内存日志的字符上限**：每次提交之后和打开之后，若 `logChars > MAX_LOG_CHARS`，从最老的条目起丢弃（`dropLog`），直到 `logChars ≤ MAX_LOG_CHARS` 或只剩最新的一条；`floor` 随之抬高。基于更老 rev 的提交得到 `TOO_OLD`（第 4b 步），`have` 更老的 `hello` 得到快照（REQ-S8）——与超过 `MAX_BEHIND` 一样，只是边界由字符数决定。这是 REQ-S11 唯一的例外：它可以在快照保存成功之前丢弃条目，因为条目已经持久化，丢弃的只是内存里的副本。

> 依据：`SNAPSHOT_EVERY` 与 `MAX_BEHIND` 只数条目，而一个条目可以有 `MAX_FRAME_CHARS`（4 Mi 码元）：200 个这样的条目使下一次装载要重放约 800 Mi 码元，一个房间的内存日志也一样大（R3P-8 的存储部分另有处置记录）。按字符数保存快照使重放的量有界；`MAX_LOG_CHARS` 使一个房间的内存日志在字符数上有界，代价是落后的客户端更早改收快照。字符数只在条目的对象占的堆与它的 JSON 长度成正比时才约束内存：第四轮 OT 评审发现，转换以赋值新建的、只有一个接近 1 000 的下标的行对象在 V8 里约占 12 KB，一个被并发列插入移动、每行一格在第 1 000 列的 `cells.set` 每个 JSON 字符占 324–332 B 堆（不被转换时 12–18 B），32 个提交（其中 16 个各约 0.75 MB）让进程堆溢出（R4T-A2）。现在这样的对象按 02 REQ-M40 建成，转换后的条目每字符与不转换的相同（11 B 对 12 B；`server/test/keyed.test.ts` 检查三种形状在 3 倍以内），在 `MAX_LOG_CHARS` 处约 0.4 GB。这仍是"堆与字符数成正比"的论证，不是对堆的直接上限：比例因子来自测量，不来自构造。

**REQ-S12 `seqs` 的遗忘**：保存快照时，从内存和快照中删除那些"当前不是成员、且最后提交的 rev < 快照 rev − `MAX_BEHIND`"的 client，并按 05 REQ-P23 提高 `forgot`；`forgot` 随快照保存。之后该 client id 的 `welcome.seq` 为 0，它的旧 seq 不再被去重：原样再发送的已提交的 `submit` 仍不会被提交第二次（第 4b 步，05 REQ-P76 第 1 点）；持有这个密钥的客户端用旧 seq 写的新 `submit` 照常处理，可能被提交，这时日志里这个 `(client, seq)` 有两个条目（08 INV-6 的例外，`hub.pw4.test.ts`）。**一个 client 只要有连接是成员，就不会被遗忘**；客户端判断在途变更集的命运依赖这一点（07 REQ-C34）。

> 依据：被遗忘的提交满足 `base < 提交时的 rev < forgot`。重启时调大 `MAX_BEHIND` 可能从存储恢复更长的日志，却不能恢复已删除的去重记录（RWP2-A1）。因此第 4b 步独立检查持久化的 `forgot`，不影响第 1 步的去重或 `hello` 的补发判定。`base = forgot` 本身不构成拒绝理由。这一项不改变诚实会话得到的回答（收尾整理 pw4）。限额不变（或调小）时 `forgot ≤ head − MAX_BEHIND`：`forgot` 只在保存快照时升到 `快照 rev − MAX_BEHIND`（05 REQ-P23 第 2 点），快照 rev ≤ head，所以 `base < forgot` 蕴含 `head − base > MAX_BEHIND`，第 4b 步原本就拒绝。重启时调大了 `MAX_BEHIND`，诚实会话的 `base` 是它此刻已应用到的 rev（05 REQ-P11），不小于它这个连接的 `welcome.rev`，而那时 `welcome.rev = head ≥ forgot`；之后本实例再提高的 `forgot` 用的是本实例的 `MAX_BEHIND`，回到前一种情形；停机（REQ-S29）与房间停机（REQ-S4）关闭它的所有连接，旧连接上的帧到不了新实例。所以单独因 `base < forgot` 被拒绝的只有不诚实的或原样再发送的帧。`hub.pw4.test.ts`：限额不变时，重启前后对每个 base，第 4b 步拒绝当且仅当 `head − base > MAX_BEHIND`；重启时调大 `MAX_BEHIND` 之后，单独拒绝的恰是 `forgot` 以下的 base，在途变更集跨过重启的诚实会话在它达到的修订上重发，被提交，没有重新同步。不遗忘时 `seqs` 随访问过文档的会话数无限增长。遗忘之后会话无法再从 `welcome.seq` 得知结果，`forgot` 告诉它哪些情况下服务端一定还记得（R2P-6）。

### 3.12 flush 与 close

`flush()` 任务：`!failed` 且 `head > lastSnapshotRev`，且文档不 down（`appendGuard.down?.()` 不为真，REQ-S101）→ `await snapshot()`。Hub 在卸载文档（§2.6）时调用。

`close()` 任务：`failed` → 什么也不做。否则：`head > lastSnapshotRev` → `await snapshot()`；然后置 `failed = true`，向每个成员发 `error{UNAVAILABLE, 'the server is shutting down; reconnect', fatal:false}` 并关闭其连接，清空成员。此后房间的行为与停机后相同（§3.4），但不发 `failed` 事件。Hub 在 `close()` 时调用（REQ-S29）。

## 4. Storage 契约

```ts
interface StoredSnapshot {
  rev: number;                                   // 快照所在的 rev
  h: string;                                     // h(rev)
  g: string;                                     // genesis = h(0)
  data: JsonObject;                              // rev 处模型的 bookToJson
  seqs: Record<string, [seq: number, rev: number, h: string]>;   // rev 时的 seqs（遗忘之后）
  forgot?: number;                               // 遗忘水位（05 REQ-P23）；缺省为 0
}
const TAIL_KEPT = 6000;

interface Storage {
  load(unit): Promise<{ snapshot: StoredSnapshot; entries: Entry[]; tail?: Entry[] } | null>;
  create(unit, snapshot: StoredSnapshot): Promise<void>;
  append(unit, entry: Entry): Promise<void>;
  saveSnapshot(unit, snapshot: StoredSnapshot): Promise<void>;
}
```

调用方的保证：一个文档同一时刻只由一个进程中的一个能提交的 `Room` 使用（LIM-10，10）；`append` 按 rev 顺序、一次一个地调用，`entry.rev` 等于上一次成功追加的 rev + 1（或快照 rev + 1）；`saveSnapshot` 一次一个地调用，`rev` 不减；`rev` 可以等于已存快照的 rev（REQ-S44 第 5 点的探测在没有新提交时就是这样），存储照常保存它。两个存储都拒绝 rev 大于最后一个条目的快照（REQ-S36 第 1 点）和 rev 小于已存快照的快照（REQ-S54），`FileStorage` 另外拒绝 rev 小于 `floor` 的快照（REQ-S36 第 3 点）。一次被拒绝的 `append` 之后，同一个 `Room` 对象不再调用 `append`（它已停机）。交给存储的快照和条目是普通的 JSON 数据（`Room` 交出的就是这样）：自有的可枚举属性就是它的全部内容，没有 `toJSON`、取值函数或原型上的属性参与。存储不检查这一点，按 `JSON.stringify` 写下它们：一个 `rev` 不可枚举的快照、一个 `toJSON` 返回别的东西的条目，调用成功，写下的东西却读不回（`FileStorage` 的下一次装载以 `corrupt …` 拒绝，`MemoryStorage` 交还缺 `rev` 的快照）；这是调用方违反了契约（第八轮评审 QB2）。

**REQ-S114 交出的是普通数据**（两个存储相同；第十轮存储处置，LIM-85 的前提）：`load` 交出的 `snapshot`、`entries`、`tail` 以及它们里面的每一个值，都是这一次装载对存着的文本做 `JSON.parse` 建出来的：对象的原型是 `Object.prototype`，数组是 `Array`（原型 `Array.prototype`），其余的值是字符串、`JSON.parse` 给出的数、`true`、`false`、`null`（存储自己写的文本来自 `JSON.stringify`，其中的数都是有限的；别的途径写下的文本里的 `1e999`、`-1e999` 交出为 `Infinity`、`-Infinity`，`-1e-400` 为 `-0`：两个存储都照样交出，不再检查。在快照的 `data` 与条目的 `ops` 里，房间拒绝打开这样的文档：快照经 REQ-S81 的读回，条目经 `validateOps`，第十一轮评审 R11SA-4，`storage.r11.test.ts`。别的字段里房间不拒绝（第十二轮评审 R12SA-4，疑点 QA5）：`rev`、`forgot`、`seqs` 里的计数与条目的 `seq` 为 `-0` 时按 0 处理，`JSON.stringify` 把它写成 `0`，链式哈希也与 0 的相同（`seq` 为 `-1e-400`、哈希按它算的条目与 `seq` 为 0 的一样照常打开），所以没有帧、哈希或存下的文本与 0 的不同；快照的 `g` 房间不检查，`Infinity` 不进入任何帧，存回时 `JSON.stringify` 写成 `null`，此后的 `g` 就是 `null`，照常打开。选的是改正文字，不是让存储在装载时拒绝它们：这会让今天能打开、内容上与 0 无从区分的、手工写下的文档打不开）；没有取值函数或设值函数、没有 `Proxy`、没有不可枚举的或继承来的成员（文本里的 `"__proto__"` 键成为一个自有的数据成员，不改变原型）；也不与存储留着的东西、此前交出的东西、调用方交给它的对象共用任何一个对象：改动交出的值不改动存储，下一次 `load` 交出新建的值。本库的两个存储都这样（`storage.r10.test.ts` 的 "REQ-S114"）。部署自己的存储也要这样：交出别的东西（活对象、延迟加载的代理）的存储违反这一条，房间的状态可能与会话收到的不同（LIM-85）。

**REQ-S19 load**：文档不存在时返回 `null`。否则返回存储的快照，以及 rev 大于快照 rev 的**全部**条目（`entries`，按 rev 升序，第一个的 rev 是快照 rev + 1）。可选的 `tail` 是存储还保留的、rev ≤ 快照 rev 的最近若干条目，按 rev 升序、连续，最后一条的 rev 等于快照 rev；不保留尾部的存储省略它。resolve 时，它返回的快照和条目都已持久化，与 `append` resolve 时一样（之后的 `load` 一定包含它们）：房间把它们交给读者，作者把其中自己的条目当作确认（REQ-P5），这与一次 `ack` 没有区别。一个更早的进程（或本进程一次失败的 `fsync` 之后）只留在页缓存里的东西，在这之前由存储写下去，写不下去时 `load` 被拒绝（`FileStorage` 的做法见 REQ-S61）。存储解析的文本必须能读回自己，否则 `load` 被拒绝（REQ-S64）；`FileStorage` 不解析含有带反斜杠的键的文本，这样的文档装载被拒绝（REQ-S67）。

**REQ-S20 create**：文档已存在时失败。resolve 时快照已持久化。

**REQ-S21 append**：resolve 时条目已持久化（之后的 `load` 一定包含它）。被拒绝时，之后的 `load` 可以包含也可以不包含这个条目（就像追加成功之后、resolve 之前进程崩溃），但不得包含它的一部分，也不得在它之后接受与 `load` 结果不衔接的条目（REQ-S34）。

> 依据：被拒绝的 `append` 使房间停机（REQ-S4），在它与下一次 `load` 之间没有任何 `ack` 或 `op` 说出这一条的结果；下一次 `load` 给出什么，服务端就以什么为准，客户端通过补发或快照得知（在途变更集作为自己的条目出现即被当作确认，REQ-P5；不出现就被重发或报告）。要求"一定不出现"做不到：写入成功、`fsync` 失败、截断也失败时，完整的一行就留在文件里。

**REQ-S34 追加的连续性**：`append` 必须拒绝 `entry.rev` 不等于"存储里最后一个条目（没有条目时是快照）的 rev + 1"的条目，消息为 `log gap …`，且不写入任何东西。

这里的"不写入任何东西"指这个条目：本实例没有记住该文档时，`FileStorage` 的 `append` 先按 REQ-S27 装载，装载可能修复文件（截掉残缺的末行、补建或搁置日志、删除临时文件），这些修复与之后的拒绝无关，与一次单独的 `load` 相同。

> 依据：第二个写者（不应存在，LIM-10）或任何缺陷造成的重复 rev 若被写入，文档在下一次 `load` 时因 `log gap` 再也打不开；在追加时拒绝，只让那一个房间停机（R2P-1、R2P-10）。

**REQ-S22 saveSnapshot**：替换快照。失败时，之后的 `load` 返回旧快照或新快照之一，以及该快照之后完整的条目（日志不丢任何快照尚未包含的条目）。保存成功后，快照 rev 之前的条目只能作为 `tail` 返回（或不返回）。快照的 rev 大于存储里最后一个条目的 rev（没有条目时是已存快照的 rev）时，`saveSnapshot` 必须拒绝（消息含 `is beyond the log`），不改动任何东西（REQ-S36 第 1 点）。

**REQ-S54 参数**（两个存储相同）：`create`、`saveSnapshot` 拒绝 `rev` 不是非负安全整数的快照：`snapshot of <unit> has no valid revision: <rev>`；`append` 拒绝 `rev` 不是非负安全整数的条目：`entry for <unit> has no valid revision: <rev>`（`<rev>` 不是数字时写它的类型）。`saveSnapshot` 拒绝 rev 小于已存快照 rev 的快照：`snapshot of <unit> at <rev> is older than the stored one at <已存快照的 rev>`。这些检查在写入任何东西之前做（`FileStorage` 对参数的检查还在隐含的装载之前），被拒绝时什么也不改。REQ-S36 第 1、3 点的检查照旧，先于"比已存快照更早"。

> 依据：`load` 把 `rev` 不是非负安全整数的快照当作损坏（REQ-S27 第 2 步），写的一侧却曾经什么都接受：`NaN`、`1.5`、`-1`、`"2"` 被 `FileStorage` 写下之后文档再也打不开，`MemoryStorage` 原样存着（R5SB-4）。比已存快照更早的快照曾经只被 `FileStorage` 按 `floor` 拒绝一部分，两个存储对同一个调用给出不同的结果（第五轮评审的疑点 QB5）。`Room` 不会给出这样的值（它的 `head` 只增不减），这些检查是为了直接使用存储的调用方，并让两个存储遵守同一个契约。

**REQ-S57 要求重新装载**：存储拒绝 `append` 或 `saveSnapshot`、并且在这个文档下一次 `load` 之前不再接受它的任何写入时（例如 `FileStorage` 的 REQ-S52），拒绝的理由带自有属性 `reload`、其值为 `true`；房间见到这个标记就停机（`UNAVAILABLE`），下一个 `hello` 重新装载，追加失败的账把它记为文档的一次失败；它是不是这个变更集的 strike，与不带标记的失败一样：失败之前存储存下过别的东西时是（REQ-S103；第十轮评审 R10P-A3 之前这里还写着"不是这个变更集的 strike"，第九轮已经改了规则）（REQ-S10、REQ-S44 第 1 点）。读不了的 `reload`（getter 抛出、撤销的代理）当作没有这个标记（REQ-S124）。

**REQ-S23 保留的尾部**：返回 `tail` 的存储保留快照之前最近的若干条，至多 `keepTail` 条，`keepTail` 默认为 `TAIL_KEPT`（`MemoryStorage.keepTail`、`FileStorageOptions.keepTail` 可以改）。`MemoryStorage` 保留 `min(keepTail, 可用条数)` 条；`FileStorage` 还按字节截短（`keepTailBytes`，REQ-S35），保留的是其中装得下的最近若干条。`tail` 总是连续的，并以快照 rev 结束。

> 依据：`TAIL_KEPT`（6 000）≥ `MAX_BEHIND + 1`（5 001）：重建 `MAX_BEHIND` 条可核对的前导尾部，需要再多一条来提供最早一条的前一个哈希（rev 1 除外，它用 genesis）。把 `MAX_BEHIND` 配置得大于 `keepTail − 1` 时，重启后的补发窗口小于 `MAX_BEHIND`。尾部按字节截短时也是如此：条目很大的文档重启后只能补发最近的 `keepTailBytes` 字节，更落后的客户端收到快照（REQ-S13）。

`seqs`、`forgot` 与 genesis：快照携带遗忘之后的 `seqs` 和当时的 `forgot`，打开时作为初值，`seqs` 再由重放的条目更新（REQ-S3）。`g` 在每个快照中重复存储，用于核对从 rev 1 开始的前导尾部。

## 5. MemoryStorage

测试用，数据在进程内，按文档存 `{snapshot: JSON 文本, at: 快照的 rev, entries: 文本数组, last: 最后的 rev}`。`entries` 里每个条目是 `FileStorage.append` 为它写的那一行（REQ-S53：`rev` 在前，其余是 `JSON.stringify` 的结果），不含换行，所以两个存储交出的条目和尾部，键的顺序相同（R7SB-7）。读写都经过 JSON 序列化，不与调用方共享对象。它与 `FileStorage` 一样拒绝带反斜杠的键（REQ-S67）：不写含有这种键的快照或条目，也从不解析含有这种键的文本：`load` 不解析，`saveSnapshot` 删除旧条目时、`restore` 为没有 `at` 的副本读快照的 rev 时也不解析（第九轮评审 R9SA-4）。要让房间拿到这样的对象（REQ-S65 的测试），测试用一个交出给定对象、不解析的 `Storage`（`room.stored.test.ts` 的 `given`）。它收协议的文档 id（05 的 `isId`：1 到 128 个字符的字符串，Hub 交给存储的只有这些；第十五轮评审 R15SB-3）：`load`、`create`、`append`、`saveSnapshot` 先看 `unit`，不是协议的 id → 抛出 `invalid document id`，在别的检查（参数、带反斜杠的键、`failNext…`）之前，与 `FileStorage` 的消息、次序相同。协议的 id 里 REQ-S24 文法之外的（`a/b`、`sp ace`、`é`、控制字符，目录名长于 255 个字符的），`FileStorage` 拒绝，`MemoryStorage` 照常存：这是两个存储的一个差别（LIM-100）。测试钩子 `backup`、`restore` 不看 id。

> 依据（第十五轮评审 R15SB-3，评审 B 的 `c1-unit-ids`、`d2-special-ids`）：`MemoryStorage` 曾收任何字符串（还有数、`null`、对象）作 id，`FileStorage` 对同样的 10 个 id 的每个方法都抛出 `invalid document id`；06 §5 与 LIM-100 列出两个存储的差别，没有这一条。现在两个存储对不是协议的 id 的值（数、`null`、空串、129 个字符……）给出同一个拒绝；协议的 id 里 REQ-S24 文法之外的，差别留着、写进 LIM-100：项目的测试要用 `MemoryStorage` 走到会话可能发出的每一个 id，例如最大的诚实 `hello`（`unit` 是 128 个控制字符，`hub.protocol.r8.test.ts` 的 R8P-B7），`FileStorage` 的文法收不下它们；`FileStorage` 拒绝这样的 id 的那条路径用 `FileStorage` 来测（§9 第 1 条，LIM-26）。曾试过让 `MemoryStorage` 与 `FileStorage` 收同样的 id（同一个函数 `dirName`），R8P-B7 的那个测试因此失败（会话停在 `connecting`），所以改成现在这样。文法之内的特别的 id（`__proto__`、`constructor`、`.`、`..`、128 个字符等；评审 B 的 `d2` 26 个，`storage.r15.test.ts` 10 个）两个存储本来就交出同样的东西。修复前 `storage.r15.test.ts` 的这一组里不是协议的 id 的 6 条以 `memory …: resolved` 失败（`.review-scratch/r15-storage-fix/final/orig-r15sb3.log`）。

> 依据（第六轮协议处置 D7，存储修复的偏离 1）：`MemoryStorage` 曾照样存下、解析并交出这样的文本，房间对它们的处理只能经由它来测，而真实的存储（`FileStorage`）在房间之前就拒绝了；测试的进程也因解析它们而带上 LIM-46 的缺陷。

> 依据（第七轮评审 R7SB-7）：`MemoryStorage` 曾按条目对象自己的键序存 `JSON.stringify` 的结果，`FileStorage` 把 `rev` 写在最前：`rev` 不在最前的条目，从两个存储读出的对象键序不同，`JSON.stringify` 的结果也不同。房间只按键取值，没有可见的后果；但测试用 `MemoryStorage` 代替 `FileStorage`，两者应当交出同样的东西。

**REQ-S115 放回的行按日志的行读，放回的快照按快照文件读**（`MemoryStorage`，第十轮评审 R10SA-4，第十一轮评审 R11SA-5、R11SB-3）：`MemoryStorage` 存着的快照文本，按 `FileStorage` 读 `snapshot.json` 的规则读（REQ-S27 第 2 步，同一个函数 `snapshotOf`）：含有带反斜杠的键 → 不解析，抛出（REQ-S67）；不是 JSON、不是对象（`null`、数组、数、字符串）、`rev` 不是非负安全整数（`-1`、`1.5`、`"1"`、`null`、`1e400`、2^53、没有）→ 抛出 `corrupt snapshot for <unit>`；不能读回自己 → 抛出（REQ-S64）。`restore` 放回没有 `at` 的副本时也用它读 `rev`；读不出时照收（`at` 记为 `NaN`），`load` 再以同样的消息拒绝（`storage.r11.test.ts` 对评审 B 的 16 段文本断言两个存储、`restore` 给不给 `at`，交出同样的快照或都以同样的消息拒绝）。`MemoryStorage` 存着的每一个条目的文本，都按 `FileStorage` 读日志一行的规则读（REQ-S53，REQ-S27 第 4 步的前三项，同一个函数）：以 `{"rev":<数字>` 加 `,` 或 `}` 开头、整行是 JSON 的对象、解析出的 `rev` 等于行首的那个数并且是非负安全整数，才是条目；否则 `load` 抛出 `corrupt log for <unit> at entry <i>`（`FileStorage` 对同一行是 `… at byte <n>`），不交出任何东西；`saveSnapshot` 删除旧条目时从行首读 rev，读不出时以同样的消息抛出，什么也不改，不去解析整行猜它的 rev。带反斜杠的键（REQ-S67）、读不回（REQ-S64）的检查与 `FileStorage` 的次序相同。`append` 存的行总满足这些规则，所以这只关系到 `restore` 放回的副本（第二个 `"rev"`、`rev` 不在最前、不是 JSON 的行）：对同一段文本，两个存储交出同样的条目，或者都拒绝。选的是"两个存储读法相同"，不是"`restore` 拒绝"：`restore` 放回什么都照收，读的时候才按规则判断，与 `FileStorage` 面对运维放回的文件时一样。读的时候包括第一次写（第十二轮评审 R12SB-3）：`FileStorage` 写一个没有记住的文档之前先装载它（REQ-S27），`MemoryStorage` 对 `restore` 放回、还没有判断过的文档，在第一次 `append`、`saveSnapshot` 时（参数与带反斜杠的键的检查、`failNext…`、看文档在不在之后，接不接得上的检查之前，与 `FileStorage` 隐含的装载在写入次序里的位置相同，第十三轮评审 R13SB-3）先按上面的规则判断整份快照与每一个条目：不是快照、不是条目 → 以 `load` 的消息抛出（`corrupt snapshot for <unit>`；`corrupt log for <unit> at entry <i>`，`FileStorage` 是 `at byte <n>`），什么也不改（不把条目接在坏日志后面，不把坏快照换成好的）；判断过（`load` 过，或者这样写过一次）就不再判断。逐行之外的规则不在其中：条目之间的空缺、条目接不上快照、日志止于快照之前，`FileStorage` 在装载时拒绝或搁置（REQ-S27 第 4 步后两项，REQ-S37），`MemoryStorage` 照样交出，由房间在打开时判断（LIM-100）。

> 依据（第十二轮评审 R12SB-3）：`MemoryStorage` 只在 `load` 时判断放回的文本：不 `load`、直接 `append` 时，14 段坏文本全部成功（条目接在坏日志后面），`saveSnapshot` 把坏快照换成好的，对 5 种坏日志里的 2 种成功；`FileStorage` 对同样的文件都拒绝、什么也不改（评审 B 的 `p7-restore-then-write`，28 个用例全部不同）。
>
> 依据（第十一轮评审 R11SA-5、R11SB-3）：第十轮只统一了条目：放回的快照文本 `null`、`[0]`、`{}`、`rev` 为 `"0"`、`-1`、`0.5` 的，`MemoryStorage` 原样交出（`null` 交出 `null`，像"没有这个文档"），不是 JSON 的抛出 `SyntaxError`，`FileStorage` 对同样的文本都说 `corrupt snapshot`（评审 B 的 `p3`：16 段文本里 11 段一边交出、一边拒绝；不是 JSON 的三段两边都拒绝，消息不同）。
>
> 依据（第十轮评审 R10SA-4）：`MemoryStorage` 曾经直接 `JSON.parse` 放回的文本：带第二个 `"rev"` 的行交出后一个 `rev`，`rev` 不在最前的行照样交出，`FileStorage` 对同样的行报 `corrupt log`；`saveSnapshot` 对不以 `{"rev":` 开头的行解析整行取它的 `rev`。测试用 `MemoryStorage` 代替 `FileStorage`（R7SB-7），两者对同一段文本应当给出同样的结果。

| 方法 | 行为 |
|---|---|
| `load` | 不存在 → `null`；存着的快照文本不是快照（不是 JSON、不是对象、`rev` 不是非负安全整数）→ 抛出 `corrupt snapshot for <unit>`（REQ-S115）；某个条目的文本不是 REQ-S53 所说的条目 → 抛出 `corrupt log for <unit> at entry <i>`（REQ-S115）；存着的快照或某个条目的文本含有带反斜杠的键 → 不解析，抛出（REQ-S67）；存着的快照或某个条目的文本不能读回自己（条目按 `append` 的写法再写一遍比较）→ 抛出（REQ-S64；`restore` 放回的副本也是这样，所以放回的条目要是 `append` 存的样子）；`entries` = rev > 快照 rev 的条目；`tail` = rev ≤ 快照 rev 的条目 |
| `create` | 快照的 `rev` 不是非负安全整数 → 抛出（REQ-S54）；快照的文本含有带反斜杠的键 → 抛出，不保存（REQ-S67）；已存在 → 抛出 `document <unit> exists`；保存快照，`entries = []`，`at = last = 快照 rev` |
| `append` | 条目的 `rev` 不是非负安全整数 → 抛出（REQ-S54）；条目的那一行含有带反斜杠的键 → 抛出 `the entry of <unit> at revision <rev> has a key with a backslash, …`，不保存（REQ-S67）；`failNextAppend` 为真时先清除它并抛出（不保存）；文档不存在 → 抛出 `document <unit> not found`；`restore` 放回、还没有判断过的文档按 REQ-S115 判断，不是快照或条目 → 以 `load` 的消息抛出，不保存；`entry.rev ≠ last + 1` → 抛出 `log gap for <unit>: have <last>, got <rev>`（REQ-S34）；否则保存，`last = entry.rev`，`appends += 1`。次序与消息与 `FileStorage` 的相同（REQ-S25；第十三轮评审 R13SB-3：键曾在最后检查，`log gap` 的消息没有文档名） |
| `saveSnapshot` | 快照的 `rev` 不是非负安全整数 → 抛出（REQ-S54）；快照的文本含有带反斜杠的键 → 抛出，不替换（REQ-S67）；`failNextSnapshot` 为真时先清除它并抛出；文档不存在 → 抛出 `document <unit> not found`；`restore` 放回、还没有判断过的文档按 REQ-S115 判断，不是快照或条目 → 以 `load` 的消息抛出，不替换；快照 rev > `last` → 抛出 `snapshot of <unit> at <rev> is beyond the log, which ends at <last>`（REQ-S36 第 1 点）；快照 rev < `at` → 抛出 `snapshot of <unit> at <rev> is older than the stored one at <at>`（REQ-S54）；删除 rev ≤ 快照 rev − `keepTail` 的条目（rev 从行首读出，不解析整行；`restore` 放回的、不是这样开头的文本不是条目：抛出 `corrupt log for <unit> at entry <i>`，什么也不改，也不解析它，R9SA-4、REQ-S115），替换快照，`at = 快照 rev`。次序与 `FileStorage` 的相同（R13SB-3：键曾在最后检查） |

测试钩子：`keepTail`（默认 `TAIL_KEPT`）、`failNextAppend`、`failNextSnapshot`、`appends`（成功追加次数）、`backup(unit)`（当前状态的副本）、`restore(unit, copy)`（放回副本，模拟从备份恢复；副本没有 `at` 时从快照的文本解析出它的 rev，快照的文本含有带反斜杠的键时不解析：抛出 `the snapshot of <unit> put back has a key with a backslash, …`，不放回，R9SA-4；不是快照的文本照收，`load` 与第一次写按 REQ-S115 拒绝它；放回的条目不在这里检查，`load` 与第一次写按 REQ-S115 读它们）。

## 6. FileStorage

`new FileStorage(root, opts)`：检查选项，递归创建 `root`，取它的真实路径（绝对路径，解开符号链接）作为此后的根目录并记下这个目录的设备号与 inode 号（REQ-S66），再让它和它上面各级目录的名字持久（REQ-S62），失败就抛出。下文的 `root` 指这个真实路径，消息里的路径也是它。

**平台**：`FileStorage` 只支持 POSIX 文件系统（Linux、macOS 的本地文件系统）。不支持 Windows：只含小写字母、数字和 `-` 的 `unit` 原样成为目录名（REQ-S24），`con`、`nul`、`aux`、`prn`、`com1`–`com9`、`lpt1`–`lpt9` 是 Windows 保留的设备名，这些文档建不出来；整理在旧日志的描述符还开着时把新日志改名覆盖它（REQ-S35），Windows 上这样的改名失败，整理将永远失败。网络文件系统和同步盘没有验证过（LIM-27）。见 LIM-39。

| `FileStorageOptions` 字段 | 默认 | 含义 | 可取的值 |
|---|---|---|---|
| `fsync` | `true` | 为 `false` 时跳过所有对文件和目录的 `fsync`（只用于测试）。只有 `false` 关掉它，其他任何值（`0`、`''`、`null`、字符串）都是开（第十四轮评审 B 的疑点 QB5：这个选项不做类型检查，关掉它的只有那一个值） | 任何值；只有 `false` 是关 |
| `compactAboveBytes` | 67 108 864（64 MiB） | 保存快照时日志超过这个字节数就整理（REQ-S35）。`Infinity`：从不整理，保留全部历史（LIM-16） | 0 到 2^53 − 1 的整数，或 `Infinity` |
| `keepTail` | `TAIL_KEPT` | 整理时保留在快照之前的条目数上限，也是 `load` 返回的 `tail` 的条数上限。`Infinity`：只按字节限制 | 0 到 2^53 − 1 的整数，或 `Infinity` |
| `keepTailBytes` | `TAIL_BYTES_KEPT` = 33 554 432（32 MiB） | 同上，按字节：最近的 `keepTail` 条里只保留合计不超过这么多字节的最近若干条（REQ-S35）。应明显小于 `compactAboveBytes`，否则每次快照都重写日志 | 0 到 2^53 − 1 的整数，或 `Infinity` |
| `chunkBytes` | 1 048 576（1 MiB） | 读日志和复制日志时每次读入的字节数（REQ-S38） | 1 到 2^30 的整数 |
| `maxRemembered` | 65 536 | 记住日志末尾的文档个数上限（REQ-S39） | 1 到 2^53 − 1 的整数，或 `Infinity` |
| `onNotice(unit, message)` | 无 | 文档能打开、但运维应当知道的事：日志被搁置（REQ-S37）；日志不见了，补建了一个空的（REQ-S27 第 3 步）。它在它说的事做成之后才被调用（日志已经搁置、新日志已经建出：说的只是真的，第十六轮评审 R16SA-2，REQ-S174），残缺的末行不截（R6SA-4）；它抛出的异常使这一次装载被拒绝，做成的撤回（建出的日志删掉，搁置的日志改回原名），下一次装载遇到同样的情形、再通知一次（撤回本身失败时见 LIM-151）；做成与调用之间没有会失败的步骤，单个故障不使它丢失，例外与进程死在两者之间时见 LIM-171（第十七轮评审 R17SA-1）。装载也可能是 `append`、`saveSnapshot` 隐含的那一次（本实例没有记住该文档时，REQ-S25 第 1 步）：这时它的异常使这次追加或快照被拒绝（追加被拒绝，房间停机，REQ-S4）。它返回的值不被等待，按 REQ-S30 的方式观察（REQ-S111）：所以它返回的 promise 被拒绝时（例如一个 `async` 的 `onNotice` 抛出），装载照常兑现、什么也不撤回，下一次装载不再告诉，那个通知丢了（第十八轮评审 A 的疑点 QA2，LIM-171 (5)；要下一次再告诉，就同步地抛出）。它作为函数被调用（`this` 是 `undefined`，与 Hub 的 `onError` 相同，REQ-S158），不能同步地调用同一个存储（第十四轮评审 A 的疑点 QA4：那时外面的调用还没有做完，记住的东西与它交出的东西对不上；要用存储就在它返回之后，例如 `queueMicrotask`、`setImmediate`；第十七轮评审 A 的疑点 QA2：调用了的，补建日志的那次装载以 REQ-S27 第 3 步的 `was read or written by another call of this storage while this load told the operator` 失败，里面那次调用照常；搁置日志的那次装载照常返回，里面那次是追加时它记下的记录与盘上不符，下一次写入按 REQ-S36 拒绝该文档，房间重新装载，什么也不丢） | 函数；不是函数时构造函数抛出 `TypeError`，消息以 `FileStorage: onNotice must be a function` 开头 |

数值选项给了不在"可取的值"里的值（`NaN`、负数、非整数、大于 2^53 − 1 的有限数、字符串、`null` 等）时，构造函数抛出 `RangeError`，消息以 `FileStorage: <选项名> must be` 开头，给的值由 05 REQ-P53 的 `shownValue` 写（收尾修正，与 REQ-S55 相同）；`undefined` 等同于没有给。选项本身不是对象（`null`、数、字符串、布尔值、函数）时，构造函数在做任何事之前抛出 `TypeError` `FileStorage: the options must be an object, got <null 或类型>`，根目录也不建；不给（`undefined`）等同于 `{}`（REQ-S55；第十三轮评审 B 的疑点 QB4：`null` 曾以读属性的 `TypeError` 失败，数、字符串、`true` 被默默接受）。

**REQ-S158 FileStorage 的选项只读一次**（第十四轮评审 R14SB-3）：`new FileStorage(root, opts)` 把每个选项（`fsync`、`onNotice` 也在内）各读一次，此后只用读到的这些值，与 Hub 的选项相同（REQ-S128）：构造之后对 `opts` 的改动（把 `fsync` 改成 `false`，几个存储共用的一个选项对象被改动，getter 之后给出别的值）不改变存储的任何行为。`onNotice` 以读到的那个函数、作为函数调用（`this` 为 `undefined`）。

> 依据（R14SB-3）：存储曾经留着选项对象，每次用到时再读 `fsync` 与 `onNotice`：构造之后把 `fsync` 改成 `false`（或共用的选项对象被别处改动）使存储悄悄不再 `fsync`；`onNotice` 之后被改成不是函数的值，使需要通知的装载以 `TypeError` 失败。构造函数检查过的不是之后用到的。

> 依据（R6SB-4）：计数和字节数曾经接受任何 ≥ 0 的数（`keepTailBytes` 甚至接受 `0.5`），与 Hub 和传输的选项（安全整数）不一致；大于 2^53 的有限数在加减时不再精确。现在三处都是安全整数，计数另外可以是 `Infinity`。

> 依据（R4S-4）：选项曾经原样使用。`keepTail: Infinity`（"保留全部历史"的自然写法）让整理在分配一个 `Infinity` 长的数组时抛出 `RangeError`，此后每次保存快照都失败；`maxOpenLogs: NaN` 让每次追加都失败。整理现在不为每个保留的条目占用内存（REQ-S35），所以多大的 `keepTail` 都可以。

**REQ-S111 通知处理函数结束不了进程**（第十轮评审 R10SB-1）：`onNotice` 返回的值是 thenable（`async` 函数返回的 promise，另一个 realm 的 promise，自己写的 `then`）时，存储按 REQ-S30 的规则观察它（取 `then`、调用它时抛出的异常被接住，`then` 返回的 promise 也挂上拒绝处理：第十一轮评审 R11SA-2，`then` 写成 `async` 方法的 thenable 曾以退出码 1 结束进程），它的拒绝被有意丢弃：通知已经发出，装载照常进行（它不等这个 promise），存储没有别的地方可以报告；运维自己的处理函数要报告它的失败，就在函数里面接住。所以没有无人处理的拒绝留下来，Node 默认的 `--unhandled-rejections=throw` 不会因此结束进程（第十二轮：对 REQ-S30 的每一种自然的形状，`thenable.r12.test.ts`）。同步抛出的异常照旧使这一次装载被拒绝（上表）；REQ-S139 的通知（临时文件的名字上删不掉的东西、整理失败）不同：它们在存储已经改动之后发出，抛出的异常与被拒绝的 promise 一样被丢弃，不改变这次调用的结果。

> 依据（第十轮评审 R10SB-1，评审 B 的 `x4-notice-async.ts`）：通知处理函数自然的写法是 `async (unit, message) => { await log.write(…) }`；日志服务不可用时它返回的 promise 被拒绝，没有人处理它，装载完成之后进程以代码 1 退出，同一进程里所有文档的房间随之消失。Hub、`onError`、`verify` 早就这样观察 thenable（REQ-S30，第五轮评审 R5SA-5），存储的这一个回调漏了。

FileStorage 为每个在本实例里装载、创建或写过的文档记住一条记录（下称"记住的日志"），其中没有文件描述符：

- `last`：日志最后一个条目的 rev，没有快照之后的条目时是快照 rev；
- `floor`：文件里第一个条目的 rev − 1，文件为空时等于 `last`。比它更早的快照无法与日志衔接；
- `size`：本实例上一次操作之后 `log.jsonl` 的字节数；
- `dev`、`ino`、`mtimeNs`：那时 `log.jsonl` 所在的设备号、它的 inode 号、它的修改时间（纳秒）；
- `snap`：已存快照的 rev（REQ-S54）；
- `unsynced`：文档目录里的一次改名之后，对目录的 `fsync` 失败了、还没有补做（REQ-S51）。

核对失败的文档，记住的不是日志，而是"它被拒绝了"和当时的消息（REQ-S52）。

没有记录的文档在下一次 `append` 或 `saveSnapshot` 时先从磁盘读出（与 `load` 相同的步骤，REQ-S27）；被拒绝的文档不读，直接拒绝（REQ-S52）。"忘掉"一个文档指删除这条记录（或拒绝）。`load`、`create`、`append`、`saveSnapshot` 虽然返回 promise，内部全部同步完成：从查到记录到用完它之间不让出执行权。

**REQ-S24 布局**：每个文档一个目录 `<root>/<目录名>/`，其中：
- `snapshot.json`：一个 `StoredSnapshot` 的 JSON；
- `log.jsonl`：每行一个 `Entry` 的 JSON，以 `\n` 结尾，按 rev 升序、连续。快照之前的条目留在文件里，直到整理（REQ-S35）删掉较早的那些。
- 写新文件时的临时文件：`snapshot.json.tmp`（创建、保存快照时）、`log.jsonl.tmp`（整理时）。写入失败时删除（REQ-S26），崩溃留下的由下一次装载删除（REQ-S27 第 7 步）。
- `log.jsonl.before-<rev>`：被搁置的旧日志（REQ-S37），不再被读取。

`unit` 必须是字符串并匹配 `^[\w.-]{1,128}$`，否则每个方法都抛出 `invalid document id`（`MemoryStorage` 只对不是协议的 id 的值这样，协议的 id 它都收，§5、LIM-100，第十五轮评审 R15SB-3）。目录名由 `unit` 逐字符得到：小写字母、数字、`-` 不变；大写字母写成 `_` 加它的小写（`A` → `_a`）；`_` 写成 `__`；`.` 写成 `_-`。所以目录名只含 `a–z`、`0–9`、`_`、`-`，不同的 `unit` 得到不同的目录名，在不区分大小写的文件系统上也是如此；没有哪个 `unit` 的目录名是 `.`、`..` 或含路径分隔符。目录名超过 255 个字符时（只可能是 128 个字符、且没有一个是小写字母、数字或 `-` 的 `unit`）同样抛出 `invalid document id`。没有文件锁：一个文档只能由一个进程打开（LIM-10）。

> 依据（R4S-2）：目录名曾经就是 `unit`。在不区分大小写的文件系统上（macOS 的默认设置、Windows），`Secret-Doc` 与 `secret-doc` 落在同一个目录：一个只被授权访问 `secret-doc` 的客户端拿到的是 `Secret-Doc` 的内容，而协议和 `MemoryStorage` 把它们当作两个文档。转义之后目录名里没有大写字母，文件系统怎样比较大小写都不影响；`.` 被转义之后，`.`、`..` 不再需要单独拒绝。只含小写字母、数字和 `-` 的 `unit`，目录名就是它自己。这个编码从本版起使用；此前没有发布过的版本。

**REQ-S50 查不到不等于不存在**：`FileStorage` 判断 `snapshot.json`、`log.jsonl`、根目录、临时文件的名字在不在时（REQ-S26 第 1 步，REQ-S27 第 2、3 步，REQ-S63、REQ-S66、REQ-S113），只有 `ENOENT`（以及路径中间某一段不是目录的 `ENOTDIR`）算"不在"；其他任何错误（`EIO`、`EACCES`、`ESTALE`……）原样抛出，这次调用失败（Hub 回答非致命的 `INTERNAL`，LIM-26）。

> 依据：Node 的 `existsSync` 对 `stat` 的任何错误都回答"不存在"，存储曾经用它判断。装载时对 `log.jsonl` 的一次查询失败，曾经让日志被一个空文件覆盖，快照之后已确认的提交全部消失；对 `snapshot.json` 的查询连续失败两次、Hub 又配置了 `create` 时，整个文档被一个 rev 0 的新文档覆盖；文档目录不可搜索（权限）时，客户端得到致命的 `NOT_FOUND`（R5SB-1）。

**REQ-S36 只接着自己留下的状态写**：

1. （`MemoryStorage` 与 `FileStorage`）`saveSnapshot` 拒绝 rev 大于 `last` 的快照：`snapshot of <unit> at <rev> is beyond the log, which ends at <last>`。
2. `FileStorage` 的 `append` 和 `saveSnapshot` 在写任何东西之前（看过根目录之后，REQ-S90）打开 `log.jsonl`（`append` 以只写、追加、不创建的方式；`saveSnapshot` 以只读方式；都不跟随符号链接，`O_NOFOLLOW`，REQ-S148；都不等待，`O_NONBLOCK`，REQ-S157），并对打开的这个描述符 `fstat`，与记住的日志比较（下称"核对"）：
   - 打不开（`ENOENT`、`ENOTDIR`；名字上是一个符号链接，`ELOOP`，即使它指向的正是那个文件，REQ-S148；第十四轮评审 R14SA-2：打开失败、而名字上是一个不是普通文件的东西，例如套接字的 `EOPNOTSUPP`、目录的 `EISDIR`、没有人读的 FIFO 的 `ENXIO`，REQ-S157），或者 `dev`、`ino` 与记住的不同（目录或文件被替换、删除；名字上换成了打得开的 FIFO 或目录）→ 拒绝该文档（REQ-S52），抛出 `the log of <unit> was replaced or removed since this storage last wrote it`；
   - 字节数不等于 `size`，或者修改时间不等于 `mtimeNs`（被原地覆盖、截短，或被另一个写者追加过）→ 拒绝该文档（REQ-S52），抛出 `the log of <unit> was changed by somebody else: …`；
   - 其他打开失败（例如描述符用尽 `EMFILE`、`ENFILE`，内存不足，被信号打断，没有权限），而名字上是一个普通文件（失败之后对这个名字 `lstat` 一次，REQ-S157），或者对打开的描述符 `fstat` 失败 → 只有这一次调用失败，抛出原异常，不带 REQ-S57 的标记；记住的日志不变，不拒绝该文档。文件没有被看到，看不出它被别人动过（R6SA-3）。

   核对通过之后，这次调用的读写都经过这个描述符；调用结束前关闭它（REQ-S39）。
3. `FileStorage` 的 `saveSnapshot` 拒绝 rev 小于 `floor` 的快照：`snapshot of <unit> at <rev> is before the log, which starts after <floor>`。

被拒绝的调用不写入任何东西。第 2 点之后，该文档在下一次 `load`（或 `create`）之前不再接受 `append` 和 `saveSnapshot`（REQ-S52）；`load` 以磁盘上那时的内容为准。本实例自己对日志做的事（追加、截掉残缺的末行、整理）之后，记录随之更新，不会被当作别人的改动。

> 依据：房间运行时，运维把文档目录换成了一份备份（删除目录再复制回来）。存储仍向它打开着的、已被删除的旧文件追加，提交照常被确认，却不在任何人能看到的文件里；房间的下一个快照又覆盖了恢复出来的快照。重新打开后已确认的提交丢失，再提交一次日志就出现缺口，文档从此打不开（R3P-6）。第二轮的修复只在 `load` 时忘掉描述符，只对"房间已经停下"的情形有效（R2P-11）。现在追加失败，房间按 REQ-S4 停机，下一个 `hello` 重新装载磁盘上的内容。字节数和修改时间的核对还挡住同一文件被 `cp` 原地覆盖的恢复方式，以及第二个写者（LIM-10）：它在两个进程各自的 `last` 都还"对"的时候就被发现。第 1、3 点：与日志不衔接的快照一旦写下，文档在下一次装载时打不开。
>
> 第三轮的做法是一直开着日志的描述符，用它与 `log.jsonl` 这个名字比较。描述符因此要有上限（当时的 `maxOpenLogs`，256），而被放开的文档在 `await this.load(unit)` 与使用之间可能再被别的文档挤掉：`append` 抛出 `TypeError`，记录表里留下一个空项，`close()` 也随之抛出；超过上限的文档每次写入都要重读整份日志（R4S-1）。现在不留描述符，每次调用打开一次并对打开的那个文件核对，所以核对的和写入的仍是同一个文件。没有了一直开着的描述符，被删掉的旧日志的 inode 号可能被新文件重用，`dev`、`ino` 单独不再足以认出"换了一个文件"，所以加上修改时间。检测不到的情形见 LIM-27（10）。

**REQ-S52 被拒绝的文档**：REQ-S36 第 2 点的核对失败（日志不见了、被替换、被别人改过），或者整理在改名之前发现旧日志被别人改过（REQ-S35 第 3 步）时，`FileStorage` 不只是忘掉该文档，而是记住"它被拒绝了"：此后对该文档的每一次 `append`、`saveSnapshot` 都被拒绝，消息是当初的消息加上 `(no write is taken before the document is loaded again)`，不读也不写磁盘；直到对该文档调用 `load`，或者一次走到写入那一步的 `create`（REQ-S26 第 3 步）。拒绝与记录一样占 `maxRemembered` 的名额（REQ-S39）。发现被改动的那次拒绝和此后的每一次拒绝都带 REQ-S57 的标记（自有属性 `reload: true`）；发现改动的那次调用以这个拒绝结束，之后关闭描述符失败也一样（第十六轮评审 R16SA-3、R16SB-2，REQ-S174：曾以关闭的异常结束，不带标记，房间要到下一次写入才知道要重新装载）；别的失败（REQ-S36 第 2 点第三项、写入或 `fsync` 失败、隐含的装载失败）都不带。

> 依据：被拒绝的若是 `saveSnapshot`，房间按 REQ-S10 只报告错误、继续运行。存储曾经在这时忘掉该文档，下一次 `append` 先从磁盘读出：目录被换成另一段恰好同样长的历史时，提交被确认并接在那段历史后面，下一次装载报 `history hash mismatch`，文档打不开（R5SA-3、R5SB-2）。现在下一次追加也被拒绝，房间停机，下一个 `hello` 重新装载磁盘上的内容，这正是 LIM-27 说的结果。
>
> 拒绝曾经只在装载时解除，而 REQ-S44 第 5 点的探测只写快照，快照被拒绝不使房间停机：已经失败三次、走到探测的变更集遇上被拒绝的文档，之后的每次重试都被"存储不可用"送走，只要别的连接让房间留在内存里就永远如此（R6SA-3）。现在拒绝带 REQ-S57 的标记，房间见到它就停机，下一个 `hello` 重新装载。描述符用尽这样的瞬时失败曾经也拒绝该文档；它说明不了文件被动过，现在只让那一次调用失败，房间按普通的失败处理（REQ-S44）。

**REQ-S25 追加**：`append(unit, entry)`：
1. 检查 `unit` 和 `entry.rev`（REQ-S54）；这个条目的那一行（第 4 步）含有带反斜杠的键 → 抛出 `the entry of <unit> at revision <rev> has a key with a backslash, which this storage would not read back (REQ-S67, LIM-50); nothing is written`（REQ-S67）。该文档被拒绝（REQ-S52）→ 抛出。本实例没有记住该文档的日志（从未装载或创建，上一次追加失败，或因 REQ-S39 被忘掉）时，先从磁盘读出（REQ-S27，其中会截掉残缺的末行）；文档不存在 → 抛出 `document <unit> not found`。记住着该文档时先看根目录（REQ-S90）。记录说目录待同步（REQ-S51）→ 先对目录 `fsync`，失败就抛出。
2. 核对并打开日志（REQ-S36 第 2 点）。
3. `entry.rev ≠ last + 1` → 抛出 `log gap for <unit>: have <last>, got <rev>`，不写入（REQ-S34）。
4. 写入这个条目的一行（REQ-S53：以 `{"rev":<rev>` 开头，其余字段按对象里的顺序跟在后面，以 `\n` 结尾）的全部字节（`writeSync` 可能只写入一部分，循环直到写完；某一次写入 0 字节而没有报错 → 抛出 `a write of <n> bytes took none of them`）；`fsync`；`fstat` 取新的修改时间；`last = entry.rev`，`size` 加上写入的字节数，`mtimeNs` 更新；关闭描述符；resolve。
5. 第 4 步的写入、`fsync` 或 `fstat` 抛异常时：把文件截回 `size`（截断本身的异常被忽略）；忘掉该文档；关闭描述符；再抛出原异常。下一次追加因此先重新读一遍日志：截断成功时这一条不在；截断失败时，完整的一行被当作已追加，残缺的一行被截掉。

> 依据：`writeSync` 的返回值曾被忽略，短写（例如磁盘写满）之后 `append` 照常 resolve，文件里是半行，之后的追加接在半行后面，下一次 `load` 在文件中间遇到坏行，文档无法打开。截断失败时，与其猜测文件里有什么，不如重新读出来（REQ-S21）。写入 0 字节而不报错的写曾被无限重试（第四轮评审的疑点 Q2）。日志以追加方式打开，所以即使有第二个写者（LIM-10），已写下的行也不会被覆盖。

**REQ-S26 原子替换与创建**：`saveSnapshot` 和整理以"写临时文件 → `fsync` → `rename` 覆盖目标 → 对所在目录 `fsync`"的方式写文件；`create` 的快照以"写临时文件 → `fsync` → `link` 到 `snapshot.json`（这个名字已经在时失败，不覆盖）→ 删除临时文件的名字 → 对目录 `fsync`"的方式写下（REQ-S97；要求文件系统支持硬链接，LIM-89）。改名或链接之前的任何一步失败时，先关闭临时文件的描述符（还开着时；只关一次），再尽力删除临时文件（关闭与删除本身的失败都被丢弃，抛出的是原来的异常，第十六轮评审 R16SB-1，REQ-S174：关闭的异常曾顶替它，临时文件也没删；留下的由下一次装载删除，REQ-S27 第 7 步）。临时文件总是新建的（REQ-S113）：名字上已经有东西时（崩溃的残留；`create` 链接之后没能删掉临时文件的名字时，那是快照的第二个名字），先删掉这个名字，再以排他的方式（`O_CREAT | O_EXCL`）建一个新的；这个名字上到那时又有了东西，就什么也不写、不截断、不删，这次调用失败。从不打开已有的文件写进去（第九轮评审 A 的 p4 在修复后的代码上发现：以截断方式打开那个名字，截断、改写的是快照本身；第十轮评审 R10SA-2：查名字和删名字落在换上的目录里时，原来的目录里那个名字上仍是快照，以截断方式打开它，同样改写的是快照本身）。整理的临时文件也这样（R10SA-3）。临时文件建出之后立即取它的设备号、inode 号；此后（写、`fsync` 失败也好，改名之前的检查失败也好，`create` 链接之后删除临时文件的名字也好）只在那个名字上仍是这个文件时才删：根目录在这期间被换掉时，那个名字上的是换上的目录里的文件，不动它（REQ-S66，第九轮评审 QA5），建出的那个留在原来的根目录里，由下一次装载删除。改名之后对目录的 `fsync` 失败时按 REQ-S51 处理。`saveSnapshot` 的快照改名报告失败、其实已经做成时（网络文件系统重发了请求，第一次做成、第二次报告 `ENOENT`），`saveSnapshot` 以改名的异常被拒绝，盘上已是新快照（第十七轮评审 A 的疑点 QA3，按现状定下）：无害，房间把这个快照算作没存下（只是更保守），日志没有整理，什么也不丢，下一个快照照常覆盖它，装载读的是名字上的那个；整理的改名不同（REQ-S149：那里记录必须描述盘上的日志）。`create`：
1. 检查快照的 rev（REQ-S54）；快照的文本含有带反斜杠的键 → 抛出 `the snapshot of <unit> has a key with a backslash, which this storage would not read back (REQ-S67, LIM-50); nothing is written`（REQ-S67）。`snapshot.json` 存在（按 REQ-S50 判断，查询失败就抛出那个异常）→ 抛出 `document <unit> exists`。文档目录是一个符号链接（在这之前看）、`snapshot.json` 上是一个悬空的符号链接（在这之后看）→ 抛出，什么也不建（REQ-S148）。
2. 有日志却没有快照：`log.jsonl` 非空 → 抛出 `document <unit> has a log but no snapshot; refusing to overwrite it`，什么也不改。`log.jsonl` 上不是普通文件（FIFO、套接字、目录、设备；符号链接见 REQ-S138）→ 抛出 `<a FIFO (named pipe) | a socket | a directory | a device | something that is no file> is at <path>, where the log of <unit> is made: it is no regular file, and is neither read nor written; nothing is made (REQ-S113, LIM-114)`，什么也不建（REQ-S157；第十四轮评审 R14SA-2：FIFO 曾被当作创建途中崩溃留下的空日志，建出的文档在第一次追加时使整个进程停住）。这一点在第 3 步打开日志之后对打开的那个文件判断，不先按路径查一次（第十轮起：按路径的那次查看可能看的是换上的目录，而打开之后的判断总要做，先查一次在磁盘上看不出任何不同；变异体 F8、F88 因此退役）。空的 `log.jsonl`、没有 `snapshot.json` 是创建途中崩溃留下的，照常创建（R5SB-7）。
3. 忘掉此前对同名文档记住的任何东西（包括拒绝，REQ-S52），所以中途失败的 `create` 什么也不留下，下一次调用从磁盘读出；先看根目录（不在了 → 抛出，不重建，REQ-S63；不是构造时的那个目录 → 抛出，REQ-S66）；文档目录不在时创建它，只建这一级（已经在的目录是创建途中崩溃留下的，照用），再看一次根目录（REQ-S90：换掉了就抛出；刚建的目录留在 `mkdir` 建它的地方，不删：那可能是原来的根目录，下一次 `create` 照用它，也可能是换上的目录，那里多一个空目录，看不出是哪一个，第九轮评审 R9SA-3）；以读写、创建、不截断的方式打开 `log.jsonl`（REQ-S97：不改名覆盖，也不截断），对打开的描述符 `fstat`，记下是哪个文件：它非空 → 抛出第 2 步的消息，什么也不改；它是本实例记住的另一个文档的日志（一个空的、做了第二个名字的日志）→ 抛出，什么也不改（REQ-S137）；对它 `fsync`；再看根目录（`fsync` 可能要一会儿，第九轮评审 QA5）；把快照写进新建的 `snapshot.json.tmp`（REQ-S113）、`fsync`，看根目录，比对路径上的临时文件就是写下的那个、路径上的 `log.jsonl` 就是上面打开的那个（REQ-S97、REQ-S116：打开的日志若在换上的目录里，它不是这个文档的日志，快照不放到原来的目录里去），再把它链接到 `snapshot.json`：这个名字已经在了 → 抛出 `document <unit> exists`，什么也不覆盖；看根目录（链接本身可能要一会儿，QA5），删除临时文件的名字（只在那个名字上仍是写下的快照时，REQ-S26；删不掉时失败被忽略，那个名字是快照的第二个名字，下一次装载删它，下一次写临时文件之前也先删它）；对文档目录、`root` 各 `fsync`（让新文件和新目录的目录项持久）；看根目录，比对 `snapshot.json`、`log.jsonl` 是写下的那两个文件（REQ-S90、REQ-S97）；记住日志：`last = floor = snap = 快照 rev`，`size = 0`，`dev`、`ino`、`mtimeNs` 取自打开的 `log.jsonl`。

`saveSnapshot`：检查快照的 rev（REQ-S54）和带反斜杠的键（与 `create` 第 1 步相同，REQ-S67）；被拒绝的文档 → 抛出（REQ-S52）；没有记住该文档的日志时先从磁盘读出（文档不存在 → 抛出 `document <unit> not found`），记住着时先看根目录（REQ-S90）；目录待同步时先对目录 `fsync`（REQ-S51）；核对，并检查快照与日志、与已存快照的关系（REQ-S36 第 1、3 点，REQ-S54）；原子地替换 `snapshot.json`（写临时文件之前看根目录：目录待同步时的 `fsync` 可能要一会儿，第九轮评审 QA5；改名到位之前看根目录、比对路径上的临时文件就是写下的那个，REQ-S90、REQ-S97；改名之后记录的 `snap` 就是新的 rev；再看根目录、比对 `snapshot.json` 是写下的那个文件，改名做在了别的目录里时拒绝该文档，带 REQ-S57 的标记，REQ-S97；对目录的 `fsync` 失败时记下目录待同步，REQ-S51）；然后按 REQ-S35 决定是否整理；关闭核对时打开的描述符。

> 依据：没有目录 `fsync` 时，断电后 `rename` 和新目录是否持久取决于文件系统，REQ-S20 的"resolve 时已持久"不成立。若断电丢失了 `snapshot.json` 的目录项而日志里已有提交，下一个 `hello` 会因"文档不存在"再次 `create`，曾经会把日志换成空文件，丢掉已确认的历史；第 2 点让这种情况成为一个错误而不是静默的覆盖。这些 `fsync` 各自缺一不可，由崩溃点测试固定（`storage.crash.test.ts`，R4S-7）：在每两次改变磁盘的调用之间"崩溃"，按"未 `fsync` 的数据和目录项可能丢失"的模型生成磁盘状态，检查已确认的创建、追加和快照都还在。

**REQ-S113 临时文件总是新建的；存储打开的每一个文件**（第十轮评审 R10SA-2、R10SA-3）：`create`、`saveSnapshot` 的 `snapshot.json.tmp` 与整理的 `log.jsonl.tmp` 由同一段代码建出：先删掉这个名字上的东西，不跟随符号链接（REQ-S119；没有东西时什么也不做，是目录时不删、这次调用失败，别的删不掉的情形抛出，这次调用失败，什么也没写）；再以只写、创建、排他的方式（`O_WRONLY | O_CREAT | O_EXCL`）打开。这个名字上那时有东西（`EEXIST`：删落在了一个换上、又换回来的目录里，原来那个还在；这期间别人放了一个）→ 抛出 `a file is at <path> after all (the storage root replaced while it was looked for, and put back?); nothing is changed (REQ-S97, REQ-S113, LIM-27)`：那个名字上的东西不写、不截断、不删；只有这次调用失败，不拒绝该文档，不带 REQ-S57 的标记（没有读到、也没有改动别人的东西；下一次调用再删一次这个名字）；整理这样失败时新快照已经就位（REQ-S35）。补建、搁置之后的日志同样排他地建（REQ-S27 第 3 步，REQ-S37）。所以存储只往两种文件里写：这次调用刚建出的文件，和与记住的或刚读到的身份比对过的日志。`storage.ts` 里的每一次 `open`：

| 打开的是 | 方式 | 为什么不会写进别的文件 |
|---|---|---|
| 临时文件（REQ-S26），补建、搁置之后的日志（REQ-S27 第 3 步，REQ-S37） | 创建、排他 | 只建新文件；名字上有东西就失败 |
| 记住的文档的日志（`append`、`saveSnapshot`，REQ-S36 第 2 点） | 只写、追加，或只读；不跟随符号链接（REQ-S148）；不等待（`O_NONBLOCK`，REQ-S157）；不创建、不截断 | 打开之后先 `fstat`，与记住的设备号、inode 号、长度、修改时间比对，不同就拒绝该文档，什么也不写；名字上换成了不是普通文件的东西（打开失败也好，打得开也好）同样拒绝该文档 |
| 装载时的 `snapshot.json` | 只读；不跟随符号链接（REQ-S148）；不等待（REQ-S157） | 不写；打开之后先 `fstat`，不是普通文件就不读，装载失败（REQ-S157） |
| 装载时的 `log.jsonl` | 读写；不跟随符号链接（REQ-S148）；不等待（REQ-S157）；不创建、不截断 | 只截掉残缺的末行，在比对过它仍是路径上的那个文件之后（REQ-S27 第 5 步，REQ-S97）；打开之后先 `fstat`，不是普通文件就不读，装载失败（REQ-S157） |
| `create` 的 `log.jsonl` | 读写、创建、不跟随符号链接（`O_NOFOLLOW`，REQ-S138）、不等待（REQ-S157）；不截断 | 不经它写任何字节（只 `fsync`）；非空就拒绝；是符号链接就拒绝；不是普通文件就拒绝（REQ-S26 第 2 步）；快照链接之前比对它仍是路径上的那个（REQ-S116） |
| 文档目录、`root`、构造时 `root` 之上的各级目录（为了对目录 `fsync`，REQ-S51、REQ-S62） | 只读、不等待、只开目录（`O_RDONLY \| O_NONBLOCK \| O_DIRECTORY`，REQ-S157） | 不写；那时名字上不是目录 → `ENOTDIR`，这次调用失败 |

截断（`ftruncate`）只用在这些描述符上：`append` 失败之后把核对过的日志截回原长（REQ-S25 第 5 步），装载截掉残缺的末行。剩下的（LIM-27 (b)）：删名字、建文件都按路径，落进换上的目录时，那个目录里的临时文件名字被删、或者多一个新建的临时文件；原来的根目录里没有文件被写进、被截断。本机线程 CPU 时间（评审者 A 的 p5 在修复后的重跑，`.review-scratch/r10-storage-fix/a-p5-after.log`，负载约 3）：从看根目录到排他地建出临时文件，中位数 13–14 µs，p90 17–20 µs，最长 24 µs；负载 15–17 时评审者 A 量到中位数 69 µs、p90 173 µs、最长 214 µs（`saveSnapshot` 加整理；第十一轮疑点 QA4，`.review-scratch/r11-storage-a/p5-windows.log`；那时这一段里还有一次按路径的 `stat`，第十一轮起换成了 `unlink`）。这一段的长短不再关系到原来根目录里的文件：它多长都只决定换上的目录里多删或多建一个临时文件，所以数字只作参考，没有在空闲的机器上重量。

**REQ-S157 存储按名字打开的东西，作为一条性质**（第十四轮评审 R14SA-2，A 的疑点 QA3）：`FileStorage` 内部是同步的（§6），一次永远等待的 `open(2)` 停住的是整个进程（每个房间、连接、定时器）。所以存储按名字打开的每一样东西都不等待，打开之后看清是什么：

1. 文件（装载的 `snapshot.json`、`log.jsonl`，`create` 的 `log.jsonl`，记住的文档的 `append`、`saveSnapshot` 的 `log.jsonl`；REQ-S113 的表）以 `O_NONBLOCK` 打开（对普通文件没有作用；FIFO 不再等另一端），打开之后对描述符 `fstat`，不是普通文件就关掉，不读不写。打开本身失败时（套接字：macOS 上 `EOPNOTSUPP`，Linux 上 `ENXIO`；以写的方式打开目录 `EISDIR`；以写的方式打开没有人读的 FIFO `ENXIO`），对这个名字 `lstat` 一次：不是普通文件的，按第 3 点处理；是普通文件的（描述符用尽等），抛出原异常（REQ-S36 第 2 点，R6SA-3）；没有东西的，按 REQ-S50。
2. 目录（文档目录、`root`、构造时 `root` 之上的各级，为了对它们 `fsync`，REQ-S51、REQ-S62）以 `O_RDONLY | O_NONBLOCK | O_DIRECTORY` 打开：看过之后、打开之前名字上换成了不是目录的东西（FIFO 等）→ 打开以 `ENOTDIR` 失败，这次调用失败，抛出那个异常（装载、`create` 不带 REQ-S57 的标记；目录待同步的文档，每一次写入都先这样失败，直到同步做成，REQ-S51）。
3. 文件的名字上不是普通文件时：装载（也是写入隐含的那一次）→ 抛出 `<what> is at <path>, the <snapshot | log> of <unit>: it is no regular file, and is neither read nor written; the document is not loaded (REQ-S113, LIM-114)`，不带标记，什么也不改、不记住；`create` → REQ-S26 第 2 步的消息，什么也不建；记住的文档的写入 → 拒绝该文档（REQ-S52，REQ-S36 第 2 点的 `replaced or removed`，带标记）。`<what>` 是 `a FIFO (named pipe)`、`a socket`、`a directory`、`a device`、`something that is no file` 之一；名字上是符号链接的，仍是 REQ-S148、REQ-S138 的消息：装载打开时以 `ELOOP` 以外的错误失败（例如恰在那一次描述符用尽，`EMFILE`）、之后 `lstat` 看到符号链接的也是（第十五轮评审 A 的疑点 QA3：曾是本点 `a symbolic link is at … it is no regular file …` 的那一句；原来的异常是它的 `cause`）。
4. 临时文件以 `O_CREAT | O_EXCL` 建（REQ-S113），从不打开已有的东西：名字上原有的东西（FIFO、套接字、指向 FIFO 的链接）先被删掉名字（REQ-S119），目录不删（这次调用失败）。
5. 别的名字：文档目录的名字上是 FIFO、套接字或普通文件时，路径中间那一段不是目录（`ENOTDIR`），按 REQ-S50 是"没有这个文档"：装载交出 `null`，`create` 打开日志时以 `ENOTDIR` 失败、什么也不建，记住的文档的写入拒绝该文档（打不开日志）。`snapshot.json` 上是目录时，`saveSnapshot` 的改名以 `EISDIR` 失败（每一次，直到运维拿走它）。装载把止于快照之前的日志搁置到的名字（`log.jsonl.before-<rev>`，REQ-S37）上是目录时，换用 `.1` 到 `.15` 里第一个上面不是目录的；16 个都是目录时装载以 REQ-S37 的那一句失败，在告诉运维之前（第十五轮评审 R15SA-3：曾经每次装载都告诉运维"移到了 `log.jsonl.before-<rev>`"，接着改名以裸的 `EISDIR` 失败，日志从不搁置）；上面是别的东西的被改名换掉（REQ-S37）。`root` 的名字上不是目录时构造函数以 `EEXIST` 失败。

代价：装载对两个文件各多一次 `fstat`（本机线程 CPU 每次约 0.5 µs；`O_NONBLOCK`、`O_DIRECTORY` 量不出差别，`.review-scratch/r14-storage-fix/exp/fstat-cost.log`）；`create`、`append`、`saveSnapshot` 不多一次系统调用（只多一个标志位，对 `create` 打开的日志多看一次已有的 `fstat` 的结果）；只有打开失败时多一次 `lstat`。`storage.open.r14.test.ts` 把这些名字（文档目录、`snapshot.json`、`log.jsonl`、两个临时名字、`root`）× 运维不需要特权就能放上去的东西（FIFO、套接字、目录或普通文件、指向 FIFO 的符号链接）× 每一种调用（装载、`create`、`append`、`saveSnapshot`、带整理的 `saveSnapshot`、没有记住时隐含装载的写入、构造），再加 15 个"看过之后、打开之前换上 FIFO"的窗口（`root` 之上的一级、`root`、文档目录、`snapshot.json`、`log.jsonl`、两个临时名字，在装载、`create`、`append`、`saveSnapshot`、整理、目录待同步的写入里），一共 145 种，每种在子进程里跑，带心跳：每一种都以一次调用结束（兑现、失败或拒绝该文档），结果如上；没有一种停住或退出进程。字符设备要特权才能建（`mknod`），不在表里；对它的检查与对其他不是普通文件的东西相同（第 1 点的 `fstat`）。剩下的见 LIM-114。

> 依据（R14SA-2、QA3）：这些打开曾经都不带 `O_NONBLOCK`，也不看打开的是什么。`snapshot.json` 是 FIFO 时的装载、记住的文档的 `log.jsonl` 换成 FIFO 之后的追加与快照里，`open(2)` 等写者（或读者）永远等下去，整个进程无声地停住，重启之后装载那个文档又停住；`create` 把 `log.jsonl` 上的 FIFO 当作空日志建出文档，第一次追加就停住；对目录的 `fsync` 先按名字打开它，看过之后换上的 FIFO 同样使它停住。旧代码上这张表的 145 种情形里 18 种停住；套接字、目录在别的几种里以 `Unknown system error -102`、`EISDIR`、`ESPIPE` 这样的消息失败，记住的文档的日志上换成目录、套接字时只是这一次调用失败，不拒绝该文档。

**REQ-S119 临时文件的名字上的东西不跟随地删掉**（第十一轮评审 R11SA-3，疑点 QA2、QB2）：建临时文件之前（REQ-S113），存储直接删掉这个名字（`unlink`：删掉的是名字本身，是符号链接时删掉链接，不论它指向哪里、指向的东西在不在、是不是绕成一个环），不先按 REQ-S50 查它（`stat` 跟随链接：指向不存在之处的链接"不在"，不删，接着的排他创建以 `after all` 失败；绕成环的以 `ELOOP` 失败；两者都要等下一次装载删掉它，整理也一直失败）。名字上没有东西（`ENOENT`、`ENOTDIR`）时什么也不做。删除以别的错误失败时看这个名字（`lstat`）：上面没有东西（第十六轮评审 R16SA-1：Linux 在只读挂载的文件系统上对不存在的名字也回答 `EROFS`；偶发的 `EIO`）→ 名字是空的，照常排他地建，建不出来时以建的异常失败（运维按 REQ-S139 的第三种原因得知：建不出临时文件，不是名字上有东西）；看名字本身失败时按删除的错误码判断，与下面上面有东西时相同，消息里说它是 `something`（第十八轮评审 A 的疑点 QA4）。看名字时路径中间的一段不是目录（`ENOTDIR`：文档目录在两步之间被换成了一个文件；Node 24 的 `lstatSync(…, { throwIfNoEntry: false })` 照样抛出它）也是名字上没有东西（REQ-S50，第十八轮评审 A 的疑点 QA1：曾说 `something is at …`）。名字上是一个目录时不删它（里面可能是运维的东西，存储不递归地删目录）：这次调用失败，`a directory is at <path>, the name of a temporary file: it is not taken away, and nothing is changed (REQ-S119, LIM-101)`，什么也不改；保存快照时快照不变，整理时新快照已经就位、日志不变（REQ-S35，`saveSnapshot` 兑现，REQ-S140）；装载也删不掉它（REQ-S26 的残留清理不删目录），所以运维删掉它之前，这个文档的每一次保存快照（或每一次整理）都这样失败（LIM-101）。上面有东西、删除的错误码是要运维动手才会过去的（REQ-S139 的 `EACCES`、`EPERM`、`EROFS`、`ENOSPC`、`EDQUOT`；第十二轮评审 R12SA-6：系统不让删的文件，例如 macOS 的 `chflags uchg`、Linux 的 `chattr +i`；运维的、这个进程不能写的文档目录里的东西）时与目录一样：这次调用失败，什么也没写，装载也删不掉它；消息说出它是什么、为什么删不掉：`<a file | a symbolic link | something that is no file | something> is at <path>, the name of a temporary file, and cannot be taken away (<系统的消息>): nothing is changed, and so it is until the operator takes it away (REQ-S119, LIM-101)`（原来的异常是它的 `cause`）。上面有东西、错误码是别的（`EIO`、`EBUSY`，第十六轮评审 R16SA-1）→ 这次调用以系统的异常失败，不告诉运维（它可能自己过去，"直到运维……"不是真的，REQ-S139）；装载时照常完成，它留到下一次建这个临时文件时再删。运维怎样得知、多久一次：REQ-S139。`storage.r11.test.ts` 对两个临时名字、四种链接（指向不存在之处、指向自己、指向别人的文件、指向别人的目录）断言调用立即成功、链接指向的东西没有被写或建，并固定目录的情形。

> 依据（第十一轮评审 R11SA-3）：`newTemp` 先 `stat` 这个名字（跟随链接），有东西才删。一个指向不存在之处的链接（崩溃、运维、备份工具都可能留下）被当作"没有"，排他创建遇到链接本身，以 `a file is at … after all` 失败；指向自己的链接以 `ELOOP` 失败；之后的每一次保存快照都这样失败，直到下一次装载（装载的清理直接 `unlink`）；整理的 `log.jsonl.tmp` 上这样时，日志从此不再被整理（评审 A 的 `s3`：4 188 字节长到 6 998 字节）。第十轮记录对 B 的疑点 QB5 的说法（"不跟随链接，下一次装载删掉这个名字"）与那时的代码相符；现在这个名字在这一次调用里就被删掉，`storage.r10.test.ts` 的 QB5 测试随之改为断言保存立即成功。


> 依据（第十轮评审 R10SA-2、R10SA-3）：临时文件曾经先查名字、有就删掉，再以截断方式（`'w'`）打开。查名字落在换上的目录里（那里没有这个名字）、打开时根目录已经换回来，截断的就是原来目录里那个名字上的文件；`create` 删不掉临时文件的名字时（REQ-S26 允许），那是快照本身：保存快照把它截成零再写进新快照，在这中间断电，文档以 `corrupt snapshot` 打不开（评审者 A 的 p2、p2c：两次换根目录，或者一次 `EIO` 加一次换根目录，再加一次断电；很低）。整理曾以截断方式打开已有的 `log.jsonl.tmp`（REQ-S35 第 3 步这样写过），与"总是新建"不符；那个名字若是运维的某个文件的第二个名字，那个文件被改写。修复前评审者 A 在负载 18–50 下测得看根目录到以截断方式打开临时文件：中位数 25–40 µs，p90 68–90 µs，最长 137–159 µs（`.review-scratch/r10-storage-a/p5.log`）。现在建临时文件不依赖查名字的结果：排他地建，建不出来就停下。`storage.r10.test.ts` 在两种换上的目录（没有临时文件的旧备份、空目录）下，对保存快照（带与不带整理）的每一对换出、换回的位置，以及原来的根目录在每一次改变磁盘的调用之前断电的状态，检查原来的根目录装载出的总是旧快照或新快照；`create` 留下快照的第二个名字时也一样。

**REQ-S137 一个文件不做两个文档的日志**（第十二轮评审 A 的疑点 QA3；第十三轮评审 R13SA-1、R13SA-2、疑点 QA3）：存储为记住的每个文档的日志按文件（设备号与 inode 号）记一个索引，与记录同步：记住、忘掉（REQ-S39、REQ-S52）、整理换了文件（REQ-S35）、`close()`。装载打开日志之后、`create` 打开（或建出）日志之后，对打开的那个文件 `fstat`，在索引里查一次（不论记住了多少个文档，不论它有几个名字）：查到另一个文档，再看那个文档的日志的名字上（`lstat`，不跟随链接）是不是仍是这个文件。是，就不装载：`the log of <unit> is the log of document <other> too (one file with two names: a document directory copied with hard links, cp -al?): it is not loaded while that document is in use here; a copy made without links has a log of its own (REQ-S137, LIM-114)`；`create` 不建：`the log of <unit> is the log of document <other> too (one file with two names: a hard link put in the document directory?): nothing is made while that document is in use here (REQ-S137, LIM-114)`（都不带 REQ-S57 的标记，什么也不改）。不是（那个文档的日志在存储背后被挪走或换掉，这个文件重用了它的 inode 号：第十三轮疑点 QA3），就照常装载；那个文档的下一次写入照旧按 REQ-S36 被拒绝。第十二轮只看有不止一个名字（`nlink > 1`）的日志：同一个文件的第二条路径未必算进链接数（bind mount：同一个目录经两个挂载点出现在根目录里，R13SA-2），现在每个日志都查。所以同一个实例里，任何时候至多一个文档写这个文件；那个文档整理过日志之后（新文件，REQ-S35），两者分开，另一个就能装载（它的历史是复制时的那一份，加上分开之前前者追加的，`storage.r12.test.ts`）。被忘掉的文档（REQ-S39）不在索引里，挡不住另一个；它自己下一次写入之前的装载这时被挡住（`storage.r13.test.ts`）。代价：每次装载、`create` 一次按键查表，查到时多一次 `lstat`；与记住的文档个数无关（`storage.r13.test.ts` 的 "R13SA-1"：记住 16 384 个文档时装载一个有第二个名字的日志，与只记住一个时之比约 1.1，修复前约 2.9–4.1）。快照也按文件记一个这样的索引，装载不写一个是快照的日志：REQ-S182。剩下的见 LIM-114。

> 依据（第十二轮评审 A 的疑点 QA3，`.review-scratch/r12-storage-fix/probes/qa34-before.log`）：在根目录里用硬链接复制一个文档的目录（`cp -al data/a data/b`）之后，两个文档的日志是同一个文件；`a` 追加之后 `b` 的下一次追加按 REQ-S36 被拒绝、重新装载，装载交出 `a` 的条目作为 `b` 的历史，`b` 再追加，`a` 也被拒绝、重新装载，交出 `b` 的条目作为自己的第 5 个：哈希链接得上，房间照常打开，一个文档的内容进了另一个。没有选的做法：装载时拒绝每一个有多个名字的日志（根目录之外的备份工具给活的文件加硬链接、`cp -al data data.bak` 时，所有文档都打不开）；装载时扫描整个根目录找另一个名字（每次装载的代价与文档数成正比）。

**REQ-S182 日志不是快照**（第十八轮评审 R18SB-1）：装载打开日志、对它 `fstat` 之后（REQ-S27 第 3 步），截断、搁置、交出任何东西之前：它是这个文档自己的快照（设备号、inode 号与读出快照时对快照的描述符取的相同：运维 `ln snapshot.json log.jsonl`），或本实例记住的另一个文档的快照 → 这次装载失败，什么也不改，不通知，不带 REQ-S57 的标记。存储为记住的每个文档按文件记它的快照（装载读出的、`create` 建出的、`saveSnapshot` 存下的最后一个），与记录同步（记住、忘掉、`saveSnapshot`、`close()`，与 REQ-S137 的日志索引相同）；查到另一个文档时，再看那个文档的 `snapshot.json` 的名字上（`stat`）是不是仍是这个文件：不是（那个快照在存储背后被换掉，这个文件现在只是这个日志）就照常装载。收尾修正（第十九轮评审 R19SA-1、R19SB-5）：(1) 索引按文件记一组文档：运维给了两个文档同一个快照文件时，忘掉、拒绝其中一个，或它存下新的快照，这个文件照样是另一个的快照，留在索引里（之前一个文件只记最后一个文档，那一个离开时文件离开索引）；查到时依次看组里每个文档的名字。(2) 被拒绝的文档（REQ-S52）的记录留着它的快照，直到它被重读；写入失败之后不再知道日志的文档（`append` 的写入或 `fsync` 失败，REQ-S25 第 5 步；REQ-S149 的缩短之后日志的名字上是什么不知道）不再被忘掉，而是留下一个只记着快照的记录：下一次用它之前照被忘掉的那样从磁盘重读（与之前相同），它的快照留在索引里到那时（之前随记录一起离开）。(3) `saveSnapshot` 的改名报告失败时（REQ-S26：它可能做成了），存储看一次快照的名字（`stat`）：是写出的文件 → 做成了，索引记它、不再记原来的；这一看失败 → 不知道，两个都记着，到下一个快照存下或文档被重读为止；别的（原来的快照、什么也没有）→ 照旧记原来的。一个记录至多记两个文件，索引至多 2 × `maxRemembered` 项。消息说出两个文件：自己的 `the log of <unit> (<日志的路径>) is its snapshot (<快照的路径>) too: one file with two names (a hard link made by hand?), which a load would cut as a line torn by a crash and append to: nothing is changed, and the document is not loaded until its log is a file of its own (REQ-S182, LIM-114)`；另一个文档的 `the log of <unit> (<日志的路径>) is the snapshot of document <other> (<那个快照的路径>) too: one file with two names (a hard link made by hand?), which a load would cut as a line torn by a crash and append to: nothing is changed, and the document is not loaded while that document is in use here (REQ-S182, LIM-114)`。`append`、`saveSnapshot` 隐含的那次装载也一样（这次写入以它失败）。运维拿掉那个链接之后照常（日志不在时补建并通知，REQ-S27 第 3 步）。所以装载从不截断、追加一个是快照的文件：这个文档自己的，或本实例记住的文档的；本实例不知道的文档的快照看不出：另一个实例的，被忘掉的（REQ-S39 的上限忘掉最久没用的、`close()`、装载与写入隐含的装载读不出时，它们一开始就忘掉原来的记录；同名的 `create` 只在快照不在了时才走到忘掉那一步）：LIM-114 (6)（收尾修正：之前这里只写了 REQ-S39，第十九轮评审 A 的疑点 QA1）。代价：自己的快照不多任何系统调用（两次 `fstat` 本来就取了）；另一个文档的，每次装载一次按键查表，查到时多一次 `stat`（组里有几个文档至多几次），每个记住的文档在表里至多两项（`storage.r18.test.ts` 用真的硬链接固定这两种、`create` 与 `saveSnapshot` 之后的、不知道与被忘掉的、被换掉的；`storage.tidy.test.ts` 的 "R19SA-1"：A 的 `p1-snaps-index` 七种、B 的 `a4`、`a4b`，与改名报告失败、缩短之后看不了名字的五种）。

> 依据（第十八轮评审 R18SB-1，B 的 `a1`、`a1b`）：快照没有末尾的换行，日志是它的另一个名字时整个文件被当作崩溃留下的残缺末行，装载把它截成 0 字节（`ftruncate`），不告诉任何人，下一次装载以 `corrupt snapshot` 失败：确认过的状态没了。`b` 正在使用、`a` 的日志是 `b` 的快照时，`a` 的装载截掉的是 `b` 的快照。LIM-114 曾说"一个实例里两个文档不写同一个文件"，这里不成立。没有选的做法：看日志的内容像不像快照（一个快照也以 `{"rev":` 开头，末尾加上换行就像一行条目）；拒绝每个有多个名字的日志（REQ-S137 的依据：根目录之外的备份工具加的硬链接会使所有文档都打不开）。修复前 `storage.r18.test.ts` 的这一组以 `resolved` 失败（`.review-scratch/r18-storage-fix/logs/failfirst-orig.log`）。
>
> 依据（第十三轮评审 R13SA-1，评审 A 的 `s1-nlink-cost`）：第十二轮对有第二个名字的日志逐个比对记住的文档：用硬链接做备份（`cp -al data data.bak`、rsnapshot）的部署，每个日志都有第二个名字，每次装载都走一遍全部记住的文档；重启时装载 16 384 个文档 4.6 s，对照 2.2 s，随文档数的平方增长。R13SA-2（`s2-dir-links`）：链接数看不出的第二条路径，以及指向另一个文档目录或日志的符号链接（现在不跟随，REQ-S148），曾使两个装载的文档写同一个文件。第十三轮疑点 QA3：比对只看设备号与 inode 号，记住的文档的日志被挪走、它的 inode 号被另一个文档的日志重用之后，那个健康的文档曾被当作同一个文件拒绝。

**REQ-S138 `create` 不跟随 `log.jsonl` 上的符号链接**（第十二轮评审 A 的疑点 QA4）：`create` 以读写、创建、不跟随符号链接（`O_NOFOLLOW`）的方式打开日志：日志的名字上是一个符号链接（不论它指向哪里、指向的东西在不在）时，打开失败，抛出 `a symbolic link is at <path>, where the log of <unit> is made: it is not followed, and nothing is made (REQ-S138, LIM-114)`，什么也不建：链接指向的地方不建、不写，快照不写。没有 `O_NOFOLLOW` 的系统（Windows）照旧跟随。第十三轮起装载、写入也不跟随（REQ-S148），文档目录与 `snapshot.json` 上的也不（第十二轮写的"装载打开日志时照旧跟随"不再成立）。

> 依据（疑点 QA4，`probes/qa34-before.log`）：一个指向根目录之外、不存在之处的 `log.jsonl` 链接，使 `create` 在那里建出一个空文件，此后的追加写进那里，装载也从那里读：文档的日志在根目录之外，REQ-S90、REQ-S97 对根目录的检查管不到它。

**REQ-S148 文档的文件在根目录里：文档目录与它的文件上的符号链接不被跟随**（第十三轮评审 R13SA-2）：根目录本身的符号链接在构造时解开（REQ-S66）；它下面，存储不跟随文档目录、`snapshot.json`、`log.jsonl` 上的符号链接，不论它指向哪里、指向的东西在不在：

1. 装载（`load`，以及 `append`、`saveSnapshot` 隐含的那一次，REQ-S27）：查 `snapshot.json` 之前先 `lstat` 文档目录，它是符号链接 → 抛出 `a symbolic link is at <dir>, the directory of <unit>: it is not followed, and the document is not loaded (REQ-S148, LIM-114)`（看过根目录之后，REQ-S90），不返回 `null`，不读它指向的任何东西。`snapshot.json`、`log.jsonl` 以不跟随符号链接的方式（`O_NOFOLLOW`）打开：名字上是符号链接 → 抛出同样的话（`a symbolic link is at <path>, the snapshot of <unit>: …`、`… the log of <unit>: …`）。按 REQ-S50 查它们"不在"时（`stat` 跟随链接，悬空的链接也"不在"），再 `lstat` 那个名字一次：是悬空的符号链接 → 同样抛出：不返回 `null`，不通知运维、不补建日志（REQ-S27 第 3 步）。这些拒绝不带 REQ-S57 的标记，什么也不改、不记住。
2. `create`：先 `lstat` 文档目录，它是符号链接 → 抛出 `a symbolic link is at <dir>, the directory of <unit>: it is not followed, and nothing is made (REQ-S148, LIM-114)`；`snapshot.json` 上是悬空的符号链接 → `… <path>, the snapshot of <unit>: … nothing is made …`（指向一个文件的，按 REQ-S26 第 1 步是 `document <unit> exists`）；`log.jsonl` 上的：REQ-S138。什么也不建。
3. 记住的文档的 `append`、`saveSnapshot` 以不跟随符号链接的方式打开日志（REQ-S36 第 2 点）：名字上是一个符号链接时（即使它指向的正是那个文件：日志被挪走、原处放了一个链接）按"被替换或删除"拒绝该文档（REQ-S52），带 REQ-S57 的标记；下一次装载按第 1 点不装载它。

所以运维在根目录里放的符号链接不使一个文档的文件落在根目录之外，也不使两个文档写同一个文件（硬链接与链接数看不出的第二条路径见 REQ-S137）。剩下的见 LIM-114：记住的文档的目录在运行中被挪出根目录、原处换上一个指向它的符号链接时，写入核对的仍是同一个文件（REQ-S36），照常写到那里，直到下一次装载（按第 1 点拒绝，`storage.r13.test.ts` 的 "LIM-114"）；看与打开之间换上的链接（REQ-S90 末段 (b)，LIM-27）；没有 `O_NOFOLLOW` 的系统（Windows）上打开时照旧跟随，只有对文档目录和"不在"的名字的 `lstat` 还在。代价：装载多一次 `lstat`（文档目录），名字"不在"时再多一次；`create` 多两次（文档目录、`snapshot.json`）；`append`、`saveSnapshot` 不多任何调用（只多一个打开标志）。本机线程 CPU 时间（`.review-scratch/r13-storage-fix/probe/cost-1.log`、`cost-2.log`：2 000 个各有 3 个条目的文档，`fsync` 关，6 轮的中位数，新旧代码各两次）：装载一个文档修复前 149–158 µs、修复后 154–155 µs（量不出差别），`create` 572–579 µs 对 588–609 µs（约多 3%–5%）。

> 依据（第十三轮评审 R13SA-2，评审 A 的 `s2-dir-links`）：REQ-S138 只管 `create` 打开的那个日志名字。文档目录上的符号链接使 `create` 在根目录之外建出日志和快照，此后的追加写到那里（(a)、(b)）；`ln -s a data/b`，或者 `b` 的 `log.jsonl` 是指向 `a` 的日志的符号链接，使两个装载的文档写同一个文件，而它的链接数是 1，REQ-S137 不看：存储发现别人写的字节，以带标记的拒绝停下，没有丢东西，但重新装载把另一个文档的条目接进了这个文档的历史（(c)、(d)）。选的是不跟随，不是"跟随，但只到根目录里"（取真实路径比较）：后者每次打开多一次 `realpath`，而且仍让两个名字指向同一个文档。修复前 `storage.r13.test.ts` 的 R13SA-2 一组 9 个以 `resolved`（建出、装载成功）或别的消息失败（`.review-scratch/r13-storage-fix/failfirst-storage.log`）。

**REQ-S139 删不掉的东西、整理不了的日志，运维怎样得知、多久一次**（第十二轮评审 R12SA-2、R12SA-6）：临时文件的名字上有删不掉的东西（REQ-S119），或者快照存下之后日志整理失败（REQ-S140）时，存储经 `onNotice(unit, message)` 告诉运维，每个原因从调用方对这个文档的一次装载（或 `create`）到下一次至多一次（第十三轮评审 R13SA-3、R13SB-5）。一个原因是：名字上删不掉的一个东西（REQ-S119 的消息：名字、那是什么、为什么删不掉；删掉之后建临时文件时名字上又有了东西，REQ-S113 的 `after all`，也是一个：第十三轮疑点 QA2，每次删掉之后又被放回的东西曾从不被告诉），或者整理的一种结果（REQ-S140 的"没能整理"，REQ-S149 的几种）连同它的系统错误码（`ENOSPC`、`EIO` 各是一个；没有错误码时按消息，其中的数字不算），或者（第十四轮评审 R14SA-5；第十五轮评审 R15SA-1、R15SB-1）快照的临时文件名字上没有挡着的东西、却做不成（建出、写入、`fsync`、关闭，任何一步失败），而错误码说的是要运维动手才会过去的原因，连同这个错误码：这个进程不能写的文档目录（`EACCES`、`EPERM`）、只读挂载的文件系统（`EROFS`）、写满的（`ENOSPC`）、超出配额的（`EDQUOT`）各是一个，消息 `the temporary file <path> could not be made (<系统的消息>): the snapshot of <unit> is not stored, and every snapshot of it fails so until the operator lets this process make files in its directory again (its permissions, a file system mounted read-only, one that is full or over its quota) (REQ-S139, LIM-101)`，`saveSnapshot` 照旧以系统的异常被拒绝（第十六轮评审 R16SA-1：名字上没有东西、删除却报告了失败时，告诉的是这一种，不是"名字上有删不掉的东西"，REQ-S119）。别的错误码（描述符用尽 `EMFILE`、`ENFILE`，`EIO`，内存不足 `ENOMEM`，被信号打断，等等）、写入一个字节也没写进却不报错（`a write of <n> bytes took none of them`，没有错误码）不经 `onNotice` 告诉：它们多半会自己过去，下一次快照可能就存下了，"直到运维……"不是真的；这次 `saveSnapshot` 以系统的异常被拒绝，房间的 `error` 事件带着它（错误码和路径，§3.11）。`create` 的临时快照做不成时也不告诉：`create` 以系统的异常被拒绝，调用方直接看到；或者（第十四轮评审 A 的疑点 QA1）快照存下之后，关闭读日志用的只读描述符失败（REQ-S140）。装载时删不掉（REQ-S27 的残留清理）就在装载时告诉（`<REQ-S119 的消息> (found when the document was loaded: until it is taken away, every snapshot of the document, or every shortening of its log, fails)`，装载照常完成），之后同一个原因不再告诉；装载时没有、之后保存快照时遇到，在第一次遇到时告诉（消息与这次调用失败的消息相同，或者是 REQ-S140、REQ-S149 的那一句）。一个原因不挡住另一个（R13SA-3：两者曾共用一个标志，一次失败的整理使之后 `snapshot.json.tmp` 上出现的目录不被告诉，每个快照从此失败而运维不知道）。告诉过的原因记在记录之外，按文档：记录被忘掉（REQ-S39）之后，写入之前隐含的那次重读不清除它们，不再告诉一次（R13SB-5：曾经告诉两次）；调用方的 `load`、`create` 和存储的 `close()` 清除它们。第三种（临时快照做不成，按错误码）还在一个快照的临时文件做成之后清除：它已经过去了，再出现时再告诉一次（第十六轮评审 A 的疑点 QA1：一直有人连着、不重新装载的房间里，写满在第一天告诉过一次，腾出空间之后快照照常存下，第五天又写满时 `onNotice` 曾听不到）；名字上删不掉的东西不这样清除：它只在运维拿走它时才不在，运维知道。整理的原因（REQ-S140、REQ-S149）也不这样清除（第十七轮评审 A 的疑点 QA1，按现状定下）：一次成功的整理之后同一个原因再出现时，直到调用方下一次装载这个文档（或 `close()`）都不再告诉；整理不了只使日志更长，快照照常存下，什么也不挡（第三种使每个快照失败，所以要再告诉），而失败的整理也不每次重来（REQ-S140 的界），再告诉一次换来的只是同一句话。一个文档至多记 16 个原因，再多的不告诉，直到下一次装载；记着原因的文档多于 `maxRemembered` 个时，忘掉最久没有告诉过什么的那个文档的（它的原因可能再被告诉一次）。这些通知在存储已经改动之后发出：`onNotice` 抛出的异常、返回的被拒绝的 promise 都被丢弃（REQ-S30），不改变这次调用的结果。除此之外：`snapshot.json.tmp` 上删不掉时 `saveSnapshot` 每次都以 REQ-S119 的消息被拒绝，房间每次发 `error` 事件（每 `SNAPSHOT_EVERY` 个提交一次，§3.11）；Hub 的 `onError` 只在 `create` 遇到它时被告知（房间的 `error` 事件不经过 Hub 的 `onError`，06 §2.1，`hub.ts` 不在这一轮的修改范围里）。没有给 `onNotice` 的部署只从房间的 `error` 事件看到 `snapshot.json.tmp` 上的，看不到 `log.jsonl.tmp` 上的（LIM-101）。

> 依据（第十二轮评审 R12SA-2）：LIM-101 曾说"运维从房间的 `error` 事件、Hub 的 `onError` 看到这条消息"：快照的失败从不告诉 Hub 的 `onError`（评审 A 的 `a1-dir-obstacle` (2)：20 个提交、`SNAPSHOT_EVERY` 3，`onError` 被调用 0 次）。R12SA-6：系统不让删的文件与目录后果相同，消息却是裸的 `EPERM: operation not permitted, unlink …`，不指向任何条目（评审 A 的 `a3-tmp-names` (a)）。每次失败都通知会每 `SNAPSHOT_EVERY` 个提交重复一次同一句话；每次装载一次，是运维重启或文档重新装载时能看到的频率。

**REQ-S140 只有整理失败时，`saveSnapshot` 说快照存下了；失败的整理不再每次重来**（第十二轮评审 R12SA-1、R12SA-3）：快照改名就位、它的目录 `fsync` 之后，整理（REQ-S35）的失败不使 `saveSnapshot` 被拒绝：它照常兑现，原因经 REQ-S139 告诉运维（`the log of <unit> could not be shortened after the snapshot at revision <rev> was stored, and is not tried again before it has grown by <compactAboveBytes> bytes more or the document is loaded again: <原因> (REQ-S140)`）。账（REQ-S77、REQ-S78）因此把这个快照当作存下了，与盘上相符。只有拒绝该文档的失败（REQ-S52：复制期间日志被别人追加、被截短、有一行不是存储写的、根目录被换掉）照旧抛出，带 REQ-S57 的标记：房间要重新装载；之后关闭副本的描述符失败不改变它（第十六轮评审 R16SA-5，REQ-S174：关闭的异常曾顶替它，`saveSnapshot` 兑现，标记丢了）。失败之后，这个文档在日志再长 `compactAboveBytes` 字节之前（或者下一次装载之前）不再整理；成功的整理清除这个界。这个界记在记录里（第十五轮评审 A 的疑点 QA1）：记录被忘掉（REQ-S39：记住的文档多于 `maxRemembered` 个；追加失败之后，REQ-S25；REQ-S149 第 4 点）之后，下一次写入先从盘上重读，界随之没有了，下一次快照又试一次整理，与装载之后一样；告诉过的原因记在记录之外（REQ-S139），同一个原因不再告诉。所以一个文档每被忘掉一次至多多付一次失败的整理，代价与成功的整理同一量级（依据）。整理先建副本再扫描（REQ-S35 第 0 步）：副本建不出来时（REQ-S119）不扫描，一次失败的快照只付快照本身的代价。改名本身报告失败、改名之后对目录的 `fsync` 失败时不一定是"没能整理"：见 REQ-S149（第十三轮评审 R13SA-4）。`saveSnapshot` 最后关闭核对时打开的只读描述符（REQ-S36 第 2 点）；关闭报告失败（网络文件系统迟到的写错误；系统照样放掉这个描述符）不改变这次调用说的：快照存下了的照常兑现，经 REQ-S139 告诉运维 `the log of <unit> could not be closed after the snapshot at revision <rev> was stored: <原因> (it was only read; the snapshot is stored, REQ-S140)`；这次调用本来就失败的，仍以它自己的异常失败（拒绝带着 REQ-S57 的标记），关闭的失败不告诉（第十四轮评审 A 的疑点 QA1：关闭的异常曾顶替了结果，快照存下了、日志整理了，调用却被拒绝，什么也不告诉）。

> 依据（第十二轮评审 R12SA-1）：`log.jsonl.tmp` 上是一个目录时，日志超过 `compactAboveBytes` 之后的每一次快照先把整个日志扫两遍、才发现建不出副本而失败；日志从此只增不减，代价随之线性增长：日志 30.91 MiB 时每次快照 16.9 ms 线程 CPU，对照 0.55 ms，约 536 µs/MiB，同步，整个进程的文档在这期间都不动（评审 A 的 `a1-dir-obstacle` (1)）。先建副本之后，建不出来就不扫描（`storage.r12.test.ts` 数 `readSync`：失败的快照里为 0）；别的失败（磁盘写不下保留的尾部，`ENOSPC`，疑点 QA1）照旧扫两遍、写到失败为止，界使它至多每 `compactAboveBytes` 字节的追加一次，与成功的整理同一量级（REQ-S35 的依据）。第十五轮评审 A 的疑点 QA1（界随记录被忘掉）按现状定下，写进规范：被忘掉的文档下一次写入之前本来就要从盘上把整个日志读一遍（REQ-S39），再多一次整理的扫描与它同一量级；把界记在记录之外，要像 REQ-S139 的原因那样另设上限和淘汰，换来的只是被忘掉的文档少扫一次。`storage.r15.test.ts` 的 QA1 一个测试固定它：界之内不再试，忘掉之后再试一次，原因只告诉一次。
>
> 依据（第十二轮评审 R12SA-3）：整理失败曾使 `saveSnapshot` 被拒绝，快照却已就位：账把每一个存下了的探测快照当作"被拒绝"，一次偶然的追加失败之后，独自一人的写者等 620 s 才提交（对照 20 s），两个写者 300 s、320 s，期间被告知 `the storage is unavailable; try again later`（评审 A 的 `a2-ledger-obstacle`）。

**REQ-S149 整理半途失败之后，记住的、告诉运维的都是盘上的样子**（第十三轮评审 R13SA-4，疑点 QA1、QB1）：整理（REQ-S35）的每一种失败有且只有一个结果，记录总描述盘上那个日志：

1. 改名之前的一步失败（建副本、复制、`fsync`、关闭副本、比对）：日志没有动，是 REQ-S140 的"没能整理"（拒绝该文档的那几种除外）。副本在改名之前关闭（疑点 QB1：曾在改名之后才关闭，关闭报告的迟到的写错误使已经缩短的日志被当作没缩短）。
2. 改名报告失败：存储看 `log.jsonl` 这个名字上是什么（`stat`，比对设备号与 inode 号）：
   - 是副本（改名其实做成了：例如网络文件系统重发了它）→ 当作做成了：记录换成副本（REQ-S35 第 3 步），不设 REQ-S140 的界，`saveSnapshot` 兑现，经 REQ-S139 告诉运维 `the log of <unit> was shortened after the snapshot at revision <rev> was stored, although the rename reported an error: <原因> (REQ-S140)`；
   - 是旧日志 → 没有做成：REQ-S140 的"没能整理"（`could not be shortened …`，设界），删掉副本；
   - 别的东西，或者什么也没有 → 日志在存储背后被换掉：删掉副本，拒绝该文档（REQ-S52），带 REQ-S57 的标记：`the log of <unit> is neither the log that was copied nor its shortened copy, after the rename of the copy failed (<原因>): it was changed behind the storage`；
   - 看不了（`stat` 本身失败）→ 不知道做没做成：忘掉该文档（下一次写入先从盘上读出，REQ-S39），删掉副本（只在它的名字上仍是副本时，REQ-S26），`saveSnapshot` 兑现，告诉运维 `the log of <unit> may or may not have been shortened after the snapshot at revision <rev> was stored: the rename failed (<原因>), and what is at <path> could not be looked at (<原因>); it is read from the disk again before the document is written (REQ-S140)`。
3. 改名之后对目录的 `fsync` 失败：日志已经是新文件，记录已经换成它，记下目录待同步（REQ-S51：下一次写入先同步目录，成功才写），不设界；`saveSnapshot` 兑现，告诉运维 `the log of <unit> was shortened after the snapshot at revision <rev> was stored, but its directory could not be synced: <原因> (the next write to the document syncs it first, REQ-S51, REQ-S140)`。
4. 改名做成（或报告失败却做成了，第 2 点的第一种）之后，看根目录、看 `log.jsonl` 是不是副本（REQ-S35 第 3 步，REQ-S90、REQ-S97）的那次 `stat` 本身失败（`ENOENT`、`ENOTDIR` 以外的错误，例如 `EIO`）（第十四轮评审 R14SA-1）：改名做成了，名字上是什么却看不了：忘掉该文档（下一次写入先从盘上读出，REQ-S39），不设界，`saveSnapshot` 兑现，告诉运维 `the log of <unit> was shortened after the snapshot at revision <rev> was stored, but what is at <path> could not be looked at afterwards (<原因>); it is read from the disk again before the document is written (REQ-S140, REQ-S149)`。看得了而根目录被换掉、名字上不是副本的，照旧拒绝该文档。

所以存储自己整理过的日志，不会在下一次写入时被当作"别人改过"拒绝，运维听到的是发生了的事。改名之后比对 `log.jsonl` 是副本（REQ-S35 第 3 步）照旧：改名做在了别的目录里时拒绝该文档。

> 依据（第十四轮评审 R14SA-1）：改名之后的那次查看不在任何 `try` 里，它失败时被 `saveSnapshot` 当作第 1 点（"没能整理"）：日志已经从 360 字节整理到 60 字节，运维却被告知没能整理，界被设上，记录仍是旧文件，下一次追加以 `replaced or removed` 拒绝存储自己的文档，带标记；经 Hub，下一个写者收到 `UNAVAILABLE`（评审 A 的 `c2-compact-faults` 第 38、39、72、73 个调用，`p1-after-rename`）。没有丢东西。`storage.r14.test.ts` 的 R14SA-1 一组固定这四个点。

> 依据（第十三轮评审 R13SA-4，疑点 QA1、QB1，评审 B 的 `q2-closefail`）：改名做成之后，关闭副本失败、对目录 `fsync` 失败都被当作"没能整理"：告诉运维日志"could not be shortened"，REQ-S140 的界又被设上；关闭失败时记录还描述旧日志，下一次追加以 `the log of <unit> was replaced or removed …` 拒绝存储自己的文档，带标记：一次多余的重新装载，经 Hub 时是对一个无辜变更集的一次失败（疑点 QA1）。没有丢东西。改名报告失败而其实做成了的情形（网络文件系统重发改名）没有在真实的文件系统上验证，测试用注入的失败（`storage.r13.test.ts` 的 REQ-S149 一组，修复前 6 个里 5 个失败）。

**REQ-S51 目录项的持久**：
1. 装载（`load`，以及 `append`、`saveSnapshot` 隐含的那一次）在返回或记住任何东西之前，对文档目录和 `root` 各 `fsync` 一次（`fsync` 选项为 `false` 时跳过）。失败就抛出，什么也不记住。文件的数据见 REQ-S61，`root` 自己的名字见 REQ-S62。
2. 文档目录里的一次改名（快照、整理后的日志）之后对目录的 `fsync` 失败时，记录记下"目录待同步"（`unsynced`）。之后对该文档的每一次 `append`、`saveSnapshot` 先对目录 `fsync`，成功才清除这个标记、继续；失败就抛出，什么也不做。`create` 和搁置日志的装载在这一步失败时不留下记录，所以它们的下一次调用经过第 1 点。

> 依据：存储在不知道改名是否持久时，不能确认在它上面的写入。改名之后对目录的 `fsync` 失败，曾经只让那一次调用失败：`create` 失败之后，下一个 `hello` 在页缓存里找到文档，提交被确认，断电后整个文档不见了；整理的改名不持久而房间继续运行（快照失败不停机，REQ-S10），断电后旧日志回到原名，整理之后确认的提交丢失；搁置日志之后同理（R5SA-1、R5SB-3）。存储遇到的状态也可能来自一个死掉的进程：它在改名与目录 `fsync` 之间退出，文件只在页缓存里，新进程装载时看不出来，所以每次装载都同步一次（每个文档每次装载两次目录 `fsync`）。一次失败之后成功的 `fsync` 被当作真的成功，见 LIM-38。由崩溃点测试固定：注入一次目录 `fsync` 失败、按 Hub 和房间的做法继续之后的每个崩溃状态；进程在任意一次改变磁盘的调用之前死掉、新进程装载并确认追加之后的每个崩溃状态（`storage.crash.test.ts`）。

**REQ-S61 装载交出的都已持久**：装载（`load`，以及 `append`、`saveSnapshot` 隐含的那一次）在返回或记住任何东西之前，让它交出去的、以及之后的写入要接着写的东西都由本进程写下去：`snapshot.json` 的数据（读出之后对它的描述符 `fsync`，REQ-S27 第 2 步）；`log.jsonl` 的数据和长度（扫描、截掉残缺的末行之后对它的描述符 `fsync`，第 6 步）；文档目录里的名字（`snapshot.json`、`log.jsonl`、搁置和删除临时文件的结果）与文档目录在 `root` 里的名字（第 7 步，REQ-S51 第 1 点）；`root` 和它上面各级的名字在构造时已经写下（REQ-S62）。其中任何一次 `fsync` 失败，装载就被拒绝，什么也不记住，拒绝不带 REQ-S57 的标记；下一次装载从头再来。搁置的旧日志（REQ-S37）不再被读，不对它的数据 `fsync`；补建和搁置之后的新日志是在原处排他地创建的空文件（REQ-S27 第 3 步，REQ-S97），名字随最后对文档目录的 `fsync` 写下。`fsync` 选项为 `false` 时这些都跳过。哪个对象由谁、在什么时候写下、失败时怎样，逐项列在第六轮存储处置记录（`docs/reviews/2026-12-07-r6-triage-storage.md`）里。

> 依据（R6SA-1）：装载曾经只同步两个目录，不同步日志文件本身。进程在 `append` 的写入与 `fsync` 之间死掉，或者同一进程里 `fsync` 与回退的截断都失败（REQ-S25 第 5 步）时，那一行只在页缓存里；下一次装载把它交给房间：作者按 REQ-P5 把它当作确认，读者在它上面被欢迎；此后断电，它不见了（经 Hub 复现：作者 `welcome.seq = 4`，断电后文档停在 rev 3）。REQ-S51 为目录这样做的理由——死掉的进程留下的东西只在页缓存里，装载时看不出来——同样适用于文件的数据。快照也一样：`create`、`saveSnapshot` 写的快照在改名之前已经 `fsync`，运维放回去的、或者 `fsync: false` 的实例写下的不一定。代价是每次装载多两次文件 `fsync`；数据已经在盘上时它们几乎不写任何东西（测量见处置记录）。崩溃点测试把装载交出的一切算作已确认，并在每次装载之后加一个崩溃点（09 §1.3）。

**REQ-S62 根目录的名字**：构造函数递归创建 `root` 之后（`fsync` 选项为 `false` 时跳过）：从根目录（构造时取的真实路径，REQ-S66）的父目录起逐级向上对每一级目录 `fsync`，直到文件系统的顶（再上一级的设备号与 `root` 的不同，或者已经到了 `/`）。某一级本进程无权打开（`EACCES`、`EPERM`）时到此为止（LIM-48）；其他失败使构造函数抛出。

> 依据（R6SA-2）：`mkdirSync(root, {recursive: true})` 建出的根目录（和它一并建出的上级目录）在父目录里的名字曾经从不 `fsync`：按崩溃模型，首次启动之后确认的创建和追加在断电后全部不见。只同步本进程新建的几级不够：一个更早的进程可能建了它们、没来得及同步就死了，磁盘上看不出哪几级是新的，所以每次构造都同步到文件系统的顶；顶上的目录在挂载之前就有了。用真实路径，因为符号链接指向的目录才是名字所在的地方。代价是构造时每一级一次目录 `fsync`，只在启动时。

**REQ-S63 根目录不会被重建**：`root` 只由构造函数创建。此后它不在了（被移走、删除）时：装载查过 `snapshot.json` 之后（不论找没找到），先看 `root` 在不在，不在就抛出 `the storage root <root> is not there any more (moved or removed?); it is not made again`，而不是返回 `null`；`create` 只建文档目录这一级（REQ-S26 第 3 步），`root` 不在时同样抛出；记住的文档的下一次写入在打开日志之前看根目录（REQ-S90），以这条消息被拒绝，带 REQ-S57 的标记，直到再次装载（REQ-S52）。

> 依据（第六轮评审 QA4、R6SA-2）：`create` 曾经用 `mkdir -p` 建文档目录：根目录被移走之后，它在原处建出一个新的、名字从未同步过的根目录，把新文档放进去；而装载对每个文档都返回 `null`，Hub 配置了 `create` 时，每个被打开的文档都成了一个新的空文档。根目录不见了是运维要知道的事，存储不替他补上。

**REQ-S66 根目录是构造时的那个目录**：构造函数取 `root` 的真实路径（REQ-S62 也用它），记下这个目录的设备号和 inode 号。此后在一次装载、创建、写入的各步之间对这个路径 `stat`（位置见 REQ-S90；按 REQ-S50：只有 `ENOENT`、`ENOTDIR` 算不在，别的错误原样抛出）。不在 → REQ-S63 的消息；设备号或 inode 号与记下的不同 → 抛出 `the storage root <root> is another directory than the one this storage was made on (moved away and made again, a copy put in its place, or a volume no longer mounted there?); it is not used`，不读也不写其中的任何东西，什么也不记住（剩下的窗口见 REQ-S90 末段与 LIM-27）。装载和创建的这两种拒绝都不带 REQ-S57 的标记：重新装载也一样。记住的文档的下一次写入在对目录 `fsync`、打开日志之前看根目录，以同样的消息被拒绝（REQ-S52），带标记；用硬链接做的副本也一样，它的日志是同一个文件，REQ-S36 第 2 点看不出来（第八轮评审 R8SA-2）。房间停机，下一个 `hello` 的装载得到上面的消息，客户端得到非致命的 `INTERNAL`，原因交给 `onError`。同一个卷重新挂载之后设备号变了（某些自动挂载、FUSE）时，根目录也被当作另一个目录，直到重启（LIM-77）。

相对路径在构造时解析：进程此后改变工作目录，存储仍在原来那个目录里读写。符号链接在构造时解开：运行中把链接换到另一个目录（蓝绿部署的 `ln -sfn <新目录> current`）不移动存储，它继续读写构造时链接指向的那个目录，直到用新的 `FileStorage` 重新构造（重启服务）；新的存储跟着链接走。原来的目录这时仍在、仍是那个目录，所以不报错：换链接的人要知道运行中的服务没有跟过去。

> 依据（第七轮评审 R7SA-1）：根目录曾经是一个路径。运维把它移走、在原处新建一个空目录之后（恢复脚本、部署步骤的 `mkdir -p`、卷没有挂上时挂载点下的空目录），装载在新目录里找不到文档，返回 `null`，配置了 `create` 的 Hub 把每个已确认的文档建成 rev 0 的新文档（评审者的探针：rev 2 的文档重连后从 0 开始）；REQ-S63 只挡住了"什么也不在"。相对路径曾在每次调用时按当时的工作目录解析：改变工作目录之后，文档在另一个目录里被查找和创建。REQ-S62 已经用真实路径同步，读写却用写下的路径，两者可能不是同一个目录。找到了 `snapshot.json` 也要看根目录：在原处放回的副本里有文档，它们照常装载，而运行中的房间、记住的日志都属于原来那个目录。代价：每次装载多 1 到 2 次、每次 `create` 多 1 次 `stat`，本机每次约 1 µs（线程 CPU 时间；新建存储并装载一个 10 个条目的小文档从约 66 µs 到约 78 µs，其中多出的还有构造时的一次 `stat`；第七轮存储处置记录）。没有覆盖的情形见 LIM-27：换上的目录恰好有同样的设备号和 inode 号。第八轮起看根目录的位置、次数与代价见 REQ-S90。

**REQ-S90 一次调用的各步之间都看根目录**（第八轮评审 R8SA-1、R8SA-2）：Node 没有相对于一个打开着的目录读写的调用（`openat`），存储的每一步都按路径做，所以 REQ-S66 的检查（同样的两条消息，按 REQ-S50 判断）不是每次调用做一次，而是做在一次调用按路径的各步之间：

1. 装载（`load`，以及 `append`、`saveSnapshot` 隐含的那一次，REQ-S27）：查过 `snapshot.json` 之后（第 2 步）；读出快照、查过 `log.jsonl` 之后，找没找到都看（第 3 步）；补建日志之前（并比对快照，REQ-S97）、建出之后的 `onNotice` 返回之后（第十六轮起通知在建出之后，R16SA-2；它抛出时撤回之前也看）；扫描完日志之后、截断和通知之前（第 5 步，并比对快照和日志）；搁置日志时每一次改名之前（REQ-S37，并比对），改名之后（并比对搁置的文件），`onNotice` 抛出、或建不出新日志时撤回之前（`onNotice` 返回之后，下一次按路径做事是第 7 步，它先看）；删除崩溃留下的临时文件之前（第 7 步：日志的 `fsync` 之后，QA5）；删除临时文件、同步目录之后、记住之前（第 7 步，并比对快照和日志）。
2. `create`（REQ-S26 第 3 步）：建文档目录之前；建了之后、打开日志之前（这时发现根目录被换掉就抛出，建的目录不删，R9SA-3）；日志 `fsync` 之后、写快照的临时文件之前（QA5）；快照链接到名字之前（并比对临时文件和日志，REQ-S116）；链接之后、删除临时文件的名字之前（QA5）；记住之前（并比对快照和日志）。
3. 记住的文档的 `append`、`saveSnapshot`：被拒绝的检查（REQ-S52）之后、对目录 `fsync`（REQ-S51）和打开日志（REQ-S36 第 2 点）之前；`saveSnapshot` 写临时文件之前（QA5），快照改名到位之前（并比对临时文件）与之后（并比对 `snapshot.json`）；整理打开临时文件之前，新日志改名到位之前（并比对临时文件、旧日志与快照）与之后（并比对新日志，REQ-S35 第 3 步）。这里的失败拒绝该文档（REQ-S52），带 REQ-S57 的标记，消息是 REQ-S63、REQ-S66 或 REQ-S97 的消息；改名之前失败时按 REQ-S26 删除临时文件（只在它的名字上仍是建出的那个文件时）。

装载、创建的失败不带标记，什么也不记住（装载第 1 步已经忘掉该文档）。所以一次调用进行当中被换上的目录（运行中恢复备份：`mv data data.old; mv backup data`）不被读进来交出去，不被改动，不被记住，下一次装载报 REQ-S66 的错；在两次检查之间换上、又换回来的目录，读到的文件由 REQ-S97 的比对发现，这次调用同样失败。剩下的（LIM-27，`storage.r9.test.ts` 逐一固定）：(a) 一次"找不到"没有文件可比对：查 `snapshot.json` 时换上一个没有该文档的目录、查完又换回来，装载返回 `null`（配置了 `create` 的 Hub 随后的 `create` 在原目录里遇到 `document <unit> exists`，什么也不改）；查 `log.jsonl` 时这样，运维收到一个不实的补建通知，随后装载以 REQ-S27 第 3 步的 `after all` 失败；`create` 查快照时这样，随后打开的日志非空或链接遇到已有的名字，`create` 失败，什么也不覆盖（第十轮起 `create` 不再按路径查日志，REQ-S26 第 2 步）。(b) 在一次检查与紧接着的那一次按路径的改动之间（本机线程 CPU 时间，中位数 3–40 µs；机器繁忙时 p90 可到约 90 µs，最长约 160 µs，评审者 A 的 p5，第十轮评审的疑点 QA1）换上的目录得到那一次改动：一个空目录、一个空日志（它在那里没有时）、一个临时文件、删掉它的临时文件、把它自己的日志改名搁置（REQ-S37 的改名在比对之后），或者把它自己的临时文件（崩溃的残留）改名或链接到它的快照、日志的名字上；之后的检查或比对发现它，这次调用失败（写入时拒绝该文档）。两种情形下，原来的根目录里没有任何文件因换上的目录而改动。

> 依据（第八轮评审 R8SA-1、R8SA-2）：REQ-S66 曾在一次调用里只看一次根目录，之后按路径做事。一次装载读快照的时候换上的备份（7 MB 的快照在本机要读、解析 25–54 ms，线程 CPU 时间）被交出去、被记住、此后被写入；或者原目录的快照和备份的日志被拼在一起，备份里的日志被搁置、新建空日志，备份因此被改坏；经 Hub 时作者在原目录的快照上被欢迎，下一个 rev 被确认并写进备份；`create` 在换上的目录里建出文档。根目录被换成用硬链接做的副本（`cp -al`）时，记住的文档的日志是同一个文件，REQ-S36 看不出来，下一次快照改名进了副本。评审者的草图（打开日志之后再看一次）挡住了其中三种，挡不住 `create` 和硬链接，所以改为在每一段按路径的读写之间看。代价（本机，线程 CPU 时间，`.review-scratch/r8-storage-fix/p-window.log`）：一次看约 1.3 µs；装载一个文档看 4 次（原来 1 次），补建或搁置日志时再多 2 次；`create` 看 5 次（原来 1 次）；记住的文档的 `append` 看 1 次、`saveSnapshot` 看 2 次（原来都是 0 次），整理时再多 1 次；装载一个 10 个条目的小文档约 76 µs（评审者在修复前测得约 80 µs），追加一个条目约 27 µs（第七轮 23–27 µs）。第八轮在这里写的"两次检查之间最长的一段是读、解析快照"不对（第九轮评审 R9SA-2）：扫描日志更长（71 MiB 的日志 123–172 ms），其间有一次按路径的 `open`；保存快照并整理时两次检查之间有 36.6–44.5 ms，其间有一次改名和一次按路径的 `open`。这些段落里换掉又换回来的目录也不只让人"读到另一个目录的东西"：读到的东西曾被拿回原来的目录当作改动的依据（R9SA-1，见 REQ-S97）。

> 依据（第九轮评审 R9SA-1、R9SA-2）：REQ-S97 之后，两次检查之间的长短不再决定能否看出换掉又换回来：读到的文件在用它之前、交出和记住之前都与路径上的那个比对。本机线程 CPU 时间（`.review-scratch/r9-storage-fix/w-windows.log`，`fsync` 关）：两次检查之间最长的一段仍是扫描 71 MiB 的日志，112–138 ms（同一天另一次运行 148–173 ms：本机同时有别的测试），7 MB 的快照约 6 ms，它们由比对覆盖；整理的两遍扫描（约 30 ms）之后、打开临时文件之前多看一次根目录。检查（看根目录或比对）与其后第一个按路径的改动之间：改名 4–9 µs，链接 3–4 µs，建目录 5–6 µs，`create` 建日志 4–5 µs，补建、搁置之后建日志 2–21 µs，建临时文件约 22 µs（其间先查这个名字上有没有东西，REQ-S26；这是机器空闲时的数，不是上限：评审者 A 在负载 18–50 下测得中位数 25–40 µs、p90 68–90 µs、最长 159 µs，第十轮评审的疑点 QA1；第十轮起这一段的长短不再关系到原来根目录里的文件，REQ-S113），删除崩溃留下的临时文件 3–50 µs（装载删两个，第二个在第一个之后），`create` 删除临时文件的名字 4–8 µs（身份比对的 `stat` 与 `unlink` 之间；第九轮 QA5 之前这一段里有链接本身，约 250–270 µs）。`fsync` 开时这些段落里都没有 `fsync`（第九轮评审 QA5：每一处按路径的改动与它之前最近的检查之间，`.review-scratch/r9-storage-fix/qa5-fsync.log`，8 种调用 0 处）。

**REQ-S97 改动只凭同一个文件里读到的东西**（第九轮评审 R9SA-1）：装载、创建、写入对一个文件做的每一个改动（截掉残缺的末行、搁置日志、补建日志、把快照或新日志放到它的名字上），以及交出和记住的东西，都只凭从这个文件本身读到（或写下）的东西：做之前看根目录（REQ-S90），再对路径 `stat`，设备号与 inode 号（按 bigint 比较）必须等于读的（或写的）那个打开的文件的 `fstat`。不同或不在 → 什么也不改、不交出、不记住：装载、创建抛出 `<what> is not the file at <path> any more (the storage root replaced and put back meanwhile?); nothing is done on the strength of it (REQ-S97, LIM-27)`（`<what>` 如 `the snapshot of <unit> that was read`、`the log of <unit> that was read`），不带 REQ-S57 的标记；记住的文档的写入以它拒绝该文档（REQ-S52），带标记。新文件不覆盖已经在的东西：补建、搁置之后的日志和临时文件以 `O_EXCL` 在原处建（REQ-S27 第 3 步，REQ-S37，REQ-S113）；`create` 以不截断的方式打开日志，把快照链接到名字上（REQ-S26）。链接、改名之前比对的是它依据的每一个文件（REQ-S116）。按名字删除临时文件（失败之后，或 `create` 链接之后）也只删建出的那个（REQ-S26）。位置见 REQ-S90；剩下的见 REQ-S90 末段与 LIM-27。

> 依据（第九轮评审 R9SA-1）：REQ-S90 只看根目录。一个在两次检查之间换上、又换回来的目录（运行中恢复的备份）里读到的东西，曾被拿回原来的目录当作改动的依据：备份的日志止于快照之前，原目录的日志（有已确认的 rev 4、5）被搁置；备份没有日志，原目录的日志被临时文件改名覆盖成空的；经 Hub 时下一个变更集又被确认为 rev 4（评审者的 p1、p2，`storage.r9.test.ts` 的矩阵与 Hub 测试）。`create` 在原目录里也能这样把已有的日志覆盖成空的、把已有的快照覆盖成 rev 0（`storage.r9.test.ts`：在别的目录里查快照和日志、换回来之后才看根目录）。比对把"读到的是哪个文件"与"要改的是哪个文件"连在一起：Node 没有 `openat`，按路径的改动仍可能落进换上的目录（REQ-S90 末段 (b)），但原目录里的文件只在读过它本身之后才被改动。代价（本机线程 CPU 时间；次数由 `w-windows.log` 数出，时间是评审者 A 的 p3 在修复后的重跑，`.review-scratch/r9-storage-fix/a-p3-after-final.log`，测量时另一组测试在同时运行）：一次看根目录或比对约 1.2 µs。装载看根目录 7 次、比对 4 次（第八轮 4 次、0 次），补建日志再多看 2 次、比对 1 次，搁置再多看 3 次、比对 3 次；`create` 看 7 次、比对 4 次（5 次、0 次）；`saveSnapshot` 看 4 次、比对 2 次（2 次、0 次），整理再看 5 次、比对 4 次（1 次、0 次）；`append` 不变。装载一个 10 个条目的小文档约 125 µs（修复前 102 µs），`saveSnapshot` 约 188 µs（171 µs），`append` 约 34 µs（44 µs；它走的路没有变），`create` 约 500 µs（305 µs：多出的主要是 `link` 本身，本机约 250 µs）。

**REQ-S116 链接、改名之前比对它依据的每一个文件**（第十轮评审 R10SA-1、R10SA-5）：存储把一个文件链接或改名到一个名字上之前，看根目录，并比对这个改动依据的每一个文件仍是路径上的那个（REQ-S97 的比对：设备号和 inode 号都比，按 bigint）：`create` 链接快照之前，比对写下的临时快照和打开（或建出）的 `log.jsonl`；`saveSnapshot` 改名之前，比对写下的临时快照（日志经核对时打开的描述符读，REQ-S36）；整理改名之前，比对写下的副本、核对时打开的旧日志和刚写下的快照（REQ-S35 第 3 步）；装载搁置日志之前，比对读出的快照和日志（REQ-S37）。所以一次被拒绝的调用（`create` 也一样）在原来的根目录里改动的只有它自己的临时文件（建出、删掉，删掉崩溃留下的名字），以及装载按读到的内容截掉的残缺末行（REQ-S27 第 6 步，经它读的那个描述符）：`create` 不在原来的目录里留下一个 `snapshot.json`（下一次装载会因此发出不实的"日志不见了"的通知），也不把新快照放到一个坏掉的文档留下的日志旁边。`storage.r9.test.ts` 的单次换根目录矩阵在每一个被拒绝的调用（`create` 在内）之后，把原来的根目录与换出那一刻比较，除上面这些之外必须相同。

> 依据（第十轮评审 R10SA-1、R10SA-5）：`create` 曾经在换上的目录里打开日志（那里没有日志，或者有一个空的），根目录换回来之后，只比对了临时快照就把它链接进原来的目录，之后才发现日志不是路径上的那个：被拒绝的 `create` 在原来的目录里留下 `snapshot.json`，旁边没有日志或者是别的文档的残留（评审者 A 的 p1）。项目的矩阵在被拒绝的 `create` 之后不看原来的目录（`ack.head < 0` 时提前返回），所以没有发现。A 的变异体 C1（链接之前只看根目录、不比对临时快照）和 C14（身份只比 inode 号）曾经在项目的测试下存活，现在分别由 `storage.r10.test.ts` 的 "C1" 与 "C14" 两个测试杀死（评审者 A 的 p8、p9）。代价：`create` 多一次比对（约 2 µs，线程 CPU 时间），评审者 A 的 p5 在修复后的重跑中 `create` 看根目录 8 次、比对 5 次，约 508 µs（修复前 7 次、4 次；同一次重跑里一次 `link` 约 239 µs）。

**REQ-S27 加载与残缺的末行**：`load`（以及 `append`、`saveSnapshot` 在没有记录时）：
1. 忘掉该文档（记住的可能属于这个文档的"前一生"，R2P-11；这一次读取失败的话，就什么也不记得）。这也结束一次拒绝（REQ-S52）。
2. 查 `snapshot.json`（按 REQ-S50 判断），再看根目录：不在了，或者不是构造时的那个目录 → 抛出（REQ-S63、REQ-S66）。文档目录是一个符号链接（查之前先 `lstat` 它）→ 抛出（REQ-S148）。没有 `snapshot.json` → `null`（名字上是一个悬空的符号链接时不算没有：抛出，REQ-S148）。以不跟随符号链接的方式打开 `snapshot.json`（REQ-S148），读出，对它 `fsync`（REQ-S61），关闭；文本含有带反斜杠的键 → 抛出 `the snapshot of <unit> has a key with a backslash, which no document of this version holds (02 REQ-M41): it is not parsed (REQ-S67, LIM-50); nothing is handed out`，不解析（REQ-S67）；再解析：不是合法 JSON，或者不是一个 `rev` 为非负安全整数的对象 → 抛出 `corrupt snapshot for <unit>`；解析出的值读不回原文 → 抛出 `the snapshot of <unit> cannot be read back: …`（REQ-S64）。
3. 查 `log.jsonl`（按 REQ-S50 判断），再看一次根目录，找没找到都看（REQ-S90：快照是从根目录读出的，日志是在根目录里找到或找不到的）。没有 `log.jsonl` 时（名字上是一个悬空的符号链接时不算没有：抛出，不通知、不补建，REQ-S148）：比对 `snapshot.json` 仍是读出的那个文件（REQ-S97）；以读写、创建、排他（`O_EXCL`）的方式在原处建一个空的（REQ-S97：不经临时文件和改名，不覆盖任何东西）：它已经在了（找它的时候根目录被换掉、又换了回来，LIM-27）→ 抛出 `the log of <unit> is at <path> after all (the storage root replaced while it was looked for, and put back?); nothing is changed (REQ-S97, REQ-S113, LIM-27)`，什么也没有改，也不通知；建不出来（别的错误）→ 以那个异常失败，不通知。建出之后立刻调用 `onNotice(unit, …)`，消息含 `no log next to the snapshot`（那个日志里可能有快照之后已确认的条目）：通知在建出之后，说的是做成了的事（第十六轮评审 R16SA-2，REQ-S174；此前通知在前，建不出来时运维已被告知"一个新的从快照开始"）；建出与通知之间没有会失败的步骤（第十七轮评审 R17SA-1：两者之间曾有一次 `fstat`，它失败时新日志已经建出、运维却没有被告知，下一次装载找到一个空日志，不再通知）。它抛出时这次装载以它的异常失败：看根目录，对建出的日志 `fstat`（记下是哪个文件），把它删掉（只在名字上仍是它时，REQ-S26），下一次装载找不到日志、再通知一次（`fstat` 或删除失败时见 LIM-151）。它返回之后再看一次根目录（REQ-S90）。有 `log.jsonl` 时以读写、不跟随符号链接的方式打开它（不创建，不截断；REQ-S148）。对描述符（建出的或打开的）`fstat`，记下是哪个文件（REQ-S97）；它也是这个文档的快照（与第 2 步对快照取的设备号、inode 号相同），或本实例记住的另一个文档的快照 → 抛出，什么也不改（REQ-S182）；它是本实例记住的另一个文档的日志 → 抛出（REQ-S137）；它是这次装载在第 1 步忘掉的这个文档自己（通知期间 `onNotice` 同步地调用了存储，§6 不许）→ 抛出 `the log of <unit> was read or written by another call of this storage while this load told the operator (an onNotice that calls the storage, which it must not): it is not loaded by this call; load it again (REQ-S137, §6)`（第十七轮评审 A 的疑点 QA2：曾以 REQ-S137 的消息失败，把同一个文档说成另一个）。进程恰好死在建出与通知之间时运维没有被告知：LIM-171。
4. 分块读出日志（REQ-S38），逐个处理以 `\n` 结尾的行：
   - 不是 REQ-S53 所说的条目 → 抛出 `corrupt log for <unit> at byte <该行的起始位置>`；
   - 行首是 REQ-S53 的样子，这一行却含有带反斜杠的键 → 抛出 `the line of the log of <unit> at byte <该行的起始位置> has a key with a backslash, …`（与第 2 步相同的后半句），不解析这一行（REQ-S67）；
   - 是条目，但解析出的值读不回原文 → 抛出 `the line of the log of <unit> at byte <该行的起始位置> cannot be read back: …`（REQ-S64）；
   - 与上一行的 rev 不连续 → 抛出 `log gap for <unit>: expected <n>, found <m>`；
   - rev > 快照 rev → 放入 `entries`（第一个放入的必须是快照 rev + 1，否则抛出 `log for <unit> does not continue the snapshot`）；
   - 否则放入 `tail` 的窗口：窗口里超过 `keepTail` 条或合计超过 `keepTailBytes` 字节（按该行在文件里的字节数，含换行；恰好等于上限不算超过）时，从最早的一条起丢弃。
5. 扫描完之后，截断、通知、搁置之前，看根目录（REQ-S90），并比对读出的快照、扫描的日志仍是路径上的那两个文件（REQ-S97：截掉残缺的末行、搁置日志，都只凭从这个文件本身读到的东西）。日志里有条目而最后一个条目的 rev 小于快照 rev → 按 REQ-S37 搁置日志（日志原样搁置，最后一个 `\n` 之后的字节也在里面，不截断），跳过第 6 步。
6. 否则：最后一个 `\n` 之后还有字节时，那是一次没有完成的追加，把文件截断到最后一个完整行的末尾；然后（截没截都）对日志 `fsync`（REQ-S61：截断，连同此前只在页缓存里的行，在交出去之前写下去），失败就抛出。
7. 看根目录（第 6 步的 `fsync` 可能要一会儿，第九轮评审 QA5），删除崩溃留下的 `snapshot.json.tmp`、`log.jsonl.tmp`（尽力而为，失败被忽略）。对文档目录和 `root` 各 `fsync` 一次（REQ-S51），失败就抛出。再看一次根目录（REQ-S90），比对 `snapshot.json`、`log.jsonl` 是读出（或新建）的那两个文件（REQ-S97）。记住日志：`last` = 最后一个 `entries` 的 rev（没有时为快照 rev），`floor` = 文件里第一个条目的 rev − 1（文件为空时为 `last`），`size` = 文件字节数，`dev`、`ino`、`mtimeNs` 取自打开的描述符，`snap` = 快照 rev。关闭描述符。返回 `{snapshot, entries, tail}`。

第 2–7 步抛出异常时关闭描述符，什么也不记住。第 4 步抛出时（损坏、带反斜杠的键、读不回、不连续）还没有改动任何文件。存储只看条目的 `rev`；条目其余字段是否合格由读它的房间判断。

> 依据：没写完的一行说明进程在 `append` resolve 之前死了，`ack` 从未发出，丢掉它与"这个提交从未到达"等价；截断文件是为了让下一次追加从干净的行首开始，而不是接在半行后面（R1P-28）。中间的坏行则不可能由崩溃产生，所以是错误而不是被丢弃。第 1 点：文档目录被删除后以同一 id 重新创建时，缓存的描述符曾指向已删除的旧日志，确认过的提交写进了一个看不见的文件（R2P-11）。"是不是条目"曾经只看 JSON 语法：`{}`、`42`、`"x"` 这样的行被当作 `tail` 交给房间，`{"rev":"3"}` 让之后的追加报 `expected 31`（字符串拼接），`null` 抛出 `TypeError`（R4S-3）。最后一行完整（有换行）却不是条目时同样抛出：某些文件系统在断电后可能留下这样的行（后面的页已落盘、前面的页是零），而那一条从未被确认；存储不替运维判断它是崩溃的残留还是损坏，见 LIM-16。

**REQ-S53 日志的行**：`append` 写出的一行总以 `{"rev":<十进制数字>` 开头，后面是 `,`（其余字段按对象里的顺序）或 `}`，无论条目对象里键的顺序如何。装载时一行满足以下全部条件才是条目：以 `{"rev":<数字>` 加 `,` 或 `}` 开头；整行是合法 JSON 的对象；解析出的 `rev` 等于行首那个数字，并且是非负安全整数。否则是 `corrupt log for <unit> at byte <n>`。是条目、解析出的值却读不回这一行的，不是损坏，见 REQ-S64。整理只读行首（REQ-S35 第 1 步），所以它与装载对每一行的 rev 看法相同；遇到不是这样开头的行（只可能是别人在存储背后写的，LIM-27）时整理被拒绝，不去猜。

> 依据：装载曾经用 `JSON.parse` 认 rev（同名的键取最后一个），整理用行首的正则（取第一个）。装载时认作 rev 3 的行，整理当作 rev 1，快照之后的一个条目被删，留下的日志接不上快照，文档打不开（R5SA-4）。`JSON.stringify` 不写重复的键，但键的顺序由调用方的对象决定：`rev` 不在最前时，行首读不出 rev，整理只能去解析整行。

**REQ-S64 读得回的文本**（`MemoryStorage` 与 `FileStorage`）：存储解析的一段文本（`snapshot.json` 的内容、日志的一行、`MemoryStorage` 存着的快照和条目的文本）含反斜杠时，把解析出的值按存储写它的方式再写一遍（日志的行按 `append` 的写法：`rev` 在前，其余部分是 `JSON.stringify` 的结果，REQ-S53；其他文本是 `JSON.stringify` 的结果），必须与原文逐字相同；否则 `load`（以及 `FileStorage` 的 `append`、`saveSnapshot` 隐含的装载）被拒绝：`<这段文本> cannot be read back: JSON.parse of it, written out again, is not what it says (R4T-F2, LIM-49); nothing is handed out`，其中 `<这段文本>` 是 `the snapshot of <unit>`、`the line of the log of <unit> at byte <n>` 或（`MemoryStorage`）`the line of the log of <unit> at entry <i>`（第十三轮评审 R13SB-3 之前是 `entry <i> of the log of <unit>`）。不含反斜杠的文本不比较。

这是损坏（`corrupt …`）和残缺的末行之外的第三种情形：字节是对的，是这个进程读错了（或者文本不是存储写的样子），换一个进程或者换掉文本就能读。所以它不被当作损坏，也不被当作崩溃的残留：在改动任何文件之前抛出，不截断，不搁置日志（REQ-S37），不删除临时文件，什么也不记住；拒绝不带 REQ-S57 的标记。存储自己写下的文本总能读回；`MemoryStorage` 的 `saveSnapshot` 删除旧条目时只从行首读每个条目的 `rev`，不解析（`restore` 放回的、不是这样开头的文本不是条目，`saveSnapshot` 被拒绝，REQ-S115）。`FileStorage` 不解析含有带反斜杠的键的文本（REQ-S67），所以它这里比较的只是别的转义（引号、换行、写成 `\u` 的其他字符）。

> 依据（R4T-F2，第四轮 OT 评审）：在 Node 24（V8 13.6）上，`JSON.parse` 在构建过一个含反斜杠的键之后，可能把此后另一个对象里同一位置（前面的键相同）的一个转义写法的键当作先前那个键（LIM-46）。存储曾经把这样读出的条目原样交出：在原来的实现上，见证测试的第二个文档的条目带着第一个文档的键被装载出来（`storage.r6.test.ts`；第七轮移到 `storage.r7.keys.test.ts`，那个对象由测试自己建出：REQ-S67 之后存储不再写、也不再解析这种键）；房间以它重放，得到的不是写下的状态（经房间的后果没有测）。这里不需要知道哪个引擎有这个缺陷：读不回原文就不交出去。代价：含反斜杠的文本多一次序列化和比较（测量见第六轮存储处置记录）；不是存储写的样子的文本（缩进过的、写成 `a` 的）含反斜杠时打不开，要先改写成 `JSON.stringify` 的样子（LIM-49）。日志的行按 `append` 的写法比较而不是按 `JSON.stringify(解析结果)`：一个带索引键（`"0"`）的条目，`JSON.stringify` 会把那个键写在 `rev` 之前，于是 `append` 写下的行再也读不出来（第六轮存储修复自查）。

**REQ-S67 带反斜杠的键**（`FileStorage` 与 `MemoryStorage`）：一段要解析的文本（`snapshot.json` 的内容、日志的一行）里有一个键，解码之后含反斜杠（写成 `\\` 或 `\u005c`、`\u005C`；05 REQ-P29 的 `hasKeyWithBackslash`）时，存储不解析它：装载（以及 `append`、`saveSnapshot` 隐含的那一次）被拒绝，消息 `<这段文本> has a key with a backslash, which no document of this version holds (02 REQ-M41): it is not parsed (REQ-S67, LIM-50); nothing is handed out`，`<这段文本>` 与 REQ-S64 相同。与 REQ-S64 一样，这不是损坏，也不是崩溃的残留：在改动任何文件之前抛出，不截断、不搁置、不删除临时文件、不调用 `onNotice`，什么也不记住，不带 REQ-S57 的标记（重新装载读到的是同样的文本）。写的一侧对称：`create`、`saveSnapshot` 的快照、`append` 的条目的文本含有这样的键时，在写任何东西之前抛出 `the snapshot of <unit> has a key with a backslash, which this storage would not read back (REQ-S67, LIM-50); nothing is written`（条目是 `the entry of <unit> at revision <rev> has a key …`），所以存储自己写下的文本总能装载。扫描之前先看文本里有没有 `\\`、`\u005c` 或 `\u005C`：都没有就不扫描。`MemoryStorage` 做同样的检查，消息相同（条目以它在文档里的位置称呼，`the line of the log of <unit> at entry <i>`，§5、LIM-100）。

> 依据（LIM-50 的跟进，第七轮存储处置）：在 Node 24（V8 13.6）上，解析一个带这种键的文本，就在进程里建出了那个形状的对象，此后同一位置上写成转义形式的键可能被读错（LIM-46）；房间在存储解析之后才按 REQ-S65 拒绝这样的快照，已经晚了，而客户端每次重试都让存储再解析一次。这样的文本只能来自 `OT_VERSION` 4 之前的版本或别的途径，或者部署自己的 `RoomOptions.clientId` 给出了含反斜杠的 id（快照的 `seqs` 以 client id 为键）：这样的快照现在写不下（房间按 REQ-S10 报告错误、继续运行，日志不被整理），见 LIM-51。代价（本机，线程 CPU 时间，中位数，第七轮存储处置记录）：值里没有反斜杠时，一个 16 MB 的快照多约 0.3 ms；值里只有别的转义（引号、换行）时多约 4.5 ms（解析它约 30 ms）；值里有反斜杠（例如 Windows 路径）时整段扫描约 25 ms，16 MB 的快照加 5 万行日志的一次装载从约 130–145 ms 到约 170–190 ms，`saveSnapshot` 从约 33 ms 到约 60 ms。追加一个条目的代价量不出来。

**REQ-S37 止于快照之前的日志**：`load` 发现日志非空、但最后一个条目的 rev 小于快照 rev 时（例如恢复了一份"快照比日志新"的备份：逐个文件复制，先复制了日志）：先定下旧日志的新名字：`log.jsonl.before-<快照 rev>`；那个名字上是目录时（`lstat`，不跟随链接；运维或恢复工具放的），不动它（`rename(2)` 不能把文件改名到目录上），依次取 `log.jsonl.before-<快照 rev>.1` 到 `.15` 里第一个上面不是目录的（第十五轮评审 R15SA-3）；名字上是这个日志自己的另一个名字（硬链接：设备号、inode 号与读出的日志相同；运维用 `ln` 把搁置过的日志放回原名，或者事先链接了一份）时同样跳过它：`rename(2)` 在同一个文件的两个名字之间什么也不做、报告成功，日志会留在原名上，之后的比对以 REQ-S97 的消息失败，每一次装载都如此（第十七轮评审 R17SA-2）；这 16 个名字上都是目录或这样的名字时这次装载失败：`a directory, or another name of this very log (a hard link), is at <log.jsonl.before-<rev> 的路径> and at each of .1 to .15 after it, the names the log of <unit>, which ends before its snapshot, is set aside to: none is taken away, the log is not set aside, and the document is not loaded (REQ-S37, REQ-S157)`；看名字本身失败时（`ENOENT`、`ENOTDIR` 以外的错误）以那个异常失败；这两种都在改动任何东西之前，也不告诉运维。然后关闭读日志的描述符，只关一次：关闭报告失败时（系统照样放掉了描述符）这次装载以关闭的异常失败，什么也没有告诉、没有改（第十五轮评审 R15SA-4，REQ-S39 第 1 点）。然后看根目录，比对读出的快照和日志仍是路径上的那两个（REQ-S90、REQ-S97），把 `log.jsonl` 原样（最后一个 `\n` 之后的字节也在里面，残缺的末行不截，R6SA-4）改名为定下的名字（上面已有的文件、符号链接、FIFO、套接字被换掉：改名换的是名字，不跟随链接）。改名报告失败时先看它是不是其实做成了（第十七轮评审 R17SA-1：网络文件系统重发了请求，第一次做成、第二次报告失败）：那个名字下是读出的日志、原名下不再是它 → 当作改名成功往下做，通知里加上 `(it was moved although the rename reported an error: <系统的消息>)`（此前这种情形以 REQ-S97 的消息失败：日志已经搁置，运维不知道它在哪里）。判断用的这两看之一本身失败时不知道做没做成：这次装载失败，说它不知道，说出两个名字（REQ-S184，第十八轮评审 R18SA-1、R18SB-3）。否则（第十六轮评审 R16SA-2）看那个名字（`lstat`）：上面有东西（系统不让改名覆盖的文件，例如 macOS 的 `chflags uchg`、Linux 的 `chattr +i`，`EPERM`；看过之后放上的目录，`EISDIR`）→ 与目录一样跳过它，取后面第一个上面不是目录、也不是这个日志的另一个名字的，再比对、再改名；上面没有东西（这个进程不能写的文档目录，`EACCES`；别的错误），后面没有名字了，或者看名字本身失败 → 这次装载失败：`the log of <unit> ends at revision <N>, before its snapshot at <rev>, and could not be moved to <名字> (<系统的消息>): it is where it was, nothing is changed or told, and the document is not loaded (REQ-S37, LIM-114)`（改名的异常是它的 `cause`），日志还在原处，什么也没有告诉。改名之后看根目录，比对改名后的那个名字下是读出的日志（改名做在了别的目录里时，原来的日志还在原处，这次装载失败；这一比对本身失败时也像下面那样撤回，日志改回原名，第十七轮评审 R17SA-1）；按 REQ-S27 第 3 步在原处排他地建空的 `log.jsonl`；建出之后立刻调用 `onNotice(unit, …)`，中间没有会失败的步骤（R17SA-1：两者之间曾有一次 `fstat`，它失败时日志已经搁置、新日志已经建出，运维却没有被告知），消息含 `does not reach the snapshot` 和旧日志实际所在的名字：通知说的是做成了的事（REQ-S174；第五轮到第十五轮通知在改名之前，改名失败时运维已被告知一个日志并不在那里的名字）；消息里"日志止于 rev N"的 N 是被搁置的那个文件的最后一个 rev。比对失败、建新日志失败或通知抛出时，这次装载以那个异常失败，做成的撤回：看根目录，对建出的日志 `fstat`、把它删掉（只在名字上仍是它时；`fstat` 失败时不知道它是哪个文件，不删，LIM-151），比对搁置的名字下仍是读出的日志，原名上没有东西时改回原名；撤回的每一步失败都被丢弃（REQ-S174），下一次装载遇到同样的日志、再通知一次（撤回没做完时见 LIM-151）；进程死在改名与通知之间时，运维得知的少一些或者没有得知：LIM-171。通知返回之后，第 7 步按路径做任何事之前先看根目录（REQ-S90）；返回 `entries: []`、`tail: []`。日志恰好止于快照 rev 时不属于这种情况，照常作为 `tail`。

> 依据：这种日志曾被接受，`last` 取快照 rev；下一次追加把快照 rev + 1 接在一个更早的 rev 后面，日志从此有缺口，下一次 `load` 抛出 `log gap`，文档再也打不开，而那次提交已经被确认（R3P-7）。快照携带的状态比日志新，以它为准不丢任何东西；旧日志里的条目都在快照之前，只可能用于补发，而它与快照之间缺了一段，连补发也用不上。改名而不是删除，是因为这是一次不正常的恢复，运维也许还需要它。新日志和这次改名必须在装载返回之前持久（装载的最后对目录 `fsync`，REQ-S51）：否则此后确认的追加写在一个目录项还不持久的文件里，而改名也还不持久，断电后旧日志回到原名，那些追加丢失（R4S-7）。通知曾经在改名之后才发出：`onNotice` 抛出时日志已经搁置，下一次装载没有可报告的东西，运维不知道有 `log.jsonl.before-<rev>`（R5SA-7）。之后又在截掉残缺的末行之后才发出：`onNotice` 抛出时文件已经短了一截（R6SA-4）。第五轮起通知改在改名之前，第十六轮评审 R16SA-2 发现这使通知可能说假话（名字上有系统不让覆盖的文件、目录不能写时改名失败，运维已被告知日志移到了那个名字）；现在通知在做成之后，抛出时撤回，所以 R5SA-7（抛出之后下一次装载再通知）与 R6SA-4（不截）仍然成立。搁置的文件不再被读，所以不截它，运维拿到的是装载找到的样子。

**REQ-S184 搁置的改名报告失败，判断它做没做成的那一看又失败**（第十八轮评审 R18SA-1、R18SB-3）：REQ-S37 的改名报告失败之后，存储看两个名字判断它做没做成（`lstat`：搁置的名字下是不是读出的日志，原名下是不是不再是它）。这两看之一本身失败时（`EIO`）不知道做没做成：这次装载失败，`the log of <unit> ends at revision <N>, before its snapshot at <rev>; the rename to <名字> reported an error (<改名的消息>), and whether it was made cannot be told (a look at the two names failed): the log is at <log.jsonl 的路径> or at <名字>, nothing else is changed or told, and the document is not loaded (REQ-S184, LIM-151)`（改名的异常是它的 `cause`）：不建新日志，不通知，不撤回。文档目录在其间被别人换成一个文件时（Node 24 对路径中间是文件的 `lstat` 抛 `ENOTDIR`，A 的疑点 QA1）也以这句失败，那时两个名字下都没有它：调用期间别人的改动，LIM-27。判断有了结果（没做成）之后，再看那个名字上有没有东西、找下一个名字时失败，日志确实在原处：仍是 REQ-S37 的 `it is where it was`。改名其实做成了时，下一次装载在原名下找不到日志，按 REQ-S27 第 3 步补建并通知 `no log next to the snapshot`（真的，但不说旧日志在搁置的名字下：LIM-151 (5)）；没做成时下一次装载照常搁置并通知。要两次接连的故障（改名报告失败，接着看名字失败）。`storage.r18.test.ts` 逐个注入改名之后每一看的失败（改名做成与否，两个名字，第 1 到 3 次）：说 `it is where it was` 的，日志在原处、搁置的名字下没有东西；说不知道的，日志在两个名字之一下，消息说出两个。收尾决定（第十九轮评审 A 的疑点 QA2，不改代码）：第一看（搁置的名字）失败时，再看一次原名（一次 `lstat`）有时能说出"没做成"（原名下仍是读出的日志）。不加：要两次接连的故障才走到这里，说的（日志在两个名字之一下）是真的，运维照它找得到日志，下一次装载照常搁置并告诉，什么也不丢；多一看是又一个会失败的步骤，它失败时仍要说不知道，而这次装载照样失败。

> 依据（第十八轮评审 R18SA-1 = R18SB-3，A 的 `p1-where-it-was` 与 `f3` 的 W 列，B 的 `a2`）：判断在一个丢弃异常的清理步骤里（REQ-S174 第 1 点），看名字失败曾被当作"没做成、名字上没有东西"，装载以 `it is where it was, nothing is changed or told` 失败，而日志已在 `log.jsonl.before-<rev>` 下；下一次装载补建日志、通知"没有日志"。修复前 `storage.r18.test.ts` 的这一组以那句消息失败（`.review-scratch/r18-storage-fix/logs/failfirst-orig.log`）。

**REQ-S35 日志整理**：`saveSnapshot` 写好快照之后，若日志的字节数（`size`）大于 `compactAboveBytes`（上一次整理失败之后，还要大于那时的 `size` 加 `compactAboveBytes`，REQ-S140）：

0. 看根目录（REQ-S90），按 REQ-S113 新建 `log.jsonl.tmp`（上一次中断的整理留下的这个名字先被删掉，已有的文件从不被打开写入；名字上到那时又有了东西 → 整理失败，那个东西不动，第十轮评审 R10SA-3；名字上的东西删不掉 → 整理失败，REQ-S119）。在扫描之前建它（第十二轮评审 R12SA-1）：建不出来时不扫描。
1. 分块从头扫描各行，直到第一个 rev > 快照 rev 的行（rev 从行首的 `{"rev":<数字>` 读出，REQ-S53；有一行不是这样开头时不猜它的 rev：日志在存储背后被改过（LIM-27），拒绝该文档（REQ-S52），抛出 `corrupt log for <unit> at byte <n>`）。记下快照覆盖了多少行（`seen`）、其中最后一行的 rev，以及快照之后的条目从哪个字节开始（`covered`）。
2. 保留的尾部从这 `seen` 行的最后 `keepTail` 行里最早的、满足 `covered − 起始位置 ≤ keepTailBytes` 的那一行开始（再扫描一遍来找到它，不为每一行保存任何东西）；没有这样的行（或 `keepTail = 0`）时尾部为空，从 `covered` 开始保留。起点是文件开头时删掉第 0 步建的副本（按 REQ-S26，只在名字上仍是它时），别的什么也不做。
3. 否则：把从起点到 `size` 的字节分块复制进副本（读到的比记住的 `size` 少：日志在存储背后被截短，拒绝该文档，REQ-S52）（短写时循环写完）；`fsync`；关闭副本（改名之前：疑点 QB1，REQ-S149）；对旧日志（核对时打开的描述符）再 `fstat` 一次：字节数或修改时间与记住的不同（复制期间有第二个写者追加过，LIM-10）→ 放弃：删除临时文件，拒绝该文档（REQ-S52），抛出 `the log of <unit> was changed by somebody else: …`；否则看根目录，比对路径上的 `log.jsonl.tmp` 是写下的副本、`log.jsonl` 是核对时打开的旧日志、`snapshot.json` 是刚写下的快照（REQ-S90、REQ-S97：不是就拒绝该文档；临时文件按 REQ-S26 只在它的名字上仍是建出的副本时才删，复制或 `fsync` 失败时也一样），再 `rename` 覆盖 `log.jsonl`（改名报告失败时看名字上是什么，REQ-S149 第 2 点）；看根目录，比对 `log.jsonl` 是这个新文件（改名做在了别的目录里 → 拒绝该文档，REQ-S52）；记住的日志换成这个新文件：`size` 减去删掉的字节数，`floor` = 保留的第一行的 rev − 1（尾部为空时为快照覆盖的最后一行的 rev），`dev`、`ino`、`mtimeNs` 取自新文件（REQ-S137 的索引随之换成它）；对目录 `fsync`，失败时记下目录待同步（REQ-S51，REQ-S149 第 3 点）。改名之前的任何一步失败时按 REQ-S26 删除临时文件。

整理失败时新快照已经就位，`saveSnapshot` 照常兑现（REQ-S140）；只有拒绝该文档的失败（REQ-S52：日志被改过、被截短、根目录被换掉）以带 REQ-S57 标记的拒绝抛出。失败在改名之前时，旧日志完好（REQ-S22），也没有留下临时文件（比对时发现根目录已被换掉的除外：写下的副本留在原来的根目录里，由下一次装载删除，REQ-S26）；改名本身报告失败、改名之后对目录的 `fsync` 失败时各是什么结果见 REQ-S149：记住的总是盘上的那个日志；目录的 `fsync` 失败时改名还不持久，在目录同步成功之前，该文档不再确认任何东西（REQ-S51）。整理之后日志不超过 `keepTailBytes` 加上快照之后的条目。

> 依据：日志曾从不缩短；长期使用的文档最终超过 Node 一次能读入的 2 GiB，再也打不开（R2P-9）。只在快照之后整理，被删的条目一定已在快照里；保留一段尾部，使重启后落后不多的客户端仍能补发（REQ-S13、REQ-S23）。第二轮的修复只按条数保留：6 000 条各 12 MB 的条目是 77 GB，一个写者 181 次提交就让日志超过 2 GiB，而且整理本身要把整个文件读进内存，超过 2 GiB 时每次都失败（R3P-8）。按字节保留之后，日志超过 `compactAboveBytes`（64 MiB）才整理，整理后不超过 `keepTailBytes`（32 MiB）加上快照之后的条目，所以两次整理之间至少隔着约 32 MiB 的追加，重写的字节数与追加的字节数同一量级（此前每 200 个 rev 重写约 6 200 条，放大约 31 倍）。快照之后的条目有多少由房间决定（§3.11）。扫描两遍而不是把最近 `keepTail` 行的位置记在一个数组里：那个数组的大小曾经取自选项（R4S-4）。

**REQ-S38 不整份读入日志**：装载和整理都以 `chunkBytes` 为单位读 `log.jsonl`，同一时刻在内存里的只有一块和正在拼接的一行（一行跨块时，已读到的部分被复制出来保存，因为块缓冲会被下一次读覆盖）。行按字节 `0x0A` 切分，整行拼好之后才按 UTF-8 解码，所以多字节字符被块边界切开不影响结果。整理时的复制同样分块。

> 依据：`readFileSync` 读不了超过 2 GiB 的文件，日志一旦超过，文档打不开，整理也做不了（R3P-8）。装载时 `entries`（快照之后的全部条目）和 `tail`（有上限）仍然在内存里，见 LIM-16。

**REQ-S39 调用之间不占用描述符；记住的文档有上限**：

1. `FileStorage` 的每个方法在返回（resolve 或 reject）之前关闭它打开过的每一个描述符，每个至多关一次（第十五轮评审 R15SA-4：搁置日志之前的那次关闭失败时，同一个号码曾在 `finally` 里再关一次，这时没有别人打开过东西的，装载以 `EBADF` 失败而不是关闭的异常；其间进程里有人打开了东西、拿到这个号码的，存储关掉的是别人的描述符。那次关闭现在先把 `finally` 要关的号码作废再关；其余每一处关闭都查过，每个描述符只有一条路径关它，失败时也不再关）。关闭报告失败时（第十四轮评审 A 的疑点 QA1；系统照样放掉了描述符）：`saveSnapshot` 关闭只读的日志描述符见 REQ-S140，快照存下了的照常兑现并告诉运维；其余调用以关闭的异常失败，已经做成的照旧（装载时已经记下的记录仍描述盘上的日志，下一次写入照常核对它，REQ-S36）。这一句只管调用本来成功时的关闭；调用已经失败时（前面一步失败、拒绝该文档）关闭是清理，它的失败被丢弃，调用以第一个失败结束（REQ-S174）。
2. 记住的日志超过 `maxRemembered` 个时，忘掉最久没有使用的那些（`append`、`saveSnapshot` 每次用到记录都算一次使用，装载和创建也算）。被忘掉的文档下一次写入时先从磁盘读出，以磁盘上那时的内容为准：目录没有被别人换过时，结果与一直记着相同；在此期间被换成另一段同样长的历史时，一直记着的存储会拒绝这次写入，被忘掉的存储却接在那段历史后面（LIM-27）。被拒绝的文档（REQ-S52）同样占名额、同样可能被忘掉。记着的文档再次写入时不读日志。

`close()`：忘掉全部文档，包括被拒绝的（REQ-S52）和目录待同步的标记（REQ-S51），以及 REQ-S137 的索引与 REQ-S139 已告诉过的原因，所以之后对它们的调用先从磁盘读出（其中会对目录 `fsync`）。没有需要关闭的东西；之后这个实例仍可使用。

> 依据：第三轮让日志在装载时打开并一直开着，而 Hub 卸载房间时并不通知存储，所以设了 256 个的上限；同时使用的文档超过它时出现 R4S-1（见 REQ-S36 的依据）。现在每条记录只是几个数，上限只为了让长时间运行、打开过很多文档的进程不无限地记下去；默认值下，只有同时在写的文档超过 65 536 个时才会有文档因被忘掉而重读日志。

**REQ-S174 一步失败之后的每一步（双重故障）**（第十六轮评审 R16SA-1、R16SA-2、R16SA-3、R16SA-5、R16SB-1、R16SB-2）：`FileStorage` 的一次调用里，一步失败之后还要做的事（关闭这次调用打开的描述符、删掉这次调用建出的临时文件或新日志、把搁置的日志改回原名）是清理。一条规则管它们全部：

1. 调用以第一个失败结束，清理的异常不顶替它。拒绝该文档的失败（REQ-S52）是一个失败：以它的消息和 REQ-S57 的标记结束这次调用，之后关闭描述符失败也一样（R16SA-3、R16SB-2；整理里副本的关闭，R16SA-5，REQ-S140）。调用本来成功时的关闭不是清理：它的失败使调用失败（REQ-S39 第 1 点），`saveSnapshot` 关闭只读的日志描述符除外（REQ-S140）。一次打开失败之后看那个名字上是什么（`lstat`，为了说出那是目录、FIFO 还是别的，REQ-S157；装载的 `openHere`、写入的 `open()`、`create` 的日志）也是清理：它也失败时调用以打开的异常结束（第十七轮评审 R17SB-1；`lstat` 的异常曾顶替它。B 的疑点 QB2 问这是规范还是实现的缺口：这一句写进规范，代码随之改）。
2. 清理照样做完：每个描述符关一次（关闭报告失败时系统照样放掉它，REQ-S39 第 1 点），建出的文件按身份删（REQ-S26），撤回按路径、看过根目录、比对过身份（REQ-S90、REQ-S97）；某一步失败时后面的照样做，它的异常被丢弃，留下的由下一次调用处理（临时文件：下一次装载删掉，REQ-S27 第 7 步，或者下一次建同名的临时文件时先删，REQ-S113；没撤回的：LIM-151）。
3. 运维只被告知真的事，每件一次：`onNotice` 在它说的事做成之后才被调用（REQ-S27 第 3 步、REQ-S37），做成与调用之间没有会失败的步骤（第十七轮评审 R17SA-1），所以单个故障（一次系统调用失败，在它之前或在它做成之后；一次通知抛出）不使通知丢失，只有一个例外：新日志的排他创建做成了却报告失败；进程在做成与通知之间死掉时运维得知的少一些或者没有得知：都见 LIM-171；它抛出时做成的撤回，下一次装载遇到同样的情形再告诉一次；REQ-S139 的原因按名字上实际有什么、错误码是什么（REQ-S119：名字上没有东西时不说"有删不掉的东西"，R16SA-1；错误码会自己过去的不说"直到运维……"）。清理本身的失败不告诉任何人（LIM-151）。失败的消息也只说真的：搁置的改名报告失败、判断它做没做成的那一看又失败时，装载说它不知道，说出两个名字（REQ-S184；第十八轮评审 R18SA-1、R18SB-3：曾说 `it is where it was`，日志其实已经搁置）。

`storage.r16.test.ts` 的表逐格断言：`storage.ts` 里的每一处关闭、删除、改名（与 `create` 的链接），它前面的那一步失败或不失败，清理失败或不失败：调用以什么结束（带不带标记）、根目录下还开着的描述符（没有）、文档目录里留下的名字、告诉了运维什么。改动之前的代码上这张表找到全部五个发现（R16SA-1、R16SA-2、R16SA-3 与 R16SB-2、R16SA-5、R16SB-1），还有 `openHere`、`syncDir`、装载的两个描述符、`open()` 的 `fstat`、`create` 的日志上同一类的关闭（都以关闭的异常顶替了原来的）。

> 依据（第十六轮评审 A、B）：第十五轮查了每一处关闭"在成功的路上失败"，没有查"已经失败时关闭又失败"：`placeNew`、`append`、`open()` 的拒绝、整理的 `finally` 里关闭的异常顶替了原来的，带标记的拒绝变成不带标记的 `EIO`，临时文件也没删。R16SA-1、R16SA-2 是同一类的另一半：说错了的通知（名字上没有东西却说"删不掉"；改名还没做、也做不成，却说"移到了"）。一条规则代替逐处的约定。

## 7. WebSocket 传输

**REQ-S31 `serveWebSocket(hub, opts)`**：基于 `ws` 包，只用于 Node。返回的 promise 在开始监听时（自带端口）或立即（挂在已有的 HTTP 服务器上）resolve 为 `WsHandle{port, connections, close()}`；`port` 每次读取时取服务器那时监听的端口，不在监听时为 0（第七轮评审 R7SB-6：挂在稍后才开始监听的服务器上时，它曾一直是 0）。

| `WsOptions` 字段 | 默认 | 含义 | 可取的值 |
|---|---|---|---|
| `server` | 无 | 挂在已有的 HTTP 服务器上。传输不在它上面监听 `'error'`：它的错误（例如它自己 `listen` 时端口被占用）属于调用方，只交给调用方的监听者，不论它们用 `on` 还是 `once`、在传输之前还是之后加上；调用方没有监听 `'error'` 时，进程照常因未处理的 `'error'` 退出，与没有传输时相同（R5SB-5、R6SB-3、R7SB-2）。同一个服务器上可以挂几个传输，调用方也可以在上面处理别的升级（REQ-S68）：传输认领的升级只由传输处理，调用方的 `'upgrade'` 监听者见不到它（REQ-S87）；为此第一个传输在服务器上放一个自有的 `emit`，最后一个关闭时放回原来的（REQ-S89）。调用方给服务器的 `shouldUpgradeCallback` 不被问到传输路径上的 WebSocket 升级，拦不住它们；要拦用 `verify`（REQ-S183 第 1 点，LIM-172 (6)）。它的连接也属于调用方：`close()` 只结束本传输的 WebSocket 连接，不关闭服务器，也不结束它的其他连接；分派者留着不动、又没有调用方的 `'upgrade'` 监听者可交的升级例外，它们有寿命（REQ-S136）。允许 HTTP/1.1 的 HTTP/2 服务器（`http2.createSecureServer({ allowHTTP1: true })`）也可以：REQ-S150；它的 HTTP/2 流由调用方自己处理（`'stream'`）的也可以：传输不建 Node 的兼容层（REQ-S159） | 有传输要调用的 HTTP 服务器的函数（`on`、`off`、`prependListener`、`listenerCount`、`emit`、`address`）的对象；别的值（`null`、数、字符串、缺了其中一个函数的对象）同步抛出 `TypeError`，消息以 `serveWebSocket: server must be an HTTP server` 开头，服务器上什么也不放（第十二轮评审 R12SB-4） |
| `port` | `0`（系统选择的空闲端口） | 不挂在已有服务器上时，传输自己建一个 HTTP 服务器监听这个端口；它对不是升级的请求回答 426。监听失败（端口被占用等）时 promise 被拒绝，什么也不留下运行（空闲检测的定时器也停掉，第六轮评审 QB5）。开始监听之后这个服务器的 `'error'` 没有人监听，进程照常因未处理的 `'error'` 退出（QA1）；要自己处理这类错误，传入 `server` 并在它上面监听 | 0 到 65535 的整数 |
| `host` | `'127.0.0.1'` | 自带的服务器监听的地址 | 名字或地址，不能是空字符串；其他值时同步抛出 `RangeError`，消息以 `serveWebSocket: host must be` 开头（R6SB-2） |
| `path` | 不限 | 只接受路径（URL 中 `?` 之前的部分）恰好是它的升级；不给（或 `''`）时接受同一服务器上别的传输都不要的升级（REQ-S68） | 不给、`''`，或以 `/` 开头、不含 `?` 的字符串；别的值（`'ws'`、`'/ws?x=1'`、`'*'`、数字……：没有一个请求的路径等于它）同步抛出 `RangeError`，消息以 `serveWebSocket: path must be a string that begins with / and has no ?, got` 开头（第八轮评审 QB3）。同一服务器上已有传输用着这个路径（或者已有一个不给路径的传输）时，以及不给路径而服务器上已有调用方的 `'upgrade'` 监听者时，同步抛出 `RangeError`（REQ-S68、REQ-S88） |
| `maxPayload` | `3 × hub.maxFrameChars`；默认的 Hub 是 `3 × MAX_FRAME_CHARS` = 12 582 912 字节 | 超过时 `ws` 以关闭码 1009 关闭连接，不发 `error` 帧。与 Hub 的帧上限的关系见下。大于 `3 × hub.maxFrameChars` 时不多收任何东西：超过 `3 × maxFrameChars` 字节的文本消息照样以 1009 关闭（REQ-S69），只是 `ws` 先收下、缓冲这么多字节 | 1 到 2^31 − 1 的整数 |
| `idleTimeoutMs` | `PING_TIMEOUT_MS`（45 000） | 空闲检测周期；也是分派者留着不动、没有人接手的升级的寿命（REQ-S136） | 1 到 2^31 − 1 的整数 |
| `maxBufferedBytes` | 67 108 864（64 MiB） | 发送缓冲上限，见下 | 0 到 2^53 − 1 的整数 |
| `onError(unit, message, error)` | 无（不记录） | 传输交不给 Hub、又不抛出的失败交给运维：一个变不成字符串的文本消息（REQ-S69）；以及它与调用方共用服务器时的两种情形：不给路径的传输在服务器有调用方的 `'upgrade'` 监听者时拿走了一个升级（每个传输一次，REQ-S88），服务器的 `emit` 不再经过分派者（REQ-S89），分派者没能重新放上、一个升级的套接字在分派者处理它之前已被别人拿走、一个手工发出的升级看不了或回答不了（REQ-S112）；这些的 `error` 为 `undefined`。还有交给 `ws` 失败的升级（REQ-S112，`error` 是 `ws` 抛出的异常）。`unit` 为 `undefined`：传输不知道文档。它抛出的异常、它返回的 thenable 的拒绝都被忽略（按 REQ-S30 的规则） | 函数；给了而不是函数时同步抛出 `TypeError`，消息以 `serveWebSocket: onError must be a function` 开头 |
| `verify(req)` | 全部接受 | 协议开始之前拒绝连接（来源检查等），必须同步回答（LIM-41）。只有返回 `true` 才接受；其他任何返回值（含 promise）→ 以 HTTP 401 拒绝，返回的 promise（或别的 thenable）按 REQ-S30 的规则观察，之后被拒绝也不成为未处理的 rejection；抛出异常 → 以 HTTP 500 拒绝这一个连接 | 函数；给了（不是 `undefined`）而不是函数时同步抛出 `TypeError`，消息以 `serveWebSocket: verify must be a function, got` 开头（第十二轮评审 R12SB-4：假值曾被当作"没有"，全部接受；真值每个连接 500） |

数值选项、`host`、`path`、`server`、`verify`、`onError`，以及 `path` 与同一服务器上别的传输、别的 `'upgrade'` 监听者的关系（REQ-S68、REQ-S88），在 `serveWebSocket` 被调用时检查（REQ-S55）；选项本身不是对象（`null`、数、字符串）时同步抛出 `TypeError`，消息以 `serveWebSocket: the options must be an object` 开头（第十二轮评审 R12SB-4）。不在"可取的值"里时同步抛出 `RangeError`（`onError`、`verify`、`server` 是 `TypeError`），消息以 `serveWebSocket: <选项名> must be` 开头，给的数值选项与 `host` 由 05 REQ-P53 的 `shownValue` 写（收尾修正，REQ-S55）（路径与别的传输、别的监听者冲突时的消息见 REQ-S68、REQ-S88），什么也不创建、不监听。`maxPayload` 的范围是 `ws` 实际执行的范围：`ws` 把它截成 32 位整数，结果不大于 0 就表示不限，所以 0、`NaN`、2^31、2^32 这样的值都曾意味着"不限"，更大的值被截成另一个不相干的数。`idleTimeoutMs` 的范围是 Node 定时器的范围：0、`NaN`、2^31 及以上都被当作 1 ms。

`maxPayload` 与 Hub 的帧上限：一个 `maxFrameChars` 个 UTF-16 码元的帧，按 UTF-8 至多 `3 × maxFrameChars` 字节，所以默认值取 `3 × hub.maxFrameChars`（REQ-S55 使它不超过 3 × 0x1fffffe8，在范围之内），Hub 接受的帧都能通过传输。对没有 `maxFrameChars` 的 hub 对象（测试的桩）按 `MAX_FRAME_CHARS` 计。调用方给出的 `maxPayload` 照用：小于 `3 × maxFrameChars` 时，字符数不超过 `maxFrameChars`、按 UTF-8 却超过 `maxPayload` 字节的帧（多字节字符多的帧）由 `ws` 以 1009 关闭连接，Hub 见不到它，客户端也得不到 `error` 帧；大于时，超过 `maxFrameChars` 个字符的帧交给 Hub，以 `PROTOCOL`（`frame too large`）拒绝（REQ-S40）。

行为：
- 每个连接调用一次 `hub.accept`；`Sink.send` 仅在套接字处于 OPEN 时发送；若此时套接字的 `bufferedAmount` 已超过 `maxBufferedBytes`，不发送，直接终止套接字；`Sink.close` 关闭套接字。两个方向的帧都按顺序、每帧至多一次，少了一帧时连接已在关闭（05 REQ-P75，REQ-S210）。
- 文本消息：超过 `3 × maxFrameChars` 字节的，或者变不成字符串的，以 1009 关闭连接（REQ-S69）；其余 → `peer.message(文本)`（REQ-S41）；二进制消息 → 以 1003（`'text frames only'`）关闭。Hub 调用过 `Sink.close` 之后，或者传输自己因二进制消息关闭了连接之后，到达的消息被丢弃，不转成字符串，也不交给 Hub。
- 套接字的 `close` 事件 → `peer.closed()`；`error` 事件 → 立即终止套接字。
- 空闲检测：连接建立时、收到消息或协议层 pong 时把套接字标为活跃。每个周期：被暂停读取的套接字（REQ-S41）跳过；未标记的套接字被终止；标记的被清除标记并发送一个协议层 ping。所以静默的连接在 1–2 个周期（默认 45–90 s）之间被断开；从不说话、也不回应 ping 的连接在第一个周期收到 ping，第二个周期被断开。检测的定时器不让进程保持运行（`unref`）。
- `close()`：停止检测定时器，终止全部 WebSocket 连接。自带的服务器被关闭，它还有的每个连接（包括只发了半个 HTTP 请求、还没有升级的，以及分派者没有动的升级套接字，REQ-S112：Node 在升级时就不再把它算作 HTTP 连接，`closeAllConnections` 结束不了它，传输记着自带服务器的每个连接，`close()` 时销毁还开着的）都被结束，所以 `close()` 在有限的时间内 resolve，不论对端做什么（R6SB-1，第十一轮评审 R11SA-1、R11SB-2）。挂在调用方的服务器上时，服务器和它的其他连接不动；分派者为这个传输留着不动的升级（REQ-S136 第 3 点）也不动：别人也许不会结束它们，所以它们照样有寿命、到时被销毁，只是 `close()` 之后不再告诉这个传输的 `onError`（第十三轮评审 A 的疑点 QA4、B 的疑点 QB2：曾在 `close()` 之后告诉，部署可能已经关掉了 `onError` 用的东西）。最后一个传输关闭时取下分派者的监听者：调用方的 `'removeListener'` 监听者抛出时，以上每一步照样做完，`close()` 返回的 promise 以第一个抛出的异常被拒绝，之后的 `close()` 兑现（REQ-S160 第 3 点，第十五轮评审 R15SB-4 (b)）。

> 依据（`maxBufferedBytes`）：不读取的连接会让发给它的帧（例如反复请求的快照）无限堆在服务端内存里（R2P-8）。
>
> 依据（`verify`）：`verify` 抛出的异常曾从 `ws` 的升级处理里冒出，成为未捕获的异常，整个进程退出，所有连接随之断开；对一个解析不了的 `Origin` 调用 `new URL` 就足够（R4S-5）。返回值曾按真假判断，所以一个 `async` 的 `verify`（返回 promise）会放行所有连接。改为只认 `true` 之后，返回的 promise 被拒绝时没有人处理这个 rejection，Node 同样以退出码 1 结束进程：`async` 的 `verify` 遇到解析不了的 `Origin`，或"认识的来源同步返回 `true`、其余去查询"的写法查询失败，已经建立的连接随进程一起断开（第五轮评审 R5SA-5）。
>
> 依据（`server` 的错误）：`ws` 把它所挂的服务器的每个 `'error'` 转成自己的 `'error'`，而传输没有监听它：调用方在自己的服务器上处理了端口被占用（`EADDRINUSE`），进程仍因 `WebSocketServer` 上未处理的 `'error'` 退出（第五轮评审 R5SB-5）。现在只有当这个服务器上除 `ws` 之外没有别的监听者时才把错误抛出，结果与没有传输时相同；不全部吞掉，否则没有监听 `'error'` 的调用方会以为服务器已经在监听。这个判断数的是事件发出那一刻的监听者，而调用方用 `once` 加在传输之前的监听者，轮到 `ws` 的转发时已经把自己摘掉：调用方处理了 `EADDRINUSE`，进程仍然退出（第七轮评审 R7SB-2）。现在 `ws` 不挂在服务器上（`noServer`，REQ-S68），传输在调用方的服务器上不监听 `'error'`，这一判断连同 R6SB-3 的标记都不再需要。
>
> 依据（`close()`）：自带端口时，`close()` 曾经交给 `ws` 关闭服务器，而 Node 的 `server.close()` 只等连接自己结束：一个只发了半个 HTTP 请求的对端（不必握手、不必鉴权）让 `close()` 永远不返回，依赖 `await close()` 的优雅停机卡在那里，之后的 `hub.close()` 不执行（第六轮评审 R6SB-1，评审者等了 300 s）。现在传输自己建这个服务器（`ws` 自建时的做法相同，包括对普通请求回答 426），关闭时结束它的全部连接。调用方的服务器上的连接不是传输的，不替调用方结束。第十一轮评审 R11SA-1、R11SB-2：一条先答过 426、再来升级的连接，分派者曾当作别人拿走的（REQ-S112 按连接累计的字节判断），不交给 `ws`、也不回答；这个套接字已不在 Node 的 HTTP 连接里，`closeAllConnections` 结束不了它，`server.close()` 等它，`close()` 永不兑现（评审 A 的 `t2`、B 的 `p2b`）。现在这样的升级照常交给传输（REQ-S117）；分派者仍然不动的套接字（REQ-S112）由 `close()` 销毁：自带的服务器上没有别人会回答它。
>
> 依据（`host`）：`host: ''`（例如一个空的环境变量）被 Node 当作"所有网卡"，传输监听在 `*:端口` 上，而默认值是只对本机（第六轮评审 R6SB-2）。
>
> 依据（别的传输的监听者）：同一个服务器上挂两个传输（例如两个 Hub、不同的 `path`）时，第二个把第一个放在服务器上的转发当作调用方的监听者，调用方没有监听 `'error'` 而 `listen` 失败时错误被吞掉，进程照常运行（第六轮评审 R6SB-3）。传输放上去的监听者曾被记下，哪个传输都不把它们算作调用方的；第七轮起传输不在调用方的服务器上放 `'error'` 监听者（REQ-S68）。
>
> 依据（自带的服务器开始监听之后的 `'error'`）：曾经只有一次性的监听者等着监听失败，监听成功之后第一个 `'error'` 被它吃掉、谁也不知道，第二个才使进程退出（第六轮评审 QA1）。现在两次都与 Node 的默认相同。没有构造出真实的触发（`accept` 的错误在服务器上发 `'error'`），测试是把错误直接发到那个服务器上。
>
> 依据（`maxPayload` 的默认值）：默认值曾是固定的 `3 × MAX_FRAME_CHARS`，与 Hub 的 `maxFrameChars` 无关：Hub 调大帧上限之后，它愿意接受的帧被传输以 1009 关闭，客户端什么也收不到（第五轮评审的疑点 QB1，R5SB-6 第 3 点）。
>
> 依据（二进制消息之后）：传输发出关闭帧之后，对端在回应之前继续发来的文本帧曾照常交给 Hub：一个已被传输拒绝的连接仍能发 `hello`、让服务端装载或创建文档（R4S-6）。

**REQ-S68 同一个 HTTP 服务器上的传输**：`ws` 不挂在服务器上（`noServer`），升级由传输交给它。每个服务器有一个分派者（按服务器记在一个 `WeakMap` 里），服务器上的第一个传输把它放上，最后一个关闭的传输把它取下；它在服务器的 `emit` 里（REQ-S87、REQ-S89）。它把每个升级交给 `path` 恰好等于请求路径（URL 中 `?` 之前的部分，与 `ws` 比较 `path` 的方式相同）的传输；没有这样的传输时交给不给路径的那个；也没有时，服务器上还有调用方的 `'upgrade'` 监听者（自己的端点）就留给它们：照原样交给原来的 `emit`，每个监听者按它们的次序被调用；否则回答 400（`ws` 对它不服务的路径的回答：`HTTP/1.1 400 Bad Request`，`Connection: close`，然后结束套接字，对端不关闭它那一半也一样）。有没有调用方的监听者，数的是升级到达分派者那一刻服务器上的 `'upgrade'` 监听者（用 `once` 加上的也算：分派者在 `emit` 里数，Node 还没有调用、摘下它们），分派者自己的那一个除外。REQ-S89 第 2 点的状态下是分派者的监听者在数，排在它前面、用 `once` 加上的监听者那时已经被 Node 摘下，不算；那时套接字是否已被拿走另外看（REQ-S112，第十轮评审 R10SB-2）。分派者不回答留给调用方的升级：调用方的监听者也不回答时，套接字一直开着，直到调用方结束它，Node 对有 `'upgrade'` 监听者的服务器不替它结束（第八轮评审 QB4，LIM-52）。路径是精确的：`/a` 和 `/a/b` 是两个不相干的路径，`/a/b/c` 两个都不是。同一个服务器上同一个路径的第二个传输，或者第二个不给路径的传输，在创建任何东西之前同步抛出 `RangeError`：`serveWebSocket: path "<path>" is served by another transport on this server`、`serveWebSocket: a transport without a path is attached to this server already`；先挂上的那个关闭之后，路径可以再用。`close()` 先取下自己的路径，再结束自己的连接，其他传输照常服务。自带端口的传输用同一个分派者。不给路径的传输拿走别的传输都不要的每个升级，调用方自己的路径也在内，所以它不与调用方的 `'upgrade'` 监听者共用一个服务器（REQ-S88，LIM-52）。带 `Upgrade` 头、却不是传输服务的 WebSocket 升级的请求（`Upgrade: h2c`、`Upgrade: TLS/1.0`），Node 当不当它作升级，照没有传输时那样（REQ-S183）。

> 依据（第七轮评审 R7SB-1）：挂在服务器上的每个 `ws` 都在服务器上放一个自己的 `'upgrade'` 监听者，对不是自己路径的升级回答 400，而 Node 把每个升级交给全部监听者：两个路径不同的传输挂在同一个服务器上，第一个对第二个的连接写 400，第二个同时完成握手，客户端收到混在一起的字节（`Invalid WebSocket frame: RSV1 must be clear`，或者 400）；调用方自己的 WebSocket 端点也一样被写坏。`ws` 的文档要求同一个服务器上的多个 `WebSocketServer` 用 `noServer` 自己分派。路径重复曾经不报错，两个传输抢同一个连接；现在是配置错误，在启动时说出来。

**REQ-S87 认领的升级只由传输处理**（第八轮评审 R8SB-1）：Node 把一个升级交给服务器的 `emit('upgrade', req, socket, head)`，`emit` 调用那一刻的每个监听者，一个监听者挡不住在它之后的监听者。所以分派者不是一个监听者，而在服务器的 `emit` 里：服务器上的第一个传输在服务器上放一个自有属性 `emit`，它对 `'upgrade'` 先分派（REQ-S68）：被某个传输认领的升级只交给那个传输，回答 400 的也只由分派者回答，`emit` 返回 `true`，调用方的监听者都不被调用；留给调用方的升级、以及其他每个事件，照原样交给原来的 `emit`（自有的或原型上的），每个监听者照常被调用。Node 只在服务器有 `'upgrade'` 监听者时才把升级交给 `emit`，所以分派者另在 `'upgrade'` 监听者的最前面放一个自己的监听者，它对经过分派者交下来的升级什么也不做（REQ-S89 用它）；Node 24 经服务器的 `shouldUpgradeCallback` 问这一点，分派者换上自己的，使这个监听者只为传输的升级算数（REQ-S183）。调用方的监听者不论用 `on`、`once`、`prependListener`、`prependOnceListener` 加上，在传输之前还是之后，对不认识的路径销毁套接字（`ws` 的 README 的写法 `else socket.destroy()`）、回答 404 还是不理，传输的路径和调用方的路径都照常服务。

> 依据（第八轮评审 R8SB-1）：分派者曾是放在最前面的一个监听者：它把认领的升级交给 `ws` 之后，调用方照 `ws` 的 README 写的端点（只处理自己的路径，`else socket.destroy()`）照样被调用，销毁了传输刚接下的套接字，或者在上面写 404；12 种加法与次序的组合里 8 种失败（客户端看到 1006、`socket hang up`、`Invalid WebSocket frame: RSV1 must be clear`、404 或 400）。实验（`.review-scratch/r8-storage-fix/exp/emit-wrap.mjs`，`ws` 8.23.1，Node 24.13.0）：在 `emit` 里分派时 12 种组合都通过，`once`、`prependOnceListener` 加的监听者也在。没有选的做法：在分派时摘下再放回调用方的监听者（改变它们的次序与身份，调用方的 `off` 找不到它们）；要求调用方自己分派（README 的写法是常见的写法）；Node 的 `shouldUpgradeCallback`（只决定把请求当不当作升级，不决定交给谁，22.18 也没有）。代价：服务器上有传输时 `server.emit` 是传输的函数（LIM-52）。

**REQ-S183 不是传输的升级，照没有传输时那样**（第十八轮评审 R18SB-2）：带 `Upgrade` 头（与 `Connection: upgrade`）的请求，Node 先问服务器当不当它作升级（Node 24：服务器的自有属性 `shouldUpgradeCallback`，调用方的选项或 Node 自己的；Node 自己的说"服务器有 `'upgrade'` 监听者"），是就交给 `'upgrade'`，否则作为普通请求交给 `'request'`（`CONNECT` 不问）。分派者自己的 `'upgrade'` 监听者（REQ-S87）使 Node 自己的那个对每个这样的请求都说是。所以在调用方的服务器上，第一个传输挂上时分派者把服务器的这个函数换成自己的（服务器有自有的、可写的、是函数的这个属性时；最后一个传输关闭时放回原来的，除非有人在那之后换上了别的），它这样回答：
1. 请求要的是 WebSocket（`Upgrade` 列出的协议里有 `websocket`，不分大小写），它的路径有传输服务（恰好那个路径的，或不给路径的那个）→ 是：它是那个传输的（REQ-S87），不论原来的函数怎么说，也不问它。调用方自己的 `shouldUpgradeCallback`（Node 文档里"控制接受哪些升级"的选项）因此拦不住到传输路径上的 WebSocket 升级，只拦它自己的路径上的；传输的闸门是 `verify`（§7 的选项）与 Hub 的 `authenticate`（收尾修正：文字补上，行为不变，第十九轮评审 R19SB-2；10 LIM-172 (6)）。
2. 否则，服务器上有调用方的 `'upgrade'` 监听者（分派者的除外）→ 原来的函数怎么说就怎么说：Node 自己的说是，交给调用方的监听者，与没有传输时相同；调用方自己的照它的。到传输路径上的、不是 WebSocket 的升级（`h2c` 到 `/ws`）照旧按路径归传输（REQ-S68，`ws` 回答 400；LIM-172 (4)）。
3. 否则（没有调用方的监听者）：要 WebSocket、路径没有传输服务 → 是，分派者回答 400（REQ-S68）；别的（`curl --http2 http://…` 的 `Upgrade: h2c`，`Upgrade: TLS/1.0`）→ 不是：普通请求，调用方的 `'request'` 监听者照常回答，与没有传输时相同（REQ-S159）。

看请求、数监听者时抛出的（`listenerCount` 抛出的服务器）交给原来的函数。传输自己的服务器（自带端口，REQ-S31）上不换：每个带 `Upgrade` 的请求照旧是升级，回答与 `ws` 自己的服务器相同（`h2c` 是 400，普通请求 426）。HTTP、HTTPS、允许 HTTP/1.1 的 HTTP/2 服务器的 HTTP/1.1 连接都一样（`ws.r18.test.ts`，真的 `curl --http2` 在内）。Node 没有这个函数时（24.9 之前的，`engines` 允许的 22.18 在内），以及调用方在传输挂上之后换掉它时，不是传输的升级照旧到分派者：LIM-172。

> 依据（第十八轮评审 R18SB-2，B 的 `w3`、`w3b`、`w3c`）：调用方的 HTTP 服务器只回答请求，挂上 `/ws` 的传输之后，`curl --http2 http://host/` 得到 400 而不是页面（没有传输时 200），`Upgrade: TLS/1.0` 也一样，HTTPS 与 `allowHTTP1` 上相同：与 REQ-S68、REQ-S87、REQ-S136、REQ-S159 的"与没有传输时相同"不符。Node 24.13.0 的 `_http_server.js`：`req.upgrade = req.method === 'CONNECT' || !!server.shouldUpgradeCallback(req)`，自己的默认是 `this.listenerCount('upgrade') > 0`，在构造时作为自有属性放上；`http2.createSecureServer({ allowHTTP1: true })` 放一个同样的；之后没有 `'upgrade'` 监听者时 Node 销毁套接字。第八轮没有用它（REQ-S87 的依据：它只决定当不当作升级，不决定交给谁），这里用的正是"当不当作升级"。没有选的做法：把已经被当作升级的请求再交给 `'request'`（Node 已经放开了这个连接的解析器，之后的请求没有人解析）；暂时取下分派者的监听者（调用方的 `'removeListener'` 监听者会被调用，REQ-S160）。修复前 `ws.r18.test.ts` 的这一组以 400 失败（`.review-scratch/r18-storage-fix/logs/failfirst-orig.log`）。

**REQ-S88 不给路径的传输与调用方的监听者**（第八轮评审 R8SB-2）：不给路径的传输认领别的传输都不要的每个升级（REQ-S68），调用方的 `'upgrade'` 监听者因此见不到任何升级（REQ-S87）。服务器上已有调用方的 `'upgrade'` 监听者（分派者自己的不算）时，不给路径（或 `''`）的 `serveWebSocket` 在创建任何东西之前同步抛出 `RangeError`：`serveWebSocket: a transport without a path takes every upgrade, and this server has 'upgrade' listeners of its own, which would see none of them (REQ-S88, LIM-52): give it a path`。调用方的监听者在传输之后才加上时，传输照样认领每个升级（只由它处理，进程照常运行），并在第一次这样认领时告诉它的 `onError` 一次：`onError(undefined, "the transport without a path took an upgrade while its server has 'upgrade' listeners of the caller's, which see none of the upgrades it takes (REQ-S88, LIM-52): give it a path", undefined)`。

> 依据（第八轮评审 R8SB-2）：分派者曾把升级交给不给路径的传输，之后调用方 `/foo` 的端点在同一个套接字上再调 `handleUpgrade`，`ws` 同步抛出 `handleUpgrade() was called more than once with the same socket`，从服务器的 `'upgrade'` 事件里冒出，没有人接住，进程退出：任何客户端请求 `/foo` 就让服务结束。现在调用方的监听者见不到认领的升级，这个异常无从发生；而这样的配置让调用方的端点一个连接也得不到，所以在能看出来的时候（创建时）拒绝，看不出来的时候（监听者后加）告诉运维。

**REQ-S89 分派者留在服务器上**（第八轮评审 R8SB-3）：
1. 调用方取下了服务器的全部 `'upgrade'` 监听者（`removeAllListeners('upgrade')`）之后，Node 不再把升级交给 `emit`，已有的传输不再服务；下一个挂到这个服务器上的传输把分派者的监听者放回最前面，此后每个传输都照常服务。
2. 有人在分派者之后把服务器的 `emit` 换掉（例如换回一个在传输之前取下的 `emit`），升级就不再经过分派者：分派者的监听者在下一个这样的升级到达时看出来，在当时的 `emit` 之上重新放上分派者，并告诉这个服务器上每个传输的 `onError`：`the 'upgrade' events of this server no longer passed through the transports' dispatcher (somebody put back an emit taken before it?): it is put on again (REQ-S89)`（`unit` 与 `error` 为 `undefined`）。那一个升级已经交给了排在分派者的监听者前面的监听者（用 `once` 加上的，Node 在调用之前就把它们摘下了）：服务器上这时还有调用方的监听者时它归他们（再交给传输就可能有两方回答它）；没有时由分派者在这一轮做完之后处理（REQ-S118），除非它的套接字那时已经被拿走（自从静止以来写过、结束、销毁，或者有了静止时没有的 `'error'` 监听者，REQ-S117）：那时不动它，告诉 `onError`（REQ-S112）。重新放上分派者失败时（`emit` 已经不能赋值）不抛出，告诉 `onError`（REQ-S112）。分派者已经关闭时（最后一个传输关闭了，也可能就在这一次 `emit` 当中）它的监听者什么也不做。在分派者之上再包一层 `emit` 的（把事件转交给它的）不受影响。
3. 最后一个传输关闭时取下分派者的监听者；服务器的 `emit` 还是分派者的时放回原来的（原来没有自有的 `emit` 就删掉这个自有属性，服务器与传输挂上之前相同）；已经被别人包在里面时留在原处，此后它把每个事件原样交下去。

> 依据（第八轮评审 R8SB-3）：分派者的记录在它的监听者被调用方取下之后仍留在 `WeakMap` 里，之后挂上的传输找到它，不再放监听者：Node 不再把升级当作升级，新传输什么也不服务（客户端握手超时）。

**REQ-S98 留给调用方的升级，再发一次就再分派一次**（第九轮评审 R9SB-1）：分派者把一个升级留给调用方的监听者时（REQ-S68），给这个请求对象做的记号只在这一次 `emit` 交下去的期间有效：分派者在服务器 `emit` 里的函数（服务器上可以有它的两个，REQ-S89 第 2 点重新放上之后）和它的监听者见到记号就让它过去，这一次 `emit` 返回（或抛出）时记号就去掉。调用方的监听者把同一个请求再 `emit` 一次（去掉路径的前缀之后交回同一个服务器，或交给同一进程里的另一个服务器），不论是在这次 `emit` 当中（监听者用 `on` 加上，或用 `prependListener` 放在分派者的监听者之前）还是之后，它都像新来的升级一样再被分派一次：有传输认领就交给传输。一次 `emit` 只被分派一次：交下去的途中经过同一个分派者的另一个函数时不再分派。记号按分派者记，另一个服务器的分派者看不到它。

> 依据（第九轮评审 R9SB-1）：记号曾是整个进程的一个 `WeakSet`，按请求对象记，从不去掉：调用方的监听者把 `/api/ws` 改成 `/ws` 再交回 `emit`，或把 A 不服务的升级交给 B 的 `emit`，分派者见到记号就不分派，传输不认领，也没有谁回答套接字，客户端握手超时（评审者的 E1、E1b）。评审者的草图（分派者的监听者见到记号就去掉它）挡不住调用方用 `prependListener` 放在分派者监听者之前、在里面再发的次序（QB5）；记号跟着 `emit` 的调用走，就与监听者的次序无关（`ws.r9.test.ts` 三种次序都固定）。

**REQ-S99 抛出的 `serveWebSocket` 什么也不留下**（第九轮评审 R9SB-2）：服务器的 `emit` 不能赋值（被冻结，或定义为不可写、不可配置的属性）时，第一个传输把分派者放进 `emit` 的那一步抛出 `TypeError`，`serveWebSocket` 同步抛出它；分派者没有被记下，服务器上没有放任何监听者。之后同一个服务器上的 `serveWebSocket` 同样抛出，升级也不会因此变成异常。`emit` 是访问器（服务器自己或它原型链上的 `emit` 有取值函数、设值函数）时也是这样，在赋值之前就抛出 `TypeError`：`serveWebSocket: the server's emit is an accessor (a getter and a setter): it cannot be replaced (REQ-S99)`，什么也不赋、不留下：设值函数存下什么由它决定，取值函数可能交出一个包着它的函数，分派者看不出自己在不在 `emit` 里（第十轮评审 B 的疑点 QB2：一个什么也不存的设值函数，曾经让传输记下一个不在 `emit` 里的分派者，没有调用方的监听者时由它的监听者分派，每个升级都告诉 `onError` 一次，调用方加上一个监听者之后传输的路径不再被服务；A 的疑点 QA4：一个取值函数交出包着所存函数的监控器，曾经让分派者把那个监控器当作它下面的 `emit`，而监控器又调用分派者，每个事件都无穷地递归，`Maximum call stack size exceeded`）。别的赋值之后读回的不是分派者的函数的服务器（例如一个 `Proxy`）同样抛出 `TypeError`：`serveWebSocket: the server's emit took the dispatcher and kept something else (a Proxy?): it cannot be replaced (REQ-S99)`，抛出之前把 `emit` 放回赋值之前的样子（服务器自有的属性照原来的描述定义回去，没有的删掉；收尾修正，第十九轮评审 R19SB-1：之前赋值已经落在目标对象上，`emit` 留在分派者上，一个无害的死包装）。`emit` 后来才变得不能赋值时，分派者的监听者重新放上分派者（REQ-S89 第 2 点）失败，不抛出（REQ-S112）。放进 `emit` 之后、放上监听者时调用方的 `'newListener'` 监听者抛出的，同样什么也不留下：已经放上的按相反的次序取下，`emit` 放回，再抛出那个异常（REQ-S160 第 1 点，第十五轮评审 R15SB-4 (c)）。换上 `shouldUpgradeCallback`（REQ-S183）时服务器拒绝或抛出的（`Proxy` 的陷阱）也一样（收尾修正，R19SB-1：这一步曾在取下的范围之外，`emit` 留在分派者上；B 的 `s1` 五种形状，`ws.tidy.test.ts` 的 "R19SB-1"）。

> 依据（第九轮评审 R9SB-2）：分派者曾先被记进 `WeakMap`、再包装 `emit`：包装失败时留下一个没有包装的分派者，第二个 `serveWebSocket` 找到它，被接受，第一个升级到达时分派者的监听者重新包装、再次抛出，异常从 HTTP 解析器里冒出，进程退出（评审者的 E3f）。

**REQ-S100 关闭了的分派者不叠在后来的分派者下面**（第九轮评审 R9SB-3）：最后一个传输关闭时分派者的函数已经被别人包在里面（REQ-S89 第 3 点），它留在原处；那个人后来把自己取下、放回它当初看到的函数（一个在传输开着时包上 `emit`、之后放回原样的监控器）时，服务器的 `emit` 就是这个关闭了的分派者的函数，它把每个事件原样交下去。下一个传输放上分派者时跳过它：新分派者的函数直接接在它当初接着的那个 `emit` 上，最后一个传输关闭时放回的也是那个（原型上的，就删掉自有属性）。所以每一轮"开传输、包上、关闭、取下"至多留下一层，不叠加。

> 依据（第九轮评审 R9SB-3）：每一轮曾多叠一层关闭了的分派者：服务器的每个事件（每个 `request`、每个连接）每层多约 23 ns，约 8 000 层时调用栈用尽，`emit` 抛 `RangeError`（评审者的 E4）。剩下的一层（监控器放回的那个函数）在下一个传输开、关之前一直是服务器的 `emit`，见 LIM-52。

**REQ-S112 调用方拿走的升级归调用方；`'upgrade'` 事件里不抛出**（第十轮评审 R10SB-2）：调用方用它的监听者和它的 `emit` 做的任何事，都不能让传输从 `'upgrade'` 事件里抛出，也不能让传输回答（或交给 `ws`）一个调用方已经拿走的套接字：

1. 分派者处理一个升级之前，看它的套接字是不是已经被拿走：自从它上一次静止以来（这个升级的请求到来之前，REQ-S117）写过字节（`bytesWritten` 比那时多；第十一轮之前是 `bytesWritten > 0`，见 REQ-S117 的依据）、还没写出的字节比那时多（`writableLength` 比静止时记下的多；收尾修正之前是 `writableLength > 0`，见 REQ-S117）、写的一侧结束了（`writableEnded`）或者销毁了；在 REQ-S89 第 2 点的状态下（分派者的监听者处理它，调用方排在前面的监听者已经见过它），还看它有没有静止时没有的 `'error'` 监听者：`ws` 的 `handleUpgrade` 和 `ws` 的 README 里异步鉴权的写法（先 `socket.on('error', …)`，鉴权之后再 `handleUpgrade`）都先放上一个，而 TLS 套接字自己的、监视者在连接到来时放上的都是静止时就有的。不是对象的套接字，以及没有 `on`、`once`、`end`、`destroy` 方法的（手工发出的事件，第十一轮评审 R11SB-4）也算拿走了。拿走了的套接字，分派者不交给传输、不回答 400、不销毁：服务器上还有调用方的监听者时照原样交给他们（与没有传输时一样），没有时就不再管它，只是它有寿命：没有人接手（读它、写它）就在一个周期之后被销毁（REQ-S136 第 3 点；自带的服务器上 `close()` 也销毁它，REQ-S31）；会认领它的那个传输（没有传输认领时是每个传输）告诉 `onError`：`an upgrade for "<path>" was taken by somebody else (its socket written to, ended, destroyed, given an 'error' listener or to a WebSocket server by a listener of the caller's since its request came; or it is no socket) before the transports' dispatcher came to it: it is left alone (REQ-S112, LIM-52)`（`unit`、`error` 为 `undefined`）。
2. 传输把升级交给 `ws` 的 `handleUpgrade` 时接住它抛出的异常（例如同一个套接字第二次交给 `ws`：`server.handleUpgrade() was called more than once with the same socket, …`）：套接字不动，告诉 `onError(undefined, 'an upgrade for "<path>" could not be handed to the WebSocket server, and is left alone: <异常的消息> (REQ-S112)', 异常)`。握手之后把连接交给 Hub 时同样（第十四轮评审 B 的疑点 QB2）：传输先在 WebSocket 上放好 `'error'` 监听者（终止它），再调用 `hub.accept`；`hub.accept` 抛出时（测试的桩、包装过的 Hub），连接当场终止，告诉 `onError(undefined, 'a WebSocket connection could not be handed to the hub, and is ended: <异常的消息> (REQ-S112)', 异常)`，什么也不从 `ws` 的 `'connection'` 事件里抛出，连接关闭之后 `connections` 不再算它。
3. 关闭了的分派者（它的最后一个传输已经关闭，也可能是在这一次 `emit` 当中被排在前面的调用方监听者关闭的）的监听者什么也不做：不重新放上分派者，不回答，不交给 `ws`。只是它在关闭之前已经接下、又没有谁可交的升级有 REQ-S136 第 3 点的寿命，不告诉谁（第十四轮评审 R14SB-5、B 的疑点 QB6）：分派者的监听者在 `setImmediate` 里发现分派者已经关闭时（REQ-S118）；关闭了的分派者留在 `emit` 里（被别人包在里面，REQ-S89 第 3 点）、把一个升级交下去而没有任何监听者听到时（包在外面的函数在交下来之前关闭了最后一个传输：Node 在解析时按那时的监听者把它当作升级，它的套接字已经不是 HTTP 连接）。有没有人听到，看的是交下去之前服务器上有没有 `'upgrade'` 监听者（用 `once` 加上的听过就不在了，所以先数；数的时候抛出的算有），不只看下面的 `emit` 返回什么：有的，或者下面的 `emit` 返回 `true` 的，算听到（第十五轮评审 R15SB-2：下面调用方的包装函数忘了 `return`、返回 `undefined` 时，关闭了的传输曾在一个周期之后结束调用方自己的监听者接下的升级连接）。只认 `true`：别的真值（手写的包装函数返回的 `1`、`'yes'`）不算听到，那个套接字有寿命；Node 的 `emit` 只返回布尔值，自己接下升级的包装函数要说出来就返回 `true`（第十六轮评审 B 的疑点 QB2）。周期：前一种是分派者的监听者接下它时各传输里最短的（REQ-S118）；后一种是最后关闭的那个传输的，分派者关闭时只剩它（第十五轮评审 B 的疑点 QB1：两种曾被写成同一句"分派者关闭时各传输里最短的"，第二种按"曾在这个服务器上的各传输"读就不对；两种都在 LIM-52 (5) 的界之内）。有调用方的 `'upgrade'` 监听者听到的照旧归他们，没有寿命。
4. 分派者的监听者重新放上分派者失败时（REQ-S89 第 2 点；`emit` 这时已经不能赋值，REQ-S99），不抛出，告诉每个传输的 `onError`：`the 'upgrade' events of this server no longer passed through the transports' dispatcher, and it could not be put on again (REQ-S89, REQ-S99): <异常的消息>`，这个升级照第 1 点和 REQ-S89 第 2 点处理。
5. 请求的 `url` 不是字符串时（手工发出的事件），它的路径按空字符串算，不抛出（第十轮评审 B 的疑点 QB4）：与一个没有传输服务的路径一样，有不给路径的传输就交给它，否则照常留给调用方或回答 400。
6. 看请求、看套接字或回答 400 时抛出的异常（手工发出的事件：取值函数抛出的 `url` 或 `destroyed`，`end` 抛出的流；第十一轮评审 R11SB-4）被接住，不从 `emit` 里抛出：套接字照第 1 点拿走了的那样处理，告诉 `onError`：`an upgrade for "<path>" could not be looked at or answered (a request or a socket emitted by hand?), and is left alone: <原因> (REQ-S112)`（`unit`、`error` 为 `undefined`；原因按 05 REQ-P46 的 `reasonOf`）。分派者在 `'connection'`、`'secureConnection'`、`'request'` 上的监听者（REQ-S117）同样不抛出，不论交给它们的是什么。回答 400 之后也一样（第十四轮评审 R14SB-2）：分派者为销毁这个套接字放在它上面的 `'finish'`、`'error'` 监听者接住 `destroy` 抛出的异常，不从套接字的事件里抛出（手工发出的、`destroy` 会抛出的流，曾在 400 之后使进程退出）。交给 `ws` 之后的不在此列：传输认领的路径上一个不是握手的请求，由 `ws` 自己回答 400（`abortHandshake`），它在套接字上放的监听者调用 `destroy`，抛出的从那里冒出（评审 B 的 `t2-handemit-sweep`，每个状态 4 个组合，都是 `destroy` 会抛出的手做的流）；Node 交来的套接字的 `destroy` 不抛出。

剩下的（LIM-52）：在 REQ-S89 第 2 点的状态下，调用方排在分派者的监听者前面、用 `once` 加的监听者在这一轮里什么也不做（同一轮里的看得见，REQ-S118）、也不在套接字上放 `'error'` 监听者，更晚（定时器、I/O 之后）才拿走套接字（自己调用 `handleUpgrade`）时，分派者看不出它会被拿走，把它交给传输；调用方稍后的 `handleUpgrade` 在调用方自己的代码里抛出 `server.handleUpgrade() was called more than once with the same socket`，那个连接归传输（`ws.r10.test.ts` 的 "LIM-52"）。静止时的样子记不到的连接见 REQ-S117 与 LIM-52。

> 依据（第十轮评审 R10SB-2）：在 REQ-S89 第 2 点的状态下（有人放回了传输之前取下的 `emit`），调用方用 `prependOnceListener` 加的监听者在分派者的监听者数监听者之前已经被 Node 摘下：分派者数到 0，传输认领这个升级，把调用方已经交给自己的 `ws` 的套接字再交给 `ws` 一次；`ws` 抛出，异常从 `'upgrade'` 事件里冒出，进程以代码 1 退出（评审者 B 的 `x1e-exit.ts`；B 的随机模型 `x2b-model` 自己找到了它）。别的情形下一个多余的 400 写进调用方的连接（`x1d-once`），最后一个传输关闭之后留下的一层 `emit` 还在分派、重新放上自己（`x1-misc` 的 X1、X1c）。评审者的草图 FX1（看套接字是否写过、销毁了）挡住同步拿走的（`ws` 的 `handleUpgrade` 同步写出 101 的回答：Node 24.13.0、`ws` 8.23.1 上之后 `bytesWritten` 为 129，`'error'` 监听者 1 个；交来时都是 0，`.review-scratch/r10-storage-fix/tmp/sock.mjs`），挡不住异步拿走的；`ws` 的 README 里异步鉴权的写法先在套接字上放一个 `'error'` 监听者，所以再看这一条。只在分派者的监听者那里看它：在 `emit` 里分派时调用方的监听者还没有见过这个升级，套接字上的 `'error'` 监听者只能是更上面一层包上 `emit` 的人放的，而那人把它交了下来。草图 FX2（关闭了的分派者的监听者什么也不做）照用。`ws.r10.test.ts` 在子进程里跑 B 的 `x1e` 的两种情形（给路径、不给路径），断言退出码为 0、调用方的端点向它的连接问好。

**REQ-S117 套接字静止时的样子**（第十一轮评审 R11SA-1、R11SB-1、R11SB-2）：REQ-S112 第 1 点的"拿走"说的是这个升级的请求到来之后套接字的变化，不是这条连接一生的累计。分派者在服务器上放三个监听者，记下套接字静止时的样子（`bytesWritten`，不是数时按 0；`'error'` 监听者的列表）：`'connection'` 与 `'secureConnection'`（TLS 服务器的套接字是后者交来的那个）的监听者在连接到来时记一次，在这一轮的 `process.nextTick` 里再记一次（排在它后面的监视者这时放上的 `'error'` 监听者也算静止时就有的）；`'request'` 的监听者在每个请求到来时记一次（传输挂上之前就开着的连接也就有了记录），在这个请求的回答整个交给套接字时（`'prefinish'`，第十二轮评审 R12SB-5：曾是 `'finish'`，见 REQ-S136 第 2 点）再记一次（保持连接的连接上，前面请求的回答不是这个升级的）；`'checkExpectation'`、`'checkContinue'` 的监听者同样（REQ-S136 第 1 点）。没有记录的套接字按 Node 交来的新连接算：0 字节，没有 `'error'` 监听者。这些监听者在第一个传输挂上时放上（`emit` 放好之后，REQ-S99 抛出时什么也不放；`'request'` 的那个只在服务器上已有 `'request'` 监听者时，否则随调用方的第一个一起放上，REQ-S159），最后一个传输关闭时取下；它们不抛出（REQ-S112 第 6 点）。`destroyed`、`writableEnded` 不累计，照旧直接看。还没写出的字节（`writableLength`，不是数时按 0）与 `bytesWritten` 一样在静止时记下、与那时比（收尾修正，第十九轮评审 R19SB-3）：TLS 上（HTTPS、允许 HTTP/1.1 的 HTTP/2）与前一个请求在同一次写里到达的升级，调用方在前一个请求的 `'request'` 事件里同步写出的回答在这个升级交来时还在写缓冲里，`writableLength > 0` 曾把健康的升级当作被拿走：不回 101，`onError` 得到一句假话（明文的套接字写出得快，看不出）。这个条件守的是写进了写缓冲、还没写出的拿走（第十一轮评审 R11SA-6、R11SB-5）：Node 的套接字把写缓冲里的也算在 `bytesWritten` 里，比静止时多照旧看得出；`bytesWritten` 不是数的流（手做的）写进一点就比静止时多，也看得出，只有它的写缓冲在静止之后先写出一部分、再写进不多于那么多的看不出（LIM-52）。B 的 `u3`，`ws.tidy.test.ts` 的 "R19SB-3"（HTTP、HTTPS、HTTP/2 各一；修正前 HTTPS 与 HTTP/2 的没有 101）。所以先有过普通请求的连接上的升级（连接池里的客户端：`ws` 配保持连接的 agent、Node 的默认 agent；反向代理对上游连接的复用，没有验证，第十一轮疑点 QA1、QB1），TLS 上的升级，有监视者的连接上的升级，都照常交给传输；与前一个请求一起发来的升级（管线化），前一个请求的回答在它的 `'request'` 事件里同步写出时也是，不论写它的监听者排在分派者的前后（`ws.r11.test.ts`，`ws.r12.test.ts`）；`Expect` 的请求之后的升级也是，不论是 Node 自己回答的 417、`100 Continue`，还是调用方的 `'checkContinue'`、`'checkExpectation'` 监听者回答的（`ws.r12.test.ts`）。记不到的情形见 LIM-52：传输挂上之前答过请求、之后没有再答请求就升级的连接；调用方取下了这些监听者之后的连接：都按新连接算，看起来被拿走，不回答，告诉 `onError`，没有别人可交时按 REQ-S136 第 3 点有寿命。管线化的升级前面那个请求的回答晚于它才写出时，回答的字节落在交给传输的连接里（没有传输时调用方自己的端点也一样）。

> 依据（第十一轮评审 R11SA-1、R11SB-2）：`bytesWritten` 是这条 TCP 连接累计写出的字节，含 HTTP 服务器在同一条连接上回答前面请求写出的响应：HTTP/1.1 默认保持连接，一个先发过普通请求、再发升级的客户端（评审 A 的 `t1`：`ws` 配保持连接的 agent；B 的 `p2`：Node 的 `http.Agent`）的升级被当作别人拿走的，不交给传输、不回答，客户端永远等待；在传输自带的服务器上根本没有别人，`close()` 也因此永不兑现（REQ-S31）。实验（`.review-scratch/r11-storage-fix/exp/sock.log`，Node 24.13.0）：同一条连接上两个 GET 之后 `bytesWritten` 为 124、248，升级到来时仍是 248，Node 已摘下它自己的 `'error'` 监听者。没有选的做法：只看 `writableLength`（同步写出的 101 不在其中，第十轮的 FX1 挡住的正是它）；看 `socket._httpMessage`（Node 内部，升级时已清空）。
>
> 依据（第十一轮评审 R11SB-1）：在 REQ-S89 第 2 点的状态下，第十轮的判断把有任何 `'error'` 监听者的套接字都当作被拿走：TLS 套接字自己就有一个（`onSocketTLSError`），在 `'connection'` 上放 `'error'` 监听者的监视者（常见的写法）使每个连接都有一个，这些升级既不交给传输、也不回答（评审 B 的 `p1`）。现在只看静止时没有的。

**REQ-S118 分派者的监听者等这一轮做完再判断**（第十一轮评审 R11SB-1）：在 REQ-S89 第 2 点的状态下，分派者的监听者数到没有调用方的监听者时（排在它前面、用 `once` 加上的已被 Node 摘下），不当场处理这个升级：它取下套接字静止时的样子（REQ-S117），在 `setImmediate` 里（这一轮的 `process.nextTick` 与 promise 的回调都做完之后）再按 REQ-S112 第 1 点判断；那时分派者已经关闭（最后一个传输关闭了）就不回答、不交给 `ws`、不告诉谁，套接字有 REQ-S136 第 3 点的寿命（周期是它的监听者接下这个升级时各传输里最短的；第十四轮评审 R14SB-5：曾经什么也不做，套接字没有寿命，调用方服务器的 `server.close()` 等到客户端自己离开）。所以调用方的监听者（排在分派者的监听者前后，用不用 `once`）当场或在同一轮里（`process.nextTick`、一个 promise 的回调）回答、销毁、交给自己的 `ws` 的套接字，传输都不动：客户端只收到调用方写的，进程不因 `handleUpgrade` 的第二次调用退出，`onError` 至多被告知一次它被拿走了（`ws.r11.test.ts` 的 20 种组合）。在 `emit` 里分派（通常的状态）不等：调用方的监听者见不到传输认领的升级（REQ-S87），比分派者更上面一层包上 `emit` 的人在交下来之前做的事当场就看得见，交下来之后才做的是它自己在已认领的升级上做的。

> 依据：第十轮当场判断：排在前面的 `once` 监听者在下一个 tick 或一个 promise 里才拿走套接字（异步鉴权很快完成时就是这样），分派者看到的是一个没动过的套接字，交给传输，`ws` 写出 101，调用方随后写的字节落进 WebSocket 连接，或者调用方的 `handleUpgrade` 抛出。

**REQ-S136 Node 不发 `'request'` 也写出的回答；留着不动的升级有寿命**（第十二轮评审 R12SB-1、R12SB-5）：

1. 分派者在服务器上再放两个监听者，排在调用方的前面（`prependListener`），与 REQ-S117 的三个同时放上、取下：`'checkExpectation'`（`Expect` 不是 `100-continue` 的请求）与 `'checkContinue'`（`Expect: 100-continue`）。服务器有了这两个事件的监听者，Node 就发它们，不再自己回答：分派者的监听者记下套接字静止时的样子和这个回答写完的时刻（与 `'request'` 的一样）；没有调用方的监听者在（按事件经分派者的 `emit` 发出时数：调用方用 `prependOnceListener` 放在前面的监听者在分派者的监听者运行之前已被 Node 摘下，它可能稍后才回答，也算在内；事件绕过分派者的 `emit` 时只能按那时数，见 LIM-52 (4)）、也还没有谁回答过它时，照 Node 在没有监听者时的做法回答：前者 417，照 Node 自己的写法，字节相同：HTTP/1.1 上 `writeHead(417)`、`end()`（`Transfer-Encoding: chunked` 与空的分块正文 `0\r\n\r\n`），HTTP/2 兼容层上 `statusCode = 417`、`end()`（头帧带 END_STREAM）（第十八轮评审 R18SB-4：曾两者都写 `statusCode = 417`、`end()`，HTTP/1.1 上是 `Content-Length: 0`，与 Node 的字节不同，这里却说相同；`ws.r18.test.ts` 比较两者的字节与 HTTP/2 的头帧），后者 `writeContinue()` 再以同一对 `req`、`res` 发 `'request'`（调用方的 `'request'` 监听者照常被调用一次）。Node 交来的是 HTTP/1.1 的 `IncomingMessage`、`ServerResponse`，或者 HTTP/2 兼容层的 `Http2ServerRequest`、`Http2ServerResponse`（REQ-S150；第十三轮评审 R13SB-1：曾只认前一对）；别的（手工发出的事件）不回答。看请求、回答时抛出的（取值函数、`Proxy` 的 `getPrototypeOf`）当作不是 Node 交来的：不回答，什么也不从服务器的 `emit` 抛出（REQ-S112 第 6 点；第十三轮评审 R13SB-2：`alone` 曾在 `quietly` 之外，评审 B 的 `t4-handemit` 20 个里 8 个抛出）。回答本身（`end`、`writeContinue`）抛出的照旧从 `emit` 抛出，与 Node 自己回答时一样。所以 Node 自己写出的 417 不再使同一连接上接着的升级看起来被拿走（`ws.r12.test.ts`）。
2. 一个请求的回答写完，是它的 `'prefinish'`：回答整个交给套接字时，在同一个 `res.end()` 里同步发生；不是 `'finish'`（要等写出完成，异步）。所以在 `'request'` 事件里同步写出的回答，不论写它的监听者排在分派者的前后，都在紧跟着的管线化升级到来之前记下（R12SB-5）。
3. 分派者留着不动的升级（REQ-S112 第 1 点、第 6 点）在没有调用方的 `'upgrade'` 监听者可交时（自带端口；调用方的服务器上没有调用方的监听者；REQ-S89 第 2 点的状态下 `setImmediate` 之后，REQ-S118）有寿命：从分派者留下它起，每隔一个周期看一次（周期是认领它的传输的 `idleTimeoutMs`；没有传输认领时取各传输里最短的；看用的定时器 `unref`）：有人在读它（`readableFlowing` 不是 `null`：有人放了 `'data'` 监听者使它流动，或者 `pause()`、`resume()` 过；或者它有 `'readable'` 监听者），就从此不再看它；这个周期里有人往它写过（`bytesWritten` 变了），或者积压的字节有变化（`writableLength`；一次写下的大量字节在写完之前看不出变化，LIM-52 (5)），再看一个周期；都没有就销毁它，告诉那些传输的 `onError`：`an upgrade for "<path>" that was left alone was taken up by nobody (not read, nor written to) for <周期> ms: its connection is ended (REQ-S136, LIM-52)`（`unit`、`error` 为 `undefined`）。升级之前就放上的 `'data'` 监听者不算在读：Node 在升级时取下自己的读取，把 `readableFlowing` 置为 `null`，那个监听者不再收到数据。已经销毁的、不是套接字的（手工发出的事件），不再看。传输 `close()` 之后，它留下的这种升级照样有寿命，只是不再告诉它的 `onError`（第十三轮疑点 QA4、QB2，`ws.r13.test.ts`）；最后一个传输关闭时分派者还拿在手里的升级也是（REQ-S112 第 3 点，REQ-S118）。TLS 套接字（`https`、允许 HTTP/1.1 的 HTTP/2 服务器）上，在升级的那一轮里被写过的（监视者、调用方自己写的，正是分派者留着不动的那一类）、没有人接手的升级通常活两个周期，不是一个（第十四轮评审 B 的疑点 QB4，`x4-tls-life`：周期 200 ms 时 http 205 ms、https 420 ms）：TLS 套接字上的一次写在它所在的那一轮里还算在 `writableLength` 里（一个字节：同一轮里是 1，之后的一轮是 0；普通套接字当场是 0，`bytesWritten` 两者都当场计入），分派者在升级的那一轮里第一次看，看到的积压与一个周期之后看到的不同，算"积压变了"，再给一个周期；与 TLS 的版本、会话票据无关（第十五轮评审 R15SB-6：这里曾写"第一次看之后它的 `bytesWritten` 还会变，大概是 TLS 1.3 在握手之后才发的会话票据，没有追查"；TLS 1.2、不发票据的 TLS 1.3 同样约 405 ms，`ws.r15.test.ts` 固定这两个数和原因）。仍在下面"至多约两个周期"之内；代码不改（第一次看推迟到下一轮可以去掉这个周期，代价是每个留着的升级多一轮，界不因此变）。有调用方的监听者时，留着的升级照旧归他们（REQ-S112 第 1 点），与没有传输时一样。

Node 不发 `'request'` 就写的地方，逐一（Node 24.13.0 的 `_http_server.js`，`.review-scratch/r12-storage-fix/exp/`）：`Expect` 不认识的 417 与 `100 Continue`：第 1 点；调用方的 `'checkContinue'`、`'checkExpectation'` 监听者的回答：第 1 点；HTTP/1.1 请求没有 `Host` 时的 400、`maxRequestsPerSocket` 用尽时的 503：都带 `Connection: close`，回答写完 Node 就结束连接，套接字不留下；解析错误、请求头太大、超时（`socketOnError` 的 400、431、413、408）：没有 `'clientError'` 监听者时 Node 写完就销毁套接字，有时归调用方的监听者（Node 的文档要求它结束套接字）。升级请求本身不经过这些分支（`parserOnIncoming` 对升级先返回）。

所以：一个健康的升级（客户端在发它之前只收到过完整的回答）不因 Node 自己写的东西而得不到回答，自带端口与调用方的服务器、REQ-S89 的两个状态都一样；有人接手的套接字（读它、写它）一直不动；分派者留下的、没有人接手的套接字在它最后一次被写之后至多约两个周期（默认约 45–90 s：看在周期的边界上）被销毁，所以一个客户端能使服务器留着的这种套接字，至多是它在这段时间里开的连接数，每个一个描述符（剩下的见 LIM-52）。

> 依据（第十二轮评审 R12SB-1）：一个客户端在同一条连接上先发一个 `Expect: foo` 的请求（Node 自己回答 417，不发 `'request'`，分派者没有记下这个回答），再发升级：`bytesWritten` 比静止时多，升级被当作别人拿走的，不回答，也没有人读这个套接字、结束它或给它设超时（Node 在升级时取下自己的超时）；客户端走了，套接字仍开着。评审 B 的 `p10`：自带端口、调用方服务器的两种状态，各 60 个这样的客户端全部留下；`p11`：描述符上限 48 时，自带端口的服务器在 `EMFILE` 之后不再接受连接。修复前 `ws.r12.test.ts` 的这几条以没有 101、连接留着失败（`.review-scratch/r12-storage-fix/failfirst-ws.log`）。
>
> 依据（第十二轮评审 R12SB-5）：分派者的 `'request'` 监听者曾在回答的 `'finish'` 时再记一次：调用方的 `'request'` 监听者排在传输之后（`createServer()`、`serveWebSocket(…)`、再 `server.on('request', app)`）时，它同步写出的回答在紧跟着的管线化升级到来时还没有 `'finish'`，升级看起来被拿走（评审 B 的 `p9`：两种状态下"一个数据块里先 GET 后升级""两次写入紧接着"都没有应答）。

**REQ-S175 传输拿着的套接字有 `'error'` 监听者**（第十六轮评审 R16SB-3）：Node 在升级时先取下它自己放在套接字上的 `'error'` 监听者，再发 `'upgrade'`。传输拿着一个升级的套接字的每一段时间里，套接字上都有传输的一个 `'error'` 监听者（它什么也不做：Node 发 `'error'` 之前已经销毁了套接字）：分派者留着不动、给了寿命的（REQ-S136 第 3 点：`dispatch` 判为被拿走或看不了的，REQ-S112 第 1、6 点；关闭了的分派者的 `emit` 里没有人听到的，REQ-S112 第 3 点；分派者的监听者在 `setImmediate` 之后判为被拿走的、那时最后一个传输已经关闭的，REQ-S118），以及分派者的监听者等到下一轮再判断的那一段（REQ-S118：从它的监听者到 `setImmediate`）。所以对端在这期间重置连接（RST，`ECONNRESET`）不使进程退出，明文与 TLS 一样（TLS 套接字本来有它自己的）。这个监听者不算"别人放上的 `'error'` 监听者"（REQ-S112 第 1 点、REQ-S117：`setImmediate` 之后的判断照常把升级交给传输）；交出时取下（交给 `ws` 之前：`ws` 的 `handleUpgrade` 先放它自己的；回答 400 之前：`refuse` 放它自己的），有人接手时取下（读它、`pause()`、`resume()`：接手的人的，与没有传输时一样）。`ws.r16.test.ts`：每条路径上 `emit` 之后与下一轮各数一次 `'error'` 监听者；子进程里每条路径、明文与 TLS 各发一次 RST，数逃出的异常（修复前明文的五条路径各一个 `ECONNRESET`）。

> 依据（第十六轮评审 R16SB-3，评审 B 的 `b22`、`b22b`）：`refuse()`（400）与 `accept` 抛出的一支早就先放上 `'error'` 监听者，`expire` 没有：一个在升级请求之后写了套接字的监视者使它留着不动，对端在它的寿命里发 RST，进程以未捕获的异常退出（TLS 不受影响）。

**REQ-S150 允许 HTTP/1.1 的 HTTP/2 服务器**（第十三轮评审 R13SB-1）：`server` 可以是 `http2.createSecureServer({ allowHTTP1: true })` 建的服务器。它有传输要调用的函数（`server` 一行），它的 HTTP/1.1 连接与 `https` 服务器的一样交来 `'secureConnection'`、`'request'`、`'upgrade'`：WebSocket 升级照常（`ws.r13.test.ts`）。它的 HTTP/2 流不是升级（HTTP/2 上的 WebSocket，RFC 8441，`ws` 与传输都不支持），经 Node 的兼容层发 `'request'`，带 `Expect` 的发 `'checkContinue'`、`'checkExpectation'`（有监听者时；没有时 Node 自己回答），交来 `Http2ServerRequest`、`Http2ServerResponse`：分派者的这两个监听者照 Node 没有监听者时的做法回答（REQ-S136 第 1 点：`Expect: 100-continue` → `100 Continue`，再发 `'request'`；别的 `Expect` → 417）；调用方有自己的监听者时由它回答。所以挂上传输之后，HTTP/2 客户端得到的回答与没有传输时相同（`ws.r13.test.ts` 对两种 `Expect` 断言有、没有传输时状态码、正文、`'request'` 的次数都相同）。调用方不用兼容层、自己在 `'stream'` 上回答 HTTP/2 流的服务器也一样：传输不建兼容层（REQ-S159，`ws.r14.test.ts`）。

> 依据（第十三轮评审 R13SB-1，评审 B 的 `t2-http2`）：`alone()` 只认 `IncomingMessage`、`ServerResponse`，兼容层交来的不是：服务器有了监听者，Node 就不自己回答，挂上传输之后 HTTP/2 上带 `Expect` 的请求再也得不到回答；`server` 的检查却放这样的服务器进来。选的是支持（回答与没有传输时相同），不是在选项检查里拒绝：它的 HTTP/1.1 一侧与 `https` 服务器没有区别，拒绝它，在一个 TLS 端口上同时提供 HTTP/2 与 WebSocket 的部署就用不了传输。修复前 `ws.r13.test.ts` 的两条以"2 s 内没有回答"失败（`.review-scratch/r13-storage-fix/failfirst-ws.log`）。

**REQ-S159 分派者的 `'request'` 监听者只放在调用方的旁边**（第十四轮评审 R14SB-1）：第一个传输挂上时服务器上还没有 `'request'` 监听者的，分派者不放它的 `'request'` 监听者（REQ-S117），只在服务器上放一个 `'newListener'` 监听者：调用方放上第一个 `'request'` 监听者时（`on`、`once`、`prepend…` 都算），它取下自己，把分派者的 `'request'` 监听者放上（Node 在放上调用方的那一个之前发 `'newListener'`，所以分派者的排在它前面）。最后一个传输关闭时，放上了的 `'request'` 监听者与还在等的 `'newListener'` 监听者都取下：服务器上的监听者与传输挂上之前相同。`'connection'`、`'secureConnection'`、`'checkContinue'`、`'checkExpectation'` 的照旧在挂上时放上。调用方的 `'request'` 监听者收到的请求也与没有传输时相同：带 `Upgrade` 头、却不是传输的 WebSocket 升级的请求照样到它（REQ-S183；第十八轮评审 R18SB-2：曾被当作升级，由分派者回答 400）。所以：
1. 允许 HTTP/1.1 的 HTTP/2 服务器上，传输不建 Node 的兼容层（Node 在服务器得到第一个 `'request'` 监听者时，在 `'stream'` 上放上它）：调用方自己在 `'stream'` 上回答的流，回答都是调用方的，`CONNECT`、`Expect: foo` 也一样，不论调用方的 `'stream'` 监听者放在传输之前、之后，还是在一个关闭了的传输之后；兼容层是调用方建的时（它放了 `'request'` 监听者），一切照 REQ-S150。
2. 没有 `'request'` 监听者的服务器没有人回答请求，分派者也就没有要记的回答；调用方在传输之后才放上它的 `'request'` 监听者（`createServer()`、`serveWebSocket(…)`、再 `server.on('request', app)`）时，分派者的随它一起放上，保持连接的连接上答过请求之后的升级照常服务（REQ-S117，`ws.r14.test.ts`）。
3. 调用方的 `'newListener'` 监听者在分派者放上它的 `'request'` 监听者时抛出（Node 在放上之前发 `'newListener'`，抛出的使它没有放上）：分派者的那个 `'newListener'` 监听者接住这个异常（不从调用方的 `on` 里抛出，调用方的 `'request'` 监听者照常放上），不取下自己，调用方再放上一个 `'request'` 监听者时再试；每次失败告诉每个传输的 `onError`：`the dispatcher's 'request' listener could not be put on beside the caller's ('newListener' listeners threw: <原因>): it is tried again when the caller puts on another; until then an upgrade that follows an answer on a connection kept alive is taken for one somebody else took (REQ-S159, REQ-S160, LIM-52)`（`unit`、`error` 为 `undefined`；原因按 05 REQ-P46 的 `reasonOf`）。放上之前，保持连接的连接上答过请求之后的升级照 REQ-S112 第 1 点当作被拿走（第十五轮评审 R15SB-4 (a)：分派者曾先取下自己再放，失败时什么也不告诉，也不再试，那样的升级从此都没有回答）。

> 依据（第十四轮评审 R14SB-1，评审 B 的 `t1-h2-stream`、`t1c-h2-exit`、`t6-h2-take-matrix`、`o3-compat-listener`）：分派者的 `'request'` 监听者使 Node 在调用方只处理 `'stream'` 的 HTTP/2 服务器上建了兼容层，兼容层对 `CONNECT` 先回答 405、对不认识的 `Expect` 先回答 417，调用方随后的 `respond()` 抛出 `ERR_HTTP2_HEADERS_SENT`；调用方的 `'stream'` 监听者放在传输之后（自然的次序）时，这个异常从 `'stream'` 事件里冒出，进程以退出码 1 结束：任何 HTTP/2 客户端不用凭证就能做到。兼容层在 `close()` 之后还留着。B 倾向于把后果写进规范（方向 (b)）；选的是方向 (a) 的一种：不看服务器是不是 HTTP/2（鸭子类型的 `server` 检查看不出，疑点 QB3），只是不在没有人回答请求的服务器上放 `'request'` 监听者，HTTP/1.1 服务器上它本来就没有要记的东西。修复前 `ws.r14.test.ts` 的 R14SB-1 一组以 405、417 与子进程退出码 1 失败（`.review-scratch/r14-storage-fix/ws-r14-old.log`）。剩下的见 LIM-52。

**REQ-S160 调用方的 `'newListener'`、`'removeListener'` 监听者抛出时，传输的监听者照样放上、取下**（第十五轮评审 R15SB-4）：传输在调用方的服务器上放上、取下它的监听者（REQ-S117 的 `'connection'`、`'secureConnection'`、`'request'`，REQ-S136 的 `'checkExpectation'`、`'checkContinue'`，REQ-S159 等 `'request'` 的 `'newListener'`，REQ-S89 的 `'upgrade'`）。Node 在放上一个监听者之前发 `'newListener'`：调用方的监听者抛出时那个监听者没有放上，异常从 `on`（`prependListener`）里抛出；在取下之后发 `'removeListener'`：抛出时它已经取下；不在服务器上的监听者，`off` 什么也不发。作为性质：

1. 挂上（第一个传输放上分派者，REQ-S87；换上 `shouldUpgradeCallback`，REQ-S183，收尾修正）中途失败时，已经放上的按相反的次序取下（`'upgrade'` 最后放上，第一个取下；然后 `'checkContinue'`、`'checkExpectation'`、`'newListener'` 或 `'request'`、`'secureConnection'`、`'connection'`），再把服务器的 `emit` 放回（REQ-S99），分派者不被记下，`serveWebSocket` 抛出调用方的那个异常：什么也不留下（REQ-S99），之后的 `serveWebSocket` 从头挂上。取下时调用方的 `'removeListener'` 监听者抛出的不改变这一点（每一步照做，抛出的丢弃）。分派者已经在服务器上、只是 `'upgrade'` 的那一个放不上的（REQ-S89：调用方取下过它），这次调用抛出，别的不动。`'removeListener'` 监听者在挂上时不被调用。
2. 调用方的第一个 `'request'` 监听者：REQ-S159 第 3 点（`'newListener'` 监听者抛出：告诉、再试）；分派者在放上它的 `'request'` 监听者之后才取下等待的那个，`'removeListener'` 监听者在取下时抛出的被接住，取下已经做成。
3. 关闭（最后一个传输的 `close()`，§7）：取下分派者的每一步（次序同第 1 点；然后放回 `emit`，忘掉分派者）不论调用方的 `'removeListener'` 监听者抛出什么都做；`close()` 的其余各步（停检测定时器、终止全部连接、关闭 `ws`；自带的服务器：关闭它、结束它的连接）也都做；然后 `close()` 返回的 promise 以第一个抛出的异常被拒绝（都没有抛出时兑现）。之后的 `close()` 兑现（没有东西要取下）。`'newListener'` 监听者在关闭时不被调用。不是最后一个的传输关闭时不取下监听者。

`ws.r15.test.ts` 的 R15SB-4 一组把这七个事件 × 两种观察者 × 挂上、调用方的第一个 `'request'` 监听者、关闭逐格断言：抛出的调用、服务器上留下的传输的监听者（`none`）、`emit`、连接是否结束、再一次挂上与关闭。

> 依据（第十五轮评审 R15SB-4，评审 B 的 `b17-attach-observer-throws`、`b18-orphan-expectation` 与它记录里的方向）：挂上曾在第一个抛出的 `prependListener` 停下，前面放上的留下（拒绝 `'checkContinue'` 时留下 `'connection'`、`'secureConnection'`、`'checkExpectation'`、`'newListener'` 四个），`emit` 仍被包着，与 REQ-S99"抛出的 `serveWebSocket` 什么也不留下"不符；之后一个成功的传输关闭时，前一次留下的那些还在（每个一个），留下的 `'checkExpectation'` 使 Node 不再自己回答 `Expect: foo`，这个请求从此没有回答（(c)）。关闭曾在第一个抛出的 `off` 停下：WebSocket 连接不结束，`emit` 不放回，后面的监听者留下（拒绝 `'upgrade'` 时五个），第二次 `close()` 也不取下（这个传输的路由在抛出之前已经删掉）（(b)）。等调用方第一个 `'request'` 监听者的钩子曾先取下自己再放上分派者的：放不上时什么也不告诉，也不再试，保持连接的连接上答过请求之后的升级从此当作被拿走，没有回答（(a)）。选的是 B 的方向：(b)、(c) 作为性质，(a) 告诉并再试。修复前 `ws.r15.test.ts` 的这一组 9 个里 7 个失败（只有两个"观察者在那时不被调用"的对照通过；`.review-scratch/r15-storage-fix/ws-r15-old.log`）。

**REQ-S69 变不成字符串的文本消息**：文本消息在转成字符串之前先看字节数：超过 `3 × maxFrameChars`（UTF-8 每个 UTF-16 码元至多 3 字节，所以这样的消息一定超过 Hub 的帧上限）→ 以 1009（`'message too large'`）关闭连接，不转换，不交给 Hub，此后到达的消息也被丢弃。转换本身也可能失败（消息比 V8 最长的字符串 0x1fffffe8 个码元还长，而 `maxFrameChars` 大到 `3 × maxFrameChars` 字节装得下它）：失败时同样以 1009 关闭这个连接，原因（`a text message could not be made into a string: <异常的消息>`）交给 `onError(undefined, …, 异常)`，`'message'` 的处理里什么也不抛出，别的连接照常。只有给的 `maxPayload` 大于默认值时，`ws` 才会交来超过 `3 × maxFrameChars` 字节的消息。`maxFrameChars` 在 `serveWebSocket` 里从 Hub 读一次（没有时取 `LIMITS.MAX_FRAME_CHARS`），`maxPayload` 的默认值与这里的界用的是读到的同一个值（第十五轮评审 B 的疑点 QB3：曾读两次，一个前后给出不同值的取值函数，例如手写的 Hub 桩，使 `ws` 放行的与这里关闭的不一致；与选项只读一次的 REQ-S128、REQ-S158 同理）。

> 依据（第七轮评审 R7SB-4）：传输对每个文本消息先 `toString()`，再交给 Hub 按字符数检查。`maxPayload` 允许到 2^31 − 1：一个没有鉴权的对端分片发来一个 540 000 000 字节的文本消息，`toString()` 在 `ws` 的事件处理里抛出 `ERR_STRING_TOO_LONG`，没有人接住，进程以退出码 1 结束，所有连接随之断开。现在超过 Hub 能收的字节数就不转换；同样的消息（`maxPayload` 2^30），进程照常运行，客户端看到 1009；Hub 的 `maxFrameChars` 为 2^29 时，消息在字节数之内，走到转换失败的那一支，结果相同（第七轮存储处置记录）。测试用假的消息对象，不真的发 5 亿字节。`maxFrameChars` 的上限若是 0x1fffffe8 而不是 2^29，Hub 收得下的帧就都变得成字符串；那是 Hub 的选项，见第七轮存储处置记录交给协议侧的事项：第六轮协议处置起上限就是 0x1fffffe8（REQ-S55）。

**REQ-S41 入站背压**：一个连接有帧交给了 Hub 而 `peer.message` 返回的 promise 还没有 resolve 时，传输不再从这个套接字读取（`socket.pause()`）；全部交出的帧的 promise 都 resolve 之后才恢复读取（`socket.resume()`），把套接字标为活跃，它重新参加空闲检测；`hello`、`submit` 的 promise 在房间处理完它时 resolve，`presence`、`ping` 的在它放进房间的队列时（REQ-S186，第二十一轮；之前也是处理完时），只要接下来的帧会被 REQ-S40 收下，否则也是处理完时（REQ-S188，第二十二轮），所以恢复读取时放进队列的 `presence`、`ping` 可能还没处理，它们仍算在 REQ-S40 的上限里，而恢复之后一个帧一个帧读进来的从不因此被拒绝（REQ-S188；第二十一轮里它们被拒绝，评审 R22P-A1）。暂停之前已经读进来的数据里若还有完整的帧（`ws` 在暂停生效之前把一次读到的完整的消息同步地一个接一个交出），传输按到达顺序留着它们，前一个帧的 promise resolve 之后才把下一个交给 Hub，最后一个的 promise resolve 之后才恢复读取：Hub 拿到的一个连接的帧一次一个，REQ-S188 第 1 点的保证对 `serveWebSocket` 成立（收尾修正，第二十三轮评审 A 的疑点 QA1、第二十四轮评审 A 的疑点 QA2：之前它们同步地一起交给 Hub、一起算，服务进程的事件循环被占住时，其间对端送来的帧在一次读里一起到，`maxPendingFrames` 调得很低时诚实的会话可能因此被拒绝）。留着的至多是一次读到的数据里的消息（至多 64 KiB，或者一个长消息的结尾加上同一次读到的其余部分；`ws` 交出的 Buffer，不转成字符串）；套接字因错误断开时，`ws` 把暂停期间留在套接字读缓冲里的数据也作为一块交出（至多读到高水位为止的那些，它们本来就在这个进程里），其中的消息照样排着一个一个交出，到随后的 `'close'` 时还留着的丢掉（之前它们在那时一起交给 Hub）；一个让连接关闭的消息（二进制、过长、变不成字符串，REQ-S69）轮到它时照常关闭连接，之后的不再交出；连接关闭时还留着的丢掉（交出也不会被处理，REQ-S15）。先后次序与背压不变；代价有两个：下一个帧晚到前一个的 promise resolve 的那个反应才交出；留着的消息占堆，每个约 80–180 字节（一个二元数组加 `ws` 交出的一个 Buffer 视图，与消息本身的长短关系不大），一次 64 KiB 的读里全是小帧时约 1.6 MiB（1 字节的帧，读到的字节的约 25 倍），留到前面那个帧的处理结束（`hello` 等着 `authenticate` 时到它返回；它不返回时到连接关闭，10 LIM-28）；套接字暂停时因错误断开的，另有上面说的读缓冲那一块里的消息，同样的比例（没有量）。这在 LIM-28 已经数的每个连接的量级之内（`ws` 缓冲的一个帧默认至多 12 MiB），也不随时间增长（读停着）。收尾整理更正（评审 A 的 RW-A4；之前写的是"每个留着的消息一个数组项"）：A 的 `w2-later-mem`（40 个连接，每个一个等着 `authenticate` 的 `hello` 后面在同一次写里跟约 64 KiB 的小帧，`gc` 之后的堆之差；收尾整理重跑一次，负载 4.20）：空帧每个 76 字节（每个连接 817 KiB，读到的字节的 12.7 倍），1 字节的帧 176 字节（1 615 KiB，25.2 倍），`{"type":"ping","t":1}` 178 字节（423 KiB，6.6 倍）。被暂停的套接字不参加空闲检测：它没法回应 ping，而它的沉默是服务端造成的。空闲检测问的是对端还在不在，不问它的消息送没送完：把一个长消息分成许多片、在片与片之间回应 ping 的对端（RFC 6455 §5.4、§5.5 允许控制帧夹在片之间）从不被断开，不论消息要多久才送完，不回应的在第二个周期被断开（`ws.qsb1.test.ts`；第二轮规范评审的疑点 QSB1：这是设计如此，送不完的变更集的界由会话给，07 REQ-C102）。

> 依据：`ws` 每收到一帧就交给 Hub，从不暂停，所以对端发多快，服务端就读多快、存多少（R3P-10）。暂停读取之后，对端继续发送的数据留在它自己的发送缓冲和网络的窗口里，不占用服务进程的内存；对诚实的客户端没有可见的差别，因为它的帧本来就要按顺序等前一个处理完。传输层自己还会为每个连接缓冲至多一个正在接收的帧（不超过 `maxPayload`），见 LIM-28（10）。

**REQ-S210 `serveWebSocket` 满足连接的传输合约**（收尾整理 pw3；05 REQ-P75；第三十一轮评审 R31P-A1、R31P-A2、R31P-B1）：一个 WebSocket 连接上，Hub 经 `Sink.send` 交出的帧按交出的顺序、每帧至多一次到达对端；对端发来的帧按发来的顺序、每帧至多一次交给 `peer.message`；少了一帧时它之后的也都没有，连接已经关闭或正在关闭，Hub 由 `peer.closed()` 得知。各处（`packages/server/src/ws.ts` 的行号，收尾整理 pw3 时）：
1. 发出：`Sink.send` 对一个帧至多调用一次 `socket.send(raw)`（:964-971）；`ws` 按调用的顺序把帧写进这个套接字，一条 TCP 连接，不压缩（:889 不开 `perMessageDeflate`）。不发送的只有两种：套接字已不是 OPEN（:965：连接已在关闭，之后的帧也都不发）；发送缓冲超过 `maxBufferedBytes`（:966-969：终止套接字，这一帧和之后的都不发）。
2. 收到：每个 `'message'` 事件或者立即交给 Hub，或者排进 `later`（:1033-1038）；`later` 先进先出（`later.shift()`，:1021），前一帧的 promise resolve 之后才交下一帧（:1016-1029，REQ-S41），所以 Hub 拿到的次序就是到达的次序，每帧一次。不交给 Hub 的只有：Hub 调用过 `Sink.close`、或传输因二进制消息关闭之后到达的（`dismissed`，:973、:987、:1035）；过长或变不成字符串、传输以 1009 关闭的那一帧（:994-1008，REQ-S69）；连接关闭时还排着的（:1041-1043，REQ-S15）。每一种之后连接都在关闭，之后的帧也都不交。`ws` 读不了的帧（保留的操作码、没加掩码的帧等）由 `ws` 发 `'error'` 并关闭连接，传输随即终止它（:947）。
3. 连接结束 → `peer.closed()`（:1041-1044）；空闲检测（:1052）与 `close()`（:1083）终止的套接字也走这条路。

`ws.pw3.test.ts` 断言这些（与会话的 `webSocketConnect` 一起，07 REQ-C111）：两个方向同时各 400 帧（其中几个 150 000 个字符，Hub 对每一帧先让出一次再 resolve），每帧恰好一次、按顺序；发送缓冲超过 `maxBufferedBytes` 时对端收到一个前缀然后是关闭，此后的 `Wire.send` 抛出；对端发来一个 `ws` 读不了的帧时 Hub 拿到它之前的一个前缀，之后的一个也没有，被告知关闭一次。变异 W282–W285（一帧发两次；溢出时跳过这一帧而不终止；`later` 后进先出；Hub 还没处理完上一帧时到达的帧被丢掉、连接照样开着）都被它杀死。

接在 `hub.accept` 上的别的传输（REQ-S32）必须自己满足 05 REQ-P75。Hub 在传输说没有交出时关闭连接（`send` 抛出、返回 `false`，或它的 promise 被拒绝、兑现为 `false`，REQ-S155），不重发也不跳过；但它不等 `send` 返回的 promise 才交下一帧：一个先收下、过后才拒绝的 `async` 的 `send`，之后的帧已经交给它，对端可能收到缺了一帧的流。这样的传输要在发现交不出时自己关闭连接、不再发出之后的帧，才满足 REQ-P75。

> 依据（第三十一轮评审 R31P-A1、R31P-A2、R31P-B1；收尾整理 pw3）：评审者在同一个打开的连接里重复或丢掉一帧，得到了分叉（05 REQ-P75 的依据，10 LIM-234–LIM-236）。部署的传输做不到这些：上面每一处都查过，没有一条路在连接还开着时把一帧发两次、交两次，或跳过一帧。这里把它写成要求，测试守住它。

## 8. 服务端不做的事

- 多节点、文档迁移、文件锁：一个文档的所有连接必须落在同一个进程（LIM-10）。
- 运行 Univer：提交是否合法只用模型判断（`validateOps`、`precheck`、`limitCheck`），不经过任何 Univer 实例（REQ-A2）。
- 细粒度权限：只有每个连接的 `writer`/`reader`，没有区域保护；权限只在 `hello` 时检查（LIM-25）。
- 限流与配额：除了帧、变更集、转换工作量和补发大小的限制、每个连接的 `hello` 频率（REQ-P14）、等待处理的帧（REQ-S40、REQ-S41）和发送缓冲（REQ-S31）之外，不限制请求频率；`submit`、`presence`、`ping` 不限频。连接数、每个来源的连接数不设上限（LIM-28）。
- 任意历史区间的读取：只在握手时补发（REQ-S8）；没有读取历史的消息或接口，也没有历史界面。
- 持久化 presence；把 client id 与用户绑定；检查 seq 的连续性（ASM-3）。
- 协商限制值（REQ-P21）。
- 按时间保存快照（只在每 `SNAPSHOT_EVERY` 个 rev、卸载和 `close()` 时保存）；把快照之后的条目也分批读入的装载（LIM-16）。
- 按严格的读法逐个检查快照的成员：房间要求模型原样读回快照（REQ-S65 第 5 项，REQ-S81），读不回的不打开；`bookFromJson` 本身仍对不合格的成员取默认值，不报错。
- 区分可以重试与不可重试的装载失败（待决问题 1）。

## 9. 待决问题

1. **确定性的加载失败也回 `INTERNAL`（非致命），客户端无限重试**（原第 6 条）。
   位置：`packages/server/src/hub.ts` 的 `Hub.accept` 里处理帧的 `handle`（`hello` 一支：`Hub.room` 装载或创建失败时 `refuse('INTERNAL', 'the document could not be loaded')`）；触发点如 `FileStorage` 不接受的 `unit`（REQ-S24）、`packages/server/src/room.ts` 的 `Room.create`（`create` 返回没有子表的文档：`a document needs at least one sheet`）、损坏的日志（REQ-S27）。（第二轮规范评审 SR2-B5：这里原来写的是行号，已过时，改写成函数名。）
   现状：这些失败重试多少次都一样，但 `INTERNAL` 要求客户端重连（05 REQ-P17），会话按退避上限每 15–30 s 重试一次，永不停止，只通过 `error` 事件反复报告。例：`unit = "a/b"` 通过协议的 id 校验（1–128 个码元），`FileStorage` 抛出 `invalid document id`。
   评估：作为已知限制保留（LIM-26）。服务端无法可靠地区分"重试会好"（存储暂时不可用）与"永远不会好"；把前者报成致命会让客户端在短暂故障后永久停止，后果更重。需要 `Storage` 契约给出错误分类后才能解决。

### 已解决

- 原第 1 条，`seqs` 遗忘之后已提交的在途变更集被报告为"已丢弃"：`welcome.forgot`（05 REQ-P23、本文件 REQ-S12）与会话的 `uncertain` 类别（07 REQ-C34）。
- 原第 2 条，`hub.close()` 之后的 `hello` 打开第二个房间：`Hub.close` 先拒绝 `hello`，再关闭每个房间（REQ-S29、§3.12）。
- 原第 3 条，`FileStorage.append` 忽略 `writeSync` 的返回值：循环写完全部字节（REQ-S25 第 3 点）。
- 原第 4 条，`append` 失败后条目仍可能完整地留在日志里：REQ-S21 放宽；失败时截断并在下一次追加前重新读日志（REQ-S25 第 4 点）。
- 原第 5 条，不对目录做 `fsync`；`create` 会覆盖已有的日志：原子替换后对目录 `fsync`，`create` 拒绝"有日志没快照"（REQ-S26）。
- 原第 7 条，版本检查在鉴权和文档加载之后：版本检查现在在鉴权之前（REQ-S16）。
- 原第 8 条，公开的 `snapshot()` 不经过队列：`snapshot()` 已是私有方法，只在队列任务里调用（REQ-S33、§3.11）。
- 停机期间正在进行的 `hello` 仍可能装载或创建文档（第二轮规范评审之前这里的第 2 条；SR2-B5 指出它已修好而仍列为待决）：第五轮协议评审 R5P-B4 修好（REQ-S29）。`Hub.accept` 的 `handle` 在鉴权（及别的 `await`）之后、`Hub.room` 之前再检查停机，`Hub.room` 在停机时不再创建（`create` 给的书不存），加入之前还有一次检查；`close()` 等待正在进行的装载与创建。`hub.test.ts` 的三个 "R5P-B4 / REQ-S29" 测试（等在鉴权里的 `hello` 既不装载也不创建；`close()` 时正在进行的装载被等待、没找到的文档不再创建；正在进行的 `create` 给的书不存）。

## 10. 已废弃的编号

无。
