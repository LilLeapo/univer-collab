# 07 · 客户端

> **规范性**。本文件规定 `@univer-collab/client` 中与协议有关的部分：`Session`（`session.ts`）、`Editor` 接口与 `ModelEditor`（`editor.ts`）、WebSocket 连接器 `webSocketConnect`（`ws.ts`）。Univer 一侧的编辑器 `UniverEditor` 与捕获、应用适配器（`univer/*`）见 [04-adapters.md](04-adapters.md)；线上消息见 [05-protocol.md](05-protocol.md)；服务端见 [06-server.md](06-server.md)。
> 客户端的原则：同一时刻至多一个在途变更集；远端操作与本地未确认的修改转换后再应用；遇到任何问题只有一条出路——重新加载服务端的状态，并说出丢了什么、哪些说不清。

## 1. 公共接口

### 1.1 构造

`new Session(opts)`，然后 `start()`。构造先调用 05 REQ-P45 的 `seedIndexKeysOnce()`（这个进程的转换库还没有盐时给它一个），然后检查选项。

| `SessionOptions` 字段 | 类型 | 默认 | 含义 |
|---|---|---|---|
| `unit` | string | 必需 | 文档 id；1 到 `MAX_ID_LENGTH` 个码元（REQ-C43） |
| `editor` | `Editor` | 必需 | 被编辑的东西（§2） |
| `connect` | `Connect` | 必需 | 发起一次连接（§12）；抛出、或返回的不是 `Wire`（`send`、`close` 都是函数的对象）时：第一次（`start()` 里）`start()` 抛出，以后的一次是失败的连接（REQ-C64） |
| `token` | `string \| () => string \| undefined` | 无 | 放进每个 `hello`；是函数时每次 `hello` 都调用一次。字符串至多 `MAX_TOKEN_CHARS`（8 192）个码元（REQ-C43）。函数抛出时这次连接失败，按退避再试（REQ-C63） |
| `families` | `string[]` | `[]` | 编辑器能应用的 opaque 族；放进 `hello`，也用来校验远端操作。合乎 05 的 families 谓词：至多 `MAX_FAMILIES` 个 id，没有空位；会话保存构造时读到的副本（REQ-C43、REQ-C53） |
| `limits` | `Partial<Limits & SessionLimits>` | `{}` | 覆盖 `LIMITS`（05 的"限制"一节）和会话自己的 `SESSION_LIMITS`（见下）；给出 `undefined` 的限制取默认值（06 REQ-S55）。会话使用 `LIMITS` 中的 `MAX_OPS_PER_CHANGESET`、`MAX_CELLS_PER_CHANGESET`、`MAX_CHANGESET_CHARS`、`MAX_FRAME_CHARS`、`MAX_PRESENCE_CHARS`、`MAX_OPS_PER_ENTRY`、`MAX_TRANSFORM_WORK`、`PING_INTERVAL_MS`、`PING_TIMEOUT_MS`、`ACK_TIMEOUT_MS`。`MAX_PRESENCE_CHARS` 只能是 0 到 `LIMITS.MAX_PRESENCE_CHARS` 的整数（REQ-C52）；其余每个都要在 REQ-C56 的范围内 |
| `clock` | `Clock{now, setTimeout, clearTimeout}` | `performance.now` 与全局定时器 | `now` 必须是单调的毫秒时钟（REQ-C37）；`setTimeout` 返回一个不是 `undefined` 的句柄（会话以句柄的有无知道一个定时器在跑：返回 `undefined` 的时钟使在线状态的节流每次 `setPresence()` 多排一个定时器，区间结束时每个多发一帧，之后停止，有界；第十五轮评审 B 的疑点 QB1，`f1`、`f1b`） |
| `random` | `() => number`（[0, 1]） | `Math.random` | 退避的抖动；seq 的随机起点（05 REQ-P10）。给的不是 0 到 1 之间的数（NaN、负数、`Infinity`、符号）或抛出时当作 0.5（REQ-C66） |
| `schedule` | `(fn) => void` | `queueMicrotask` | 编辑器报告修改之后，`pump` 怎样被推迟；抛出或一直不回调时见 REQ-C67 |
| `newKey` | `() => string` | 随机密钥（05 REQ-P22 第 1 点） | 密钥的生成器，构造时和每次换密钥时调用；只供测试。抛出或给的不是 id（05 §2）时构造抛出 `RangeError`，换密钥时以 `CLIENT_ID` 停止（REQ-C66） |
| `firstSeq` | `() => number` | `Math.floor(random() × 2^40)` | seq 的起点 `seq0` 的生成器，构造时和每次换密钥时调用；只供测试。给的不是小于 2^52 的非负整数时同 `newKey`（REQ-C66） |
| `backoff` | `{minMs, maxMs}` | `{minMs: 250, maxMs: 30 000}` | 退避参数（§5.4）。`minMs` 是 1 到 2^31 − 1 的整数，`maxMs` 是 1 000 到 `RECONNECT_MOST_MS`（30 000）的整数（REQ-C61、REQ-C82），构造时读一次、检查（REQ-C56）；`maxMs` 小于 `minMs` 时每次退避都是 `maxMs` 左右。`maxMs` 应小于 `ACK_TIMEOUT_MS`（见待决问题 1） |

连接的类型：

| 类型 | 定义 |
|---|---|
| `Connect` | `(handlers: WireHandlers) => Wire`：开始一次连接，每次尝试调用一次；它返回的 `Wire` 与它调用的 `handlers` 一起满足 REQ-C111（05 REQ-P75） |
| `WireHandlers` | `open()`：可以发帧了；`message(raw)`：收到一帧；`close()`：连接没了（包括 `Wire.close()` 之后），可以被调用多次 |
| `Wire` | `send(raw: string)`；`close()` |

**`Wire.send` 的契约**：`send` 正常返回表示这一帧已交给连接（它可能到达服务端）；`send` 抛异常表示这一帧**没有**交出去。会话据此判断一个变更集是否可能被服务端收到（`wired`，REQ-C24、REQ-C34）。一个不能确定是否交出的实现必须正常返回，而不是抛异常：把可能到达的帧说成没有交出，会让会话把一个可能已提交的变更集报告为 `discarded`。

**REQ-C111 连接的传输合约**（收尾整理 pw3；05 REQ-P75；第三十一轮评审 R31P-A1、R31P-A2、R31P-B1）：`Connect` 的一次调用开始一个连接，它返回的 `Wire` 与它调用的 `handlers` 必须满足 05 REQ-P75：
1. 下行：`handlers.message(raw)` 收到的是服务端在这个连接上发出的帧，按发出的顺序，每帧一次，不多出任何帧。
2. 上行：`Wire.send(raw)` 正常返回的帧按调用的顺序、每帧至多一次到达服务端。
3. 一帧没有到达（任一方向）时，这个方向上它之后的帧也都不到达，连接没了：传输调用 `handlers.close()`，或者连接上不再有任何帧，由心跳发现（REQ-C11）。做不到第 1、2 点的传输必须这样关闭连接，而不是跳过、重复或重排一帧。

违反它，是同一个打开的连接上一方只发了一次的帧被传输重复、丢掉或重排。会话自己再发送一帧（同一个连接上也算）不是违反：那是它发出的又一帧，传输把两帧各交付一次，服务端按 05 REQ-P4 回答（被拒绝的 seq 再发送是一次新的提交，`hub.pw3.test.ts`）；诚实的会话只重发没有得到回答的在途变更集（05 REQ-P11，REQ-C16），收到拒绝之后不再发送它（REQ-C15）。这是宿主的义务（`connect` 由它给出），会话不检查它，也查不全（05 REQ-P75）。以它为前提的有：REQ-C9（第 k 个 `welcome` 回答第 k 个 `hello`）、REQ-C34 第 1、4 行的论证、§5.5 的计时（连接还开着时丢了一帧，只有之后的帧或超时能发现）。违反时会怎样见 10 LIM-234–LIM-236。`webSocketConnect` 满足它（REQ-C30 第 6 点）；宿主自己写的 `Connect`（经过一个中继，或在别的传输上模拟 WebSocket）也必须满足：在同一个逻辑连接里重放帧（"至少一次"投递）或丢掉一帧而不断开的，不满足。

会话自己的常量：`MAX_SENDS = 4`（一个变更集至多发送的次数），`MAX_ID_CHANGES = 3`（自上一次在当前密钥下的提交被确认以来，至多换密钥的次数，REQ-C36），`MAX_TIMEOUTS = 4`（一个变更集至多有几个载着它的连接被会话按自己的计时放弃，REQ-C102）。

会话自己的限制 `SESSION_LIMITS`（可以用 `limits` 覆盖）。它们只在客户端起作用，不进入协议，不与服务端协商，服务端也不知道它们：

| 名字 | 默认 | 含义 |
|---|---|---|
| `CATCHUP_SLICE_WORK` | 2 000 000 | 补发的一片至多花多少转换工作量，之后让出线程（REQ-C39） |
| `CATCHUP_SLICE_MS` | 50 | 补发的一片开始之后过了多少毫秒（会话的时钟）就让出线程，不论转换工作量（REQ-C39） |
| `PRESENCE_INTERVAL_MS` | 100 | 两个 `presence` 帧之间至少隔多少毫秒（REQ-C41） |

**REQ-C43 服务端会对每个 `hello` 拒绝的值，在给出的地方拒绝**（第六轮评审 R6P-B5，05 REQ-P31）：`new Session(opts)` 在 `unit` 不是 id、`token` 是超过 `MAX_TOKEN_CHARS` 个码元的字符串或既不是字符串也不是函数、`families` 不合乎 05 的 families 谓词（REQ-C53）、`limits.MAX_PRESENCE_CHARS` 不是 0 到 `LIMITS.MAX_PRESENCE_CHARS` 的整数（REQ-C52）、`limits` 的别的限制不在 REQ-C56 的范围内时抛出 `RangeError`（`Session: <选项> must be …`）。`token` 是函数时，它的返回值在每个 `hello` 之前检查：不是 `undefined`、也不是至多 `MAX_TOKEN_CHARS` 个码元的字符串时，会话不发这个 `hello`，以 `AUTH` 停止（REQ-C29：`error{code:'AUTH', msg:'the token function returned <a token of N characters | a number | …>; the server takes a string of at most 8192 characters', fatal:true}`，然后 `stopped`），不重连。服务端对这些值同样以致命错误回答（05 REQ-P31），所以这只是让原因在本地说清楚；对旧版本的服务端（以 `PROTOCOL` 回答）这条规则使会话停下，而不是无止境地重连。

> 依据（R6P-B5）：一个 9 000 个码元的 token、一个 129 个码元的族名，服务端以不致命的 `PROTOCOL` 拒绝每个 `hello`，会话于是重连、要快照，永远如此；应用只看到一串不致命的错误，看不到原因在自己的选项里。

**REQ-C52 在线状态的上限只能更小**（第七轮评审 R7P-B7）：`limits.MAX_PRESENCE_CHARS` 给出时必须是 0 到 `LIMITS.MAX_PRESENCE_CHARS`（4 096，服务端用的值，不能覆盖，05 §14）的整数，否则构造时抛出 `RangeError`（`Session: limits.MAX_PRESENCE_CHARS must be a whole number from 0 to 4096 (the server's), got …`）。`setPresence` 用这个值（REQ-C27）。`limits.PRESENCE_INTERVAL_MS` 可以是 0（不节流）：这时传输的 `send` 在发 `presence` 帧时又调用 `setPresence()`，新的状态当场到期，一帧接一帧地发下去，直到 `send` 不再这样调用（第二十八轮评审 A 的 R28P-A1 起不在同一个同步的行程里：一次调用至多发 1 + `AFTERS` 帧就返回，其余的由 0 ms 的定时器接着发，最后设的状态照样发出，REQ-C104；之前一次 `setPresence()` 或送来的一个帧的处理永不返回）（REQ-C79：做一个请求时又来的同一种请求在它之后再做；`pump` 有吃掉自己的请求的例外，`presence` 没有，因为每次都是宿主的 `send` 自己设的新状态）。两者都是宿主的选择，宿主不要同时这样做（第十五轮评审 B 的疑点 QB2，`f2`：间隔 100 时 1 帧，0 时探针在 2 000 帧处自己停下）。

> 依据（R7P-B7）：会话曾接受任何值。给了 10 000 时，`setPresence` 收下 5 000 个字符的状态，服务端以不致命的 `PROTOCOL` 拒绝这个帧、关闭连接；会话重连，在 `welcome` 之后重发同一个状态（REQ-C27），永远如此，而 `setPresence` 从没有抛出。`NaN` 让比较为假，同样如此。服务端的值不能覆盖，所以更大的值没有意义；更小的是合法的。

**REQ-C56 会话用的每个限制都在它的意义允许的范围内**（第八轮评审 R8P-B6，疑点 QB4）：构造时，在 REQ-C52 之后，`limits` 合并之后的每个值按下表检查：是 `Infinity`（只在上界是 `Infinity` 时允许），或是 `least` 到 `most` 之间的安全整数（`Number.isSafeInteger`）；否则抛出 `RangeError`（`Session: limits.<名字> must be a whole number of at least <least>, or Infinity, got <值>`，上界有限时 `must be a whole number from <least> to <most>, got <值>`）。`NaN`、负数、小数、字符串都不合格。

| 限制 | least | most | 为什么 |
|---|---|---|---|
| `MAX_OPS_PER_CHANGESET`、`MAX_CHANGESET_CHARS`、`MAX_CELLS_PER_CHANGESET` | 1 | ∞ | 0 的一批什么也装不下（REQ-C23） |
| `MAX_FRAME_CHARS` | 1 025 | ∞ | 一帧要容得下 1 024 个码元的信封（REQ-C22） |
| `MAX_OPS_PER_ENTRY` | 1 | ∞ | 0 使每个条目都是协议错误（05 REQ-P26） |
| `MAX_TRANSFORM_WORK`、`CATCHUP_SLICE_WORK`、`CATCHUP_SLICE_MS`、`PING_TIMEOUT_MS`、`ACK_TIMEOUT_MS` | 0 | ∞ | 负数没有意义 |
| `PING_INTERVAL_MS` | 1 000 | 2^31 − 1 | 定时器的延迟：更大的在浏览器与 Node 里立即触发，之后的每一个也是；下限见 REQ-C61 |
| `PRESENCE_INTERVAL_MS` | 0 | 2^31 − 1 | 定时器的延迟 |

`backoff` 的 `minMs`、`maxMs` 同样在构造时读一次、检查：`minMs` 是 1 到 2^31 − 1 的整数（`Session: backoff.minMs must be a whole number from 1 to 2147483647, got <值>`），`maxMs` 是 1 000 到 30 000 的整数（REQ-C61、REQ-C82；`Session: backoff.maxMs must be a whole number from 1000 to 30000, got <值>`）；之后改动给出的对象不改变什么。

另外，`pump` 与补发结束时的再分批（REQ-C22、REQ-C45）从不发出空的变更集：`buffer`（或在途变更集）非空而 `takeBatch` 取出的一批为空时（构造之后改动了会话的限制才会这样），以 `TOO_LARGE` 重新同步（`no operation fits into a changeset under the session's limits`），修改在快照到达时列入 `discarded`。

> 依据（R8P-B6，评审 B 的 f13）：会话曾只检查 `MAX_PRESENCE_CHARS`。`MAX_OPS_PER_CHANGESET` 为 0、−1 或 `NaN` 时 `takeBatch` 取出空的一批，`pump` 把它作为变更集发出，服务端提交空的变更集（06 REQ-S7）并确认，`pump` 又取出空的一批：30 s 里 3 000 个空提交，用户的修改从没发出。别的限制给了没有意义的值同样不报错：`PING_INTERVAL_MS` 为 0 时心跳不停；大于 2^31 − 1 的定时器延迟立即触发；负的超时立即超时。QB4 问的就是这张表：每个限制按它在会话里的用途定范围，而不是一律"正整数"（`MAX_TRANSFORM_WORK` 为 0 是"任何转换都太多"，有意义）。`backoff` 不在 `limits` 里，评审没有提到，同样处理：`minMs` 为 0、负数或 `NaN`、`maxMs` 为 0 时，服务端不在的会话每毫秒重连一次（50 s 里 49 999 次连接）；`maxMs` 大于 2^31 − 1 而 `minMs` 大于 2 048 时，十几次加倍之后延迟超过定时器能等的，立即触发；会话还在每次重连时重新读给出的对象。

**REQ-C61 心跳与退避的下限**（第九轮评审 R9P-B4）：`PING_INTERVAL_MS` 至少 1 000，`backoff.maxMs` 至少 1 000（`minMs` 仍至少 1）。所以服务端在、却关掉每个连接时，一个会话在最初约十次很快的尝试之后，至多每秒 2 次（退避的延迟是 `min(maxMs, minMs × 2^n) × (0.5 + random / 2)`，到 `maxMs` 之后在 0.5 s 到 1 s 之间；默认 `{250, 30 000}` 时 120 s 里 13 次）；健康的连接上至多每分钟 60 个心跳；连接保持了 `PING_INTERVAL_MS` 之后退避从头算（REQ-C11），也就至多每秒一次。`PING_TIMEOUT_MS`、`ACK_TIMEOUT_MS` 为 0（第一次心跳、第一个变更集得不到当场的回答就放弃连接）照旧允许：那是值本身的意思（第九轮评审的疑点 QB2），下限使它的重连至多每秒一次。

> 依据（R9P-B4）：REQ-C56 以"每毫秒重连一次"作为拒绝 0 的理由，下限 1 却给出同样的风暴：`{minMs: 1, maxMs: 1}`、`maxMs: 1`（不论 `minMs`）时服务端关掉每个连接，会话每秒约 765 次连接（评审 B 的 `b3b`，真实时钟），假时钟 120 s 里 60 000 次；`PING_INTERVAL_MS: 1` 时一个健康的连接 2 654 个帧（默认 30 个），再加上两个超时为 0 时两个会话永不稳定。1 000 是测出来的（`session.protocol.r9.test.ts`，假时钟）：`{1, 1 000}` 时 120 s 里 250 次（`random` 为 0，最坏）、170 次（0.5），`PING_INTERVAL_MS: 1 000` 时两个会话 60 s 里共 120 个心跳，两个超时为 0 时照样稳定、各只连接一次。部署要更快的重连时，下限以下的值要的正是这里拒绝的风暴。

**REQ-C53 族列表用协议的谓词检查，保存副本**（第七轮评审 R7P-B4）：`families` 由 05 的 `familiesOf` 检查（REQ-P39）：空位不是 id，`['cf', , 'x']`、`new Array(2)` 被拒绝。会话保存它返回的副本；`hello` 带的、校验远端操作用的（REQ-C13）都是这个副本，构造之后改动给出的数组不改变任何东西。第二十一轮（05 REQ-P39）：撤销的代理、抛出的陷阱或元素的 getter 也是不合格的列表（`RangeError`），不是引擎的异常（`session.r21.test.ts` 的 "QB4"）。

> 依据（R7P-B4）：`every(isId)` 跳过空位，有空位的数组通过了检查，`JSON.stringify` 把空位写成 `null`，每个 `hello` 都带 `null`，服务端以 `VERSION` 拒绝（05 REQ-P31）：会话停下，原因却是一个通过了检查的选项。检查之后改动数组（放进 `''`）有同样的结果。

**REQ-C37 单调时钟**：会话的一切超时与间隔（连接、`hello`、确认、心跳的超时，REQ-C10–C12、REQ-C31、REQ-C32）都用 `clock.now()` 的差计算。默认的 `now` 是 `performance.now`：它只往前走，不随系统时间被调整而跳动。Hub 的默认时钟同样（06 §2.1）。

> 依据：默认曾是 `Date.now`。系统时间被往回拨（NTP 校正、用户改时间、虚拟机恢复）时，`now − pingAt` 等差值变成负数，一个已经死掉的连接要等时钟追回被拨回的那段才被发现；评审把时钟拨回一小时，一个停滞的连接 61 分钟后才被放弃（R3P-5）。往前拨则让健康的连接立即超时。测试仍可以注入假时钟。

### 1.2 成员

| 成员 | 含义 |
|---|---|
| `phase` | 当前阶段（§4） |
| `role` / `user` / `caps` | 最近一个被接受的 `welcome` 里的值；之前分别是 `'reader'`、`''`、`{families: [], exclusive: false}` |
| `clientId` | 服务端告知的当前 client id（`welcome.client`）；第一个 `welcome` 之前和刚换密钥之后是 `''` |
| `revision` | `serverRev`：已应用的服务端 rev |
| `settled` | `phase = 'live'`，没有在途变更集，`buffer` 为空，没有未完成的补发，也没有等待处理的帧（REQ-C40）。不考虑编辑器里尚未取走的修改 |
| `peers` | `client → PeerInfo` 的只读映射（§10） |
| `stats` | 计数器（§1.4） |
| `on(event, fn)` | 订阅事件，返回退订函数 |
| `start()` | 开始：订阅编辑器的 `onDirty`，启动心跳定时器，发起连接。已开始或已关闭时什么也不做。在会话的一步里调用时（REQ-C68）在那一步之后开始 |
| `close(): Lost` | 停止，返回未确认的修改（REQ-C29）。在任何地方调用都当场停止（REQ-C68） |
| `setPresence(state)` | 设置本用户的在线状态；过深、过大或有含反斜杠的键时抛异常（REQ-C27、REQ-C44）；发送有节流（REQ-C41）；在会话的一步里调用时，发送在那一步之后（REQ-C68） |
| `pump()` | 取走本地修改并发送能发送的（§7.2）。编辑器报告修改时会话自己调用；宿主与仿真也可直接调用；在会话的一步里调用时在那一步之后做一次（REQ-C68） |
| `tick()` | 心跳与超时检查（§5.5）。由定时器调用；仿真也可直接调用；在会话的一步里调用时在那一步之后做一次（REQ-C68） |

`Lost = {discarded: Op[], uncertain: Op[]}`：`discarded` 中的操作一定不在服务端的历史里；`uncertain` 中的操作已经发出，会话无法得知服务端是否提交了它们（INV-10，08）。

### 1.3 事件

| 事件 | 参数 | 何时 |
|---|---|---|
| `phase` | 新阶段 | 阶段改变时 |
| `ready` | — | 文档第一次加载完成（紧跟在进入 `live` 之后） |
| `resync` | `{reason, detail?, discarded, uncertain}` | 文档被服务端状态替换时（§8.3） |
| `error` | `{code, msg, fatal}` | 收到服务端 `error`（`fatal` 为真当且仅当 `code` 是 `VERSION`、`AUTH`、`NOT_FOUND`）；或会话自己的致命错误 `CLIENT_ID`、`LOAD_FAILED`（`fatal: true`）；或等待回答时收到无法解析的帧（`{code: 'PROTOCOL', fatal: false}`，REQ-C9）；或这次连接因 `token` 函数抛出（`TOKEN_FAILED`，REQ-C63）、`connect` 抛出或没有给出 `Wire`（`CONNECT_FAILED`，REQ-C64）而失败（`fatal: false`）；或编辑器交出的东西有会话取不进来的（`CAPTURE_FAILED`，`fatal: false`，在那一步的最后，REQ-C71） |
| `stopped` | `{code, discarded, uncertain}` | 致命错误使会话停止之后（在 `error` 事件和进入 `closed` 之后），交代未确认的修改（REQ-C29）；会话要的 `flush` 里 `close()` 时，在那次 `flush` 返回（或抛出）之后发，`code` 为 `CLOSED`，带上它交出的修改，只在有修改要交代时发（REQ-C58；放回的 `flush` 由这一步的末尾或它安排的新的步骤报告，REQ-C103）。这几种都在 `phase` 的 `closed` 之后：在 `closed` 的监听器里注销全部监听器的宿主听不到它们，而它们报告的修改不会再报告（08 INV-10）；要听到它们，就不要在 `closed` 里注销 `stopped` 的监听器：留到宿主的那次调用返回、它之后的微任务都运行完（例如下一轮事件循环）再注销（第二十七轮，评审 A 的疑点 QA4） |
| `commit` | `{rev, own, ops}` | 自己的变更集被确认（`own: true`，`ops` 是在途变更集的 ops）；或应用了一个远端条目（`own: false`，`ops` 是转换后实际应用的 ops） |
| `presence` | `peers` 映射 | 接受一个 `welcome`（列表被替换，§6.3）或处理一条 `presence` 消息之后 |
| `refused` | `{reason, op?, mutation?, sheet?}`（`EditRefusal`） | 编辑器在一个本地编辑发生之前拒绝了它（04 REQ-AD79，REQ-C47），每个拒绝一次 |

**REQ-C28 监听器隔离**：监听器在事件发出时同步调用（按订阅顺序，使用发出时的订阅集合的副本）；监听器抛出的异常被吞掉，不影响会话；它返回的值是 thenable（`async` 监听器的 promise，包括另一个 realm 的）时，会话按 05 REQ-P57 的规则观察它，它的拒绝也被吞掉（与服务端的 06 REQ-S30 相同；05 REQ-P51 的 `quietly`：`then` 读不了、调用抛出、本身是 `async` 方法、兑现成会拒绝的 thenable 时也一样）。会话不等待它。

> 依据：只用 `try/catch` 时，`async` 监听器的失败成为未处理的拒绝：浏览器里只是控制台的一条错误，Node 里（无头客户端、测试工具）默认结束进程（R5P-B3）。

**REQ-C51 监听器里的 `close()`**（第七轮评审 R7P-B1、R7P-B6，08 INV-10）：任何监听器都可以调用 `close()`。会话每发出一个事件之后都再看一次自己是否已经 `closed`；是，发出它的处理就到此为止：不再装载、不再发出事件、不再发送、不再排定任何定时器（重连、退避的快照请求、心跳）。由此：
1. 每个未确认的修改恰好报告一次（INV-10）：快照 `welcome` 从队列里取出的修改（REQ-C17 的 `discarded`、`uncertain`）在发出 `resync` 之前记为"未报告"（`untold`）；这期间（`phase`、`ready` 的监听器里）调用的 `close()` 把它们放在返回值的最前面报告，此后这个 `welcome` 什么也不再报告；`resync` 的第一个监听器被调用时（没有监听器时在发出时）它们不再是未报告的，之后的 `close()` 不再报告它们（第十八轮评审 R18P-B1：之前在发出之前就清掉，宿主的栈放不下 `emit` 的调用时它们哪里都没有；现在那时它们仍是未报告的，由 `close()`、致命错误或下一次快照 `welcome` 报告，REQ-C85）。
2. `presence` 事件（`welcome` 的成员列表）的监听器里调用的 `close()` 报告队列里的修改，这个 `welcome` 不再被装载。
3. 停止之后没有定时器：`phase` 的监听器在 `offline`、`connecting`、`resyncing` 时调用的 `close()` 之后，不再排定重连、快照请求；心跳放弃连接、监听器关掉会话之后，心跳不再排定。不论是谁、在哪里关掉会话都一样，包括排定定时器的路上调用的选项（REQ-C78，第十四轮）。
4. "到此为止"也指不再为它调用选项（第十五轮，协调者的幸存变异体 C142、C144）：`phase` 的监听器在 `offline` 时关掉会话，之后不再调用时钟的 `clearTimeout`、`random`（不准备重连）；在 `resyncing` 时关掉，之后不再调用时钟的 `now`（不准备 `hello`）。REQ-C78 只要求不留下定时器，这两处没有它也不留下（`later` 先看会话是否已停止），所以只有这一点说出了它们的区别。`session.r15.test.ts` 的 "survivors C142, C144"：一个记下每次调用的时钟与 `random`，监听器关掉会话之后它们没有被调用。心跳的那一处（C143）没有可见的区别：`armTick` 经 `later`，停止了的会话上它不调用任何选项，等价，退役。

> 依据（R7P-B1）：快照 `welcome` 曾在发出 `presence`、`phase`、`ready` 之后照常装载、发出 `resync`：`presence` 监听器里的 `close()` 报告了在途的修改，`resync` 又报告一遍（应用把它们当作两批丢失）；`phase` 监听器里的 `close()` 返回空的 `Lost`，因为 `welcome` 已经把队列清空、还没有报告，而 `resync` 也不再发出（会话已 `closed`）：这些修改哪里都没有报告。（R7P-B6）`phase` 监听器在 `offline` 时关掉会话，`afterClose` 照样排定重连定时器；心跳在放弃连接之后照样再排定自己：会话 `closed` 了，定时器还在，测试与无头进程因此不退出。

**REQ-C68 一步一步地做**（第十一轮评审 R11P-B1）：会话的公共方法（`start()`、`close()`、`setPresence()`、`pump()`、`tick()`）、传输的三个处理函数（`open`、`message`、`close`）与会话的每个定时器各是一"步"。会话在一步里把控制交给别人的代码（监听器、编辑器的方法、选项的函数、`Wire` 的 `send` 与 `close`）时，这一步还没有结束；这时调用的：
1. `pump()`、`tick()`、`setPresence()`（状态的检查照旧当场做，不合格照旧抛出）记下，在这一步结束之后各做一次：同一步里的多次请求合为一次，在这一步之后做 `pump` 时它自己引起的又一次请求（编辑器在 `flush` 里调用 `pump()`）在这一步里再做一次，之后的才包括在内、不再做（第十五轮 R15P-B3，REQ-C79；一步里当场做的 `pump` 引起的在这一步之后做一次）；做一个请求的时候又来的同一种请求（`tick` 发 `ping` 时、发在线状态时、`pump` 在 `flush` 之后发送时，传输的 `send` 里调用的）在它之后再做一次（REQ-C79，第十四轮）；第二十八轮（评审 A 的 R28P-A1，REQ-C104）：`tick` 也只再做一次，三种请求合起来一步之后至多做 `AFTERS`（8）个，所以一次宿主调用、一个定时器、传输的一个事件总在数得出的几步之后结束，宿主的代码每次被调用都重入也一样；
2. `start()` 与传输的处理函数（当场送到帧、报告打开或关闭的传输）排队，在这一步结束之后按到达的次序做；
3. `close()` 当场做（这一步怎样结束见 REQ-C51、REQ-C57、REQ-C58），编辑器的 `onRefused` 回调也当场做（它的 `refused` 监听器可以 `close()`，REQ-C47）。会话调用的任何别人的代码都可以这样关掉它，在它调用的任何一处：每一处之后会话先看是否已停止，INV-10 在每一处成立（REQ-C81，第十五轮）。

1、2 两类在这一步之后做时抛出的不传给任何人（调用它们的代码早已返回），排队的 `start()` 的 REQ-C64 (1) 的异常也是。没有宿主调用者的步（传输的处理函数、定时器、`schedule` 收下的回调）自己抛出的也不传给任何人（第二十八轮，REQ-C107）。所以 §4 的表在任何时刻都成立，包括会话把控制交出去的时候：一步只从表里的一个状态走到另一个状态，别人的代码看到的总是其中一个。宿主可以在任何地方调用任何公共方法，没有"不可以调用"的地方；只是在一步里调用的 1、2 两类在这一步之后才生效。

> 依据（R11P-B1）：快照 `welcome` 先发出 `presence` 事件，再 `flush(true)`、`load`、进入 `live`。宿主的 `presence` 监听器调用 `pump()`、编辑器又处于 04 REQ-AD59 的失败状态时，`pump` 在 `welcome` 的处理中重新同步（发出第二个 `hello`，阶段 `resyncing`），`welcome` 处理完又无条件地进入 `live`：`live` 而 `hellos > 0`。之后的修改在第二个 `hello` 之后发出，第二个 `welcome` 把它当作"在这个连接上最后发出、没有提交"报告为 `discarded`，服务端却提交了它；作者的副本停在 0，房间在 1，而 `settled` 为真。没有别人修改时，这个副本在测量的半个小时里每一秒都是错的（评审 B 的疑点 QB8，`session.r11.test.ts`，旧代码 1 800 秒）；有别人修改时，下一个远端条目暴露出间隔、重新同步，在评审 B 的世界里 1 s 之后。改后不会再错：`welcome` 的处理里调用的 `pump()` 在它之后做。重入性作为性质的测试（`session.reentry.r11.test.ts`）：8 种事件、编辑器的 5 种调用、8 种选项与 `Wire` 的调用，每一处在自己的工作之前或之后同步调用 6 种方法（含当场送到一帧的传输），编辑器一半时间按 04 REQ-AD59 失败；旧代码上 `commit`、`presence`、`flushFinal`、`load`、`apply`、`send` 六处有表（§4）被打破，其中 `presence`、`flushFinal`、`load`、`send` 也有设置好的副本与房间不同，`send` 还有 INV-10 被打破（同一修改既提交又报告）。

### 1.4 统计

| `stats` 字段 | 计数 |
|---|---|
| `submitted` | 放进在途的新变更集（不含重发） |
| `acked` | 被确认的自己的变更集 |
| `resyncs` | 发出的 `resync` 事件 |
| `discardedOps` | 各 `resync` 事件中 `discarded` 与 `uncertain` 的长度之和 |
| `remote` | 应用的远端条目 |
| `connects` | 发起的连接 |
| `slices` | 补发或等待的帧处理到一半、改由定时器继续的次数（REQ-C39） |
| `held` | 到达时排在未完成的补发或别的等待帧后面、因而等待的帧（REQ-C40） |
| `refused` | 发出的 `refused` 事件（REQ-C47） |

## 2. 编辑器接口

**REQ-C5 编辑器的用法**：会话只通过下面五个方法与编辑器打交道。

| 方法 | 契约 | 会话何时调用 | 抛异常时 |
|---|---|---|---|
| `flush(final?: boolean): Op[]` | 返回自上次 `flush`、`apply` 或 `load` 以来的本地修改，按顺序，在那次调用刚结束时的可复制状态上依次合法；返回之后编辑器把它们算作自己状态的一部分。不带 `final` 时，编辑器可以把还在等待 Univer 报告的修改留到下一次（04 REQ-AD67）；带 `final` 时不再等待，交出一切，不能成为 op 的以异常报告，异常的 `captured` 带着能比较出来的全部修改（04 REQ-AD73、REQ-AD59） | `pump`；应用远端条目之前；处理 `check` 或带摘要的 `pong` 时；处理快照 `welcome` 时（为了列出丢弃的修改）；停止时（`close()`、致命错误，只在已有文档时）。后两处带 `final` | 前三处：重新同步（`capture-failed`）；后两处：当作返回 `[]`，只是处理快照时若异常带数组 `captured`，取它（REQ-C42） |
| `apply(ops)` | 应用远端操作（已与本地未确认的修改转换过，可以为空）；调用前会话刚调用过 `flush` | 应用远端条目时 | 重新同步（`apply-failed`） |
| `load(book)` | 把可复制状态替换为 `book`，丢弃其中的一切 | 处理快照 `welcome` 时 | 致命错误 `LOAD_FAILED`，会话停止 |
| `digest()` | 编辑器认为自己显示的可复制状态的 `digestBook` | 核对时（静止时，REQ-C20） | — |
| `onDirty(cb)` | "可能有东西可以取走"时调用 `cb`；返回退订函数 | `start` 时订阅，停止时退订 | — |
| `onRefused?(cb)`（可选） | 编辑器在一个本地编辑发生之前拒绝它（模型的上限不容它的效果，04 REQ-AD79）时，在编辑器自己的监听器之外以 `EditRefusal{reason, op?, mutation?, sheet?}` 调用 `cb`；返回退订函数（REQ-C48） | `start` 时订阅，停止时退订 | — |

**REQ-C47 被编辑器拒绝的编辑告诉应用**（R5A-A7，04 LIM-AD19）：编辑器有 `onRefused` 时，会话在 `start` 时订阅它（与 `onDirty` 一起），停止时退订。每个拒绝，只要会话还没有 `closed`，发一个 `refused` 事件（参数是拒绝的副本，只带给出了的字段），`stats.refused` 加一。被拒绝的编辑哪里都没有发生：它不在任何 `flush` 里，不进入 `buffer`、在途变更集或任何 `Lost`，不引起重新同步；INV-10 只管会话接受了的修改，被拒绝的编辑由这个事件交代（INV-13 不受影响）。

**REQ-C48 编辑器的拒绝钩子**：一个自己会拒绝用户的编辑的编辑器（例如捕获在 Univer 执行一个超出模型上限的 mutation 之前拒绝它，04 REQ-AD79）提供 `onRefused(cb)`，以便会话报告每个拒绝。`ModelEditor` 没有：它的 `local(op)` 把原因直接返回给调用者。`UniverEditor` 提供它（04 REQ-AD82），它与构造选项 `onRefused`（04 REQ-AD79）各收到每个拒绝一次；第六轮协议处置之后的适配器跟进之前它只有构造选项，会话听不到拒绝（10 LIM-60，已修正）。

会话保证：`apply` 只在同一个同步步骤里紧跟 `flush` 调用；`flush` 返回的 op 按顺序追加到 `buffer` 末尾，一个一个地追加（REQ-C46）。

**REQ-C46 任意长度的 flush 都被完整收下**（第六轮评审 R6P-B2，05 REQ-P32）：会话把编辑器一次 `flush` 交出的修改逐个追加到 `buffer`，从不把它们展开成一个调用的参数（`push(...ops)` 在约 12.4 万个参数之后抛出 `RangeError`，那时修改已经离开编辑器，哪里都没有报告，INV-10）。`takeBatch` 从 `buffer` 前部取一批时只在最后一次移除取走的部分（以前每取一个 op 就 `shift` 一次，长的 `buffer` 每次都整体移动）。

`ModelEditor`（只有模型的编辑器，供仿真和无界面工具使用）：`local(op)` 先 `validateOp` 再 `precheck`，不通过则返回原因、不做修改；通过则应用到自己的模型、记下、通知 `onDirty` 的订阅者，返回 `null`。`flush` 返回并清空记下的 op。`apply` 在还有未取走的 op 时抛异常，否则逐个 `precheck` 并应用（不通过则抛异常）。`load` 复制传入的模型并清空记下的 op。`digest` 是 `digestBook(模型)`。

`UniverEditor` 如何捕获、应用和加载，见 04；它的撤销策略见 §11。

## 3. 会话状态

| 字段 | 初值 | 含义 |
|---|---|---|
| `key` | `newKey()` | 当前密钥（05 REQ-P22），只放进 `hello.key` |
| `client` | `''` | 服务端从 `key` 推导的 client id，来自最近一个被接受的 `welcome`；换密钥时清为 `''` |
| `idChanges` | 0 | 自当前密钥下最近一次被接受的确认以来换密钥的次数；REQ-C14 接受确认时清零（REQ-C36） |
| `conns` | 0 | 已发起的连接数；最新连接的序号（05 REQ-P24），发起连接时加 1，从不清零 |
| `phase` | `'connecting'` | |
| `wire` | `null` | 当前连接 |
| `gen` | 0 | 连接代次：发起或放弃一个连接时加 1 |
| `opened` | false | 当前连接是否已打开 |
| `hellos` | 0 | 当前连接上已发出、尚未得到回答的 `hello` 个数；推迟发送的快照 `hello` 在排定时就计入 |
| `askedSnapshot` | false | 最新的（或已排定的）`hello` 是否要快照 |
| `connectAt` | 0 | 当前连接尝试开始的时刻 |
| `helloAt` | 0 | 最新的 `hello` 发出（或推迟的快照 `hello` 排定）的时刻 |
| `welcomedAt` | `null` | 当前连接上最近一个被接受的 `welcome` 到达的时刻 |
| `pingAt` | `null` | 一个之后还没有收到任何帧的 `ping` 的发出时刻 |
| `attempts` | 0 | 自上次清零以来发起的连接次数（REQ-C10） |
| `loaded` | false | 是否已有文档 |
| `needSnapshot` | true | 下一个 `hello` 是否必须要快照 |
| `serverRev` | 0 | 编辑器的"服务端部分"对应的 rev |
| `hash` | `''` | `h(serverRev)` |
| `seq0` | `firstSeq()` | 当前密钥下 seq 的起点；本会话在这个密钥下用过的 seq 是 `seq0 + 1 … seq` |
| `seq` | `seq0` | 当前密钥下最后用过的 seq |
| `inflight` | `null` | 在途变更集，见下 |
| `buffer` | `[]` | 已从编辑器取走、尚未放进在途的本地 op，定义在 `serverRev` 处的状态加上 `inflight.ops` 之上 |
| `reason`、`detail` | 无 | 待完成的重新同步的原因与说明 |
| `resyncs` | 0 | 自上一次自己的变更集被确认以来，连续开始的重新同步次数 |
| `role`、`user`、`caps`、`peers` | 见 §1.2 | 来自 `welcome` 和 `presence` |
| `myPresence` | `null` | 最近一次 `setPresence` 的状态，检查过的 JSON 文本（REQ-C44）；`null` 时为 `null` |
| `catchup` | `null` | 未完成的补发：`{msg: 补发的 welcome, next: 下一个要处理的条目的下标}`（REQ-C39） |
| `held` | `[]` | 等待处理的帧，原样保存，按到达顺序（REQ-C40） |
| `sliceWork` | 0 | 当前这一片已经花掉的转换工作量（REQ-C39） |
| `presenceAt` | −∞ | 最近一次发出 `presence` 的时刻（REQ-C41） |
| 定时器 | — | `tickTimer`（心跳）、`reconnectTimer`（重连）、`resyncTimer`（推迟的快照请求）、`sliceTimer`（补发的下一片，REQ-C39）、`presenceTimer`（presence 节流区间的结束，REQ-C41） |

在途变更集 `inflight` 的字段：

| 字段 | 含义 |
|---|---|
| `seq` | 它的 seq |
| `ops` | 它的 ops，定义在 `serverRev` 处的服务端状态上（随远端条目转换） |
| `sentAt` | 最近一次发送的时刻 |
| `sends` | 已发送的次数（REQ-C24） |
| `timeouts` | 载着它最后一次发送的连接被会话按自己的计时放弃的次数（REQ-C49、REQ-C102）；新的变更集从 0 开始 |
| `base0` | 第一次放进在途时的 `serverRev`：若它被提交，得到的 rev 一定 > `base0` |
| `wired` | 是否曾有一次发送被 `Wire.send` 正常接受（§1.1） |
| `gen` | 最近一次发送时的连接代次 |
| `orphan` | 是否在一个已被放弃的密钥（client id）下发出过（REQ-C19） |
| `refused` | 服务端是否以 `reject` 回答过它（REQ-C15） |

**INV-C1 本地状态**：在 `live` 阶段，任意两个处理步骤之间，编辑器的可复制状态 = `applyOps(服务端在 serverRev 处的状态, inflight.ops ⧺ buffer ⧺ P)`，其中 `P` 是此刻 `editor.flush()` 会返回的 op；`hash = h(serverRev)`。仿真在静止时比较每个副本与服务端；运行期由摘要核对（§6.7）。

## 4. 阶段

| 阶段 | 含义 |
|---|---|
| `connecting` | 还没有文档（`loaded = false`）：正在连接、等待第一个快照，或连接断开等待重连 |
| `live` | 与服务端同步：连接已打开、握手已完成，可以发送和接收变更集 |
| `resyncing` | 有文档，正在当前连接上等待服务端的快照 |
| `offline` | 有文档，没有完成握手的连接；本地修改被保留，重连后发送 |
| `closed` | 已停止，终态 |

**REQ-C6 阶段转换**：阶段只按下表改变；每次改变发出 `phase` 事件（相同阶段不发）；进入 `closed` 后不再改变。

| 从 | 事件 | 到 |
|---|---|---|
| （构造） | — | `connecting` |
| `connecting` | 快照 `welcome` 处理完 | `live`（并发出 `ready`） |
| `connecting` | 连接断开或被放弃；或在打开的连接上触发重新同步 | `connecting` |
| `live` | 连接断开或被放弃 | `offline` |
| `live` | 在打开的连接上触发重新同步 | `resyncing` |
| `resyncing` | 快照 `welcome` 处理完 | `live` |
| `resyncing` | 连接断开或被放弃 | `offline` |
| `offline` | 补发的最后一个条目处理完（可能在之后的某一片里，REQ-C39）、没有触发重新同步、重发时连接没有断开 | `live` |
| `offline` | 快照 `welcome` 处理完 | `live` |
| `offline` | 在打开的连接上触发重新同步（等待补发 `welcome` 时，或处理它的过程中） | `resyncing` |
| 任意 | `close()`，或致命错误 | `closed` |

由此：`hellos > 0` 时阶段不是 `live`；`live` 时 `opened` 和 `loaded` 都为真；补发未完成时（`catchup ≠ null`）阶段是 `offline`：进入 `resyncing` 与 `closed` 时未完成的补发就此结束（第十一轮：监听器里的 `close()` 与当场送到帧的传输曾使它留在 `closed`、`resyncing` 里）。这些在任何时刻都成立，包括会话把控制交给别人的代码的时候（REQ-C68）。

## 5. 连接

### 5.1 发起

**REQ-C7 连接代次**：每次发起或放弃连接，`gen` 加 1；连接回调（`open`、`message`、`close`）只在其代次等于当前 `gen` 时生效。被放弃的连接上之后到达的任何东西都被忽略，连 `pingAt` 也不更新。

```
connect():
  if phase = closed 或 wire ≠ null: return
  g = ++gen; conns += 1; stats.connects += 1; connectAt = now
  wire = opts.connect({ open:    若 g = gen：wire 尚未赋值时记下 early，否则 onOpen()
                        message: 若 g = gen：onMessage(raw)
                        close:   若 g = gen：onClose() })
  if g ≠ gen: wire.close(); return               // connect 调用期间连接已被报告关闭
  this.wire = wire; 若记下了 early: onOpen()

onOpen():   opened = true; pingAt = null; welcomedAt = null; hellos = 0; sendHello()
```

### 5.2 hello

**REQ-C8 hello 的内容**：

```
sendHello():
  if !opened: return
  snap = !loaded 或 needSnapshot
  hellos += 1; helloAt = now; askedSnapshot = snap
  send(hello{ v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key, conn: conns,          // REQ-C38
              token: （token 是函数时取其返回值；undefined 时不带此字段）,
              have: snap ? （不带） : {rev: serverRev, h: hash},
              families: [...(families ?? [])] })
```

`hello` 在三种情况下发出：连接打开时；重新同步（§8.1）；client id 被别人用过而换密钥之后（REQ-C18）。后两种在同一个连接上发出。

**REQ-C38 hello 带连接序号**：每个 `hello` 带 `conn = conns`，即它所在连接的序号（05 REQ-P24）：同一连接上的 `hello` 序号相同，新连接的序号比会话以前的所有连接都大，换密钥不清零。于是会话已经放弃的连接上迟到的 `hello` 取代不了它正在用的连接（服务端拒绝序号不大于持有者的 `hello`），会话正在用的连接收到 `REPLACED` 时确实有别的持有者（REQ-C21）。

### 5.3 断开

```
send(msg):        if wire = null 或 !opened: return false（丢弃）
                  try wire.send(JSON.stringify(msg)); return true  catch → dropWire(true); return false
dropWire(r):      w = wire; gen += 1; wire = null; opened = false; hellos = 0; welcomedAt = null; pingAt = null
                  取消 resyncTimer; forgetConnection(); w?.close()（异常忽略）; if r: afterClose()
onClose():        if held 里有 error 帧: onError(第一个); return                  // REQ-C40 第 4 点
                  gen += 1; wire = null; opened = false; hellos = 0; welcomedAt = null; pingAt = null
                  取消 resyncTimer; forgetConnection(); afterClose()
forgetConnection(): catchup = null; held = []; 取消 sliceTimer 和 presenceTimer          // REQ-C40、REQ-C41
afterClose():
  if phase = closed: return
  setPhase(loaded ? 'offline' : 'connecting')
  取消 reconnectTimer
  reconnectTimer = setTimeout(connect, attempts = 0 ? 0 : backoff(attempts − 1)); attempts += 1
```

连接断开时，`inflight`、`buffer`、`needSnapshot`、`reason`、`detail` 都保留；已排定的推迟快照请求被取消，但 `needSnapshot` 仍为真，所以下一个连接的 `hello` 要快照。未完成的补发的其余条目和等待的帧被放弃，会话停在已经到达的 rev 上，下一个 `hello` 的 `have` 就是它（REQ-C40）。

### 5.4 退避

```
backoff(n) = min(maxMs, minMs × 2^min(n, 20)) × (0.5 + random() / 2)
```

默认参数下 `backoff(0..)` 依次约为 125–250 ms、250–500 ms、500–1 000 ms、…，从 `n = 7` 起封顶为 15–30 s。

**REQ-C82 最长的退避至多 `RECONNECT_MOST_MS`**（第十六轮评审 R16P-A2，06 REQ-S168、REQ-S178）：`backoff.maxMs` 至多 `RECONNECT_MOST_MS`（30 000，05 导出），所以两次连接之间会话至多等 30 s（`backoff(n) ≤ maxMs`）。这是 06 REQ-S168 的 B：服务端为一个在文档停机时被打发走的写者保留它的轮次 `APPEND_WAITER_MS`（至少 `APPEND_WAITER_LEAST_MS` = 60 000，默认 60 000，06 REQ-S178），写者在被打发走之后 `APPEND_WAITER_MS` 之内回来时 REQ-S168 的界成立：它的退避（≤ 30 s）加上至多 30 s 的连接、`hello` 与 `welcome` 之后发出的变更集。更大的 `maxMs` 抛出 `RangeError`（上面的消息）；之前 07 允许到 2^31 − 1，退避 45 s 或 60 s 的会话在每个间隔里都失去它的轮次（06 的 `hub.flood.r16.test.ts`）。这是两端都守的规则，不是协议的字段：`PROTOCOL_VERSION` 仍是 7（05 §15）；`maxMs` 更大的旧会话照样连接、照样被服务，只失去 REQ-S168 的界（一个活性的界，不是安全性的：它的修改照样恰好一个结果，08 INV-10）。`session.r16.test.ts` 的 "R16P-A2"，`session.protocol.r8.test.ts` 的 `maxMs 30 001`、`maxMs 60 000`。

**REQ-C10 重连时机**：连接断开或被放弃后，`attempts = 0` 时立即重连（延迟 0），否则等待 `backoff(attempts − 1)`；每次排定重连后 `attempts` 加 1。`attempts` 只在两种情况下清零：接受一个确认（REQ-C14）；一个连接在其 `welcome` 之后保持了至少 `PING_INTERVAL_MS`（在 `tick` 里判断，§5.5）。因此"连上、握手成功、马上又断开"的循环越等越久，永不放弃；而一个用过一阵的连接断开后的第一次重连是立即的。

> 依据：`attempts` 曾在每个 `welcome` 处清零。存储故障期间，每个连接都能握手（读存储正常），重发又让房间停机，于是重连没有任何延迟，几毫秒内耗尽所有在途变更集的发送次数（R2P-7）。

### 5.5 心跳与超时

```
tick():                                          // 每 PING_INTERVAL_MS 由定时器调用一次，从 start() 起，直到 closed
  if phase = closed: return
  now = clock.now()
  if !opened:
      if wire ≠ null 且 now − connectAt > PING_TIMEOUT_MS: giveUp()                  // REQ-C31
      return
  if hellos > 0 且 now − helloAt > ACK_TIMEOUT_MS: giveUp(); return                  // REQ-C32
  stretch = inflight ≠ null ? 2^inflight.timeouts : 1                                  // REQ-C102
  if inflight 且 phase = live 且 now − inflight.sentAt > ACK_TIMEOUT_MS × stretch: giveUp(); return   // REQ-C12
  if pingAt ≠ null:                                                                    // REQ-C11
      if now − pingAt > PING_TIMEOUT_MS × stretch: giveUp()
      return
  if welcomedAt ≠ null 且 now − welcomedAt ≥ PING_INTERVAL_MS: attempts = 0          // REQ-C10
  pingAt = now
  send(ping{t: now, rev: settled ? serverRev : （不带）})                              // REQ-C20
```

**REQ-C11 静默的连接**：会话发出一个 `ping` 时记下 `pingAt`；之后收到任何帧（包括被忽略的、无法解析的、排在未完成的补发后面等待的，REQ-C40）都清除它。`pingAt` 未清除时不发新的 `ping`；从 `pingAt` 起超过 `PING_TIMEOUT_MS`（45 s）仍未清除，连接在这次 `tick` 时被放弃并重连。默认参数下，静默在最后一帧之后 60–75 s 之间被发现。有在途变更集、它已有 k 个连接被会话按自己的计时放弃时，`PING_TIMEOUT_MS` 乘以 2^k（REQ-C102：它的帧可能还在路上，`ping` 排在它后面）。

> 依据：静默曾从"最后一次收到帧"算起，并在发 `ping` 之前判断；浏览器节流后台标签页的定时器（例如只在整分钟触发）时，空闲而健康的连接每分钟被断开一次（R2P-15）。从一个没有回音的 `ping` 算起，迟到的定时器先发 `ping`，下一次才判断。

**REQ-C12 确认超时**：在 `live` 阶段，在途变更集最后一次发送超过 `ACK_TIMEOUT_MS` × 2^k（60 s × 2^k；k 是它的 `timeouts`：载着它的连接已有几个被会话按自己的计时放弃，REQ-C102）仍未确认时，连接在下一次 `tick` 时被放弃并重连；重连后它被重发（REQ-C16）。被放弃的连接上的那次发送不计入它的发送次数（REQ-C49；第七轮之前计入），而计入 `timeouts`：第 4 次之后它在下一次需要发送时以 `undeliverable` 放弃（REQ-C102；第二轮规范评审之前从不放弃，疑点 QSB1）。

**REQ-C31 连接超时**：一次连接尝试从发起起超过 `PING_TIMEOUT_MS` 仍未打开（也没有报告关闭）时，在下一次 `tick` 时被放弃并重连。默认参数下在发起之后 45–60 s 之间。

> 依据：`tick` 曾在连接打开之前直接返回，一次既不打开也不报告关闭的连接尝试会让会话无限期停在 `connecting`/`offline`，完全依赖传输自己的超时。

**REQ-C32 hello 超时**：连接已打开、最新的 `hello` 发出（或推迟的快照 `hello` 排定）超过 `ACK_TIMEOUT_MS` 仍未得到回答时，连接在下一次 `tick` 时被放弃并重连。

> 依据：一个回答 `ping` 却不回答 `hello` 的服务端（例如卡在装载文档上）会让心跳一直正常，会话却永远等不到 `welcome`。

**REQ-C49 会话自己放弃的连接不计发送**（第七轮评审 R7P-A3；第二轮规范评审 QSB1 起另计、有上限，REQ-C102）：会话按自己的计时放弃一个连接时（REQ-C31 连接超时、REQ-C32 hello 超时、REQ-C12 确认超时、REQ-C11 静默），若在途变更集最后一次发送就在这个连接上（`gen` 相等）且 `sends > 0`，`sends −= 1`、`timeouts += 1`，然后 `dropWire(true)`：

```
giveUp():
  if inflight ≠ null 且 inflight.gen = gen 且 inflight.sends > 0:
      inflight.sends −= 1          // 不计发送，与 UNAVAILABLE 相同（REQ-C21）
      inflight.timeouts += 1       // 另计，至多 MAX_TIMEOUTS 次（REQ-C102）
  dropWire(true)
forgive():                         // UNAVAILABLE（REQ-C21）
  if inflight ≠ null 且 inflight.gen = gen 且 inflight.sends > 0: inflight.sends −= 1
```

传输或服务端关闭的连接照常计数（REQ-C24：总是使连接断开的变更集在第 5 次需要发送时放弃）；会话自己放弃的那些由 `timeouts` 计数，第 4 次之后放弃（REQ-C102），所以按自己的计时放弃连接不再能无限重发一个变更集。这是会话计数规则的变化，属于 05 REQ-P13 所说的协议规则（与第七轮的其他变化一起提升版本；REQ-C102 只改变会话一侧的计数与停止，没有提升，05 REQ-P13）。

> 依据：存储的失败要 70–120 s 才返回时（部署给存储调用设的超时长于 `ACK_TIMEOUT_MS`，10 LIM-45），房间的队列连 `ping` 也排在这次存储调用后面，会话在 45–60 s 时因静默或确认超时放弃连接；存储最终拒绝，房间的 `UNAVAILABLE`（REQ-C21 本来让这次发送不计数）落在已放弃的连接上，发送被计数，4 次之后诚实的修改以 `undeliverable` 丢弃，尽管存储随后完全恢复（评审 16 次运行 360 个修改丢弃 144 个；性质测试的 slow-70、slow-120 模型修改之前 12 次运行里 12、11 次不成立）。会话分辨不了"服务端在等存储"与"变更集让服务端不说话"，但后者不在设计之内：转换有计量（05 REQ-P34），存储调用不返回时整个文档都停着（LIM-45）。所以按自己的计时放弃的连接不算在变更集头上，只有连接被关闭才算（R1P-10 的 1009 之类）。另两种做法没有采用：房间或 Hub 给存储调用设期限（到期当作不带标记的拒绝）——超时的调用可能稍后完成，而 06 §4 要求一次一个、按 rev 顺序调用存储，期限会让下一个房间在旧调用还没返回时追加同一个 rev；让服务端在等存储时告诉会话（`pong` 不进房间的队列，或一个"处理中"的帧）——要改帧与 Hub 的心跳路径，比这一条大得多，而结果相同。代价（第七轮到第二轮规范评审）见 10 LIM-65：服务端从不回答的变更集被无限重发，每次间隔至少一个确认超时；健康的服务端、慢的上行也一样（QSB1：一帧送不完，每个连接在它送完之前被放弃，服务端从不关闭连接，没有事件）。REQ-C102 给它上限，同时让等待加倍，所以这里的 70–120 s 的存储失败照样不丢修改（每个变更集至多被放弃两次）；取舍在 REQ-C102 与 10 LIM-217：房间在载着一个变更集的 4 个连接上都没有及时回答它（第 4 个上沉默超过 6 分钟）时，它以 `undeliverable` 丢弃。

**REQ-C102 会话自己放弃的连接有上限，每放弃一次等待加倍**（第二轮规范评审，疑点 QSB1）：在途变更集的 `timeouts` 数会话按自己的计时放弃了几个载着它最后一次发送的连接（REQ-C49 的条件：`gen` 相等且 `sends > 0`；没有载着它的连接，例如它发出之前 `hello` 超时的那个，不算）。它在途期间，确认超时（REQ-C12）与静默（REQ-C11）都乘以 2^`timeouts`：确认 60、120、240、480 s，静默 45、90、180、360 s。`timeouts` 达到 `MAX_TIMEOUTS`（4）之后，它在下一次需要发送时以 `undeliverable` 放弃（与 REQ-C24 同一个出口，§8.3；`detail` 是 `changeset <seq> could not be delivered: no answer on <timeouts> connections`）：

```
tick():  …  stretch = inflight ≠ null ? 2^inflight.timeouts : 1     // §5.5：ACK_TIMEOUT_MS × stretch，PING_TIMEOUT_MS × stretch
giveUp(): …  inflight.timeouts += 1                                  // REQ-C49 的条件下
sendInflight():
  if inflight = null: return
  if inflight.sends ≥ MAX_SENDS: resync('undeliverable', …); return                     // REQ-C24
  if inflight.timeouts ≥ MAX_TIMEOUTS: resync('undeliverable', 'changeset <seq> could not be delivered: no answer on <timeouts> connections'); return
  …
```

**上限**：一个变更集在会话自己放弃的、载着它的连接上至多等 60 + 120 + 240 + 480 = 900 s，每次放弃至多晚一个心跳间隔（`tick`，15 s），合计至多 960 s（静默先到时更短：ping 在发送之后至多一个心跳间隔发出，45·2^k s 再加至多一个间隔，不长于 60·2^k + 15 s）。此外只有：没有载着它的连接上的时间（退避与重连，REQ-C10、REQ-C31、REQ-C32：服务端不可达时这段时间不计，所以故障本身的长短不让修改丢失；第二十五轮起也包括新连接的 `hello` 等旧连接上的那份在它的身份的队里轮到的时间，06 REQ-S205）；被传输或服务端关闭的连接，至多 `MAX_SENDS` 个（REQ-C24），每个至多等到会话自己会放弃它的时候（60·2^k + 15 s，k ≤ 3），最坏再加 4 × 495 s（`serveWebSocket` 的空闲检测在 45–90 s 断开，那时只多几分钟）；以 `UNAVAILABLE` 送走的发送（REQ-C21，不计；只在存储失败时，由服务端的账决定多久，06 REQ-S44）。所以服务端健康、可达、不关闭连接时，一个变更集在约 16 分钟里被提交，或被报告为 `undeliverable`（作为 `resync` 事件，它的 ops 在 `discarded` 里），会话接着工作（`session.qsb1.test.ts`：从没送到的大变更集在 4 个连接之后被报告，之后的修改照常提交）。

**慢的上行**（第二十五轮更正，评审 R25P-A2）：这一段的数只在服务端的传输不因为这一帧还没送完而断开连接时成立：对端把一条长消息分片写、片与片之间回应传输的 `ping`（或者中间人替它回应），或者服务端的空闲检测关掉或放宽到比这一帧长（06 REQ-S41）。项目自己的一对在默认设置下不是这样：`webSocketConnect`（§12）把每个帧作为一条消息交给 `WebSocket.send`，浏览器与 `ws` 都不分片，它对传输的 `ping` 的回答排在整个帧后面；默认的 `serveWebSocket`（`idleTimeoutMs` = `PING_TIMEOUT_MS`）在 45–90 s 断开它。被传输断开的连接计数（REQ-C24），所以要 45–90 s 以上才能送完的帧在第 5 次需要发送时以 `undeliverable` 报告（`detail` 是 `changeset <seq> could not be delivered`），从没送到（评审 A 的 `e1-real`：真实的套接字，100 s 的帧约 7.5 分钟后报告，6 个连接；空闲检测放大之后同一个帧在第 2 个连接上提交）。与 REQ-C102 之前一样送不到，不同的是现在被报告（之前无限重发，QSB1）；允许的最大帧要约 47–93 KB/s 的上行（10 LIM-65）。条件成立时：一帧要 t 秒才整个送到服务端时，`ping` 排在它后面，载着它的第 k 个连接（k 从 0 起）在大约 45·2^k s 之后放弃，所以 t 至多约 360 s（6 分钟；默认的心跳下还多出 15–30 s）的帧在第 4 个连接之前送到并提交，更长的在约 16 分钟时报告（每个被放弃的连接上已经上传的部分白费，要从头再传：100 s 的帧在第 2 个连接上提交，约 175 s；300 s 的在第 4 个上）。文档里别的成员一直有帧来时静默不起作用，由确认超时 60·2^k s 决定，t 至多约 480 s（按计算；测试只量了 100 s 的帧与送不到的帧）。

**代价**：(1) 有在途变更集、它已被放弃 k 次时，死了的连接要 45·2^k s 才被发现，至多慢 8 倍（360 s；只在这个变更集在途期间，它提交、放弃之后回到 45 s）。(2) 服务端在一个变更集的每个连接上都要很久才回答它（存储调用很慢，一个连接上要等的调用又多）时，它可能在服务端仍会回答时被放弃（10 LIM-217）。第二十五轮重新量过（评审 R25P-B1，10 LIM-217 有全部的数）：存储故障 20 分钟、每次写入 70–600 s 之后才失败的都不丢修改；故障 1 小时的，性质测试式的世界（06 REQ-S44 的 `hub.ledger.prop.test.ts` 的世界，每个模型 12 次运行）里 240 s 不丢，300 s 起丢（65 个写者的 4 次运行各丢 14–49 个，约 435 个里），400 s、600 s 的 12 次都丢；评审 B 的世界里匿名的写者（一个身份）220 s 以内的不丢、240 s 的 48 次运行里 13 次丢，各是一个用户时 300 s 起才丢。丢的是第 4 个连接（480 s）上背靠背的两次调用：文档 down 时重试之前的探测（一个快照，06 REQ-S44）与一次追加，所以界是一个连接上等的总和，不是每次调用的长短（之前这里与 LIM-217 说"每次调用 4 分钟之内的存储不丢"，不成立）。不是 06 REQ-S205 改的那个机制：那些丢失在它之前与之后一样。`MAX_TIMEOUTS` 5 时这些世界都不丢，代价见 10 LIM-217。第七轮的 slow-70、slow-120 模型（R7P-A3 的世界）照样不丢：每个变更集至多被会话自己放弃 2 次（36 次运行；修改之前最多 9 次、8 次）。第七轮到这一条之前，这些都不丢修改，代价是 LIM-65 的无限重发。(3) 它被放弃时，排在它后面的修改随重新同步一起在 `discarded` 里（§8.3，与 REQ-C24 相同）；之前它们一直等着，直到会话关闭。

> 依据：第七轮的 REQ-C49 让会话自己放弃的连接不计发送，是为了不把慢的存储算在变更集头上；但它也把"送不到"算成了"再试一次"：评审 B 的世界（`session.qsb1.test.ts` 的 "reviewer B's world"）里服务端健康、传输从不断开，一个 100 s 才能上传完的变更集在每个 60–75 s 被放弃的连接上从头传起，从来传不完，会话 20 分钟里重连 16 次，没有任何事件，后面的修改都排在它后面（死锁活锁）。服务端的传输看不出这有什么不对：一个分片上传、回应 `ping` 的对端在 06 REQ-S41 的空闲检测下从不被断开（`ws.qsb1.test.ts`），会话那一侧也是一样的静默。所以界只能由会话给。它分辨不了"帧还在路上"、"服务端在等存储"与"服务端不回答这个变更集"，所以规则不去分辨：每多放弃一次就多等一倍，有限次之后放弃。加倍让短的延迟（R7P-A3 的 70–120 s）只花一两次，同时给长的延迟一个上限。没有采用的做法：
> - 让 `Wire` 报告上传的进度（例如浏览器 `WebSocket` 的 `bufferedAmount`），还在送的连接不放弃：要给 §12 的 `Wire` 加一个调用（宿主的又一个重入点），送到中间人（代理）的缓冲里就算送完、看不出后面的慢，说不了或说错的 `Wire` 照样要一个界——只能和这一条一起用，不能代替它。
> - 按 `pong` 区分：连接上 `pong` 照常来时不放弃或不计。慢的上行与慢的存储里 `ping` 都排在后面，都没有 `pong`，所以它两者都分辨不了；而 `pong` 照常、从不回答的服务端（LIM-65 原来说的）仍会无限重发。
> - 按时间放弃（变更集在途超过 T 就放弃）：服务端不可达的时间也算进去，T 要在"故障多长不丢修改"与"送不到的多久报告"之间取舍；按载着它的连接计，故障的长短不算。
> - 第 5 次之后放弃（`MAX_TIMEOUTS` 5，第 5 次仍等 480 s）：多容下一段存储调用（故障 1 小时、300 s 的不再丢；400 s、600 s 的照样丢，12 次里 12、9 次），上限长约 8 分钟（1 455 s，约 24 分钟）；第 5 次等 960 s 时门槛约 12 分钟，上限约 32 分钟（1 935 s）。第 3 次之后放弃（`MAX_TIMEOUTS` 3）：300 s 的帧送不到。四次取上限较短的一边：一个修改等 16 分钟仍没有回音，再等的价值小于让用户知道。
> - 线性加长（60、120、180、240 s）：上限短一些，但 300 s 的帧送不到。
> - 只数、不加倍（自己放弃 K 次之后报告，每次仍等 45–75 s）：从无限变成有限，但慢而能用的上行照样送不完（超过约 75 s 的帧从来到不了），只是被报告。

## 6. 收到的消息

### 6.1 预处理

**REQ-C9 等待 welcome 期间**：

```
onMessage(raw):
  if phase = closed: return
  pingAt = null                                                         // 等待的帧也算（REQ-C11）
  if catchup ≠ null 或 held 非空: held.push(raw); stats.held += 1; return   // REQ-C40
  sliceWork = 0
  guard(dispatch(raw)); proceed()                                       // REQ-C39

guard(f): try f() catch e → resync('protocol', 'could not handle a message: ' + e.message)    // REQ-C33

dispatch(raw):
  msg = parseServerMessage(raw)
  if 解析失败:
      if hellos > 0:                                                    // 这也许就是在等的回答
          发 error{code: 'PROTOCOL', msg: 原因, fatal: false}
          needSnapshot = true; reason ??= 'protocol'; detail ??= 原因
          dropWire(true); return
      resync('protocol', 原因); return
  if hellos > 0 且 msg.type ∉ {welcome, error, pong}: return            // 属于已放弃的对话
  按 msg.type 分派（§6.2）
```

等待的帧（REQ-C40）轮到时同样经过 `dispatch`：那时 `hellos > 0` 的，按这里的规则被忽略。服务端按 `hello` 的顺序回答（REQ-P14），传输按发出的顺序、每帧一次地交付（05 REQ-P75，REQ-C111），所以第 k 个 `welcome` 回答第 k 个 `hello`；`hellos > 1` 时收到的 `welcome` 只把 `hellos` 减 1 而不被处理，只有最新一个 `hello` 的回答生效。

> 依据：重新同步与换密钥在同一连接上发新的 `hello`；在它的回答之前到达的 `op`、`ack`、`reject`、`check`、`presence` 属于旧的对话。处理它们会让一次冲突引起两次重新同步，或把旧对话的确认算到新对话上（R1P-16）。等待回答时无法解析的帧可能就是那个回答；会话若只是"重新同步"，`hellos` 永远比实际多 1，它会在这个连接上永远等待（心跳照常，不会超时）。放弃连接、在下一个连接上要快照，与服务端发来 `error{PROTOCOL}` 的处理相同。

**REQ-C33 处理消息时的异常**：处理一条消息时逃出的任何异常都被捕获，会话以原因 `protocol`、说明 `could not handle a message: <消息>` 重新同步。服务端发来的任何东西都不能让会话抛出到传输的回调里，或停在处理到一半的状态。

> 依据：一个深嵌套的 `op` 帧曾让 `canon` 栈溢出，异常从 `handlers.message` 抛出，Node 客户端进程退出，浏览器里会话停在 `live` 不再同步（R2P-12）。帧的深度上限（05 REQ-P8）和"先校验再算哈希"（REQ-C13）消除了已知的原因；这条要求兜住未知的。

### 6.2 阶段 × 消息

| 消息 | 等待 `welcome`（`hellos > 0`；阶段为 `connecting`/`offline`/`resyncing`） | `live`（`hellos = 0`） |
|---|---|---|
| 无法解析的帧 | `error` 事件，放弃连接，下一个 `hello` 要快照（REQ-C9） | `resync('protocol', 原因)` |
| `welcome` | §6.3 | 忽略（没有在等的 `hello`） |
| `op` | 忽略 | §6.4；之后若仍是 `live` 则 `pump()` |
| `ack` | 忽略 | §6.5 |
| `reject` | 忽略 | §6.6 |
| `check` | 忽略 | §6.7 |
| `presence` | 忽略 | §10 |
| `pong` | 带摘要时按 §6.7 处理（`live` 以外一律不核对，所以实际无动作） | 带摘要时 §6.7；否则无动作 |
| `error` | §6.8 | 同左 |

`closed` 阶段（以及被放弃的连接上）的一切都被忽略。有未完成的补发或已有帧在等待时，到达的帧先进 `held`，轮到时再按此表处理（REQ-C40）。

### 6.3 welcome

```
onWelcome(w):
  if hellos = 0: return                                   // 没有在等的 hello
  hellos −= 1
  if hellos > 0: return                                   // 更新的 hello 在途，只有它的回答算数
  welcomedAt = now
  if client ≠ '' 且 w.client ≠ client 且 inflight ≠ null: inflight.orphan = true    // 服务端推导出另一个 id
  client = w.client
  role, user, caps = w.role, w.user, w.caps
  peers = w.peers；发 presence 事件; if closed: return    // REQ-C51
  if w.seq ≠ 0 且 (w.seq > seq 或 w.seq ≤ seq0):         // REQ-C18
      if !renewId(): return
      needSnapshot = true; reason ??= 'protocol'; detail ??= 'client id was in use'
      sendHello(); return
  if w 不带 snapshot: 补发（REQ-C16） else: 快照（REQ-C17）
```

**REQ-C16 补发**：

```
  if askedSnapshot 或 !loaded: resync('protocol', 'the server continued a history it was not asked to continue'); return
  if inflight 且 inflight.orphan:                          // 在应用任何条目之前
      resync('protocol', 'the client id changed while a changeset was in flight'); return
  catchup = {msg: w, next: 0}                             // 条目由 proceed 逐片处理（REQ-C39）

catchUpStep(c):                                           // proceed 每一步调用一次
  if hellos > 0 或 needSnapshot: catchup = null; return   // 途中触发了重新同步：其余条目作废（REQ-C40）
  if c.next < |w.ops|:
      onEntry(w.ops[c.next]); c.next += 1                 // §6.4；自己的条目即确认（REQ-P5）
      if catchup ≠ c 或 hellos > 0 或 needSnapshot 或 c.next < |w.ops|: return
  catchup = null; caughtUp(w)

caughtUp(w):                                              // 在处理最后一个条目的那一片里
  if serverRev ≠ w.rev 或 hash ≠ w.h: resync('protocol', 'catch-up does not reach the announced revision'); return
  if inflight:
      if w.seq ≥ inflight.seq: resync('protocol', 'the server holds a changeset it did not report'); return
      rest = 副本(inflight.ops); head = takeBatch(rest)   // REQ-C45：转换可能使它变长
      if rest 非空 且 head 为空: resync('TOO_LARGE', …); return   // REQ-C56：不重发空的变更集
      if rest 非空: inflight.ops = head; buffer = rest ⧺ buffer
      sendInflight()                                      // REQ-P11：当前的 ops，base = 当前的 serverRev
      if !opened 或 needSnapshot: return                  // 发送时连接断了，或变更集被放弃（REQ-C24）
  setPhase('live')
  if myPresence ≠ null: presenceNow()                     // REQ-C41
  pump()
```

补发的条目分片处理，补发未完成时到达的帧等它结束（REQ-C39、REQ-C40，§6.9）。补发途中应用远端条目时，在途变更集和 `buffer` 与之转换（§6.4），所以重发的 `ops` 定义在补发结束时的 `serverRev` 上；补发里自己的条目把在途变更集了结，不会重发。孤儿变更集不在新的 id 下重发：它在旧 id 下的结果只能由快照之后的去向判定说明（REQ-C34）。孤儿检查在应用补发条目**之前**：补发里可能就有它自己（在旧 id 下已提交），那个条目的 `client` 不是会话现在的 id，会被当作别人的修改叠加在本地同一修改之上。

**REQ-C45 重发之前再分批**（第六轮评审 R6P-B4）：补发结束时，在途变更集没有提交（`w.seq < inflight.seq`），也再不会以丢失的那一帧提交：发出那一帧的连接已被这个连接取代或已离开，它的帧服务端不再处理（05 REQ-P2）。补发的转换可能使它变长（一个删除行的操作在别人插入的行两边分成两个），超过 `MAX_OPS_PER_CHANGESET` 等上限：服务端会以 `TOO_LARGE` 拒绝它，会话重新加载、丢弃修改，而原来的变更集在上限之内。所以重发之前用 `takeBatch` 再取一批：在途变更集保留它的 `seq`，只带取得下的部分；其余按顺序放到 `buffer` 的最前面，由之后的变更集发出。会话保证：一个在上限之内的变更集，不会因为转换使它变长而被以 `TOO_LARGE` 拒绝。

> 依据（R6P-B4）：上限为 1 个操作时，评审者的探针里作者删除 4 行，同时别人在其中插入 1 行，作者的帧随连接丢失；重连补发之后在途变更集有两个删除，重发被以 `TOO_LARGE` 拒绝，作者重新加载。默认上限下，1 999 个单元格写入加一个删除行的变更集变成 2 001 个操作，同样被拒绝。

> 依据（`!opened` 的检查）：重发时 `Wire.send` 抛异常会放弃连接、阶段变为 `offline`；之前这里只检查 `needSnapshot`，阶段又被设回 `live`，会话在没有连接时报告 `live`（R2P-16）。

**REQ-C17 快照**：

```
  mine = inflight
  fate = mine ≠ null ? 去向(mine, w)（REQ-C34） : 无
  local = editor.flush()（抛异常 → 异常带数组 captured 时取它，否则 []，REQ-C42）
  u = untold ?? {discarded: [], uncertain: []}             // 上一次快照 welcome 取出、没有报告的，在前（REQ-C85，第十八轮）
  discarded = u.discarded ⧺ (fate = 'discarded' ? mine.ops : []) ⧺ buffer ⧺ local
  uncertain = u.uncertain ⧺ (fate = 'uncertain' ? mine.ops : [])
  editor.load(bookFromJson(w.snapshot))     抛异常 → fatal('LOAD_FAILED', 'the document could not be loaded: …', {discarded, uncertain}); return
  first = !loaded; r = reason ?? 'server'; d = detail
  loaded = true; needSnapshot = false; reason = detail = 无
  serverRev = w.rev; hash = w.h; inflight = null; buffer = []
  untold = {discarded, uncertain}                          // 还没有报告（REQ-C51）
  setPhase('live'); if closed: return                      // 监听器里的 close() 报告了 untold（REQ-C51）
  if first: 发 ready; if closed: return
  if !first 或 discarded 非空 或 uncertain 非空:
      stats.resyncs += 1; stats.discardedOps += |discarded| + |uncertain|
      发 resync{reason: r, detail: d（有时才带）, discarded, uncertain}; if closed: return   // untold 在它的第一个监听器被调用时清，没有监听器时在发出时清（REQ-C85，第十八轮）
  否则 untold = null
  if myPresence ≠ null: presenceNow()                     // REQ-C41
  pump()
```

`seq` 不因快照清零：服务端记得的 seq 不会超过它。

**REQ-C42 失败的编辑器交出的修改**：加载快照时会话先调用 `editor.flush()`。它抛出的异常若带数组 `captured`（04 REQ-AD59），会话把这些 op 当作这次的本地修改，与 `buffer`（以及去向为 `discarded` 的在途变更集）一起计入 `ResyncInfo.discarded`；不带时当作 `[]`。失败之后的修改、失败时尚未比较出来的标记不被报告（04 LIM-AD13）。停止时（`close()`、致命错误，REQ-C29）同样：`unconfirmed()` 里 `flush` 抛出的异常若带数组 `captured`，这些 op 计入 `Lost.discarded`（`stopped` 事件与 `close()` 的返回值）；不带时当作 `[]`，其余未确认的修改照常报告。`flush` 在会话要的别处抛出、编辑器在里面停止了会话时（REQ-C58）也一样。`captured` 按 05 REQ-P50 读一次、复制下来（读不了、不是数组、多于 `MAX_FLUSH_OPS` 个元素时当作 `[]`）；其中每个 op 对象在会话的一生里只计入一次，无论在哪一处、哪个数组里取到（第十轮评审 R10P-B6：粘滞地失败的编辑器每次 `flush` 都抛出同一个异常，04 REQ-AD59；第十一轮 R11P-B2：按数组去重时，重用同一个数组的编辑器第二次失败的修改没人报告，每次给一个新副本的被报告两次；REQ-C69）。失败的 `flush` 取到的 op 在失败的这一处就进入 `buffer`（REQ-C69），由这个 `buffer` 的报告交代。

**REQ-C34 在途变更集的去向**：快照到达时，在途变更集 `mine` 的去向按下面的规则**依次**判定，取第一条成立的：

| 行 | 条件 | 去向 |
|---|---|---|
| 1 | `!mine.wired` 或 `mine.refused` | `discarded` |
| 2 | `mine.orphan` | `uncertain` |
| 3 | `w.seq = mine.seq` | `committed`（不报告，它在快照里） |
| 4 | `mine.gen = gen`（最近一次发送就在这个连接上） | `discarded` |
| 5 | `mine.base0 + 1 ≥ w.forgot` | `discarded` |
| 6 | 其他 | `uncertain` |

判定在 REQ-C18 的检查之后进行，所以此时 `w.seq` 是 0 或落在 `(seq0, seq]` 之内。各行的论证：

1. **没有交出，或被拒绝**。`wired` 只在 `Wire.send` 正常返回时置真；按 §1.1 的契约，`send` 抛异常意味着帧没有交出，所以 `!wired` 时没有任何连接载过这个 `submit`，服务端不可能提交它。`reject` 表示没有提交、也不会提交（REQ-P16）：服务端处理每个 `submit` 时先查 `seqs`（REQ-P4，先于一切检查），所以拒绝意味着处理这一份时 `(client, seq)` 尚未提交；同一 client id 的更早的连接，要么已经离开，要么在这一份所在连接加入时被取代，被取代的连接之后的帧一律被忽略（REQ-P2，06 REQ-S28），而一个连接的帧按顺序处理（06 REQ-S15、REQ-S33），所以更早的副本要么在这一份之前处理过（若提交了，这一份得到的是 `ack` 而不是 `reject`），要么永远不会被处理；会话收到拒绝后不再发送它（REQ-C15）；被拒绝的这一份也不会在同一个连接上再到达服务端一次：传输把会话发出的每一帧至多交付一次（05 REQ-P75，REQ-C111；同一连接里多出的副本见 10 LIM-236）。这里的"不会提交"说的是会话发出、收到了拒绝的那一份：服务端不记住被拒绝的 seq（05 REQ-P4），一个客户端自己再发送同一个 seq（同一个连接上也算）是一次新的提交，可能被提交；诚实的会话不这样做（REQ-C15），所以它的交代只依赖它收到了拒绝的那一份（收尾整理 pw3，`hub.pw3.test.ts`）。拒绝随连接丢失、会话没有收到时，变更集不属于这一行：它仍在途，会话按 05 REQ-P11 在新连接上重发它，那一份可能被提交，会话按它得到的回答交代（05 REQ-P16，`session.pw4.test.ts`，收尾整理 pw4）。
2. **孤儿**。它在一个已被放弃的 client id 下发出。`w.seq` 只说新 id 的情况，旧 id 下它是否被提交，会话无从得知。
3. **服务端记得的最后一个就是它**。`(client, seq)` 只代表一个变更集（REQ-P10）；client id 由密钥决定（REQ-P22），只有持有这个密钥的会话能在这个 id 下提交；另一个持有者（LIM-24）的 seq 从另一个 40 位随机起点开始，两者撞上同一个 seq 的概率可以忽略，而 `w.seq` 落在本会话用过的区间之外的情况已由 REQ-C18 处理。所以它被提交了（服务端版本可能与本地版本因转换而不同，快照里的是服务端版本）。
4. **最近一次发送就在这个连接上**。会话只在没有待回答的 `hello` 时发送 `submit`（§7.2、REQ-C16），所以这个 `welcome` 回答的 `hello` 是在那次 `submit` 之后、在同一个连接上发出的。传输按发出的顺序、每帧一次地把它们交给服务端（05 REQ-P75，REQ-C111：那次 `submit` 先于 `hello` 到达，之后也没有它的副本；这个 `welcome` 也确是那个 `hello` 的回答，REQ-C9），服务端按到达顺序处理一个连接的帧，前一帧（包括它在房间队列里的任务）处理完才处理下一帧（06 REQ-S15、REQ-S33），所以那次 `submit` 在 `hello` 之前已被完整处理。（违反 REQ-P75 时这一行会把提交了的报告为丢弃：10 LIM-235、LIM-236。）这期间这个连接一直是房间的成员：若它被取代、房间停机或停机关闭，连接会被关闭，这个 `welcome` 根本不会到达；而有成员连接的 client 不会被遗忘（06 REQ-S12、05 REQ-P23 第 4 点）。因此它若被提交，`w.seq` 会等于 `mine.seq`（第 3 行）。没有 → 没有提交。（`ack` 可能因为 `hellos > 0` 被忽略了，但那种情况第 3 行已经成立。）
5. **服务端一定还记得**。它若被提交，得到的 rev ≥ `base0 + 1`：它在途期间 `serverRev` 只增不减，每一份的 `base` ≥ `base0`，而服务端提交一份时 head ≥ `base`（否则 `INVALID`），得到 head + 1。它是这个 client id 最新的变更集（更大的 seq 已由 REQ-C18 排除），所以是该 client 最后一个已提交的变更集，其 rev ≥ `forgot`，按 05 REQ-P23 第 3 点服务端记得它，`w.seq` 会等于 `mine.seq`（第 3 行）。没有 → 没有提交。
6. **其他**：它可能在 rev < `forgot` 处被提交，之后被服务端遗忘；会话和服务端都无法再判断。

会话依赖服务端的：REQ-P4（去重先于一切）、REQ-P2（每个 id 一个有效连接，被取代者无效）、06 REQ-S15/REQ-S33（一个连接的帧按序完整处理）、06 REQ-S12 与 05 REQ-P23（有连接的 client 不被遗忘；rev ≥ `forgot` 的最后变更集被记得）、REQ-P22（id 由密钥推导）；还依赖传输的 05 REQ-P75（REQ-C111：一个连接的帧按发出的顺序、每帧一次地到达两端）。

> 依据：在途变更集的去向曾只看 `w.seq ≥ mine.seq`，服务端遗忘了作者之后，已在文档里的修改被报告为丢弃（R2P-6）。只有第 2、6 行（以及停止时，REQ-C29）产生 `uncertain`；其余情况会话能确定答案。

### 6.4 远端条目

**REQ-C13 应用远端条目**：`op` 消息和补发中的每个条目 `e` 按下面的顺序处理；在某一步结束的，状态不变（除第 6 步已转换的部分，见下）。

```
onEntry(e):
  1. if !loaded: return
  2. if e.rev ≤ serverRev: return                                         // 重复
  3. if e.rev ≠ serverRev + 1: resync('protocol', 'revision <e.rev> after <serverRev>'); return
     if |e.ops| > MAX_OPS_PER_ENTRY: resync('protocol', 'revision <e.rev> has <n> operations; an entry has at most <MAX_OPS_PER_ENTRY>'); return   // 05 REQ-P26
  4. if e.client = client:                                                // REQ-P5
         if inflight = null 或 e.seq ≠ inflight.seq: resync('protocol', 'the history holds a changeset of ours that is not in flight'); return
         onAck(e.seq, e.rev, e.h); return
  5. if validateOps(e.ops, {families: families ?? []}) 给出原因: resync('apply-failed', 原因); return
     if chainHash(hash, e.client, e.seq, e.ops) ≠ e.h: resync('diverged', 'history hash mismatch at revision <rev>'); return     // REQ-P9
  6. buffer ⧺= editor.flush()                     抛异常 → resync('capture-failed', …); return
     R = e.ops; budget = MAX_TRANSFORM_WORK                                              // REQ-C35
     if inflight: r = transformSeq(R, inflight.ops, budget)
         超出预算 → resync('too-much-work', 'revision <rev>: transforming the local changes against it would take more than MAX_TRANSFORM_WORK'); return
         sliceWork += r.work                                                             // REQ-C39
         冲突 → resync('conflict', '<rule>: <reason>'); return
         budget −= r.work; R = r.A1; inflight.ops = r.B1
     if buffer 非空: r = transformSeq(R, buffer, budget)；超出预算 → resync('too-much-work', …); return；sliceWork += r.work；冲突 → resync('conflict', …); return；R = r.A1; buffer = r.B1
  7. editor.apply(R)                              抛异常 → resync('apply-failed', …); return
  8. serverRev = e.rev; hash = e.h; stats.remote += 1; 发 commit{rev: e.rev, own: false, ops: R}
```

`transformSeq` 的第一个参数是 first：远端条目在服务端顺序里先于本会话尚未提交的修改。第 5 步先校验格式再算哈希：`canon` 递归遍历 `ops`，必须先确认其深度有界（R2P-12）。第 5 步只校验格式，不读状态：服务端在提交时检查的状态上的上限（02 §8 的 `limitCheck`，包括第 8 版的合并的权重，02 REQ-M55）这里不检查。服务端的顺序就是每个会话应用的顺序，一个会话拒绝服务端接受了的条目只会使它与别的会话不同；超过合并的权重的条目到不了第 8 版的会话，只有第 8 版之前存的文档里的会在打开时出现，照原样应用（02 REQ-M56、REQ-M57；`client/test/merges.otw.test.ts`）。第 6 步先取走编辑器里的修改，因为远端操作必须与**全部**本地未确认的修改转换。第 6 步的第二次转换冲突或超出预算、或第 7 步失败时，`inflight.ops`（以及第 7 步失败时的 `buffer`）已经被转换，而 `serverRev` 没有前进；这只影响报告中这些 op 的形式（§8.3），因为接下来一定是快照。

**REQ-C35 会话的转换预算**：对一个远端条目，第 6 步的两次转换共用一份 `MAX_TRANSFORM_WORK` 的预算，按 05 REQ-P25 计量：每次转换 `SEQ_WORK`，每对在做之前记 05 REQ-P34 的单位，与服务端对同样的转换所记的相同（同一个 `transformSeq`，05 REQ-P35 第 3 点）；超出时停止转换，以 `too-much-work` 重新同步（未确认的修改在快照到达时列入 `discarded`）。第 3 步的条目长度检查在一切校验之前：第 5 步的 `validateOps` 与哈希、第 7 步的应用也与条目的操作个数成正比，而它们不受预算约束。

> 依据：服务端只对提交者计量；会话把一个远端条目与自己全部未确认的修改转换，这部分以前没有任何上限。离线攒下 2 000 个列插入的会话收到一个 10 万格的条目，主线程（也就是编辑器）阻塞 12 s（R3P-3）；本会话测得修复前 11.6 s，修复后同样的形状在默认预算内完成，约 1.6 s，更大的则重新同步。代价是离线攒下很多修改的会话可能整批丢弃它们（LIM-33）。
> 这份预算是**每个条目**一份，它只限制一个条目。补发曾在一个同步循环里处理全部条目，每个条目都在预算之内，合起来却没有上限：评审测得一次 `welcome` 阻塞 10–26 s，每个条目只用了预算的 0.5%–1%（R4P-A4）。这里曾写"而不是让编辑器冻结几秒到几十秒"，补发的情形下并不成立。现在补发按转换工作量分片（REQ-C39），一次调用至多花约 `CATCHUP_SLICE_WORK` 加一个条目的工作量；一个条目本身仍可能花掉约一份预算（05 REQ-P35：至多约 3 s 的 CPU，按标尺每单位 45–55 ns、K = 1.5）。第六轮改了每对记的单位（05 REQ-P34）：离线攒下 2 000 个列插入的会话收到一个 10 万格的条目，现在每对记 16 + 1 000 × (10 + 100 × 8) 单位，约 49 对后停止，本机测得约 0.35 s 的 CPU（`session.test.ts` 的 R3P-3）。

### 6.5 确认

**REQ-C14 接受确认**：`ack{seq, rev, h}`（以及 REQ-P5 中自己的条目）按下面的顺序处理：

```
onAck(seq, rev, h):
  if inflight = null 或 seq ≠ inflight.seq: return                       // 回答的是已经了结的东西（R1P-15）
  if rev ≤ serverRev: return
  if rev ≠ serverRev + 1: resync('protocol', 'ack for revision <rev> after <serverRev>'); return
  if chainHash(hash, client, seq, inflight.ops) ≠ h:                     // REQ-C1
      renewId(counted = false)                                           // 不计入 CLIENT_ID 的停止（REQ-C54）
      resync('diverged', 'changeset <seq> was committed differently from how it was applied here'); return
  serverRev = rev; hash = h; ops = inflight.ops; inflight = null; resyncs = 0; attempts = 0
  idChanges = 0                                                          // REQ-C36
  stats.acked += 1
  发 commit{rev, own: true, ops}
  if phase = live: pump()
```

**REQ-C1 提交的就是应用的**：一个确认只有在 `chainHash(hash, client, seq, inflight.ops) = h` 时才被接受，即服务端提交的 ops 与本会话（经过它自己的转换之后）在本地应用的 ops 逐字相同（规范化之后）。不相等时，本会话换用新密钥（REQ-C19，不计入 `idChanges`，REQ-C54；该变更集成为孤儿，在快照时列入 `uncertain`：服务端在这个 `(client, seq)` 下提交了**某个**东西，可能是它的另一种转换结果），并以 `diverged` 重新同步。

> 依据：不相等只有两种原因：两端转换的结果不同，或者别人在用这个 client id 提交（R1P-6，共用密钥，LIM-24）。两种情况下都不能再相信这个 id 下的 seq 能区分变更集，所以换密钥；服务端提交的内容不是本地理解的那样，但也可能就是它的某种版本，所以如实报告为 `uncertain`。

### 6.6 reject

**REQ-C15 拒绝**：`reject{seq, code, msg}` 只在 `inflight ≠ null` 且 `seq = inflight.seq` 时生效：置 `inflight.refused = true`，`resync(code, msg)`。否则忽略。被拒绝的在途变更集在快照到达时列入 `discarded`（REQ-C34 第 1 行）。

### 6.7 核对

**REQ-C20 核对**：`check{rev, digest}` 和带 `rev`、`digest` 的 `pong` 都按下面处理（05 REQ-P19）：

```
onCheck(rev, digest):
  if phase ≠ live 或 rev ≠ serverRev 或 inflight ≠ null 或 buffer 非空: return
  local = editor.flush()          抛异常 → resync('capture-failed', …); return
  if local 非空: buffer ⧺= local; pump(); return              // 不静止，这次不核对
  if editor.digest() ≠ digest: resync('diverged', "state differs from the server's at revision <rev>")
```

会话在 `settled` 时的每个 `ping` 里带上 `rev: serverRev`（§5.5），所以静止的会话大约每 `PING_INTERVAL_MS` 核对一次，不必等到下一个快照。

> 依据：只靠快照时的 `check`，在会话恰好不静止时错过之后，安静的文档可能很久都不再核对，分叉的副本一直显示为 `settled`（R2P-14）。

### 6.8 error

**REQ-C21 错误**（REQ-P17）：
- `VERSION`、`AUTH`、`NOT_FOUND` → `fatal(code, msg)`（REQ-C29：交代未确认的修改，发 `error{fatal: true}` 和 `stopped`）。
- 其余：先发 `error` 事件 `{code, msg, fatal: false}`，然后：
  - `REPLACED` → `renewId()`（REQ-C19；返回假时会话已停止，结束）；
  - `PROTOCOL` → `needSnapshot = true`；`reason ??= 'protocol'`；`detail ??= msg`；
  - `UNAVAILABLE` → `forgive()`：若在途变更集的 `gen` 等于当前 `gen` 且 `sends > 0`，`sends −= 1`（这次发送不计数；会话自己放弃连接时也这样，REQ-C49，但那时另计 `timeouts`，REQ-C102；`UNAVAILABLE` 不计入 `timeouts`）。服务端在在途变更集追加失败之后的等待期间也这样送走作者（06 REQ-S44）；会话照常退避重连、重发；
  - `INTERNAL` → 无额外动作；
  
  最后 `dropWire(true)`（重连；状态保留，补发后重发；`PROTOCOL` 时下一个 `hello` 要快照）。

> 依据（`REPLACED`）：会话正在使用的连接收到 `REPLACED`，说明另有人以它的密钥握手了；换用新密钥，否则两者会在谁也没有提交时互相挤下线（R2P-3）。这里曾写"会话从不同时持有两个连接，所以……"——这个前提不足以推出结论：会话不同时**使用**两个连接，但它已经放弃的连接上的 `hello` 可能还在路上，迟于新连接的 `hello` 到达时，服务端曾让死连接取代活连接；会话于是换密钥，第四次时以 `CLIENT_ID` 永久停止，而并没有别人持有它的密钥（R3P-4）。现在 `hello` 带连接序号，服务端拒绝序号不大于持有者的 `hello`（05 REQ-P24、REQ-C38），结论才成立；收到 `REPLACED` 的若是会话已经放弃的连接，按 REQ-C7 被忽略。
> 依据（`UNAVAILABLE`）：服务端说明错在它自己（存储故障、停机），这次发送不算在变更集头上（R2P-7）。

### 6.9 补发的分片与等待的帧

**REQ-C39 补发分片处理**：补发的条目不在一次调用里处理完。`proceed()` 依次处理未完成的补发的下一个条目（`catchUpStep`，§6.3），补发结束后依次处理等待的帧（REQ-C40）。每做完一步，若这一片已经花掉的转换工作量 `sliceWork` 超过 `CATCHUP_SLICE_WORK`，或者这一片开始以来（`sliceStart`）会话的时钟已走过 `CATCHUP_SLICE_MS`，而且还有条目或帧没处理，就用 `setTimeout(…, 0)` 排定下一片，然后返回，把线程（也就是编辑器的线程）让出来。

```
proceed():
  g = gen
  while phase ≠ closed 且 gen = g:                       // 连接没了、会话停了：不再继续
      if catchup ≠ null: guard(catchUpStep(catchup))
      else if held 非空: guard(dispatch(held.shift()))
      else: return
      spent = sliceWork > CATCHUP_SLICE_WORK 或 clock.now() − sliceStart ≥ CATCHUP_SLICE_MS
      if spent 且 (catchup ≠ null 或 held 非空):
          stats.slices += 1
          sliceTimer = setTimeout(() => { sliceWork = 0; sliceStart = clock.now(); proceed() }, 0)
          return
```

- `sliceWork` 是 §6.4 第 6 步两次转换的 `work` 之和，按 05 REQ-P25 计量（超出 `MAX_TRANSFORM_WORK` 的那次不计，那时会话反正要重新同步）。每次进入时从 0 开始：一帧到达时（`onMessage`），以及下一片的定时器触发时；`sliceStart` 同时取 `clock.now()`。
- 一片至少做一步，所以一片花的工作量至多约 `CATCHUP_SLICE_WORK` 加上一个条目的，花的时间至多约 `CATCHUP_SLICE_MS` 加上一个条目的。一个条目本身（例如在一个很大的文档上应用几百个行插入）不被拆开。
- 一次补发在一片之内做完时，与以前一样在 `welcome` 到达的那次调用里同步完成。
- 补发未完成时阶段不变（`offline`），所以不发 `submit`（§7.2 只在 `live` 时放出新的变更集；在途变更集在补发结束时才重发），也不发 `presence`（REQ-C41）。本地修改照常由 `pump` 取进 `buffer`（REQ-C25），之后的条目与它们转换，补发结束后发送。
- 最后一个条目所在的那一片接着做补发之后的事（`caughtUp`，§6.3）：核对 `(rev, h)`、重发在途变更集、进入 `live`、发 presence、`pump`。
- `CATCHUP_SLICE_WORK` 默认 2 000 000，是 `MAX_TRANSFORM_WORK` 的 1/20。按标尺约 50 ns 一个单位、任何形状至多 1.5 倍（05 REQ-P35），一片至多约 0.15 s。`CATCHUP_SLICE_MS` 默认 50。两者只在客户端起作用，不与服务端协商（§1.1）。

> 依据：会话对每个条目执行一份预算（REQ-C35），而补发在一个同步循环里处理至多 `MAX_BEHIND` 个条目，总和没有上限。离线写了 4 000 个单格、回来时有 5 000 个各插入一行的条目，一次 `welcome` 阻塞 10 s；20 万格的本地修改遇到 1 000 个列插入，阻塞 25.6 s（R4P-A4）。在线时同样的条目逐个到达，中间会让出线程；分片让补发也这样。按条目个数分片不够：一个条目的代价因本地修改的多少可以差几个数量级，所以按转换工作量分。测试按评审的形状缩小：4 000 个本地修改、30 个各插入一行的条目，每个条目 404 000 单位，每片 5 个条目，共 6 次调用，本机（有其他负载）测得单次调用至多 12–17 ms 的 CPU 时间；结果与一次处理完相同。第六轮改了单位（05 REQ-P34）之后，同样的形状每个条目 105 000 单位（两次转换各 500，与 4 000 对各 16 + 10），每片 20 个条目，共 2 次调用，单次至多约 37 ms。总时间并没有减少，只是不再一次阻塞（LIM-33）。
>
> 只按转换工作量分片时，没有本地修改的补发一次也不分片：转换工作量是 0，时间全花在编辑器应用条目、校验与哈希上（R5P-A1、R5P-B5）。评审的两个形状：20 万格的文档上 300 个各插入一列的条目，一次调用 2 467 ms；1 万个合并之上 40 个各含 380 个行插入的条目，一次 4 571 ms（同一测量方法，本机有其他负载）。按时间也分片之后，单次调用至多 59 ms（47 次调用）和 123 ms（40 次调用，后者是一个条目本身约 113 ms）。时间按会话的时钟量，测试用假时钟让每次应用走过固定的时间，检查分片的位置。

**REQ-C40 补发期间到达的帧**：
1. 有未完成的补发（`catchup ≠ null`），或已经有帧在等待（`held` 非空）时，到达的帧原样放进 `held` 末尾，先不解析（`stats.held += 1`）。它仍然清除 `pingAt`：连接是活的（REQ-C11）。补发结束后，`proceed` 按到达顺序逐个 `dispatch` 这些帧，效果如同它们在那时才到达。处理它们也计入分片（REQ-C39），所以排在它们后面到达的帧继续等待，顺序不变。
2. 补发途中开始重新同步（某个条目冲突、校验失败、超出预算；两片之间的 `pump` 或核对；换密钥）：下一步看到 `hellos > 0` 或 `needSnapshot`，补发的其余条目作废（`catchup = null`）。已经在等的帧之后照常 `dispatch`；那时 `hellos > 0`，按 REQ-C9 只有 `welcome`、`error`、`pong` 生效。回答新 `hello` 的 `welcome` 排在它们后面。
3. 连接断开或被放弃（`onClose`；`dropWire`：心跳或握手超时、发送失败、收到 `error`、`close()`、致命错误）：补发的其余条目和等待的帧一起作废，下一片的定时器被取消（`forgetConnection`，§5.3）。会话停在已经到达的 rev 上，`serverRev`、`hash`、`inflight`、`buffer` 彼此一致，下一个连接的 `hello` 从这里要求补发。
4. 例外：传输报告连接关闭（`onClose`）时，若等待的帧里有 `error`，先按 §6.8 处理第一个 `error`（它会放弃连接，于是第 3 点照样适用）。服务端总是先发 `error` 再关闭连接，这个 `error` 决定会话怎样继续，不能因为它排在补发后面而丢失。会话自己放弃的连接上等待的 `error` 不处理（REQ-C7）。
5. `close()` 发生在补发途中时，按 REQ-C29 报告；报告里的 `inflight.ops` 和 `buffer` 是已经到达的 rev 上的形式。之后没有定时器触发。

> 依据：补发一次处理完时，它之后到达的帧自然排在它后面。分片之后，若在两片之间直接处理到达的帧，`op` 会先于补发里还没处理的条目被应用（rev 不连续，会话重新同步），`ack`、`check` 说的是还没有到达的 rev。所以让它们等到补发之后，效果与补发一次处理完相同。等待的 `error` 在连接关闭时被处理，否则 `REPLACED`、`PROTOCOL`、`UNAVAILABLE` 的后果会丢失：会话会用同一个密钥、不要快照地重连，或者把服务端的故障算进变更集的发送次数。

## 7. 本地事件与发送

### 7.1 本地事件

| 事件 | 动作 |
|---|---|
| 编辑器 `onDirty` | `requestPump()`：若尚未排定，用 `schedule` 排定一次 `pump()`；排定期间的多次报告合并为一次 |
| `pump()` | §7.2 |
| 心跳定时器（每 `PING_INTERVAL_MS`） | `tick()`（§5.5），然后再排定，直到 `closed` |
| 重连定时器 | `connect()` |
| 推迟的快照请求定时器 | `hellos −= 1; sendHello()` |
| 补发的下一片的定时器 | `sliceWork = 0; sliceStart = clock.now(); proceed()`（REQ-C39） |
| presence 节流定时器 | `presenceTimer = 无; pacePresence()`（REQ-C41） |
| 连接打开（当前代次） | `onOpen()`（§5.1） |
| 连接关闭（当前代次） | `onClose()`（§5.3） |
| `Wire.send` 抛异常 | `dropWire(true)` |
| `setPresence(state)` | §10 |
| `close()` | §11 |

### 7.2 pump

**REQ-C22 发送**：

```
pump():
  if phase = closed 或 !loaded: return
  buffer ⧺= editor.flush()                          抛异常 → resync('capture-failed', …); return
  if phase ≠ live 或 inflight ≠ null 或 buffer 为空: return
  if role ≠ 'writer': resync('FORBIDDEN', 'this connection is read-only'); return
  ops = takeBatch(buffer, limits)
  if ops 为空: resync('TOO_LARGE', 'no operation fits into a changeset under the session\'s limits'); return   // REQ-C56
  if |ops| = 1 且 JSON.stringify(ops[0]).length > MAX_FRAME_CHARS − 1024:
      把 ops[0] 放回 buffer 头部; resync('TOO_LARGE', 'an operation is too large to be sent'); return
  seq += 1; inflight = {seq, ops, sentAt: now, sends: 0, base0: serverRev, wired: false, gen: −1}; stats.submitted += 1
  sendInflight()
```

只在 `live` 阶段、没有在途变更集时放出新的变更集（REQ-P2）。只读连接有本地修改时，会话不发 `submit`，直接以 `FORBIDDEN` 重新同步。一个无法拆分、单独成批也装不进一帧的 op 不被发送，以 `TOO_LARGE` 重新同步，在快照到达时列入 `discarded`（1 024 是给信封 `{"type":"submit","seq":…,"base":…,"ops":[…]}` 留的余量）。`pump` 在 `live` 以外的阶段（已有文档时）仍然取走编辑器的修改放进 `buffer`（REQ-C25）。被调用的时机：`onDirty` 之后；每个 `op` 处理完（仍是 `live` 时）；每个确认之后（`live` 时）；每个被接受的 `welcome` 处理完（换密钥的情况除外，REQ-C18）；核对发现未取走的修改时。

> 依据（`TOO_LARGE`）：这样的帧会被服务端以 `PROTOCOL` 关闭或被传输以 1009 关闭，会话分别以"协议缺陷"重新同步或发送 4 次后以 `undeliverable` 放弃，用户看不出原因（05 §9）。

### 7.3 takeBatch

**REQ-C23 分批**：`takeBatch(buffer, limits)` 从 `buffer` 头部取出不超过限制的一批（就地修改 `buffer`）：

```
out = []; chars = 0; cells = 0
while buffer 非空 且 |out| < MAX_OPS_PER_CHANGESET:
    op = buffer[0]; size = JSON.stringify(op).length; n = cellCount(op)
    if size > MAX_CHANGESET_CHARS 或 n > MAX_CELLS_PER_CHANGESET:
        halves = op.t = 'cells.set' ? halveCells(op) : op.t ∈ {'rows.set', 'cols.set'} ? halveLines(op) : null
        if halves: 用 halves 的两个 op 替换 buffer[0]; continue
    if out 非空 且 (chars + size > MAX_CHANGESET_CHARS 或 cells + n > MAX_CELLS_PER_CHANGESET): break
    out.push(buffer.shift()); chars += size; cells += n
return out
```

`halveCells(op)`：`cells.set` 有多行时按行键的顺序（`Object.keys`，整数键为升序）一分为二，前一半 `⌊行数/2⌋` 行；只有一行且至少两列时按列一分为二；只有一个单元格时返回 `null`。两半依次写入的效果与原 op 相同。

`halveLines(op)`：`rows.set`（`cols.set`）有至少两行（列）时按键的顺序一分为二，前一半 `⌊个数/2⌋` 个，每一行（列）的补丁整个进入其中一半；只有一行（列）时返回 `null`。两半依次写入的效果与原 op 相同。

> 依据：给整张表的每一行设行高是一个 `rows.set`：15 万行 3.64 MB，作为一个超过 `MAX_CHANGESET_CHARS` 的 op 单独成批；40 万行 9.9 MB，超过一帧，以 `TOO_LARGE` 重新同步，用户的改动只在 `resync` 里被报告为丢弃（R4A-B9）。现在它被分成若干个变更集，分别提交（评审的 40 万行：8 个变更集，全部提交，没有重新同步）。

结果：`buffer` 非空时一批至少有一个 op；超过限制而无法拆分的单个 op（`cells.set`、`rows.set`、`cols.set` 以外的，或只有一个单元格、一行、一列的）单独成批：装得进一帧的交给服务端决定（它可能以 `TOO_LARGE` 拒绝），装不进的由 `pump` 在发送前放弃（REQ-C22）。一次用户操作可能被分成几个变更集分别提交；后面的一批被拒绝时，前面的已经提交（LIM-14）。

### 7.4 发送在途变更集

**REQ-C24 发送次数上限**：

```
sendInflight():
  if inflight = null: return
  if inflight.sends ≥ MAX_SENDS: resync('undeliverable', 'changeset <seq> could not be delivered'); return
  if inflight.timeouts ≥ MAX_TIMEOUTS: resync('undeliverable', 'changeset <seq> could not be delivered: no answer on <timeouts> connections'); return   // REQ-C102
  inflight.sends += 1; inflight.sentAt = now; inflight.gen = gen
  if send(submit{seq: inflight.seq, base: serverRev, ops: inflight.ops}): inflight.wired = true
```

一个变更集至多发送 `MAX_SENDS`（4）次（第一次加 3 次重发）；第 5 次需要发送时放弃它，以 `undeliverable` 重新同步。服务端以 `UNAVAILABLE` 断开的那次发送不计数（REQ-C21），会话按自己的计时放弃的连接上的那次发送也不计数（REQ-C49）：只有被传输或服务端关闭的连接上的发送计数。会话自己放弃的连接另计（`timeouts`），第 4 个之后同样在下一次需要发送时以 `undeliverable` 放弃（REQ-C102）。`gen` 记下最近一次发送的连接（即使那次 `send` 失败，失败会放弃连接、使 `gen` 前进，于是两者不再相等），供去向判定使用（REQ-C34 第 4 行）。

> 依据：一个总是使连接断开的变更集（例如超过传输的帧上限而被以 1009 关闭）否则会被无限重发（R1P-10）。

### 7.5 离线与等待期间的编辑

**REQ-C25 本地修改的去向**：
1. `offline` 且 `needSnapshot` 为假：会话不限制编辑；`pump` 把修改取进 `buffer`；重连后的补发把它们与错过的条目转换，然后发送（补发分片处理时，片与片之间的修改也一样，REQ-C39）。补发不可行（服务端发来快照，何时会这样见 10 LIM-4）时它们被丢弃并报告（`server`）。
2. `resyncing`，以及 `needSnapshot` 为真的 `offline`（断开之前已触发重新同步，或收到了 `error{PROTOCOL}`）：修改同样被取进 `buffer`，在快照到达时列入 `discarded`（R1P-14）。已有文档时阶段不会是 `connecting`。
3. 第一次加载之前（`loaded = false`）：`pump` 不取走修改；第一个快照处理时 `editor.flush()` 的结果列入 `discarded`，此时也发出 `resync` 事件。会话在第一次加载之前停止时，这些修改同样被报告：`unconfirmed()` 不论是否已加载都调用 `editor.flush()`，它们进入 `stopped` 事件和 `close()` 返回值的 `discarded`（REQ-C29）。这里曾写"不被报告"，与代码和 §13 已解决的一条相反（R3P-11）。
4. 停止时（`close()`、致命错误）：未确认的修改按 REQ-C29 报告。
5. 会话不做本地持久化：页面关闭时未确认的修改丢失（LIM-4，10）。

## 8. 重新同步

### 8.1 开始

**REQ-C26 resync()**：

```
resync(r, d?):
  if phase = closed: return
  reason ??= r; if d ≠ undefined: detail ??= d          // 第一次的原因与说明一直保留到快照到达
  needSnapshot = true
  if hellos > 0 且 askedSnapshot: return                 // 快照请求已在途或已排定
  if !opened: return                                     // 下一个连接会要快照
  setPhase(loaded ? 'resyncing' : 'connecting')
  n = resyncs; resyncs += 1
  hellos += 1; helloAt = now; askedSnapshot = true       // 从此忽略除 welcome/error/pong 外的帧
  go = () => { hellos −= 1; sendHello() }
  if n = 0: go()
  else: 取消 resyncTimer; resyncTimer = setTimeout(go, backoff(n − 1))
```

快照请求在**同一个**连接上发出，不新建连接。触发重新同步本身不丢弃任何东西。

### 8.2 丢弃点

**REQ-C2 丢弃只发生在两处，且总被报告**：本地未确认的修改只在两处被放弃：处理快照 `welcome` 时（REQ-C17），通过 `resync` 事件报告；会话停止时（REQ-C29），通过 `close()` 的返回值或 `stopped` 事件报告。每一种重新同步，不论由什么触发，都在第一处结束。除了"第一次加载且没有任何要报告的修改"之外，每次处理快照都发出 `resync` 事件。

> 依据：在触发时就丢弃，会漏掉等待快照期间输入的修改（R1P-14），会在两个触发先后到来时丢两次、报两次（R1P-16），也无法知道在途变更集是否其实已经提交（R1P-27）。等到快照到达再算，`welcome.seq` 与 `welcome.forgot` 已经回答了最后这个问题（REQ-C34）。停止时不报告，离线期间的修改会在例如 token 过期（`AUTH`）时静默消失（R2P-4）。

### 8.3 `resync` 事件

`ResyncInfo = {reason, detail?, discarded, uncertain}`：

| `reason` | 触发 |
|---|---|
| `CONFLICT`、`TOO_OLD`、`APPLY_FAILED`、`INVALID`、`UNSUPPORTED`、`UNSTORABLE` | 在途变更集的 `reject`（REQ-C15）；`UNSTORABLE` 见 06 REQ-S44 |
| `TOO_LARGE` | 在途变更集的 `reject{TOO_LARGE}`；或一个装不进一帧的 op（REQ-C22） |
| `FORBIDDEN` | 在途变更集的 `reject{FORBIDDEN}`；或只读连接上有本地修改要发送（REQ-C22） |
| `conflict` | 远端条目与在途变更集或 `buffer` 没有转换规则（REQ-C13） |
| `too-much-work` | 把在途变更集与 `buffer` 对一个远端条目转换超出 `MAX_TRANSFORM_WORK`（REQ-C35） |
| `apply-failed` | 远端条目的 ops 不通过 `validateOps`（按本会话的 `families`），或 `editor.apply` 抛异常 |
| `capture-failed` | `editor.flush` 在 `pump`、应用远端条目或核对时抛异常 |
| `diverged` | 远端条目的历史哈希不符；确认的哈希不符（同时换密钥，REQ-C1）；摘要不符（REQ-C20） |
| `protocol` | 无法解析的帧（REQ-C9）；处理消息时的异常（REQ-C33）；条目或确认的 rev 不连续；条目多于 `MAX_OPS_PER_ENTRY` 个操作（REQ-C13）；历史里有不在途的自己的条目；未请求的补发；补发后 `(rev, h)` 不符；服务端持有未报告的自己的变更集；补发时在途变更集是孤儿；`error{PROTOCOL}`；client id 被别人用过（REQ-C18） |
| `undeliverable` | 在途变更集已发送 `MAX_SENDS` 次（REQ-C24），或载着它的连接已有 `MAX_TIMEOUTS` 个被会话按自己的计时放弃（REQ-C102） |
| `server` | 快照到达时没有记录任何原因：服务端没有按客户端的 `have` 补发（落后超过 `MAX_BEHIND`；早于服务端内存里保留的历史，06 REQ-S43；补发超过 `MAX_CATCHUP_CHARS`，只落后几个版本时也可能。见 10 LIM-4），或第一次加载时有要丢弃的本地修改 |

`detail` 是触发时给出的说明（`reject.msg`、冲突规则、异常消息等），只给人看。`reason` 与 `detail` 各自取第一次给出的值。哪些原因属于设计内的、哪些表示缺陷，由 INV-13（08）和仿真的判据规定（09）。

`discarded` = 快照到达时：去向为 `discarded` 的在途变更集的 ops ⧺ `buffer` ⧺ 此刻 `editor.flush()` 的结果（它抛异常时是异常带的 `captured`，REQ-C42）；`uncertain` = 去向为 `uncertain` 的在途变更集的 ops（REQ-C34）。注意：
- 这些 op 是丢弃时刻的形式，可能已经被转换过，坐标可能指向已不存在的状态；只用于告知用户，不保证能在新状态上重放。
- 只包含本地**未确认**的修改。已确认、但服务端后来丢失的修改（服务端从旧备份恢复，R1P-3）不在其中；这种情况只表现为一个 `reason: 'server'` 的事件。
- `uncertain` 只在三种情形非空：在途变更集是孤儿（REQ-C34 第 2 行）；服务端可能已遗忘它（第 6 行）；会话停止时它已交出且未被拒绝（REQ-C29）。

### 8.4 退避

**REQ-C3 连续重新同步的退避**：自上一次自己的变更集被确认以来，第 1 次重新同步立即请求快照，第 k 次（k ≥ 2）等待 `backoff(k − 2)`（默认约 125–250 ms 起倍增，封顶 15–30 s）。计数 `resyncs` 只计入真正在打开的连接上发出（或排定）了快照请求的 `resync()` 调用（REQ-C26）；REQ-C18、`error{PROTOCOL}` 和等待回答时无法解析的帧引起的快照请求不经过 `resync()`，既不计入，也不等待（后两者放弃连接，受 REQ-C10 的重连退避约束）。计数只在 REQ-C14 接受一个确认时清零；只读的、或从不提交成功的会话的计数不会清零。等待期间收到的帧按 REQ-C9 被忽略。

## 9. 换密钥

**REQ-C18 id 被别人用过**：被接受的 `welcome` 中 `seq ≠ 0` 且不在 `(seq0, seq]` 之内时，服务端在这个 id 下提交过本会话从未发出的变更集，即别人持有同一个密钥（LIM-24）：会话换用新密钥（REQ-C19），记下原因 `protocol`（说明 `client id was in use`），并在同一连接上发一个要快照的 `hello`。

**REQ-C19 换密钥**：

```
renewId(counted = true):
  if counted:                                           // REQ-C54：确认的哈希不符时不计
      idChanges += 1
      if idChanges > MAX_ID_CHANGES: fatal('CLIENT_ID', 'could not obtain a client id of its own'); return false
  key = newKey(); client = ''; seq = seq0 = firstSeq()
  if inflight ≠ null: inflight.orphan = true            // 旧 id 下发出的：服务端是否持有已无法用 seq 判断
  return true
```

换密钥的三个触发是 REQ-C18、REQ-C1 和 `error{REPLACED}`（REQ-C21）。前两者之后一定加载快照；`REPLACED` 之后，只有在途变更集存在（成为孤儿，补发时以 `protocol` 重新同步，REQ-C16）或本来就需要快照时才加载快照，否则新连接以新 id 补发、照常继续。连续换 3 次密钥而其间没有在新密钥下被确认的提交，第 4 次是致命错误 `CLIENT_ID`（REQ-C36）；只有 REQ-C18 与 `REPLACED` 的换密钥计数，REQ-C1 的不计（REQ-C54）。

**REQ-C36 换密钥的次数**：`idChanges` 在 REQ-C14 接受一个确认（哈希核对通过）时清零。一个确认说明这个密钥下的提交是本会话自己的，此前的换密钥已经解决了问题；再遇到的冲突是新的一次。只读会话从不提交，所以它的计数从不清零：它只在确有别的持有者时换密钥（REQ-C38 之后，会话自己的旧连接不再引起换密钥）。

> 依据：计数曾一生不清零。会话自己的旧连接迟到的 `hello` 曾取代新连接（R3P-4），一个长期运行、网络不稳的会话每次都换密钥，即使每次之后都正常提交，第四次也永久停止。服务端有了连接序号之后这种换密钥不再发生，但计数仍不应把一生里互不相关的几次加在一起；而连续换密钥却始终没有提交，说明问题没有解决，停止是对的。此外，若服务端在 `welcome.client` 里给出的 id 与之前不同（会话没有换密钥），在途变更集同样成为孤儿（§6.3）。

**REQ-C54 确认的哈希不符不计入 `CLIENT_ID`**（OT 第六轮评审 R6T-B2 与它的疑点 QB2）：REQ-C1 的换密钥不加 `idChanges`。别人持有这个密钥时，它在 `welcome`（REQ-C18）或 `REPLACED`（REQ-C21）里露面，那两处计数；确认的哈希不符说的是两端对同一个变更集的转换不同（或两端的状态不同），换几次密钥都不会解决，也不说明密钥在别人手里。每个这样的变更集都以 `diverged` 重新同步、在快照时报告为 `uncertain`（INV-10），会话继续工作。

> 依据（R6T-B2，QB2）：两端的转换在某种形状上不一致时（OT 第六轮评审的复现），会话的每个变更集都被提交成别的样子，确认的哈希每次都不符；第四次换密钥时会话以 `CLIENT_ID`（"could not obtain a client id of its own"）永久停止，原因说的是密钥，而密钥从没有被别人用过。不再计数之后，这样的会话不会停止，而是每个变更集都报告为 `uncertain`、重新同步；它不会无止境地空转（每次重新同步都由一个新的本地修改引起，按 REQ-C3 退避），转换的分歧本身是 OT 的缺陷，由 OT 的修复处理（R6T-B2）。

## 10. 在线状态

**REQ-C27 presence**：
1. `setPresence(state)` 检查的是它要发出的文本，用服务端的解析函数对 `presence` 的谓词（05 REQ-P30），依次：`state` 嵌套超过 `MAX_PRESENCE_DEPTH`（125 层）→ `presence state is nested too deeply`（REQ-C44，先于其他检查：`JSON.stringify` 是递归的）；`text = JSON.stringify(state)` 不是字符串（`undefined`、函数、Symbol，或 `toJSON` 返回这些）→ `presence state must be an object or null`；`text ≠ 'null'` 且长于 `MAX_PRESENCE_CHARS` → `presence state is too large`；文本里有解码后含反斜杠的键（任何深度，05 REQ-P29 的 `hasKeyWithBackslash`）→ `presence state has a key with a backslash`（在 `JSON.parse` 之前，REQ-C60）；`JSON.parse(text)` 不是对象也不是 `null`（字符串、数、布尔、数组，包括 `toJSON` 返回的）→ `presence state must be an object or null`；它嵌套超过 `MAX_PRESENCE_DEPTH`（`toJSON` 可以返回更深的）→ `presence state is nested too deeply`。深度按 `JSON.stringify` 写出的成员算（自己的可枚举成员；原型上的不算，第九轮评审的疑点 QB1）；数字对象、布尔对象与原始 JSON 值写成一个值，不算一层（第二十五、二十六轮的收尾，评审 B 的 R26P-B3，05 REQ-P65：之前各算一层，最里面是它们的 125 层的状态会话拒绝、服务端收下）。第二十二轮（评审 R22P-B2，05 REQ-P68）：最后把读到的值再写一次（`canonical = JSON.stringify(读到的值)`，服务端量的就是这样写出的文本），它不是 `'null'` 且长于 `MAX_PRESENCE_CHARS` → `presence state is too large`。抛出时什么也不改变。否则记下 `myPresence = canonical`（检查过、再写出的文本；文本是 `'null'` 时记为没有，REQ-C44；对普通的值它与 `text` 相同，只有 `JSON.rawJSON` 的值使两者不同）。`text` 与 `canonical` 都量：`text` 长于上限而 `canonical` 不长的（写得比规范的长的原始值，`-0`、`1.0`）会话拒绝、服务端会收下，这是设计（第二十三轮，评审 B 的疑点 QB4，05 REQ-P68 第 4 点：量 `text` 也限定了读回的文本的长度；`session.r23.test.ts` 的 "C4"，B 的 W05）；若连接已打开、握手已完成（`hellos = 0`）且没有未完成的补发，按 REQ-C41 发 `presence{state}`（立即，或在节流区间结束时）；否则在下一个 `welcome` 处理完（补发进入 `live` 或快照之后）时发送：`myPresence ≠ null` 时发它，`myPresence = null` 而服务端还持有这个连接上发过的状态时发 `null`（REQ-C59）。第二十五、二十六轮收尾之后的修复（评审 B 的 RWP-B2）：大小的预算（`valuesMoreThan`）数的是写出的值，数字对象与布尔对象是它写成的一个值，它自有的成员不数（05 REQ-P69）：之前文本是 `{"a":1}`、盒子里有 5 000 个自有成员的状态被会话以 `presence state is too large` 拒绝，服务端收下它的文本。
2. 会话按 REQ-C41 节流，但不在应用远端结构修改之后自动重发；后者由应用负责。
3. 收到 `welcome`：`peers` 被替换为 `welcome.peers`（解析时已校验每个元素，05 §4.2），发 `presence` 事件。收到 `presence`（只在 `hellos = 0` 时）：带 `leave` 则删除该 client，否则设为 `{client, user, state: state ?? null}`；发 `presence` 事件。
4. 连接断开时 `peers` 不被清空，直到下一个 `welcome`。

> 依据（第 1 点）：服务端对过大的 presence 回 `error{PROTOCOL}`；会话曾不检查大小，每次 `welcome` 之后重发同一个 presence，形成没有退避的"重连 + 重新加载"循环，每一轮都丢弃未确认的修改。服务端对有含反斜杠键的 presence 同样回 `error{PROTOCOL}`（05 REQ-P29）。会话不检查它时（第五轮协议处置的跟进，实验）：每次 `welcome` 之后重发同一个状态、又被拒绝，以 `protocol` 重新同步，每一轮都重新要一份完整的快照；重连有退避（到 30 s 为止），虚拟时间 600 s 里连接了 34 次，取样的 6 个时刻都在 `offline`，没有停止的条件。第八轮（R8P-B4，评审 B 的 f10）：会话只查深度、大小与键，不查服务端谓词的另一半（状态是对象或 `null`），而且查的是传入的值，发出的是它的文本：字符串、数、数组，或 `toJSON` 返回这些、返回更深的值的对象，`setPresence` 都收下，服务端以 `PROTOCOL` 拒绝，会话在 10 分钟里连接 33 次、再没有进入 `live`，之后的修改没有提交（`session.protocol.r8.test.ts`）。现在检查文本解析出的值，与服务端读到的相同。

**REQ-C88 服务端拒绝了的在线状态不再发**（第二十二轮评审 R22P-B2 的一般的防线，05 REQ-P68 第 2 点）：会话收到不致命的 `error{PROTOCOL}`，`msg` 以 `presence:` 开头（服务端因为 `presence` 的 `state` 拒绝了它的帧）时，丢掉它记着的在线状态（`myPresence = null`），然后照 §6.8 的 `PROTOCOL` 处理（`error` 事件，宿主由此知道原因；放弃连接，以 `protocol` 重新同步一次）：下一个 `welcome` 之后不再发那个状态，新的连接上服务端也没有它，别的成员看到这个用户没有状态，直到宿主再调用 `setPresence`。所以会话的检查与服务端的检查（REQ-C27 第 1 点）若再有分歧，也只花一次重连与一次重新同步（未确认的修改照 §8 报告一次），而不是每个 `welcome` 之后一次。丢掉的是会话当时记着的状态，不论被拒绝的是不是它（一个连接上发出的状态里第一个被拒绝的之后的都不被处理）：宿主由 `error` 事件知道，再设一次。之前没有这条：REQ-C27 第 1 点的两个检查不一致时（`JSON.rawJSON` 的值，05 REQ-P68），会话在每个 `welcome` 之后再发同一个状态，被拒、重连、重新同步，永远如此：评审 B 的 q2，40 分钟里 86 次连接，41 个修改一个也没有提交，阶段在 `offline` 与 `connecting` 之间（与 R6P-B5、R7P-B8 同一种循环）。`session.r22.test.ts` 的 "REQ-C88"：一个对 A 的状态以 `presence: too large` 拒绝的传输（两个检查不一致的样子），A 只再连一次，此后 40 分钟留在一个连接上、每 10 s 的修改都提交；之后设的状态照常发出。第二十三轮（评审 B 的疑点 QB3 与变异体 W11、W12）：丢掉的是收到拒绝时会话记着的状态，被拒绝的之后宿主又设的状态也丢掉（服务端没有处理它，下一个连接上照样没有），宿主由 `error` 事件知道，可以再设；只有 `msg` 以 `presence:` 开头的拒绝才丢：别的 `PROTOCOL` 错误（`ops: …`）、没有冒号的（`presence broke`）不是对在线状态的拒绝，状态照旧在下一个 `welcome` 之后再发。`session.r23.test.ts` 的 "QB3" 两个、"C1"、"C2"。收尾修正（第二十四轮评审 R24P-B1）：代码照这里写的次序做：先丢掉状态，再发 `error` 事件；之前反过来（先发事件、再丢），宿主在 `error` 的监听器里再设的状态（这一条请它这样做）随即被丢掉，`welcome` 之后也不发，别的成员一直看不到它，直到宿主再设一次（评审 B 的 `b2-c88-listener`）。现在监听器里设的状态是会话记着的，在下一个 `welcome` 之后发出；它若又被拒绝，同样再丢一次、再重连一次（每次隔一个退避间隔，宿主自己的选择）。`session.tidy.test.ts` 的 "R24P-B1"（监听器里设的状态在重连之后到达另一个成员；对照：不再设的，另一个成员看到没有状态）。

**审查过的、会话在每个 `welcome` 之后再发的帧**（第二十二轮，R22P-B2 的同一类）：服务端以不致命的错误拒绝、会话下一次连接又原样发出的帧会形成这种循环。(1) `presence`：REQ-C27 第 1 点（与服务端量同一段文本，05 REQ-P68）与上面的 REQ-C88。(2) `hello`：`unit`、`families`、`limits` 在构造时检查（REQ-C43、REQ-C53），令牌函数的值在每个 `hello` 之前检查（REQ-C43），`key` 由 `newKey` 给出后按 id 检查（REQ-C66），`have` 是会话自己的修订号与哈希；服务端对这些以致命的错误回答（05 REQ-P31），太长的 `hello` 也是（05 REQ-P40）；`too many hellos` 是限频，会话的退避使它过去。(3) 补发的 `submit`：它的 op 是会话自己的副本（REQ-C71：编辑器交出的值写出、读回、`validateOp`），写成的帧就是 `JSON.stringify` 写的，原始 JSON 值在副本里已是数或字符串，带转义的原始字符串读不回、不是 op；`validateOp` 限它的深度（约 58 层，低于帧的 128 层）；太长的帧以致命的错误回答（05 REQ-P40）或被分成小的（REQ-C22）；服务端对内容的拒绝是 `reject`，会话丢掉那个变更集、报告（§6.6），不再发。(4) `ping`：见 REQ-C90。

**REQ-C90 `ping` 的 `t` 是有限的数**（第二十二轮，R22P-B2 的审查）：会话的 `ping` 带时钟的读数 `t`；读数不是有限的数（宿主的时钟给出 `NaN`）时带 `0`。服务端拒绝 `t` 不是有限数的 `ping`（`ping: bad t`，05 REQ-P19，不致命）：之前这样的时钟使每个 `welcome` 之后的第一个 `ping` 被拒、会话重连、重新同步，永远如此。会话不读 `pong` 的 `t`（任何到达的帧都清除 `pingAt`，REQ-C11），所以 `0` 不改变心跳。`session.r22.test.ts` 的 "REQ-C90"：读数是 `NaN` 的时钟，120 s 里没有错误、一个连接。`session.r23.test.ts` 的 "C3"（评审 B 的 W15）：读数是有限的数时 `t` 就是它。

**REQ-C59 清空的状态在同一连接的重新同步之后送到**（第九轮评审 R9P-B2）：会话记下这个连接上是否发出过一个不为 `null` 的状态（`presenceHeld`，每个新连接从假开始：服务端把新连接当作没有状态的新成员）。`welcome` 处理完时，`myPresence ≠ null`，或 `presenceHeld` 为真（服务端还持有一个状态，而用户已经清空了它）时发送当前的状态（后者发 `null`）。

> 依据（R9P-B2）：`setPresence(null)` 在同一连接上的快照请求等待回答时（`hellos > 0`）不发，`welcome` 之后又只在 `myPresence ≠ null` 时发；服务端在同一连接的 `hello` 之间保留成员的状态，别人一直看到用户已经清空的状态（评审 B 的 `f1`）。新连接上不发 `null`（REQ-C41 的 Q3：那个连接上服务端没有状态）。

**REQ-C60 先找反斜杠，再解析**（第九轮评审 R9P-B3，05 REQ-P29，10 LIM-46）：`setPresence` 在 `JSON.parse(text)` 之前查文本里有没有解码后含反斜杠的键，与服务端的解析函数次序相同，所以被拒绝的状态在客户端的进程里不造出任何对象。

> 依据（R9P-B3）：检查曾在 `JSON.parse` 之后。在有 LIM-46 缺陷的引擎上（Node 24，V8 13.6），解析一段有这种键的文本就造出了那个形状，此后这个进程里的解析函数读同一位置上转义的键时读错，以 REQ-P28 拒绝服务端发来的合法的帧（评审 B 的 `g1`：一个被拒绝的 `{a, "\\"}` 状态之后，键为 `"\n"` 的 `presence` 帧被拒绝）。REQ-P29 存在就是为了不造出这样的对象。

**REQ-C44 presence 的深度，发出的就是检查过的**（第六轮评审 R6P-A5、R6P-B5，05 REQ-P30）：`setPresence` 先用 `nestsDeeperThan`（显式栈，任何深度都不会栈溢出）检查深度，超过 `MAX_PRESENCE_DEPTH` 时抛出 `presence state is nested too deeply`；服务端以 `PROTOCOL` 拒绝这样的状态，否则每次重连之后又发一次。会话记下的是检查时的 JSON 文本，此后每个 `presence` 帧都写成 `{"type":"presence","state":<这段文本>}`（与 `JSON.stringify` 写整个帧相同，05 REQ-P28）：应用在 `setPresence` 之后改动它传入的对象，不改变发出的任何东西。

> 依据（R6P-B5）：会话曾记下对象本身，每次重连之后发出它当时的样子；应用复用它的对象，之后把它改得过大，服务端以 `PROTOCOL` 拒绝每个 `welcome` 之后的 `presence`，会话无止境地重新要快照，而 `setPresence` 的检查早已通过。

**REQ-C41 presence 的节流**：会话至多每 `PRESENCE_INTERVAL_MS`（默认 100 ms）发一个 `presence` 帧。

```
setPresence(state):  （深度、大小与键的检查，REQ-C44、REQ-C27 第 1 点）; myPresence = 检查过、再写出的文本（05 REQ-P68）; pacePresence()

pacePresence():                                           // 也由节流定时器调用
  if !opened 或 hellos > 0 或 catchup ≠ null: return     // 在下一个 welcome 处理完时发（REQ-C27）
  if presenceTimer 已排定: return                         // 区间结束时发最新的状态
  wait = presenceAt + PRESENCE_INTERVAL_MS − now
  if wait > 0: presenceTimer = setTimeout(() => { presenceTimer = 无; pacePresence() }, wait); return
  presenceNow()

presenceNow():  取消 presenceTimer; presenceAt = now; send(presence{state: myPresence})
```

- 距上一次发送已满一个区间时，`setPresence` 立即发送。区间之内的调用只替换 `myPresence`，区间结束时发出最新的那个。所以每个区间至多一帧，最后设置的状态至多晚 `PRESENCE_INTERVAL_MS` 发出。`null`（离开）同样处理。
- `welcome` 处理完时（REQ-C16 的 `caughtUp`、REQ-C17）照旧发送非 `null` 的 `myPresence`，不看区间，并从那时重新开始区间。
- 连接断开、被放弃，以及 `close()` 时，节流定时器被取消（`forgetConnection`，§5.3）；下一个 `welcome` 发最新的状态。

和服务端的上限对照：一个连接已交来、尚未处理完的帧至多 `maxPendingFrames`（默认 1 024，06 REQ-S40）。服务端不读一个连接、也不给它发任何东西时，会话的心跳在它收到最后一帧之后至多 75 s 放弃这个连接（REQ-C11：每 15 s 一次 `tick`，`ping` 45 s 没有回音）。这 75 s 里会话至多发出 ⌊75 000 / 100⌋ + 1 = 751 个 `presence`，加上 1 个 `ping`（`pingAt` 未清除时不发新的）、至多 1 个 `submit`（同一时刻至多一个在途变更集，重发只在新的连接上）和 1 个 `hello`，共 754 个，低于 1 024。等待 `welcome` 时（`hellos > 0`）不发 `presence`。测试让服务端什么也不读、什么也不回，会话每毫秒设一次 presence：连接在 t = 75 000 ms 被放弃，其间发出 750 个 `presence` 和 1 个 `ping`，共 751 帧；把它们一次交给 Hub，全部被处理，没有 `error`。这个上限的前提是定时器按时触发，并且会话什么也收不到；不满足时见 LIM-36。

> 依据：`setPresence` 曾不限频，应用通常在每次鼠标移动时调用它，每次都是一帧。服务端暂停读取一个连接时（06 REQ-S41），或客户端的网络停顿之后一次送达时，一个 64 KiB 的数据块里可以有一千多个 `presence` 帧，超过 `maxPendingFrames`，服务端以 `PROTOCOL` 关闭连接；会话的下一个 `hello` 于是要快照，未确认的修改被丢弃并报告（第四轮存储评审的疑点 Q3，见 [处置记录](../reviews/2026-12-07-r4-triage-storage.md) §3；收尾修正之后 `serveWebSocket` 把一次读到的帧一个一个交来，这样的数据块不再使它关闭连接，06 REQ-S41）。节流放在发送的一端：中间的状态反正会被下一个覆盖，服务端和别的客户端只需要最新的。

在画布上绘制他人的选区属于 UI 集成层，不在本包内。

## 11. 停止与撤销

**REQ-C29 停止**：

```
close():
  if phase = closed 或 stopping: return {discarded: [], uncertain: []}
  stopping = true                                                      // REQ-C57：flush(true) 里的 close() 什么也不报告
  lost = unconfirmed(); shut(); return lost                            // shut 先置 closed，再有人调用 close() 什么也不报告

fatal(code, msg, known?):                           // VERSION、AUTH、NOT_FOUND、CLIENT_ID、LOAD_FAILED
  if phase = closed 或 stopping: return
  stopping = true; lost = known ?? unconfirmed(); inflight = null; buffer = []   // stopping 在 flush 之前（REQ-C57）
  发 error{code, msg, fatal: true}
  shut()                                             // 抛出时（宿主的栈用尽）不报告：这一步的末尾做完 shut，lost 欠给下一次 close()（REQ-C65、REQ-C85，第十八轮）；stopped 不欠（REQ-C89，第二十三轮）
  发 stopped{code, ...lost}                          // 当场（REQ-C58）；lost 到 stopped 的第一个监听器被调用为止是会话欠着的（REQ-C85，第十八轮）

unconfirmed():
  local = editor.flush()（抛异常 → []）                // 第一次加载之前也取（REQ-C25 第 3 点，R3P-11）
  f = inflight; sent = f ≠ null 且 f.wired 且 !f.refused
  u = untold ?? {discarded: [], uncertain: []}; untold = null      // 快照 welcome 取出、还没有报告的（REQ-C51）
  return { discarded: u.discarded ⧺ (f ≠ null 且 !sent ? f.ops : []) ⧺ buffer ⧺ local,
           uncertain: u.uncertain ⧺ (sent ? f.ops : []) }

shut(): setPhase('closed'); 取消 reconnectTimer、resyncTimer、tickTimer
        dropWire(false)（放弃连接，不重连；其中的 forgetConnection 取消 sliceTimer、presenceTimer，
                       未完成的补发和等待的帧随之作废，REQ-C40）
        最后退订编辑器的 onDirty 与 onRefused（REQ-C47）：try 退订 onDirty finally 退订 onRefused（REQ-C55）
```

此后会话不再发送、不再处理任何东西。停止时会话无法再向服务端求证，所以已交出且未被拒绝的在途变更集列入 `uncertain`。未确认的修改只被报告一次：致命错误取出它们之前置 `stopping`（REQ-C57），取出之后清空 `inflight`、`buffer`（编辑器的修改已由 `flush` 交出），再发 `error` 事件，所以在它的监听器里调用的 `close()` 返回空的 `Lost`，也不再向编辑器要（一个失败了的编辑器每次 `flush` 都抛出同一个带 `captured` 的异常，再要一次就把它们报告两遍，R6P-B3），同一批修改只在 `stopped` 里报告（INV-10）；`close()` 自己在任何监听器听到之前就置 `closed`。

> 依据：曾在 `shut()` 之前不清空：致命错误的 `error` 监听器里调用 `close()`（应用在出错时关掉会话，很自然），`close()` 看到的阶段还不是 `closed`，又报告了一遍同样的修改，应用把它们当作两批丢失（R5P-B2）。`LOAD_FAILED` 带上快照处理时已经算好的两个列表（REQ-C17）。

> 依据：`close()` 与致命错误曾不报告未确认的修改：离线期间做了修改、重连时 token 已过期 → `AUTH` → 修改仍显示在编辑器里，却永远不会被提交，也不出现在任何事件里（R2P-4）。

**REQ-C55 退订放在最后**（第七轮评审的疑点 QB3）：`shut()` 先置 `closed`、取消定时器、放弃连接，最后才调用编辑器给的退订函数；`onDirty` 的退订抛出时 `onRefused` 的照样退订。编辑器的退订函数按 REQ-C5 不抛出；一个抛出的（违反契约的）编辑器，第十轮起（REQ-C65，05 REQ-P51 的 `quietly`）异常不传出：`close()` 照样返回未确认的修改（之前它抛出，返回值随之丢失，10 LIM-75），两个退订都被调用，它们返回的 thenable 的拒绝也被吞掉；致命错误照样发出 `stopped`。第十八轮（评审 R18P-B2、R18P-B8）：`shut()` 自己在调用处或在它里面的调用上（三个 `clearTimeout`、`dropWire`）耗尽宿主的栈而抛出时，`shut()` 没有做完：它做完最后一句才记下做完了（`shutDone`），这一步的末尾（REQ-C68 的 `drain`，在做任何等着的事之前）看到 `stopping` 而 `shut()` 没有做完，就再做一次、整个做（每一部分做两次都无妨：阶段只设一次，清过的定时器再清一次，连接与两个退订函数在放开之前已从字段里拿走）；这次停止不发出 `stopped`，它的修改欠给下一次 `close()`（REQ-C85）。之前致命错误的 `shut()` 在调用处抛出时会话停在 `resyncing`（REQ-C65），在里面抛出时阶段读作 `closed`，而一个连接、房间里的一个成员与编辑器上的一个登记留着，没有谁再调用它；`close()` 里的 `shut()` 也一样（评审 B 的 `p25-shut-inner`，`session.r18.test.ts` 的 "R18P-B8"）。第十九轮（评审 R19P-B3，10 LIM-105）：`shut()` 的三个 `clearTimeout` 与已关闭的会话的 `clear` 的 `clearTimeout` 经 `clearClosed`（`attempt`）调用，抛出的被忽略：一个一直抛出的时钟的 `clearTimeout` 曾使 `shut()` 永远做不完，这一步的末尾又在之后的每一步重做它并让异常传出，于是已关闭的会话之后的每一次调用都抛出（传输送来的迟到的帧与 `close` 也是），`close()` 从不返回修改（评审 B 的 `p4-clear-throws.mjs`：之后的 17 次调用 17 次抛出；第十八轮之前的代码通过）。现在 `shut()` 一次做完，`close()` 返回修改，致命错误发出 `stopped`。只有 `RangeError`（栈可能耗尽了，05 REQ-P51 分不出）在停止自己的 `shut()` 与这一步的末尾重做的那一次里照旧传出，由这一步的末尾（之后由下一次调用）从较浅的帧整个重做；第三次起也忽略（`RESHUTS`），所以一个每次都抛出 `RangeError` 的时钟至多使一次调用抛出。第一版的修复连 `RangeError` 也忽略：`shut()` 在同样的深度上接着做，编辑器的退订在那里也耗尽栈，`quietly` 把它当作退订自己抛出，登记就永远留着（B 的混沌批 `c8` 在第一版上 1 500 个世界里 6 个 "closed but the editor still holds registrations"，B 在第十九轮的代码上是 0 个）（`session.r19.test.ts` 的 "R19P-B3" 三条）。

**REQ-C57 编辑器在交出修改时调用 `close()`**（第八轮评审的疑点 QB5，08 INV-10）：`close()` 与致命错误在调用编辑器的 `flush(true)` 之前就记下"正在停止"（`stopping`）；编辑器在这次 `flush` 里调用 `close()`（REQ-C5 没有列出编辑器调用会话，这是契约之外的编辑器）时，里面的 `close()` 什么也不报告（`{discarded: [], uncertain: []}`），未确认的修改只由外面的 `close()` 的返回值或 `stopped` 报告一次。

> 依据（QB5）："正在停止"曾在取走未确认的修改之后才记下（致命错误），`close()` 根本不记（它在 `shut()` 之后才是 `closed`）。在 `flush(true)` 里调用 `close()` 的编辑器得到在途变更集与缓冲里的修改，外面的 `close()` 或 `stopped` 又报告一遍：每个修改报告两次（`session.protocol.r8.test.ts` 的 "REQ-C57"）。`ModelEditor` 与 `UniverEditor` 都不在 `flush` 里调用会话。

**REQ-C58 编辑器在会话要的任何 `flush`、`load`、`apply` 里停止会话**（第九轮评审 R9P-B1，08 INV-10）：REQ-C57 之外，会话在 `pump`、远端条目之前（§6.4）、核对（REQ-C20）、快照 `welcome`（REQ-C17）调用编辑器的 `flush`，都经过同一处（`flushEditor`）：`stopping` 或 `closed` 时不再调用编辑器；编辑器在里面使会话停止（它自己的 `close()`、它在里面报告拒绝时 `refused` 监听器的 `close()`）时，这次 `flush` 交出的修改（抛出时，它的 `captured`）不丢：会话在这次 `flush` 返回或抛出之后发一个 `stopped`（`code: 'CLOSED'`，只有这次交出的；没有就不发）。REQ-C68 之后 `flush` 里能使会话停止的只有 `close()`：当场送到的帧（包括致命帧）排在这一步之后，编辑器在里面调用的 `pump()`、`tick()` 也在这一步之后做，所以这样的 `flush` 不会套在另一次会话要的 `flush` 里（第十二轮，评审 B 的疑点 QB4 与变异体 S20、S21、S28：原来的调用计数 `flushing`、"最外层的 `flush` 返回之后"、致命错误在 `flush` 里时晚一步报告的那一支走不到，删去；致命错误照常当场报告，REQ-C29）。此后调用的地方什么也不做，不再调用编辑器（不 `apply`、不 `load`）。快照 `welcome` 在 `editor.load` 之前就把取出的修改记为未报告（`untold`）并清空 `inflight`、`buffer`，所以 `load` 里的 `close()` 或致命错误报告它们（REQ-C51 第 1 点），`load` 之后会话看到自己已停止就到此为止；`load` 抛出而会话已停止时不再 `LOAD_FAILED`。远端条目的 `apply` 里停止时同样到此为止。会话停止之后的 `flush`、`apply`、`load` 是编辑器在自己的调用里做的，不是会话要的。

> 依据（R9P-B1）：REQ-C57 只处理了 `close()` 与致命错误自己的 `flush(true)`。`pump`、远端条目、核对、快照 `welcome` 的 `flush` 里 `close()`（或致命帧当场到达）时，这次 `flush` 交出的修改既不在历史里也不被报告（评审 B 的 `a1`：`m_p: history 0, discarded 0, uncertain 0`）；`load` 里也一样（快照 `welcome` 取出的修改只在局部变量里），而钩子在编辑器做事之前时，会话在 `close()` 之后照样调用 `apply`、`load`。`session.protocol.r9.test.ts` 的矩阵（五处 × 钩子在前、在后 × `close()`、致命帧，加上 `refused` 的监听器、`apply` 与 `load` 里，共 34 个），改前 22 个失败；另两条是变异体存活之后补的：停止开始之后（致命错误的监听器里调用 `pump()`，阶段还不是 `closed`）不再调用编辑器的 `flush`，`flush` 里 `close()` 之后抛出的编辑器交出的 `captured` 被报告。本库的两个编辑器都不在 `flush` 里调用会话；`UniverEditor` 在微任务里报告拒绝（04）。

**REQ-C62 编辑器抛出的不一定是 `Error`**（第九轮评审 R9P-B6，05 REQ-P46）：会话把编辑器抛出的值写进 `resync` 的 `detail`、`error` 的 `msg` 时用 `reasonOf`：`throw undefined`、`throw null`、字符串、没有原型的对象与 `Error` 一样：`flush` 失败以 `capture-failed` 重新同步、`apply` 失败以 `apply-failed`，快照的 `load` 失败以 `LOAD_FAILED` 停止，没有异常传出。

> 依据（R9P-B6）：读 `(e as Error).message` 在 `catch` 里又抛出 `TypeError`，它传到处理消息的外层，会话以 `protocol` 重新同步：`load` 失败的会话不停止，不停地要快照（评审 B 的 `k2b`）。

> 依据（QB3）：退订曾在置 `closed` 之后、取消定时器之前：抛出的退订函数让定时器和连接留了下来，一个 `closed` 的会话还在重连、发心跳。

**REQ-C63 `token` 函数抛出**（第十轮评审 R10P-B1）：`token` 是函数、发 `hello` 时它抛出（任何值），这次连接失败：会话发出 `error` 事件 `{code: 'TOKEN_FAILED', msg, fatal: false}`（`msg` 用 `reasonOf` 写出它抛出的值），放弃这个连接（计入 `attempts`），下一次尝试按退避（REQ-C61），再调用 `token` 函数。它一直抛出时会话一直按退避尝试，每次一个事件，不停止（没有终止状态：令牌的来源可能恢复）；恢复之后的第一个 `hello` 正常。函数返回 thenable 时它的拒绝有处理（05 REQ-P51），这个值本身不是字符串，照 REQ-C43 以 `AUTH` 停止。

> 依据（R10P-B1）：抛出的异常从传输的 `open` 处理函数传出（浏览器里成为未捕获的异常，`ws` 的事件处理里同样），这次连接没有 `hello`，会话之后发出的第一个帧是 `ping`，服务端以 `PROTOCOL` 关闭连接；会话再连，再抛出。评审 B 的 `b1-callbacks-throw`、`b1d-cycle`。

**REQ-C64 `connect` 抛出或没有给出 `Wire`**（第十轮评审 R10P-B1）：会话调用 `connect` 经 05 REQ-P51 的 `attempt`，把它返回的值当作 `Wire` 读：`send`、`close` 各读一次（05 REQ-P50），都是函数才是 `Wire`；以后以它为 `this` 调用它们，它们返回的 thenable 的拒绝有处理。`connect` 抛出或返回的不是 `Wire`（`null`、`send` 不是函数的对象、promise……；promise 的拒绝有处理）时：(1) 在 `start()` 里的第一次：`start()` 抛出 `connect` 抛出的值（没有抛出时是说明原因的 `TypeError`），会话回到没有开始的样子：编辑器的订阅已退订、没有定时器，可以再调用 `start()`（REQ-C30 第 2 点）；(2) 以后的一次：这次连接失败，如同一个立刻关闭的连接：`error` 事件 `{code: 'CONNECT_FAILED', fatal: false}`，下一次按退避。

> 依据（R10P-B1）：`connect` 在重连的定时器里抛出时异常从定时器传出，会话再也不尝试（阶段停在 `connecting`），返回的不是 `Wire` 时会话在第一次发送时抛出。

**REQ-C65 编辑器给的值**（第十轮评审 R10P-B2、R10P-B6，05 REQ-P50、REQ-P51）：会话读编辑器给的值都经过 05 的那几个函数：`flush` 的返回值按 `arrayFrom` 复制（至多 `MAX_FLUSH_OPS` 个元素，05 REQ-P54）、逐个按 REQ-C71 取进会话自己的副本：不是数组时当作一次什么也没交出的失败的 `flush`（REQ-C42；第十九轮起它若是 thenable，它的 `then` 在这一步的末尾才按 05 REQ-P57 的规则调用，在快照 `welcome` 的装载之后，被拒绝的元素也一样，05 REQ-P60、10 LIM-183），有不是 op 的元素时见 REQ-C69；它抛出的值的 `captured` 按 `memberOf` 与 `arrayFrom` 读一次（REQ-C42）；`digest` 抛出或给的不是字符串时以 `capture-failed` 重新同步（核对的结论说不出，按不同处理，受 REQ-C3 限速；一直这样、或失败在 `load` 之后仍不清除的编辑器使会话永远重新装载，每个带摘要的 `pong` 或 `check` 至多一次（REQ-C20：文档里只有这个会话时至多每个心跳 `PING_INTERVAL_MS` 15 s 一次，有别的成员时还有它们的 `pong` 引起的 `check`，第二轮规范评审 SR2-B1）：没有修改被确认时最初几次相隔 15–18 s、退避之后约 30 s，有修改被确认时（每个确认把 REQ-C3 的计数清零）独自一人每 14–16 s 一次、另有成员时更频繁，每次报告，会话自己不停，由宿主决定：频率与界见 10 LIM-111，第十一轮的疑点 QB2、QB6，第十二轮评审 R12P-B7）；拒绝（REQ-C47）的成员各读一次；`onDirty`、`onRefused` 返回的退订函数、`apply`、`load` 返回的 thenable 的拒绝有处理；退订函数抛出的不传出（REQ-C55）。`close()` 无论编辑器怎样失败都停下会话（阶段 `closed`、没有定时器、没有连接）并返回未确认的修改。一次停止（`close()` 或致命错误）在路上抛出（宿主的栈用尽，10 LIM-182）时会话照样停下：第十八轮（评审 R18P-B2）起由这一步的末尾做完（REQ-C55），处理帧的保护在会话 `stopping` 时不再把异常当作帧的问题重新同步，而是结束这一步（这一步抛出的第二十八轮起不再传进传输的处理函数，REQ-C107）；之前致命错误的 `shut()` 在调用处抛出时，保护重新同步，会话停在 `resyncing` 与 `stopping`，宿主的 `close()` 关不掉它（`repay` 没有欠着的就直接返回），连接与编辑器上的登记一直留着（评审 B 的 `p3-zombie-emul`；`session.r18.test.ts` 的 "R18P-B2"）。粘滞地失败的编辑器在失败的 `flush` 里停止会话（它自己的 `close()`）时，每个修改报告一次（REQ-C42、REQ-C58，08 INV-10）。INV-10 对这里放进来的每个编辑器成立，例外只有 REQ-C69 列出的两种（10 LIM-108、LIM-109）。

> 依据（R10P-B2、R10P-B6）：编辑器抛出一个读 `captured` 会抛出的值（撤销的代理、抛出的 getter）时，`close()` 抛出、`stopping` 卡在真，会话停不下来；致命帧停不了会话；先停止再抛出时 `stopped` 事件丢失，未确认的修改没有任何报告。粘滞的失败在失败的 `flush` 里停止会话时，`close()` 自己的 `flush(true)` 取到同一个 `captured`，外面的失败又取一次：同一批修改报告两次（评审 B 的混沌基准 1 341 次里 159 次）。

**REQ-C66 随机源与生成器**（第十轮评审 R10P-B3 与疑点 QB）：`random` 每次调用经 `attempt`，给的不是 0 到 1 之间（含两端）的数、或抛出时当作 0.5，所以退避的延迟总是 REQ-C61 量过的范围里的数（之前 NaN 使每个延迟都是 NaN，定时器把它当作 1 ms：约每秒 770 次尝试，下限之下）。`newKey` 给的必须是 id（05 §2：1 到 `MAX_ID_LENGTH` 个字符的字符串），`firstSeq` 给的必须是小于 2^52 的非负整数；它们抛出、给的不是这些（或是 promise，拒绝有处理）时，构造抛出说明是哪一个的 `RangeError`，换密钥时（§9）以 `CLIENT_ID` 停止，像 REQ-C36 那样。默认的 `newKey` 读随机源都经 05 REQ-P50、REQ-P51：`crypto.getRandomValues`（读它被交给的数组）、`crypto.randomUUID`、`Math.random`，抛出或给不出的来源跳过（`Math.random` 每次给同一个数时也算给不出）；都没有时用时钟（`Date.now`、`performance.now`）与进程内的计数造一个密钥：在本进程里唯一，与别的进程的只在时钟不同时不同，不是秘密（10 LIM-104），`new Session` 不因此抛出。每个默认密钥都带这个计数（REQ-C70）。

**REQ-C69 编辑器交出的每个修改都有交代**（第十一轮评审 R11P-B2、R11P-B7，08 INV-10）：
1. `flush` 返回的数组（至多 `MAX_FLUSH_OPS` = ⌊`MAX_TRANSFORM_WORK` / `PAIR_WORK`⌋ = 2 500 000 个元素：一个远端操作在预算之内至多能对着转换的本地操作数，更长的缓冲在下一个远端条目处也会以 `too-much-work` 重新同步，REQ-C35；05 REQ-P54）的元素逐个按 REQ-C71 取进会话自己的副本（文本读回、02 的 `validateOp` 检查）。取到的 op 是这次交出的修改。取不进来的元素（不是 op、读它抛出、写不出文本）不是任何人能发送或报告的修改：丢掉，计入原因，告诉宿主（REQ-C71）。有这样的元素时这次 `flush` 失败（`capture-failed`，`detail` 写明 `K of N elements` 与第一个的原因，REQ-C42），交出的合法 op 进入 `buffer`，与它一起由快照 `welcome` 的 `discarded`（或停止）报告；停止时的最后一次 `flush`（REQ-C57）的合法 op 照常计入 `Lost.discarded`。
2. 抛出的值的 `captured`（REQ-C42）同样逐个取，取到的 op 在失败的这一处进入 `buffer`（不等下一次 `flush` 再抛出：一次不粘滞的失败之后，快照 `welcome` 的 `flush(true)` 什么也没交出时，它捕获的修改原来没人报告），不是 op 的计入原因。
3. `captured` 里的修改不重复取，两层：(a) 按位置：会话为每个抛出的值（失败）记下已经取了它的 `captured` 的前几个元素，再读到同一个失败时只取后面的；记录在每次 `editor.load` 返回之后清空（04 REQ-AD59 的失败在 `load` 时结束，之后再抛出的是新的失败；第十三轮之前是在它之前，`load` 里的 `close()` 因此把同一个修改取了两次，REQ-C74）。所以粘滞的失败每次抛出同一个值（04 REQ-AD59），无论它的 `captured` 每次是同一个数组、还是 getter 每次给的新副本（里面的 op 也是新对象：第十二轮评审 R12P-B2，之前只按 op 的同一性，同一修改报告两次），每个修改只取一次。(b) 按 op 对象的同一性：会话的一生里每个 op 对象只取一次，无论它在哪个数组里、读到几次：每次 `flush` 抛出一个带同样 op 的新异常、同一个数组在 `load` 之后清空又装进下一次失败的修改，每个修改都恰好报告一次。同一次读到的数组里出现两次的同一个对象算两个修改。第十六轮（评审 R16P-B1）：(b) 数的是次数，不是有没有：会话为每个 op 对象记下已经取了几次，一次读里它出现 k 次时取到 k 次为止，所以一个对象取的次数是读到它最多的那一次读里它出现的次数（`[x, x]` 两个修改，`[x, other, x, x]` 四个；同一个失败又读到 `[x, x]` 时不再取；从 `[x]` 长成 `[x, x]` 时取第二个）。之前只问"取过没有"，`[x, x]` 的第二个修改既不提交也不报告（评审 B 的 `p1-captured-repeat`），与上一句相反。`session.r16.test.ts` 的 "R16P-B1"。

REQ-C65 放进来的编辑器里只有两种做不到：把同一个 op 对象放进两次失败的 `captured` 的，或者在两次 `load` 之间改换同一个失败的 `captured` 的内容而不是在后面添加的（后来的那个修改不被报告，10 LIM-108），与一次交出多于 `MAX_FLUSH_OPS` 个修改的（这些修改都不被报告，LIM-109）。

> 依据（R11P-B2、R11P-B7）：按数组的同一性去重时，重用一个 `captured` 数组（`load` 时清空）的编辑器第二次失败的修改没有任何报告，每次给一个新副本的被报告两次（评审 B 的 `a3`）；`flush` 的结果里有一个不是 op 的元素时，整个结果当作没有 `captured` 的失败，其中合法的修改既不提交也不报告（`a4`）。把不是 op 的元素也报告出去不行：应用拿到的是一个它自己也用不了的值，而 `Lost` 说的是 op。

**REQ-C70 默认的密钥在一个进程里互不相同**（第十一轮评审 R11P-B5、R11P-B6）：默认的 `newKey` 调用随机源都经 05 REQ-P55 的 `unawaited`：`async` 的 `getRandomValues`、`randomUUID`、`Math.random` 返回的 promise 的拒绝有处理，这样的源当作没给出（它没有填数组，promise 不是 id，也不是数）。它造的每个密钥以 `.` 加本进程已造的默认密钥的个数结尾，所以一个进程里两个会话的默认密钥总是不同，无论随机源给什么。这个计数记在 `globalThis` 的 `Symbol.for('@univer-collab/client: default keys made')` 下，进程里会话模块的每一份（两个打包、两个版本）共用它（第十二轮评审 R12P-B8：之前是模块的一个变量，两份各自从 1 数，常数的随机源下两份给出同一个密钥）；`globalThis` 写不进（冻结的）时用这一份自己的计数（10 LIM-104）；`randomUUID` 给的只在是至多 64 个字符的 id 时用（为计数留出 `MAX_ID_LENGTH` 里的位置）。不同进程之间只在随机源给的不同时不同（10 LIM-104）。

> 依据（R11P-B5、R11P-B6）：`async` 的随机源留下没人处理的拒绝，Node 默认因此结束进程；常数的 `randomUUID`、填 7 的 `getRandomValues` 使一个进程里 20 个会话得到同一个密钥，同一个 client id 的连接互相顶替（05 REQ-P24 的 `REPLACED`），每个会话的修改都在别人的连接上被当作重发（`session.r11.test.ts`）。

**REQ-C71 编辑器交出的修改在交出时取进会话自己的副本，取不进来的告诉宿主**（第十二轮评审 R12P-B4，08 INV-10）：会话取编辑器交出的每个元素（`flush` 的结果的、失败的 `captured` 的，REQ-C69）时，用 `JSON.stringify` 写出它的文本（线上本来就传文本，05 §3），按 05 REQ-P58 读回（`parseWritten`，REQ-C73；第十二轮是 `JSON.parse`），用 02 的 `validateOp` 检查读回的副本；写出抛出、写不出字符串、文本读不回、检查不通过的不是 op（原因：`reading it threw …`、`it has no JSON text`、`its text has a key with a backslash (02 REQ-M41)` 与 `its text is not read back as written`、`validateOp` 的原因）。此后会话只读这个副本，再也不读编辑器的那个值：`takeBatch`、发送、转换、报告（`resync`、`stopped`、`close()` 的 `Lost`）都是副本。检查的是副本，不是原值：原值里文本写不出原样的（`NaN`、`±Infinity`、`-0`、访问器、不可枚举的成员、隐藏的 `toJSON`，02 REQ-M43 拒绝的那些）按文本写出的样子检查（`null`、`0`、读到的那一次的值、`toJSON` 给的）：那个样子合法就取（`-0` 成了 `0`），不合法照样不取（`NaN` 成了 `null`，在要数的地方不合法）。守 04 的编辑器交出之前自己检查过原值（`ModelEditor` 的 `local`，04 REQ-AD62），不守的编辑器自己留着的与发出的不同：确认的哈希比较的是两端的副本，发现不了；由摘要的核对发现（REQ-C20：只在会话 `live`、没有在途也没有缓冲、`flush` 什么也没交出时比较编辑器的摘要），以 `diverged` 重新同步，与说谎的 `Proxy` 相同（10 LIM-82；第十三轮评审 R13P-B4 改正：这里曾说由确认的哈希发现）。编辑器交出的东西有会话取不进来的（取不进来的元素；读不了或不是数组的 `captured`；不是数组或太长的 `flush` 结果）时，会话在发现它的那一步的最后（REQ-C68，排队的之前；停止时在停止自己的最后一次 `flush` 之后、`closed` 与 `stopped` 之前，REQ-C84）发出 `error` 事件 `{code: 'CAPTURE_FAILED', msg, fatal: false}`：`msg` 写明第一处的原因，同一步里更多的写明个数。这样的元素原来就不进 `Lost`（REQ-C69 第 1 点），现在宿主对每一处总被告诉一次（每个交出的 `flush` 结果一次；一个失败一次，粘滞的失败在 `load` 之前被几步遇到也是一次，REQ-C75）：之前只有快照 `welcome` 的 `capture-failed` 重新同步说起它，会话在那之前 `close()` 时什么也不说。第十九轮（评审 R19P-B1，10 LIM-182 (2)）：复制在 `attempt` 里接住的 `RangeError`（写出的、检查的，读回的由 05 REQ-P66 的 `fault` 带来）可能是宿主的栈用尽，不是这个元素不合格，`attempt` 分不出两者（05 REQ-P51）；`validateOp` 对会话自己读回的副本答的 `UNREADABLE_OP` 也是（它从不抛出，02 REQ-M52，在它里面耗尽的栈成了这个答案；副本是从文本读出的普通数据，读它抛不出别的，除非宿主换了它调用的内建函数）。这样的元素不再立即算作不是 op：这次复制抛出那个 `RangeError`（第二十轮起只是栈用尽的那种，见本条最后），这次 `flush` 交出的东西整个留在 `handed` 里（REQ-C85：取过的标记与告诉过的随之退回），下一次 `flush` 或 `close()` 再复制（心跳的 `pump` 在新的栈上）；同一次 `flush` 至多这样重来两次（`RECOPIES`），第三次仍是 `RangeError` 时它才是不是 op 的元素，照旧以 CAPTURE_FAILED 告诉一次。是 op 的元素（`validateOp` 限它的深度，有效的至多约 58 层）在新的栈上复制得了；在任何栈上都耗尽的一个不会永远挡在 `handed` 的头上。每个修改仍恰好一笔账（08 INV-10）。之前一个合法的修改被当作不是 op：不送出、不报告，只在 CAPTURE_FAILED 的文字里（评审 B 的混沌批，宿主动作的 10 % 在真实的栈尽头、op 带宿主的 `toJSON`：`c8` 1 500 个世界里 164 个、`c10` 77 个这样的修改，`c12d` 211 个世界里 3 个世界 6 个；修改之后同样的 `c8`、`c12d` 里 0 个）。`session.r19.test.ts` 的 "R19P-B1"：`toJSON` 抛出一次、两次的 `RangeError`，两个修改各提交一次、什么也不告诉；心跳替宿主重来；三次时 CAPTURE_FAILED 一次、另一个修改报告一次；`close()` 里的最后一次 `flush` 也一样。第二十轮（评审 R20P-B1、R20P-B2，10 LIM-182 (1)、(2)）：只有栈用尽的 `RangeError` 才重来：这个 realm 的 `RangeError`，它自有的 `message` 数据属性（按描述符读，不运行宿主的 getter）以 `Maximum call stack size exceeded` 开头（V8 与 JavaScriptCore 的文字）；`UNREADABLE_OP` 的那种照旧。别的 `RangeError`（编辑器的 `toJSON` 抛出的 "Invalid array length"、太长的字符串的 "Invalid string length"、05 第二次读的 "nested deeper than 128 levels"，评审 B 的 QB2）与别的抛出一样，元素立即不是 op（第十八轮的路）。之前它们也被重来两次：`close()` 先两次抛出才交回修改，`pump()` 把它放出默认的 `schedule` 的微任务（未捕获的异常），快照的 `welcome` 被取了三次（两次重新同步），致命的停止既不发 `error`{fatal} 也不发 `stopped`（评审 B 的 p1、p2；`session.r20.test.ts`、`session.mock.r20.test.ts`）。选了按消息分（评审 B 的 (a)）而不是试一次栈（(b)：在接住的地方调用一个小的递归看它是否也耗尽）：探测本身在栈的尽头也会耗尽，答案取决于剩下多少栈，而消息是引擎自己写的、在 `RangeError` 上；代价是一个不用这些文字的引擎（SpiderMonkey 抛出 `InternalError: too much recursion`，不是 `RangeError`）走第十八轮的路：栈用尽的元素立即不是 op，照旧以 CAPTURE_FAILED 告诉一次（10 LIM-182 (2)）。宿主自己抛出一个带这段文字的 `RangeError` 时它被当作栈用尽，重来两次，第三次不是 op：与第十九轮一样，每个修改仍恰好一笔账（08 INV-10，REQ-C75）。第二十一轮（评审 R21P-B1、R21P-B2）：(1) **任何 realm 的**：认的是它的原型的自有 `name` 数据属性为 `"RangeError"`（每个 realm 的 `RangeError.prototype` 都有），不是 `instanceof`。V8 在栈耗尽的那个函数所属的 realm 里造这个 `RangeError`：编辑器的元素的 `toJSON` 是在 `vm` 上下文或 iframe 里造的时，它是那个 realm 的，之前不被认出，合法的修改第一次复制就不是 op、只在 CAPTURE_FAILED 的文字里（评审 B 的 p4-foreign-realm：121 个深度里 88–110 个；现在 0 个）。宿主的普通 `Error` 带同样的消息、`RangeError` 的子类、访问器或继承来的 `message` 都不是引擎的（B 的 k21；子类之前算，现在不算）。(2) **检查本身不会被误读**：第二十轮的检查是 `attempt` 里的一个箭头函数，第一次调用时才编译；在栈的尽头编译本身耗尽了栈，`attempt` 接住它，答案成了"不是栈"（评审 B 的 p4-own-cold：进程里第一次，121 个深度里 3 个，之后 0 个）。现在守着的部分里只有模块加载时取下的内建函数（`Object.getOwnPropertyDescriptor`、`Object.getPrototypeOf`、`String.prototype.startsWith`），读的是接住的值；会耗尽栈的部分（检查函数自己的进入、造 `OutOfStack`）在守着的部分之外，它们抛出的 `RangeError` 从这次复制里出去，与复制时耗尽栈一样（`handed` 留着整个 `flush`，REQ-C85，下一次 `flush` 或 `close()` 再复制）：检查自己耗尽了栈就当作栈用尽，从不当作"不是 op"。守着的部分里抛出的只能是宿主的（撤销的 `Proxy`、抛出的陷阱）：交给 `handled`，元素立即不是 op。`session.r21.test.ts`：B 的两个探针（真实的栈尽头 400–700 帧，本 realm 的与 `vm` 上下文的 `toJSON`，冷的在文件里最先跑），旧代码上冷的 2 个深度、另一个 realm 的 301 个丢修改，现在 0 个；另一个 realm 造的 `RangeError` 从 `toJSON` 抛出时与本 realm 的一样重来两次。所有路上每个修改仍恰好一笔账（08 INV-10），粘滞的失败照旧一次（REQ-C75）。第二十八轮（评审 A 的 R28P-A2、R28P-A4、R28P-A5）：(1) **会话自己造的栈用尽的 `RangeError` 也以 `STACK_OUT` 开头**：`validateOp` 对会话自己的副本答读不了（`UNREADABLE_OP`：栈在它里面耗尽）时会话造的 `RangeError` 的消息是 `Maximum call stack size exceeded (the copy could not be checked: …)`。宿主在一个元素的 `toJSON` 里调用的 `close()` 抛出它、它经 `JSON.stringify` 回到外层的复制时，`stackOut` 按同一条规则认出它，外层的复制放回（REQ-C85，REQ-C103 第 2 点）；之前它的消息是 `the copy could not be checked: …`，不被认出，那个合法的 op 当场是"不是操作"，会话已关闭、不告诉，不在任何账里（A 的 o1：宿主换掉的 `Object.keys` 抛出一次时确定；冷的真实栈 K = 150 时 91 个深度里 8 个）。选了 A 的一行（改消息），没有选记下会话自己造的错误（`WeakSet`）：认的规则只有一条，不加状态，也不在冷路径上加代码（`WeakSet` 的查询本身在栈尽头也可能耗尽，那又是一种）。审过会话造或再抛出栈用尽的错误的每一处：造的只有 `copyOf` 的这一处；再抛出的（`takeOp`、`copyHanded`、REQ-C89 与 REQ-C106 的、`shut` 的 `RESHUTS`）都原样抛出接住的那个（引擎的，或宿主的带这段文字的）；构造函数的 `RangeError`（选项不合格）不以这段文字开头，也不在复制里。(2) **原因在 `stackOut` 之后才写**：`copyOf` 读文本或检查时接住的值先经 `stackOut`，不是栈用尽才写原因（`reasonOf`，写宿主的值）。之前原因在 `stackOut` 之前、守着的部分之外写，在栈尽头写原因本身耗尽栈，抛出的 `RangeError` 不是 `OutOfStack`、不计入 `RECOPIES`（10 LIM-182 的冷的那一列）；元素的 `toJSON` 又调用 `tick()` 时 `drain` 在同一深度一直复制下去，宿主的 `pump()` 不返回（A 的 livelock：预热的进程 4 个里 4 个）。现在那里耗尽的从复制里出去、照样计数（REQ-C105），另有 REQ-C104 的界。`session.cold.p28.test.ts` 的 "R28P-A4"（子进程，冷与热，K = 150 与 1 000，每种 1 501 个深度，元素的 `toJSON` 调用 `tick()`，`toJSON` 的调用数到 `GUARD` 10 000 就停）：没有一个深度到 `GUARD`，宿主的下一次调用之前与之后每个修改一账；旧代码 K = 150 冷与热各有一个深度到 `GUARD`（10 002 次）、K = 1 000 有 400 个深度在下一次调用之前没有账。(3) `RECOPIES` 每步至多计一次（REQ-C105）。

> 依据（R12P-B4）：`validateOp` 接受、之后再读就抛出的 `Proxy` op（10 LIM-82 的一类）进入 `buffer`，`takeBatch` 在保护之外再读它：每次 `pump` 都在那里抛出，会话 `live` 却什么也不发、什么也不报告，直到远端条目、`close()` 或宿主自己发现（评审 B 的 `p6-poison-op`）。读失败的测试（`session.readfail.r12.test.ts`）：会话接受过的每个值（`flush` 与 `captured` 的 op、数组本身、抛出的失败、`digest`、`load`、`apply` 返回的、拒绝、选项、`Wire`、`token` 与 `schedule` 返回的）在第 n 次读时抛出（从此一直，或只那一次），n 从 1 扫到它在那条路上被读的次数，28 个（值 × 路）；旧代码上 17 个失败，改后全部通过，每个 op 在会话里被读 38 次而不是 286 次。代价：每个交出的 op 多一次文本往返（10 LIM-82）。

**REQ-C72 选项只在构造时读一次**（第十二轮评审 R12P-B6，疑点 QB2）：`new Session(opts)` 按固定的次序把 `opts` 的每个成员各读一次（`editor`、`limits`、`unit`、`token`、`connect`、`families`、`backoff`、`clock`、`random`、`schedule`、`newKey`、`firstSeq`），读到的就是会话一生里用的：之后改动 `opts`、或它的 getter 之后给别的值，会话都看不见；读时抛出的异常传给 `new Session` 的调用者（与 06 REQ-S128 的 Hub 相同）。第二十一轮（评审 B 的疑点 QB4）：撤销的 `Proxy` 或陷阱抛出的 `Proxy` 作为 `opts`、`limits`、`backoff` 也是这样：引擎或宿主的异常传给调用者，会话那时什么也没有开始。`families` 例外：它经 05 的 `familiesOf` 读（REQ-C53，05 REQ-P39 第二十一轮起经 `arrayFrom`），读时抛出的给出会话的 `RangeError`（`Session: families must be …`）。没有像 06 REQ-S55 那样为容器写消息：Hub 的选项来自部署的设置（字符串、`null`、数组是常见的错），会话的来自宿主的代码，它自己的对象抛出的就是它要看到的。函数成员照旧每次用时调用（`token` 是函数时每个 `hello` 调用它一次，REQ-C63），调用时以 `opts` 为 `this`（`token`、`connect`、`random`、`schedule`、`firstSeq`；第十三轮疑点 QB1 之前 `token`、`random`、`schedule` 以会话为 `this` 或不带 `this`；`newKey` 不带 `this`，与之前相同；`clock` 的方法以 `clock` 为 `this`）。所以会话在一生里留着 `opts` 这个对象（只作为这些调用的 `this`，不读它的成员；疑点 QB3：这是宿主自己的对象，它的函数本来就能读到它，留着它只多占它那么大的内存，不改变会话看到的任何东西）。所以每个 `hello` 带的 `unit`、`token` 是构造时检查过的（REQ-C43）。

> 依据（R12P-B6、QB2）：会话在每个 `hello` 里重读 `opts.unit`、`opts.token`：`token` 的 getter 在构造之后抛出时，异常传进传输的 `open` 处理函数或退避的定时器（评审 B 的 `p3-optgetters`）；构造之后改成的 `unit` 不经检查就发出，服务端拒绝每个 `hello`。

**REQ-C73 副本按帧的规则读回**（第十三轮评审 R13P-B1，05 REQ-P58）：REQ-C71 的文本由 `parseWritten` 读回：有解码后含反斜杠的键的文本在读之前就拒绝（02 REQ-M41：操作里本来就不能有；REQ-C60 的次序），所以被拒绝的操作不在客户端进程里建出 10 LIM-46 那个形状的对象；有反斜杠、引擎读错了的文本（进程里别的东西建过那个形状：宿主自己的 `JSON.parse`、对象字面量）逐个成员再读一次，所以键写成转义的合法修改照样取进来、以那个键提交（第十二轮之前也是这样）。编辑器交出的值仍只读一次（那一次 `JSON.stringify`）。代价：没有反斜杠的文本多一次 `includes`；有的，多一次扫描键、一次 `JSON.stringify` 与比较，被读错的再加一次逐个成员的读。本机线程 CPU（20 万格的一个 `cells.set`，五次里最少的）：没有反斜杠（546 万个字符）读回与 `JSON.parse` 相同（41.3 对 42.6 ms），一次 `pump()` 前后都是 365–366 ms（评审 B 的 `m1-intake-cost`）；每个值都有反斜杠（747 万个字符）多 31.7 ms；每格的自定义数据都有写成转义的键（910 万个字符）多 46.5 ms；同一个文本在有 LIM-46 那个形状的进程里多 160.2 ms（逐个成员再读；之前这样的修改被拒绝）。`session.r13.test.ts` 的 "R13P-B1"：每种情形在自己的子进程里（缺陷毒化整个进程，测试的工作进程不被毒化）。

> 依据（R13P-B1，评审 B 的 x1a、x1b）：REQ-C71 用 `JSON.parse` 读回。键含反斜杠、本来就被拒绝的操作也被解析，于是在客户端进程里建出 LIM-46 的形状（x1a）；在有这个形状的进程里，自定义数据的键写成 `"\n"`、`"\t"`、`"\""`、`"\u0001"` 的合法修改被读成先前那个键，副本被拒绝：修改既没有提交，也不在任何 `Lost` 里，只出现在一个原因写错的 `CAPTURE_FAILED`（`op must be plain JSON …`）里（x1b）。

**REQ-C74 失败取过的位置在编辑器载入之后才忘掉**（第十三轮评审 R13P-B2）：REQ-C69 第 3 点 (a) 的记录（每个失败的 `captured` 已经取了前几个）在快照 `welcome` 的 `editor.load` 返回之后才清空，不在它之前：失败在 `load` 时结束（04 REQ-AD59），`load` 之内它还是同一个失败。所以宿主在编辑器的 `load` 里调用 `close()`、粘滞的失败的 `captured` 每次给新副本时，这次 `welcome` 已经取了、报告为 `discarded` 的修改不再被 `close()` 取第二次、报告第二次（08 INV-10）。`session.r13.test.ts` 的 "R13P-B2"。

> 依据（R13P-B2，评审 B 的 x2）：记录在 `load` 之前清空时，`load` 里的 `close()` 最后一次 `flush` 遇到同一个失败，它的 `captured` 给出新副本，计数已经没了，同一个修改在 `welcome` 的 `discarded` 与 `close()` 的 `Lost` 里各报告一次。

**REQ-C75 读不了的失败只告诉一次**（第十三轮疑点 QB2）：一个失败的 `captured` 读不了（读时抛出，或不是至多 `MAX_FLUSH_OPS` 个元素的数组）时，会话在它第一次遇到这个失败（按抛出的值的同一性）时告诉宿主（`CAPTURE_FAILED`，REQ-C71），之后到编辑器载入之前再遇到不再告诉（粘滞的失败每次抛出同一个值，04 REQ-AD59：泵、快照 `welcome`、`close()` 各遇到一次，之前告诉三次）；载入之后同一个值再被抛出是新的失败，再告诉。REQ-C71 的"总被告诉一次"是每个失败一次，不是每步一次。

**REQ-C77 共享的计数不能用时不从头数**（第十三轮疑点 QB4，10 LIM-104）：REQ-C70 在 `globalThis` 上读到的不是可以接着数的数（不是 0 到 2^53 − 2 的整数：别人写的，或已经数到头）时，不把它当作没有（那样从 1 重新数，给出这个进程给过的密钥），改用这一份模块自己的计数，加上前缀 `m`，所以它不会等于共享的计数给出的任何一个。`session.r13.test.ts` 的 "QB4"：在 2^53 附近，这个进程的默认密钥仍与之前给出的不同。

**REQ-C78 选项关掉会话之后没有定时器**（第十四轮评审 R14P-B1，疑点 QB5；REQ-C51 第 3 点，10 LIM-75）：会话排定任何定时器（重连、退避的快照请求、心跳、在线状态的节流）都经同一个函数：会话已停止时不排定；排定之后（时钟的 `setTimeout` 返回之后）会话已停止时，立刻以 `clearTimeout` 取消它，不留下。所以排定的路上调用的选项（`random` 算退避、时钟的 `now`、`setTimeout`、`clearTimeout`）不论在第几次调用时调用 `close()`，`close()` 之后时钟里都没有会话的定时器；`setTimeout` 在交回句柄之前关掉会话时，那个句柄被取回（QB5）。`session.r14.test.ts` 的 "R14P-B1"：每个选项 × 它在一次运行里的每一次调用，在那里关掉会话，那一步之后时钟里没有会话的定时器。

> 依据（R14P-B1）：会话在调用选项之前看过是否已停止，选项在之后关掉它：`afterClose` 与 `resync` 照样排定重连或快照请求的定时器，一个停止了的会话留着活的定时器，无头进程不退出（评审 B 的 `g3` 列出这些地方；旧代码上表里 20 格留下定时器）。

**REQ-C79 一种请求在做之前取下**（第十四轮评审 R14P-B2，疑点 QB1；REQ-C68 第 1 点，REQ-C41）：一步结束之后做记下的 `pump`、`tick`、`setPresence` 时，每一种先取下它的标记再做，所以做它时（传输的 `send` 里、监听器里）又来的同一种请求在它之后再做一次。例外是 `pump` 在 `flush` 里自己引起的请求：一步之后做的 `pump` 在 `flush` 之后才取下它（它已包括在这次 `flush` 里），否则一个在每次 `flush` 里都要求 `pump` 的编辑器使它永远做下去；第十五轮（评审 R15P-B3）：一步里第一次这样取下的请求在这一步里再做一次（编辑器在 `flush` 里拿出修改之后又做的修改，同步的 `schedule` 在 `flush` 里就要求了 `pump`：之前它等下一次确认或 `pong`，评审 B 的探针 9 s），第二次起才取下不做，所以每步至多 `flush` 三次（只在 `flush` 只引起 `pump` 时；与别的请求互相引起时每一种至多 1 + `AFTERS` 次，REQ-C104 第二十九轮）；取下时也清掉"已安排"的标记（REQ-C67：之前它留着，之后每个修改都不再要求 `pump`）；一步里当场做的 `pump`（`pump()` 本身、确认之后的）在 `flush` 里引起的请求照旧在这一步之后做一次（编辑器拿出修改之后又做的修改由它送出，`session.r10.test.ts` 的 S07）。`session.r14.test.ts` 的 "R14P-B2"：在 `presence` 帧的 `send` 里设的状态在间隔结束时发出；`ping` 的 `send` 里要求的 `tick` 在它之后做；每次 `flush` 都要求 `pump` 的编辑器，一次 `pump()` `flush` 三次（它自己的，它的 `flush` 要求的那一次，与那一次的 `flush` 要求的再一次；第十四轮是两次；评审 B 的 C15，界在计数上，不靠测试超时）。`session.r15.test.ts` 的 "R15P-B3"：三种 `schedule`（同步、微任务、定时器）× 从监听器或步外 `pump()`，`flush` 里做的修改与之后的修改在假时间 0 ms 里送出（旧代码同步的 `schedule` 12 000 ms）；每次 `flush` 都说有修改、却没有在途的变更集时，之后一个修改自己的请求就把它送出。第二十八轮（评审 A 的 R28P-A1）：`tick` 原来没有 `pump` 的那种界，时钟的 `now()` 里调用 `tick()`（`tickNow` 每次读 `now()`）使它永远做下去；现在它与 `pump` 一样在这一步里再做一次、第二次起取下不做（`reticked`），三种合起来至多 `AFTERS` 个（REQ-C104）。

> 依据（R14P-B2）：`drain` 在 `pacePresence` 做完之后才清掉标记：在 `presence` 帧的 `send` 里调用的 `setPresence()` 被记下、永远不发，别人看到旧的状态 120 s、4 次提交之后仍是旧的；`tick` 与 `pump` 的标记同样清得晚（QB1）。

**REQ-C80 在线状态的检查有界**（第十四轮评审 B 的疑点 QB3，05 REQ-P63）：`setPresence(state)` 先以 `nestsDeeperThan(state, MAX_PRESENCE_DEPTH, limits.MAX_PRESENCE_CHARS + 1)` 查层数（`presence state is nested too deeply`），再以 `valuesMoreThan(state, limits.MAX_PRESENCE_CHARS)` 查要写的值的个数（多于上限时 `presence state is too large`：每个值至少写一个字符，这样的文本一定过长），然后才写文本、量它的长度（REQ-C44、REQ-C52）。所以宿主的、成员共用子对象的状态（2ⁿ 条路径、n + 1 个对象）在看过至多 2 × (上限 + 1) 个值之后被拒绝，不论它有多少条路径。第十五轮：(1) 评审 R15P-B5：第一次检查取成员时也受预算限制（05 REQ-P63），所以它读的成员与它的栈都至多上限 + 1 个，与状态有多宽无关：长度 2³² − 1 或 3 × 10⁷ 的稀疏数组之前使进程耗尽内存，现在当场以 `presence state is too large` 拒绝（`session.r15.test.ts` 的 "R15P-B5"，少于 200 ms；读的次数 ≤ 101，10⁶ 个成员也一样）。(2) 评审 R15P-B4：第一次检查按 `JSON.stringify` 写出的样子看状态（`written`）：带 `toJSON` 函数的对象是一个值，它自己的成员不走（成环指回编辑器、200 层深、有抛出的 getter 的都被接受，之前被拒绝而服务端收下它的文本）；它给出的由读回的文本的第二次检查查（REQ-C27 第 1 点）。(3) 评审 R15P-B6：数值的预算至少是 1（`valuesMoreThan(state, max(上限, 1))`）：`MAX_PRESENCE_CHARS` 为 0 时 `setPresence(null)` 被接受（REQ-C27 第 1 点不限 `null`），`{}`（两个字符）仍被拒绝。 第二十轮（评审 R20P-B3，05 REQ-P67）：(2) 之后 `toJSON` 给出的东西不再整个写出再量：文本由 `writtenWithin(state, max(上限, 1))` 写，它在写的时候数，文本肯定过长时立即停下（`presence state is too large`）。之前 `toJSON` 给出一个深 24 层的菱形要 1.3 s、537 MiB，一个 5 × 10^7 个元素的类型化数组 5.8 s、2.2 GiB 才被拒绝（评审 B 的 p5）；现在都在几毫秒之内（`session.r20.test.ts` 的 "R20P-B3"）。在上限之内的文本与之前写的相同（不多算），之后的检查照旧。没有选的：给 `toJSON` 一个例外（把它给的算作宿主的事）。第二十一轮：(4) 评审 R21P-A1：`writtenWithin` 也数键（05 REQ-P67）：成员共用、键很长的状态（10 层的菱形、两个 10⁵ 个字符的键）在几毫秒之内以 `presence state is too large` 拒绝，之前写出 2 × 10⁸ 个字符才拒绝，3 × 10⁵ 个字符的键时抛出引擎的 `RangeError: Invalid string length`；`JSON.stringify` 拒绝写的（`toJSON` 给出的环、BigInt）以 `presence state cannot be written as JSON: it holds a cycle or a BigInt` 拒绝，之前是引擎的 `TypeError`（没有 `toJSON` 的环照旧由第一次检查拒绝：`nested too deeply`）。包起来的 BigInt 仍是引擎的 `TypeError`（05 REQ-P67 (2)）。(5) 评审 R21P-B4：第二次检查（`valuesMoreThan`）也先看类型化数组的 `toJSON`（05 REQ-P65）：有自己的 `toJSON` 的是一个值，`Buffer` 照旧按元素算，10⁷ 字节当场拒绝。(6) 评审 R21P-B3（没有改，10 LIM-169）：`toJSON` 给出的对象里的 `Buffer` 由 Node 自己的 `toJSON` 展开之后才被数到：10⁸ 字节 2.25 s、1.49 GB 之后才拒绝。`session.r21.test.ts` 的 "R21P-A1, R21P-B4"。 第二十二轮（评审 R22P-B1，05 REQ-P67 的第二十二轮）：(7) `JSON.rawJSON` 给出的值（`JSON.stringify` 原样写出它的 `rawJSON` 文本；05 REQ-P63 的 `rawText` 按形状认它，只有这个形状的对象也先这样算，`writtenWithin` 在引擎走进它时改算成对象）按文本的长度算：`valuesMoreThan` 把它算作 `rawJSON.length` 个值，`writtenWithin` 数它的长度。之前两者都把它算作一个值、它的文本不数：评审 B 的 q1（一个 20 万个字符的这样的值被引用 2 000 次，共约 4 × 10⁸ 个字符）用 119 ms CPU、RSS 多 637 MiB 写出整段文本才拒绝，27 万个字符时抛出引擎的 `RangeError: Invalid string length`；现在都在 1 ms 内以 `presence state is too large` 拒绝。(8) 写的时候引擎抛出的 `RangeError`，它自有的 `message` 以 `Invalid string length` 开头（文本比引擎的字符串上限还长）时，也以 `presence state is too large` 拒绝（本条的拒绝，不是引擎的异常）；别的 `RangeError`（例如宿主 `toJSON` 的 `Invalid array length`）照旧传出。在上限之内的 `rawJSON` 文本由 REQ-C27 第 1 点的规范文本量（05 REQ-P68）。`session.r22.test.ts` 的 "R22P-B1" 与 `protocol.r22.test.ts`。

**REQ-C81 在别人的代码里关掉会话，每个修改照样恰好一个结果**（第十五轮评审 R15P-B1、R15P-B2，作为性质；08 INV-10，REQ-C51、REQ-C68、REQ-C78）：会话调用的每一处别人的代码（选项 `random`、`schedule`、`token`、`connect`、`newKey`、`firstSeq`；时钟的 `now`、`setTimeout`、`clearTimeout`；`Wire` 的 `send`、`close`；编辑器的 `flush`、`apply`、`load`、`digest`；每种事件的监听器），在会话的步里调用它的每一处，在它之前或之后调用 `close()`，在两种网络上（关闭之前写下的帧丢掉，或照样送到：`Net.lagCloses`），每个本地修改恰好被提交一次、或恰好被报告一次（`discarded` 的不被提交；`uncertain` 的可能被提交），从不既提交又报告为 `discarded`、从不两者都不，也不报告两次；`close()` 之后时钟里没有会话的定时器（REQ-C78）。为此：
1. 在途的变更集在会话读时钟之后才从队列里取出（R15P-B1）：时钟的 `now` 在 `pump` 盖时间戳时关掉会话，变更集还在队列里，`close()` 把它报告为 `discarded`；之前先取出、后读时钟，它在一个局部变量里，既不提交也不报告。
2. 变更集在调用 `Wire.send` 之前就算交了出去（`wired`，R15P-B2；REQ-C24）：`send` 写下帧之后调用的 `close()` 把它报告为 `uncertain`（送到了的网络会提交它）；之前在 `send` 返回之后才算，它被报告为 `discarded` 又被提交。`send` 抛出时（没有交出，§1 `Wire.send` 的契约）恢复成调用之前的样子：从没交出过的报告为 `discarded`。
`session.close.r15.test.ts`：30 行调用（`connect`、`setTimeout`、`Wire` 的两个方法与编辑器的 `flush`、`apply`、`load` 各分做事之前与之后）× 7 个场景（重连，带一个远端修改与两次断线的退避；重新同步；分片补发；在线状态；被替换；`refused`；致命的 `AUTH`）× 两种网络，在一行的第 K 次调用里（K 扫过这个场景的每一次，至多 120）关掉会话，按调用栈记下位置：1 908 个世界，1 488 次在别人的代码里关掉，30 行都走到，63 个（行，位置）格。旧代码 54 个问题（`dropping / reconnect / clock.now K=6 at Session.pumpNow: m_1 neither committed nor reported`；`delivering / reconnect / wire.send-after K=2 at Object.send < Session.send: m_1 committed AND reported discarded`），现在 0。`session.r15.test.ts` 的 "R15P-B2"：`send` 抛出之后 `close()` 报告 `discarded`。

**REQ-C84 在别人的代码里关掉会话，这一步到此为止**（第十六轮评审 R16P-B2，评审 B 的 `p3-after-close` (a)–(e)；REQ-C51、REQ-C81）：会话调用的任何一处别人的代码（REQ-C81 列出的那些，加上编辑器的 `onDirty`、`onRefused` 的登记）在里面调用 `close()` 时，会话从那一处回来就结束这一步：此后不发任何事件（`commit`、`presence`、`phase` 等，同一个事件的其余监听器也不再听到；`resync` 例外，见下），不再调用任何别人的代码（时钟、`random`、`newKey`、`firstSeq`、`schedule`、`connect`、传输、编辑器），不在编辑器上留下登记，也不留定时器；排着的（`pump`、`tick`、在线状态，REQ-C68）丢掉。只有 `close()` 自己与停止的报告（`stopped`、CAPTURE_FAILED，REQ-C71）在 `closed` 之前或当时发出。**第十七轮**（评审 B 的 R17P-B1）：`resync` 是快照 `welcome` 从队列里取走的修改的唯一报告（REQ-C51 第 1 点：它发出时这些修改已不是"未报告的"，之后的 `close()` 不再报告它们），所以发出它时在场的每个监听器都听到它，一个监听器在里面 `close()` 也不截断排在它后面的监听器（它们在 `closed` 之后听到，每个一次）；听完之后这一步照样到此为止（`welcome` 不再发在线状态、不再 `pump`）。之前只有关掉会话的那个监听器（和排在它前面的）知道丢了什么。也是第十七轮（R17P-B4）：`closed` 的会话不理会编辑器的通知：一个违反 04 REQ-AD14 的编辑器（`onDirty` 登记之后才抛出、或不给退订函数）在 `close()` 之后仍调用会话的回调时，会话什么也不调用（之前调用一次 `schedule` 选项，随后的 `pump` 什么也不做）。做法：每一处别人的代码返回之后会话看是否已停止，已停止就抛出一个只在会话自己的栈帧里走的哨兵，步（REQ-C68）接住它；它从不进入宿主的代码（宿主代码里的步，内联的那种，也接住它）。`connect` 里关掉时它给出的连接被关掉；`setTimeout` 里关掉时它给的定时器被取消；`start()` 的 `onDirty` 登记里关掉时两个登记都被退订（之前 `onRefused` 仍被登记，`onDirty` 的退订也丢了）。第二十二轮（评审 B 的疑点 QB1，混沌批的种子 1201192）：停止的 `shut()` 在放开连接之前抛出（栈在 `clearTimeout` 处耗尽，10 LIM-105 的 `RESHUTS`）时，连接留到这一步的末尾才放开；传输在那之前送来这个连接的 `open` 时，会话（`stopping` 或 `closed`）什么也不做：不调用令牌函数、不发 `hello`（之前调用了一次令牌函数，`halt` 才结束这一步）。`session.r22.test.ts` 的 "QB1"：时钟的 `clearTimeout` 两次抛出栈用尽的 `RangeError`，`close()` 抛出它，之后连接打开：令牌函数一次也没有被调用（旧代码 1 次）。第二十三轮（评审 B 的变异体 W17，它的 `p7-onopen-stopping`）：会话只是 `stopping`、还没有 `closed`（`shut()` 在设定阶段之前两次耗尽栈：停止的与这一步末尾的）时连接打开，也什么都不做，那一步的末尾把停止做完（REQ-C55；`session.r23.test.ts` 的 "W17"：令牌函数 0 次、阶段 `closed`、没有留下的连接）。之前：时钟的 `now` 里关掉之后会话照样发出 `commit {own}`、`presence`，`token` 里关掉之后它照样读时钟、`connect`，`newKey` 里关掉之后照样调用 `firstSeq`、`clearTimeout`。

> 依据（R16P-B2）：REQ-C81 只要求每个修改恰好一个结果；关掉之后的事件与调用不改变结果，但宿主在 `closed` 之后收到 `commit {own: true}`（那个修改在 `close()` 的返回值里是 `uncertain`，评审 B 的疑点 QB6），被关掉的会话又去连接、又在编辑器上登记，与 REQ-C51 的"到此为止"相反。`session.close.r15.test.ts` 的表加了两条判据（`closed` 之后没有事件、没有别人的代码被调用；编辑器上没有留下的登记）与两行（`editor.onDirty`、`editor.onRefused`），每个事件有第二个监听器：旧代码 1 964 个世界、1 516 次在别人的代码里关掉、32 行都走到，546 个问题（`clock.now: after closed: event commit`、`listener.presence: after closed: event presence (second listener)`、`token: after closed: clock.now`、`clock.now: after closed: connect`、`editor.onDirty: 2 registration(s) left on the editor of the closed session`、`newKey: after closed: firstSeq, clock.clearTimeout`），现在 0。第十六轮（评审 B 的疑点 QB7）：停止自己的最后一次 `flush` 交出的取不进来的东西（REQ-C71）在 `closed` 与 `stopped` 之前告诉宿主（`error` 的 `CAPTURE_FAILED`），之前在 `stopped` 之后、这一步的最后（`session.r16.test.ts` 的 "QB7"）。第十七轮：评审 B 的 R17P-B1（`p1-resync-listener-close`：`resync` 的第一个监听器 `close()`，第二个听到 `[]`，`close()` 也返回空：被丢弃的修改只有第一个监听器知道）。表的那张第二个监听器的判据把 REQ-C84 的字面写成了判据（"第一个关掉会话之后第二个不应被调用"），而报告是在关掉会话的那个监听器自己里面收集的，所以表里 INV-10 成立、对宿主的其余监听器不成立；`resync` 的第二个监听器的判据改为"听到第一个听到的每一次 `resync`，账目相同，各一次"，别的事件不变。旧代码上 12 个问题（`resync` 场景的 `listener.resync` 行，K = 1、2、3，两种网络，`close` 与 `close, throw` 两种行为），现在 0；`session.r17.test.ts` 的 "R17P-B1" 用快照 `welcome` 报告一个带标记的修改，关掉会话的监听器在前、在中间、在后（旧代码 `expected [ [ 'm_lost' ], [] ] to deeply equal [ [ 'm_lost' ], [ 'm_lost' ] ]`）。R17P-B5（评审 B 的变异体 B24：令牌函数之后的那次检查去掉时，令牌函数 `close()` 再抛出，会话在 `closed` 之后发出 `error` TOKEN_FAILED，项目里没有测试看见）：表的每一行只做"`close()`，然后返回"；现在合同之内可以抛出的宿主函数（选项、`Wire.send` 写出之前与 `Wire.close`、编辑器的 `flush`/`apply`/`load` 做事之前与 `digest`、每个监听器）的行再扫一遍"`close()`，然后抛出"，判据不变：2 848 个世界、2 120 次关掉、其中 604 次之后抛出，0 个问题；B24 下 40 个问题（`token K=1 at Session.sendHello: after closed: event error, event error (second listener)` 等），`session.r17.test.ts` 的 "R17P-B5" 也失败（`expected [ Array(2) ] to deeply equal [ 'phase:closed' ]`）。时钟（受信任，10 LIM-105）、做完事之后才抛出的（`send` 写出之后：§1.1；编辑器的 `flush` 取走修改之后：04 REQ-AD59）、编辑器的登记（`start()` 把它们抛出的传给调用者，REQ-C64）不在这一遍里。R17P-B4：`session.r17.test.ts` 的 "R17P-B4"，两种违反契约的 `onDirty`（旧代码 `expected [ 'schedule after close' ] to deeply equal []`）。

**REQ-C85 编辑器交出的东西从交出的那一刻起是会话的：复制时抛出（宿主的栈用尽）不丢**（第十七轮评审 R17P-B2；08 INV-10，REQ-C57、REQ-C71）：编辑器的 `flush` 返回（或抛出）的那一刻，它交出的东西（结果，或失败）在任何可能抛出的事之前放进会话自己的一个列表（`handed`），再复制（REQ-C71 的 `JSON.stringify`、05 REQ-P58 的读回、`validateOp`）；复制时它不在列表里（复制里宿主的代码，例如一个 op 的 `toJSON`，调用 `close()` 时不会再取它一次），复制完了才算取进来。复制抛出（宿主在栈几乎用尽时调用 `pump()`、`close()`，复制要的那几帧没有了：`RangeError`）时它放回列表的头上，复制标记为"取过"的（REQ-C69 第 3 点：按位置与按身份的计数，REQ-C75 的"读不出"）退回原样，在 `capturedOf` 返回之后才抛出（写失败的原因时）的也一样，告诉宿主的（REQ-C71 的 CAPTURE_FAILED）也退回，记下等这一步末尾按 05 REQ-P57 的规则处理的被拒绝的值（第十九轮，R19P-B5，05 REQ-P60）也拿回（再复制时再记下：规则只给一次），异常照样传给调用者；下一次 `flush`（下一个 `pump`、确认之后的、心跳的：`tick` 在列表不空时先 `pump`）或 `close()` 先复制列表里的，再向编辑器要新的。`settled` 在列表不空时为假。不是编辑器失败的异常（`RangeError` 之类，不是 `flush` 失败时会话自己抛出的那一种）不使 `pump` 重新同步（之前它重新同步，而重新同步本身也被同一个栈打断：会话停在 `resyncing`、没有 `hello`），也不使快照 `welcome` 装载（这个 `welcome` 不算，会话再要一个：装载会把列表里的修改变成新文档上的修改，并且忘掉编辑器还没交出的）。复制套在另一次复制里（宿主在复制里调用 `close()`）、外层随后抛出时见 REQ-C103（收尾之后的修复，评审 B 的 RWP-B1）。

`close()` 与致命错误的停止：会话欠着的东西（`owed`）在它被交给调用者之前一直记着：还没向编辑器要最后一次 `flush`（`ask`）、要了还没复制完（`again`，未确认的队列原样未动）、取完了还没返回（`close()` 在之后的 CAPTURE_FAILED 或 `shut` 里抛出）。停止抛出时会话照样停下（REQ-C65），欠着的由**下一次** `close()` 返回，一次；停止进行中（`close()` 直到它的 `shut` 做完，致命错误直到它取完）它里面的 `close()`（编辑器的最后一次 `flush`、它发出的事件的监听器里）照旧什么也得不到（R6P-B3、REQ-C57）。还没要过最后一次 `flush` 的，那次 `close()` 自己去要（即使会话已 `closed`：这是 `close()` 本身的事，REQ-C84 的例外）。致命错误从取出未确认的修改起、到 `stopped` 的第一个监听器被调用为止都把它们记作欠着的（第十八轮评审 R18P-B1；之前到 `emit('stopped')` 之前就清掉，栈放不下 `emit` 的调用时修改哪里都没有，下一次 `close()` 返回空）：其间（最后一次 `flush`、复制、`error` 事件、`closed` 之前的告知、`shut`、`stopped` 的 `emit` 的调用与它在调用监听器之前的每一句）抛出时会话照样 `closed`（`shut` 没有做完时由这一步的末尾做完，REQ-C55、REQ-C65），`stopped` 没有到任何监听器，异常传出（处理帧的保护在会话 `stopping` 时不把它当作帧的问题，结束这一步，REQ-C65；宿主只听到 `phase` 的 `closed`），欠着的交给下一次 `close()`；第十七轮之前取出之后它们只在一个局部变量里，`error` 事件里耗尽的栈丢了它们。第一个监听器被调用的那一刻（`quietly` 调用它之前）它们是宿主的，所以监听器里的 `close()` 什么也得不到（R6P-B3）；`stopped` 没有监听器时在 `emit` 里清。快照 `welcome` 同样（REQ-C51）：它取出、还没报告的（`untold`）到 `resync` 的第一个监听器被调用为止是会话的；`emit('resync')` 没有到任何监听器时，`close()` 或致命错误报告它们（`unconfirmed`），或者下一次快照 `welcome` 把它们放在自己的报告前面一起报告（之前它们被下一次 `welcome` 换掉，哪里都没有）。剩下一个窄的（10 LIM-182 (1)）：栈放得下 `quietly` 对监听器的包装、放不下监听器本身的调用时（V8 在一个函数第一次被调用时编译它，要的栈比它的帧多），`quietly` 分不出这与监听器自己抛出的 `RangeError`（05 REQ-P51），会话按已调用算：修改算是宿主的，而监听器的第一句没有执行。第二十八轮（评审 A 的 R28P-A3）：`close()` 取走欠着的 `Lost` 之后它的步又抛出时，那份 `Lost` 放回 `owed`（REQ-C108）。

> 依据（R17P-B2）：评审 B 的 `p5-stack-close`：宿主在深度 N 的递归里调用 `close()`，编辑器里一个未确认的修改；10 366 个能走到 `close()` 的深度里 64 个 `close()` 抛出 `RangeError` 而修改哪里都没有（编辑器已交出，复制在一个已死的栈帧的局部变量里；会话 `closed`、`stopping`，第二次 `close()` 返回空）；`p19-stack-methods` 的 `pump()`：57 个抛出的深度里 43 个丢了修改（会话之后照常 `live`）。现在 `p5-stack-close` 丢 0 个（抛出的深度上下一次 `close()` 都拿到）；`p19` 的各个方法（扫 5 000 到 12 500 的每个深度）丢修改的 0 个（旧代码的 `pump()` 三遍 41、41、42 个），剩下的是会话停在半路（10 LIM-182 (3)）。`session.r17.test.ts` 的 "R17P-B2" 三个扫描（每个深度一次 `close()`；同样，编辑器最后一次 `flush` 以带三个修改的失败抛出；每个深度一个修改与一次 `pump()`，最后都提交或报告）：旧代码 `expected { …(2) } to deeply equal { lost: [], open: [] }`（10 006 个深度里 `close()` 抛出 74 次，62 次丢了修改，2 次之后仍未 `closed`）、`expected [ '9932: ', '9933: ', '9934: ', …(2) ] to deeply equal []`（65 个深度三个修改都没有报告）、`expected [ 'm_p8523: 0 accounts', …(9) ] to deeply equal []`（`pump()` 抛出 56 次，52 个修改没有交代）；现在都是 0。第四个扫描（每个深度送一个致命帧，`stopped` 原样记下、浅处再读：这么深的监听器自己也会耗尽栈）：旧代码 60 个深度的修改哪里都没有（`expected [ '9928: ', '9929: ', '9930: ', …(2) ] to deeply equal []`），现在 0。第二个扫描也拦下了本轮修法的第一版：它只在 `capturedOf` 的循环里退回标记，而栈常常在它返回之后（写失败的原因时）才耗尽，56 个深度的三个修改被标记为取过、下一次 `close()` 不再取（`expected [ '9933: ', '9934: ', '9935: ', …(2) ] to deeply equal []`）；现在由 `copyHanded` 退回整次复制改动的。剩下的写在 10 LIM-182：栈用尽本身是环境的失败，会话不能保证一切。

> 依据（R18P-B1、R18P-B2、R18P-B8）：评审 B 的 `k18-calls` 在 `emit('stopped')`、快照 `welcome` 的 `emit('resync')`、致命错误与 `close()` 里 `shut()` 的调用处各注入一次栈溢出，`p25-shut-inner` 在 `shut()` 里的四个调用处（三个 `clearTimeout`、`dropWire`）；`session.r18.test.ts` 的 "R18P-B1"、"R18P-B2"、"R18P-B8" 是它们（每处之后连着三次 `close()`，再按 INV-10 数两个修改）。旧代码：`emitStopped`、`emitResync` 两个修改哪里都没有；致命错误的 `shut()` 在调用处抛出时会话在 `stopped` 之后又 `resyncing`；`close()` 里的在调用处抛出时阶段仍是 `live`；`shut()` 里的四处（`close()` 与致命错误各四次）阶段 `closed` 而一个连接与编辑器上的一个登记留着，致命错误的还在 `closed` 之后发出 `stopped`。现在每一处之后都紧接着 `closed`、什么也没留下，修改报告一次（`emitResync` 的由下一次快照 `welcome` 的 `resync`，其余的由下一次 `close()`）。真实的栈上（作者的 `.review-scratch/r18-protocol-fix/probes/p1-entry.mjs`，B 的 `p1-stack-listener-entry` 的世界与监听器，从深到浅 501 个深度）：致命帧之后两个修改都丢的深度旧代码 8 个、新代码 9 个（连续的深度，监听器的第一句都没有执行），即上面剩下的那一种，这一轮关上的是 `emit` 与包装的调用，不是监听器的编译；快照 `welcome` 的 `resync` 新旧都是 0 个（它之前的最后一次 `flush` 与复制比 `emit` 深，栈先在那里耗尽）。`session.r17.test.ts` 的致命帧扫描在旧代码上也说 "wrong at 0"：它从浅到深扫，第一个深度就调用了监听器（每个世界的监听器是同一个函数字面量的闭包，编译一次），之后监听器的调用只要它的帧，比停止里先做的 `shut`（`setPhase` 与它的 `emit('phase')`）浅，栈在那之前就耗尽；B 的驱动从深到浅，到第一个调用得了监听器的深度为止它没有被编译过。同一个探针从浅到深扫时新旧代码都是 0 个（`logs/p1-entry.log`）。所以那个扫描照它的写法找不到 R18P-B1；从深到浅扫找到的是编译的窗口，它依赖 V8 什么时候编译，这一轮没有关上；注入的测试是 R18P-B1 的点测试。

**REQ-C103 套在复制里的复制还原外层的；放回的 `flush` 在停止之后由这一步的末尾报告**（第二十五、二十六轮收尾之后的修复，评审 B 的 RWP-B1；08 INV-10，REQ-C58、REQ-C71、REQ-C85）：复制（REQ-C85 的 `copyHanded`）可以套在另一次复制里：宿主的代码在复制里运行（一个 op 的 `toJSON`、失败的 `captured` getter、数组的 `Proxy` 的陷阱），它调用的 `close()` 复制停止的最后一次 `flush`（REQ-C57：`closeNow` → `repay` → `finalFlush` → `unconfirmed` → `copyHanded`）。
1. **内层的复制结束时把外层的还给它**：正在复制的 `flush`（`copying`：`takeOp` 据此判断栈用尽的元素还能不能再复制，REQ-C71、10 LIM-182 (2)）、外层标记为"取过"的（`marked`，REQ-C69 第 3 点）、外层记下的被拒绝的值（`refusing`：每次复制自己的一份，复制完了才并入这一步末尾按 05 REQ-P57 的规则处理的 `refused`（05 REQ-P60），放回时只丢掉自己的）。之前内层复制的 `finally` 把前两者设为 null：外层随后栈用尽的那个元素当场算作"不是操作"（`takeOp` 读不到 `flush`，不再复制），修改不在任何账里；之后标记的放回时不还原。外层放回时又把 `refused` 截回它开始时的长度，丢掉内层的停止的复制拒绝的值（一个被拒绝的 promise 没有处理：同一个形态，修复时查出）。
2. **放回的 `flush` 由这一步的末尾报告**：只有第 1 点，外层的复制抛出时它的 `flush` 照 REQ-C85 放回 `handed`，而内层的 `close()` 已经停下会话、取走并报告了队列：会话停下之后不再有 `flush`，下一次 `close()` 什么也不欠（R6P-B3），放回的修改既不提交也不报告。现在这一步的末尾（REQ-C68 的 `drain`：会话 `closed`，清掉等着的事之前）在 `handed` 不空、停止不欠着队列（`owed` 不是 `ask`、`again`；欠着时下一次 `close()` 连同队列一起取它，REQ-C85）时复制它，报告在一个 `stopped` 里（`code: 'CLOSED'`，只有它交出的；没有就不发），与 REQ-C58 在复制完成时的报告一样，不需要宿主再调用什么。这次复制又抛出（栈仍然不够）时异常照样传给调用者，后备在新的栈上再做一次（经 `quietly`：它抛出的不出去）；每一步的栈用尽计入这个 `flush` 的 `RECOPIES` 一次（第二十八轮起，REQ-C105；之前每次都计），之后那个元素是"不是操作"（REQ-C71，LIM-182 (2)），所以至多几次就做完。`stopped` 是停止自己的报告，`closed` 之后的这一个是 REQ-C84 允许的（与 REQ-C58 的相同）。第二十七轮（评审 A 的 R27P-A1、疑点 QA1）：后备在复制之前安排（这次 `drain` 至多一次：它的步骤复制那时还剩下的；那时 `handed` 已空就什么也不做），是一个新的栈上的步骤（`afterLeftover`），经模块加载时取下的固有的 `Promise.prototype.then` 挂在模块自己的一个已兑现的 promise 上（它自有的 `constructor` 是 `undefined`，固有的 `then` 不读宿主的 species，05 REQ-P57 第 2 点）；复制与报告就在 `drain` 里做（`copyHanded`、`emit` 在这一步里已经运行过）。之前复制、报告与后备在一个只在这条路上运行的函数（`reportLeftover`）里，后备在它的 `finally` 里经全局的 `queueMicrotask`：一个进程里第一次走到这里时那个函数在这里才编译，要的栈（约 40 KB）比剩下的多，它在调用处、在它的 `try` 之前就抛出，什么也没安排，修改留在已关闭的会话的 `handed` 里，等宿主的下一次调用（A 的 f1-cold：K = 1 000 时 2 401 个深度里 128 个，K = 150 时 1 个；那个函数在浅栈上运行过一次之后 0 个）。Node 的 `queueMicrotask` 本身也是按需编译的 JS 函数（冷的时候要约 300–400 帧，作者的 `probes/qm-cold3.mjs`），宿主或测试环境的假定时器也可以换掉它（A 的 QA1：什么也不做的、同步运行的使修改等到宿主的下一次调用，抛出的还把宿主收到的 `RangeError` 换成它自己的）；固有的 `then` 是引擎的内建函数，不编译什么，宿主在模块加载之后换不掉它（约 3 帧就够）。第二十八轮（评审 A 的疑点 QA1）改正这里原来写的"宿主换不掉"：在会话的模块加载之前换掉 `Promise.prototype.then` 的宿主，会话取下的就是它的函数（05 REQ-P57 第 2 点只说加载之后换掉的）。A 用变异体模拟（Node 里真的在加载之前打补丁会使 ESM 加载器自己坏掉；浏览器里在脚本之前打补丁是可能的）：抛出的 `then` 使 `pump()` 抛出宿主自己的错误、放回的修改到宿主的下一次调用才有账，什么也不做的使它等到下一次调用；修改不丢，只是晚，与第二十七轮之前 `queueMicrotask` 被换掉时一样。不改：加载之前的环境是宿主给的运行时。评审 A 的 R28P-A6：`session.cold.p28.test.ts` 的 "R28P-A6"（宿主在加载之后使 `then` 抛出、什么也不做，使 species 或 `constructor` 的读抛出，T = 1、2：`pump()` 只抛出栈的 `RangeError`，宿主的下一次调用之前每个修改一账）杀死 A 的 MA1–MA3，`session.p28.test.ts` 的 "R28P-A6"（这一步末尾的与后备的报告都是 `discarded`，不是 `uncertain`）杀死 MA13。冷路径上会话别的函数见 10 LIM-182。
3. **不取的做法**：评审 B 的内存变体（放回之后令下一次 `close()` 欠 `again`）：那次 `close()` 再取一次内层的 `close()` 已经报告的队列（停止之后 `buffer`、`inflight` 还在），在途与缓冲的修改各报告两次；它也要宿主再调用一次 `close()`。
4. **同一个形态在会话的别的状态里**（修复时逐个查过在可能重入的调用前后保存、之后还原的状态）：`copying`、`marked`、`refused` 见第 1 点；`untaken`（复制放回时还原）在会话 `closed` 之后由 `drain` 清掉，不再告诉（REQ-C84）。第二十七轮（评审 A 的 R27P-A3）改正这里原来写的"没有坏处"：会话 `closed` 之后，一个元素的 `toJSON` 自己每次都抛出栈用尽的 `RangeError`（外层的复制、这一步末尾的、后备的：三次就用完 `RECOPIES`；第二十八轮起每步至多计一次，REQ-C105：宿主的步与两个后备的步，`toJSON` 被调用四次、四次都抛出；只抛出三次时第四次复制取到它，照常交代）时，它是"不是操作"，不在任何账里，也没有 `CAPTURE_FAILED` 告诉宿主（`closed` 之后不发事件）：这是 10 LIM-182 (2) 列出的例外（宿主的代码自己抛出这个 `RangeError`；栈真的用尽时三次复制的栈依次更浅，后备的在新的栈上，除非那个元素自己的 `toJSON` 在空栈上也用尽）；活着的会话里同样的元素要宿主三次调用（REQ-C85：下一次 `flush` 或 `close()` 才再复制），第三次有 `CAPTURE_FAILED`（第二十八轮评审 A 的 R28P-A5：元素的 `toJSON` 重入 `pump()` 或 `tick()` 时这一句曾不成立，同一步再复制，一次调用就用完；现在成立，REQ-C105）。`session.p27.test.ts` 的 "R27P-A3" 固定它；`capturedTaken`、`capturedUnread` 按失败的对象记，内层复制的是停止的最后一次 `flush`，只有编辑器两次交出同一个失败对象、而它的 `captured` 在两次之间变长时才会互相覆盖，那已在 04 REQ-AD59 之外（10 LIM-108）；`taking`（内层的 `close()` 直接返回）、`stepping`、`giving` 与 `pump` 的 `again`/`repumped` 没有套着的写入（REQ-C68：步里只有 `close()` 当场运行）。
5. 这是会话自己的事：帧不变，版本号不变，不是两端都要遵守的规则。`session.pw2.test.ts`："RWP-B1" 的七个点测试（B 的 e1 throw-stack 与 two-ops、e1b throw-stack、`captured` getter 关闭而之后的元素栈用尽、在途与缓冲各一个修改、末尾的复制又栈用尽、内层的停止拒绝的 promise），旧代码上 7 个都不过；REQ-C103 的扫描：五种复制（`pump` 的、失败的 `pump` 的、远端条目之前的、第一个快照 `welcome` 的、停止自己的最后一次 `flush` 的）× 宿主在复制的每处（每个元素的 `toJSON`、数组的 `length`、失败的 `captured`）重入一个公开方法（`close`、`pump`、`tick`、`setPresence`、`start`、`on`、getter）× 栈在每个元素用尽一次或两次（或不用尽），共 1 064 个世界，按 INV-10 数每个修改（提交、报告丢弃、报告不确定，各恰好一次），会话从里面停下、没有 `close()` 抛出时在宿主的任何后续调用之前就数（本机线程 CPU 约 0.65 s）；旧代码上 `pump`、失败的 `pump`、远端、快照 `welcome` 四种各有 36、48、36、36 条错的账（每个错的世界两条：后续调用之前、最后；都是宿主的 `close()` 在 `toJSON`、`length` 或 `captured` 里、之后有元素栈用尽的世界），停止自己的最后一次 `flush` 有 `taking` 挡着，新旧都对。第二十七轮：`session.cold.p27.test.ts`（A 的 f1-cold 在冷的子进程里，K = 1 000 与 150，各有一个先在浅栈上走过这条路的热的对照：每个深度上 `close()` 都没有抛出、脚本用完时，宿主的下一次调用之前每个修改都有账；旧代码上冷的两个各有 126 个、1 个深度不是，热的都是）、`session.p27.test.ts`（A 的 m3-single：一个操作的放回，T = 1、2，杀死 A 的 MS3；m2-refusing：嵌套的复制拒绝的被拒绝的 promise 都有处理、每个修改一次，杀死 MS6；s1-reentry 的内层 `stack1` 的点测试：内层的复制的栈用尽计入它自己的 `flush`，杀死 MS7；QA1 的三种 `queueMicrotask`；R27P-A3）。
6. **停止的最后一次 `flush` 之后编辑器里的修改不是会话的**（第二十七轮，评审 B 的疑点 QB2）：宿主在 `close()` 进行当中（例如在它复制的一个 op 的 `toJSON` 里，会话已经要过最后一次 `flush(true)` 之后）对编辑器做的修改，编辑器没有交给会话，按 08 INV-10 的定义（会话接受的本地操作是编辑器交出的、会话取进了自己的副本的合法 op，REQ-C69、REQ-C71）不是本地操作，不在 `close()` 返回的 `Lost` 里，之后编辑器的通知也不再使会话做什么（REQ-C84）；与 `close()` 返回之后的修改一样，是宿主自己的（它知道它在关掉会话）。B 的随机世界的第一版把它们算作丢账，改成最后一次 `flush` 之后不再在 `toJSON` 里编辑之后 24 000 个世界 0 个。

**REQ-C104 一步之后做的请求有数得出的界**（第二十八轮评审 A 的 R28P-A1；REQ-C68 第 1 点、REQ-C79、REQ-C52）：一步结束之后 `drain` 做记下的 `pump`、`tick`、`setPresence`，三种合起来至多 `AFTERS`（8）个（每个最外层的步重新数）。超过时：`pump` 取下不做，同时清掉"已安排"的标记（REQ-C67：下一个修改照常要求 `pump`；没有新的修改时编辑器里的由下一次任何来源的 `pump` 取走，心跳的在 `PING_INTERVAL_MS` 之内，与 REQ-C79 第十五轮取下不做的第二次相同）；`tick` 取下不做（心跳的定时器照常运行，它自己的 `tickNow` 不经 `drain`）；在线状态改由一个 0 ms 的定时器发（`presenceLater`；节流的定时器已在时什么也不加，它到期时发）：状态不丢，最后设的照样发出。`tick` 也有 `pump` 的那种界：做 `tick` 时又来的 `tick` 在这一步里再做一次，第二次起取下不做（`reticked`），所以一步至多三次 `tickNow`。之前时钟的 `now()` 里调用 `tick()` 时，一次 `tick()` 或心跳的定时器永不返回（A 的 t1-now-tick：确定，有足够的栈）；间隔为 0 的在线状态在传输的 `send` 里又设状态时，一次 `setPresence()` 或一个帧的处理永不返回（REQ-C52）；每种请求自己的界也挡不住不同种的请求互相引起（`now()` 要 `pump`、`flush` 要 `tick`）。界：一次宿主调用、一个定时器、传输的一个事件、`schedule` 的一次回调里，会话在步之后做的请求至多 `AFTERS` 个（各自在 `flush` 里引起的照 REQ-C79 至多再一次），不论宿主的代码每次被调用时重入什么。`session.reentry.p28.test.ts`：28 个宿主函数（时钟的三个，传输的 `connect`、`send`、`close`，编辑器的方法、登记与退订，它交出的东西：元素的 `toJSON`、数组的 `length`、失败的 `captured`、`load` 给的 thenable；`schedule`、`token`、`random`；每种事件的监听器）与"每一个"× 7 种重入（`pump`、`tick`、`setPresence`、`start`、`close`、getter、全部；`setPresence` 与全部另有间隔 0 的），每次被调用都重入，世界（真的 Hub 与 `Net`，另一个会话编辑）走过连接、修改、在线状态、远端修改、放回的 `flush`、带 `captured` 的失败、拒绝、不是 op 的元素、断线与 `close()`：每次宿主调用、定时器、传输的事件里的重入至多 `BOUND`（120）次，量到的最多 38 次（"每一个"× 间隔 0 的 `setPresence`）；旧代码三格在一次调用里到 `GUARD`（2 000）次（`clock.now`× `tick`、`wire.send`× 间隔 0 的 `setPresence`、"每一个"× `tick`）。表在第二十八轮的处置记录里。有的宿主与会话来回不停（时钟的 `now()` 在每个帧里要 `tick`，每个 `pong` 又引起 `ping`；间隔 0 的 `send` 每个帧设新状态）：那是宿主的选择，每一次都有界，扫描在一个世界的 5 000 次重入处截断它们（表里记作 cut）。`session.p28.test.ts` 的 "R28P-A1"：`now()` 调用 `tick()` 时一次 `tick()` 读三次时钟就返回，心跳的定时器每次至多三次；`now()` 要 `pump` 而 `flush` 要 `tick` 时一次 `pump()` 至多 10 次调用就返回、之后的修改照样提交；间隔 0 时一次 `setPresence()` 至多 1 + `AFTERS` 帧、最后的状态发出（旧代码：前三种到 GUARD 1 000 次，间隔 0 的一次 `setPresence()` 同步发出宿主在 40 次之后停下之前设的全部 41 帧）。第二十九轮更正（评审 A 的 R29P-A2，疑点 QA1、QA2）：上面"所以一步至多三次 `tickNow`"与 REQ-C79 的"每步至多 `flush` 三次"只在一种请求只引起它自己时成立；两种互相引起时（时钟的 `now()` 要 `pump`、编辑器的 `flush` 要 `tick`），每一种都可以更多：A 的 p2 一次宿主调用里 `tickNow` 五次、`flush` 五次。成立的是：只引起自己的一种一步三次（它自己的、步之后的一次、那一次又引起的再一次）；不论怎样互相引起，步之后做的合起来至多 `AFTERS`（8）个，所以每一种至多 1 + `AFTERS` 次（宿主自己的那一次与步之后的）。选了改文字，不给每一种各自的界：要的界（REQ-C68 第 1 点：每次宿主调用都返回）就是 `AFTERS`，每种再分开数不使什么更安全，三次的说法是推导错了。排在一步里的步（REQ-C68 的 `queued`：在步里送到的帧，包括在传输的 `send` 里同步送来的回答）不经 `drain` 的这一支，不受 `AFTERS` 限制（A 的疑点 QA2）：它们是传输送来的帧，不是会话自己再要的请求；同步回答的传输使回答排进这一步，每个回答对着会话送出的一个帧，而会话因回答再送出的有尽头（确认之后至多再送一个取自 `buffer` 的变更集，`pong` 不引起 `ping`），每个排着的步里会话再要的请求照样受上面的界。上面括号里"心跳的在 `PING_INTERVAL_MS` 之内"说的是心跳的定时器：它的 `pong` 不带摘要时（10 LIM-182 第二十四轮的那一种）再晚一个间隔，最坏约 `PING_INTERVAL_MS + DIGEST_INTERVAL_MS`（25 s，与 LIM-182 一致；A 的疑点 QA1）。`session.p29.test.ts` 的 "R29P-A2"：只引起自己的两种各三次；`now()` 要 `pump`、`flush` 要 `tick` 时两种合起来多于六次、每一种至多 1 + `AFTERS`；"R29P-A4"：一直要的时候 `pump`、`tick`、在线状态都恰好做 `AFTERS` 个（A 的 p4，变异体 MA1、MA2 的杀手）。这是会话自己的事：帧不变，版本号不变，不是两端都要遵守的规则。

**REQ-C105 `RECOPIES` 数的是步，不是复制**（第二十八轮评审 A 的 R28P-A5，与 R28P-A4 相关；REQ-C71、REQ-C85、REQ-C103 第 4 点，10 LIM-182 (2)）：同一次 `flush` 在一个最外层的步（REQ-C68）里第一次因栈用尽放回时计一次，同一步里再放回不计（照样抛出、放回）；所以一个元素的栈用尽在第三个复制它的步里才使它是"不是操作"（活着的会话照旧以 CAPTURE_FAILED 告诉一次）。会话已关闭时后备（REQ-C103 第 2 点）是一个新的步，计数。之前每次放回都计：活着的会话里元素的 `toJSON` 重入 `pump()` 或 `tick()`，同一步又复制它（REQ-C68、REQ-C79、`tickNow` 的 `pump`），一次宿主的 `pump()` 就用完 `RECOPIES`，合法的 op 只剩 CAPTURE_FAILED 的文字（A 的 l1：注入的 T = 3 确定；真实的栈 K = 300 时 189 个深度里 86 个），而 10 LIM-182 (2) 与 REQ-C103 第 4 点写的是活着的会话要三次宿主调用。选了改代码而不是改文字：`RECOPIES` 要的是"在更浅的栈上再试"，同一步里的再复制在同样深或更深的栈上，不是新的机会；与 R28P-A4（REQ-C71 第二十八轮 (2)）一起，任何一处耗尽都按步计。界不变：每一步都可能计一次，第三步拒绝；一步里的再复制受 REQ-C104 限制。会话已关闭、元素自己每次都抛出栈用尽的 `RangeError` 时（REQ-C103 第 4 点的例外）一次宿主调用里是三步（宿主的与两个后备的），`toJSON` 被调用四次；`session.p27.test.ts` 的 "R27P-A3" 改为数这个，并加了 A 的 M1_T3 的那一种（三次抛出时每个修改都有账）。`session.p28.test.ts` 的 "R28P-A5"：A 的 l1 的三种（重入 `pump`、`tick`，T = 3；不重入，T = 2），每个修改一账，旧代码前两种失败；元素每次都抛出时第三次宿主调用才是 CAPTURE_FAILED（前两次各交出一个）。`session.cold.p28.test.ts` 的 "R28P-A5"：真实的栈 K = 300，1 501 个深度里没有一个合法的 op 在一次调用里成了不是操作（旧代码在这个子进程里也是 0：真实的栈上它取决于 JIT 的状态，确定的是注入的点测试）。

**REQ-C106 快照 `welcome` 的最终 `flush` 在调用处耗尽栈：不装载，编辑器留着它的修改**（第二十八轮评审 B 的 R28P-B1；REQ-C57、REQ-C89，10 LIM-182 (2)）：快照 `welcome` 的 `flush(true)` 抛出栈用尽的 `RangeError`（REQ-C71 的 `stackOut`）、没有交出任何东西（失败的 `captured` 读作 `undefined`）时，会话不把它当作失败的 `flush`：这次处理抛出那个 `RangeError`，不装载，编辑器里的修改照旧在编辑器里；处理帧的保护（REQ-C33）以 `protocol` 重新同步，下一个 `welcome` 再问编辑器。与 REQ-C89 一样一个会话连着至多 `REASKS`（2）次（`rewelcomed`，装载时清零），第三次起照旧当作失败的 `flush` 装载，所以一个每次都耗尽栈的宿主最终也装载、会话进入 `live`。之前会话继续装载快照，`editor.load` 覆盖编辑器还持有的修改，哪里都没有账（B 的 p8：CAPTURE_FAILED 之后重新同步时在 `welcome` 之前或当中做的修改；p8b：第一次装载之前的修改，REQ-C17）。10 LIM-182 (2) 写的"编辑器里的修改随后报告为 `discarded`"对 `welcome` 自己的最终 `flush` 不对。选了照 REQ-C89 处理而不是改 LIM-182 (2) 的文字：R22P-B3（停止的最后一次 `flush`）是直接的先例，界由 `REASKS` 给出；在调用处与在编辑器里面耗尽栈分不出（05 REQ-P51），两者都不装载是安全的一边：编辑器还持有的不被覆盖（它在里面已取走的，按 04 REQ-AD59 要在 `captured` 里交出，没有交出的不是会话的，07 REQ-C42）。带 `captured` 的失败（编辑器说了它交出什么）、不是栈用尽的失败与非终止的 `flush` 不变（B 的 `fault=after`、p8c 新旧都过）。`session.p28.test.ts` 的 "R28P-B1"：p8b、p8 的两种（当中、之前），每个修改一账（旧代码失败）；每次都耗尽时 `flush(true)` 三次、之后 `live`；对照（之后、带 `captured`）一次就装载。真实的栈上（B 的疑点 QB5）没有量：传输在很深的宿主栈上同步送 `welcome` 的冷子进程没有造；认的规则按消息（REQ-C71），真实的与注入的走同一条路。这是会话自己的事，不是两端都要遵守的规则。

**REQ-C107 没有宿主调用者的步抛出的不出去**（第二十八轮评审 B 的疑点 QB3；05 REQ-P51 之后的总结，REQ-C68）：会话的定时器的回调（`later`）、传输的三个处理函数（`open`、`message`、`close`）与 `schedule` 收下的 `pump` 回调各是一步，没有会话之外的调用者等着它的结果：这一步抛出的（宿主的栈用尽的 `RangeError`、停止在路上抛出的、时钟抛出的）经 `quietly` 交给 `handled`（05 REQ-P51），不进入定时器、传输或事件循环。之前定时器的步里，会话被宿主的 `toJSON` 关掉之后这一步末尾的复制再耗尽栈时，那个 `RangeError` 作为未捕获的异常进入运行时（B 的 w1 世界：基本、扩展、沉重的各 30 000 个里 8、3、5、10 个定时器回调抛出，账都对；Node 默认结束进程），致命错误的停止在处理帧时抛出的传进传输的处理函数（REQ-C65、10 LIM-182 (1)），时钟的 `now` 在处理 `pong` 时抛出的也是（10 LIM-105）；05 的总结写的是没有异常进入传输的处理函数、定时器或事件循环。宿主由此收不到那个异常：本来就没有它的调用在等；修改照旧由 `stopped`、下一次 `close()` 交代（REQ-C85、REQ-C103），账不变。`quietly` 自己在调用处耗尽栈时（传输在很深的宿主栈上同步调用处理函数）异常照旧出去（10 LIM-182）。`session.p28.test.ts` 的 "QB3"：重连的定时器的步里时钟的 `now()` 关掉会话、停止的复制耗尽栈：没有异常进入定时器（旧代码 1 个），宿主的下一次 `close()` 交代每个修改；`session.r10.test.ts` 的 "LIM-105" 改为"异常不到任何人，也不到传输的 `message` 处理函数"。第二十九轮（评审 B 的 R29P-B2 与它的同族；10 LIM-105）：只靠会话自己的定时器继续的事，在那个定时器的步抛出之后（时钟的 `now()`、`setTimeout` 或 `clearTimeout` 抛出一次，宿主的栈）曾不再继续：心跳的定时器在回调的末尾才重新安排自己，`tickNow` 抛出时一个也没有，会话不再 `ping`，不回答的连接不再被放弃（B 的 e3a：十分钟 0 个 `ping`）；补追的下一片同样（会话连着健康的连接停在 `offline`，B 的 e3b）；在线状态的定时器、`presenceLater` 抛出时最后设的状态等宿主设下一个（A 的疑点 QA3：`presenceLater` 在栈的尽头第一次编译）。现在心跳的定时器触发时先清掉自己的记号、安排下一个，再 `tickNow`；补追的片由 `armSlice` 安排（同样先清记号）；一步的末尾（`drain` 里 REQ-C86 的那一处，每步一次，`rearmChains`）在缺少时再安排：心跳（会话开着就有）、补追的片（有补追或等着的帧时）、在线状态（设了而没有发出的状态，`presenceDue`；交给下一个 `welcome` 发出时清掉）；`tickNow` 在没有在途的变更集而 `buffer` 不空时也 `pump`（`pumpNow` 在 `flush` 之后读时钟，它抛出时修改留在 `buffer`，之前等下一个修改或确认）。重连的定时器是 REQ-C86 的；重新同步的退避定时器丢了时它的 `hello` 由心跳放弃（`ACK_TIMEOUT_MS`）；推迟的 `pump` 由下一次任何来源的 `pump` 做。再安排时时钟又抛出的，下一步再试。`session.timers.p29.test.ts`：8 种定时器（心跳、心跳放弃半开的连接、补追的片、重连、重新同步、在线状态的定时器、`presenceLater`、`schedule`）× 4 种故障（`now`、`setTimeout`、`clearTimeout` 抛出一次，栈用尽的 `RangeError`；到得了的 32 格）：抛出一次之后会话 `live`，修订等于存储的长度，抛出之前的修改在之后十分钟里就提交（不等下一个修改）、之前与之后的修改都提交，那十分钟里至少 30 个 `ping`、之后五分钟至少 18 个，之前设的最后一个与之后设的在线状态都发出；还有一格是心跳的 `now()` 抛出之后同一步里 `setTimeout` 又抛出一次（先安排下一个，所以一步的末尾没有要安排的）。旧代码 33 格里 17 格失败（心跳、放弃、补追的片之后没有 `ping` 或修改不提交；`schedule` 的 `pump` 的时钟抛出之后修改等下一个修改；在线状态最后设的没有发出）。这是会话自己的事，不是两端都要遵守的规则。

**REQ-C108 `close()` 取走了、没有交出去的 `Lost` 欠给下一次 `close()`**（第二十八轮评审 A 的 R28P-A3；REQ-C85、REQ-C103 第 2 点，10 LIM-182 (1)）：`close()` 从 `owed` 取走欠着的 `Lost`（`repay` 先把 `owed` 设为 null）之后它的步还没有结束：这一步的末尾（REQ-C103 第 2 点的关闭分支）再复制放回的 `flush`，那次复制可以再抛出栈用尽的 `RangeError`，`close()` 随之抛出。之前取走的 `Lost` 只在 `close()` 的局部变量里，随异常丢掉，之后的 `close()` 返回空（A 的 m7：t = 2 时确定）。现在 `close()` 的步抛出、它已取到非空的 `Lost`、`owed` 仍空时，把它放回 `owed`，下一次 `close()` 返回它，一次；放回的 `flush` 照旧由后备报告（`stopped`），两者不重叠（`Lost` 是未确认的队列，`handed` 是编辑器交出、还没复制完的）。审过每一处交出报告或欠账的地方：`owed` 经 `close()` 的返回（这一处）；致命错误的 `stopped` 与快照的 `resync` 的"到第一个监听器被调用为止"（之后是宿主的，`quietly` 调用它之后这一处没有会话的句子；会话要再报告就可能报告两次，REQ-C85）；`close()` 步正常结束之后的 `return`（不再调用什么）；`handed`（放回时在 `handed.unshift` 之前不调用同一个栈放不下的东西，REQ-C85、05 REQ-P73 的处理在它之后）。`session.p28.test.ts` 的 "R28P-A3"：A 的 m7，t = 1、2，每个修改一账（旧代码 t = 2 失败）。这是会话自己的事，不是两端都要遵守的规则。

**REQ-C109 会话欠着的修改在它自己的列表之间移动，中间没有能抛出的调用**（第二十九轮评审 B 的 R29P-B3 与协调者指出的同族三处；REQ-C85、REQ-C58、REQ-C103、REQ-C108，08 INV-10）：编辑器交出的修改从交出的那一刻起在会话的一个地方（`handed`、`buffer`、在途的变更集、`unreported`、`owed`、`untold`），从一处移到另一处时先放进新的、再从旧的拿出，或在同一句里移动，中间没有宿主能使之抛出的调用（宿主换掉的内建函数、在那里耗尽的栈）。(1) `copyHanded` 不再在复制之前把 `flush` 从 `handed` 拿出（`shift`）、在 `finally` 的末尾放回（`unshift`）：它留在 `handed` 里，直到它的操作都已进入队列（`buffer`；会话在复制里停下之后是 `unreported`），然后才拿出（`splice`）；复制抛出时 `finally` 只把它放进队列的拿出来；它标记为已取的失败的 `captured`（REQ-C69 第 3 点）在 `finally` 里还原，`finally` 没有走完时由同一次 `flush` 的下一次复制在开始前还原（`undoOf`）；拒绝的值当场进 `refused`（05 REQ-P60 第二十九轮）。之前 `finally` 里在 `unshift` 之前的几句（还原外层复制的字段、`takenCaptured`、`capturedTaken`、`capturedUnread`、`untaken`）之一抛出时整次 `flush` 不在任何账里（B 的 e7：宿主换掉的 `Array.prototype.unshift` 抛出一次栈用尽的 `RangeError`，栈充足，退出码 1；真实的栈上 B 的 e6 约 14 000 个世界里 1 个，协调者 3 × 4 812 里 1 个），源码里"之前没有同一个栈做不了的调用"的说法不对。(2) `flushEditor` 把 `flush` 的结果在同一句里放进 `handed`（之前先在局部变量里：换掉的 `push` 抛出时丢掉，协调者的第一处）；复制把操作直接放进 `buffer`，`flushEditor` 返回真（会话继续）或假（它停下了），不再返回操作让调用者追加（之前追加的 `push` 抛出时丢掉，协调者的第二处）。所以调用者看 `buffer`：核对（REQ-C20）之前只看这次 `flush` 返回的，放回过的 `flush`（REQ-C85）在 `handed` 里等着、在编辑器的摘要里而不在服务端的，于是假的 `diverged`，修改报告为丢弃而不是提交（评审 B 的 R29P-B4，e8）；现在 `buffer` 不空就先送出、这次不核对。其余调用者（`pumpNow`、远端条目、快照 `welcome`）审过：它们只看真假，之后读 `buffer`。(3) `pumpNow` 先算下一个变更集有几个操作（`batchOf`，不拿），在同一句里把它们从 `buffer` 拿进在途的变更集；之前拿进局部变量之后它自己的 `JSON.stringify(ops[0])`（一个操作是否放得进一帧）抛出时那批操作不在任何队列里（协调者的第三处）。(4) 同一族的其余几处（作者的注入扫描找到的）：`caughtUp` 先把退回的放在 `buffer` 前面，再改在途的；`repay` 返回欠着的 `Lost` 而不清 `owed`，`close()` 拿到它之后才清（REQ-C108）；快照 `welcome` 取走而没有报告的（`untold`）到停止欠着它们时才忘掉；会话在复制里停下之后复制取到的（`unreported`）是会话的，直到 `stopped` 的第一个监听器被调用（`giving`，REQ-C85），`emit` 不到时由这一步的末尾报告（REQ-C103 第 2 点）；`emit` 只清为它设的那种（`stopped` 的 `owed`、`unreported`，`resync` 的 `untold`；之前留着的标记被下一个任何事件清掉，例如保护的重新同步里的 `phase`）。会话在模块装入时取下移动用的数组方法（`push`、`splice`、`indexOf`、`shift`），宿主之后换掉的不影响它们。表（第二十九轮的处置记录）：每一句的注入扫描（每一句之前抛出一次栈用尽的 `RangeError`，8 种情形，`session.sweep.p29.test.ts`）：旧代码 2 801 次运行里 86 次是这一族（在调用了什么的语句上，某个修改不在任何账里或有两个；把 `if (…)` 这样的语句也算上是 109 次），新代码 3 081 次里 0 次；剩下的坏运行（169 次）只有 10 LIM-182 (1)（`emit` 对监听器的调用，7 次）、(3)（停在 `resyncing`，11 次）与什么也不调用的语句（赋值、`try {`、`if (x) {`：真实的栈不在那里抛出；151 次，其中 65 次在复制设了 `copying` 之后、它的 `try` 之前或它的 `finally` 的第一句：标记留下，关了的会话的后备 `afterLeftover` 每一轮复制不了、又把自己排进下一轮，扫描在 `LIVELOCK` 句之后结束这样的运行）。`session.p29.test.ts` 的 "R29P-B3 family"：`push`、`unshift`、`splice`、`shift` 在会话的列表上第 k 次调用时抛出一次（放回的、普通的、只有一个操作的三种情形，每个 k），`JSON.stringify` 在宿主的 `pump()` 里第 k 次调用时抛出一次：每个修改一账，会话的列表上不调用宿主换掉的方法（旧代码 `push`、`unshift` 丢掉全部修改，`splice`、`shift` 被调用，`JSON.stringify` 在 k = 3 时丢掉 m_a）；"R29P-B4"：B 的 e8 没有 `diverged`、修改提交（旧代码 `resync(diverged)`）。这是会话自己的事：帧不变，版本号不变，不是两端都要遵守的规则。

**REQ-C110 只在栈尽头附近的路上运行的函数在模块装入时编译，每一步的末尾再运行一次**（第二十九轮评审 A 的 R29P-A1，疑点 QA3、QA4、QA5；评审 B 的疑点 QB2、QB5；05 REQ-P60、REQ-P73、REQ-P74，10 LIM-182）：会话放回复制（REQ-C85）时调用的 `handledEach`（与它里面的 `handled`、`attach`）和一步的末尾给拒绝的值的规则（`ruleFor`、`whenRejected` 对对象的那一支、`outcomeOf`）在真实的栈上只在复制耗尽了栈之后运行，所以一个进程里它们第一次被调用总在栈的尽头：V8 在那里第一次编译（约 40 KB 的栈），放不下，在调用处抛出，之后每次放回都一样，被拒绝的 promise 没有处理，Node 以退出码 1 结束（A 的冷扫描 `promisewarm`，32 个进程 76 832 个世界：A 约 7 000 个放回的世界，协调者 7 485 个世界有没人处理的拒绝；A 的 `p3-exit` 在 SLACK 100、200、300 退出码 1）。现在 (1) 模块装入时调用它们一次，在装入的栈上编译；(2) 只预热不够：V8 丢掉在 6 次主回收里没有运行过的函数的字节码（`--bytecode-old-age`），下一次调用再编译（协调者的预热对照里 578 个放回的世界中 424 个在两个进程里，从 168 与 298 帧起每个深度都是；作者的 214 个里 79 个在一个进程里；`--bytecode-old-age=1` 时每个进程都这样，5 159 个；`--no-flush-bytecode` 时 613 与 619 个，放回的没有深于 22 帧的），所以每一步的末尾（`drain` 无事可做时，`quietly`）再运行它们一次（05 REQ-P74 与一个不是对象的值的规则：不调用宿主的代码，一次约 1.5 µs 的线程 CPU 时间），会话运行着步时它们一直编译着：`--bytecode-old-age=1` 时 596 个（放回的 140 个），默认设置 614 个（151 个），放回的都不深于 22 帧。剩下的是栈的最后约 22 帧（10 LIM-182 (4) 与放回自己的调用放不下的那几帧），不再是几百帧的区间。没有运行步的会话（宿主很久不调用、心跳也停了）里它们仍可能被丢掉，那时下一次放回又是第一次编译（LIM-182）。`session.cold.p29.test.ts`：A 的 p3-exit 在从没运行过会话的子进程里，SLACK 100、200、300、600：退出码 0、放回、每个修改一账（旧代码前三个退出码 1，"exit code 0" 处失败）；`--bytecode-old-age=1`、编辑之间的垃圾使 V8 自己回收时 SLACK 100、200 退出码 0（去掉每一步的末尾那次时退出码 1）；`protocol.p29.test.ts`（REQ-P74）。这是会话自己的事，不是两端都要遵守的规则。

**REQ-C89 停止的最后一次 `flush` 在调用处耗尽栈：编辑器欠给下一次 `close()`**（第二十二轮评审 R22P-B3；08 INV-10，REQ-C57、REQ-C85，10 LIM-182 (1)、(2)）：`close()` 与致命错误的停止调用编辑器的 `flush(true)`（REQ-C57）；它的结果（或失败）照旧在任何可能抛出的事之前放进 `handed`（REQ-C85）。失败是宿主的栈用尽（REQ-C71 的 `stackOut`：引擎的、任何 realm 的 `RangeError`，消息以 `Maximum call stack size exceeded` 开头）时，它可能在调用处、编辑器取走任何东西之前就耗尽了（在 `attempt` 里，05 REQ-P51 分不出），所以不当作失败的 `flush`：它照旧是会话的（它的 `captured` 由 `handed` 交代，不再问），这个 `RangeError` 传出停止（`close()` 抛出它；致命错误的停止也传出它，会话照样 `closed`，REQ-C85），欠着的是"再问编辑器"（`owed` 仍是 `ask`）：下一次 `close()` 再调用 `flush(true)`，取走编辑器还持有的修改，与 `handed` 里的一起返回。同一个会话至多这样两次（`REASKS`，与复制的 `RECOPIES` 一样），第三次在栈尽头的失败照旧当作失败的 `flush`（编辑器还持有的不交代，LIM-182 (1)），所以 `close()` 不会因为一个每次都耗尽栈的编辑器一直抛出。再问可以在会话已 `closed` 之后（致命错误的停止在栈尽头抛出，会话 `closed`），总在宿主自己调用的 `close()` 里：它是 REQ-C84 说的"`close()` 自己"的一部分，不是 `closed` 之后别的宿主调用（评审 B 的混沌台子把 `closed` 之后的每个编辑器调用都记下：第二十二轮最后运行的 `c5` 批里种子 1201192、1201419 是 `after-closed editor.flush`，就是这次再问；这两个世界之前是 QB1 的令牌调用与本条的丢账）。之前第一次就当作失败的 `flush`，`owed` 变成 `again`，编辑器不再被问：它还持有的修改不在任何账里，而之后的 `close()` 照常返回，宿主没有任何迹象（评审 B 的 p3：冷的进程里 141 个深度里 3 个，项目自己的 `ModelEditor` 261 个里 3 个，都是 slack 522–524；q3：`close()` 不抛出、返回空的 `Lost`，致命的停止也是；混沌批的种子 1201419）。非终止的 `flush`（`pump`、确认之后、核对要的）不变（q3 的 `pump` 新旧代码都交代了编辑器里的修改：会话没有停下，编辑器之后照样被问）。`session.r22.test.ts` 的 "R22P-B3"：B 的 p3 在真实的栈上（文件里第一个，冷的），B 的 q3 的三种（`close`、致命的 `AUTH`、`pump`），至多两次，失败带的 `captured` 只交代一次，别的失败照旧第一次就是失败的 `flush`。第二十三轮（评审 B 的疑点 QB1、QB2，10 LIM-182 (1)、(2)）：(1) **至多两次，准确地说**：`REASKS` 留在 2。一个会话里停止的最后一次 `flush` 在栈尽头的失败，第一、第二次欠下再问；第三次起这样的失败算作失败的 `flush`，编辑器还持有的修改不在任何账里（LIM-182 (2) 列出的例外）。此后 `close()` 仍可能在栈的尽头抛出别的（宿主自己的入口、`shut()`，REQ-C84，10 LIM-105），那不是再问；欠着的不再是 `ask` 之后的 `close()`，不论栈多浅，都不再问编辑器。(2) **`error` 与 `stopped` 不欠给下一次 `close()`**：致命错误的停止在栈尽头抛出、会话已 `closed` 时，它在抛出之前发出的就是全部（REQ-C84：`closed` 之后会话不发任何事件），下一次 `close()` 只再问编辑器、返回 `Lost`（与 `handed` 里的一起）。宿主在 `phase: closed` 的监听器里调用 `close()`、吞掉它抛出的 `RangeError`、之后再也不调用 `close()` 时，编辑器还持有的修改不在任何账里（LIM-182 (1)）；宿主之后调用 `close()` 就交代它们（评审 B 的 p4 `fatal-phase`，见第二十三轮的处置记录）。没有改：把 `stopped` 留到再问之后发，会使它在 `closed` 之后发出，与 REQ-C84 相反。栈在会话别的入口耗尽的：`schedule` 的回调在入口耗尽时修改等下一次 `pump`，一般至多约一个心跳间隔，房间刚为更早的修订算过摘要时约两个（最坏约 `PING_INTERVAL_MS + DIGEST_INTERVAL_MS`，25 s；REQ-C67，第二十四轮评审 B 的疑点 QB1，收尾评审 B 的 RW-B1；10 LIM-182 (3)）。第二十八轮：快照 `welcome` 的最终 `flush` 在调用处耗尽栈也这样处理（不装载，至多 `REASKS` 次，REQ-C106）。

**REQ-C86 开始了而没有连接的会话在这一步的末尾安排重连，或在重连过了时候时连接**（第十九轮评审 R19P-B2，10 LIM-182 (3)）：宿主的栈在会话放开一个连接（`dropWire`、传输的 `onClose`、失败的 `connect`）与安排重连（`afterClose` 的 `later`）之间耗尽时，会话读作 `live` 或 `resyncing`，没有连接，也没有重连的定时器；之前宿主的任何调用（`pump`、`tick`、`setPresence`、`start`、编辑）都不能使它回来，只有 `close()`（评审 B 的 `p2-stuck.mjs`，第十八轮的代码也一样；真实的栈上 B 的混沌批 `c7` 的种子 77120，连续 11 步）。现在这一步的末尾（REQ-C68 的 `drain`，等着的事都做完之后）看：会话开始了、不在停止中、不是 `closed`、没有连接时，经 `quietly`：没有安排了还没触发的重连（`reconnectDue` 为空：`afterClose` 安排时记下它到时的时刻（时钟的 `now` 加退避），定时器触发或被清掉时清空），就调用 `afterClose`，按 §5.4 的退避安排一次；安排了而时钟已过了它到时的时刻（严格地过了：到时的那一刻定时器自己先运行），就清掉那个定时器、直接连接（`connect`，与定时器做的相同）：它的回调在会话的步骤运行之前就耗尽了栈（宿主的时钟在栈只剩几帧时调用它），定时器没了，而会话一直等它，与上面是同一个状态，宿主的调用同样救不回（作者核对 B 的 `c7` 时找到；时钟只是晚了的，连接只是早了一点）。每一步至多一次（它也可能做不到：那一步不再重来，下一步再看）。没有过时候的不再安排、过了的先清掉，所以不会连两次（`connect` 在有连接时也什么都不做）；在停止中或已 `closed` 的会话不安排（`later` 也不在停止了的会话上安排，REQ-C78）。离线时每一步的末尾因此多读一次时钟的 `now`，每次安排重连也多读一次。`connect` 在传输造出连接之后、会话记下它之前被打断的，会话不知道那个连接：它再造一个，前一个的帧不是当前连接的（`gen`）而被忽略。`session.r19.test.ts` 的 "R19P-B2"：`afterClose` 的调用处溢出一次之后会话重连、修改提交（旧代码：连接 1 次，会话停在 `live`）；重连的定时器的回调溢出一次之后，宿主在它过时之后的下一次调用连接、修改提交（旧代码与第一版的修复：会话一直 `offline`）；时钟晚了时宿主的调用连接并清掉定时器，只连一次；对照：没有溢出时每次断开只连一次，`close()` 之后不再连。别的定时器在同样的深度上丢掉的不在这里（心跳的定时器：它在回调的末尾重新安排自己，10 LIM-182 (3)）。


**REQ-C67 `schedule` 抛出或不回调**（第十轮）：编辑器报告修改时会话调用 `schedule(pump)`；`schedule` 抛出时改用 `queueMicrotask`（异常不传进编辑器的回调）；它收下却一直不回调时，修改等下一次任何来源的 `pump`（确认、`welcome` 之后会话自己的，或宿主调用的 `pump()`）：每次 `pump` 都先清掉"已安排"的标记，所以一个丢掉的安排挡不住之后的修改；在那之前编辑器再报告修改也不再调用 `schedule`（已安排）。不论 `schedule` 是哪一种（同步地、在微任务里、在定时器里回调），一个修改的延迟就是 `schedule` 自己的延迟：同步的 `schedule` 在一步之后做的 `pump` 的 `flush` 里回调时，那次请求在这一步里再做一次，被取下的请求也清掉"已安排"（第十五轮评审 R15P-B3，REQ-C79；之前它等下一次确认或 `pong`，至多一个心跳间隔，评审 B 量到 9 s）。第二十四轮评审 B 的疑点 QB1（收尾决定，只改文字，10 LIM-182 (3)）：`schedule` 收下的回调在它的入口就耗尽了宿主的栈（宿主的定时器在栈只剩几帧时调用它，会话的代码一行也没有运行）与"一直不回调"是同一种情形：标记留着，之后的修改不调用 `schedule`，等下一次任何来源的 `pump`。没有确认在途时那是下一个带摘要的 `pong`（或别的成员的心跳算出摘要时发来的 `check`、远端的条目）：会话只在 `pong` 带着 `rev` 与 `digest` 时核对、`pump`，不带摘要的 `pong` 什么也不做。心跳每 `PING_INTERVAL_MS`（15 s）一次，一般修改至多晚约一个心跳间隔（B 的 `b4-lost-schedule`：修改之后 12 s 提交；`session.tidy.test.ts` 的 "QB1"：丢掉第一次安排，之后的修改不再调用 `schedule`，两个修改都在 15 s 之内由心跳的 `pump` 提交）；最坏约两个：房间在 `DIGEST_INTERVAL_MS`（10 s，06 REQ-S45）之内为更早的修订算过摘要、之后又前进了一步（修改之前别的成员提交了）时，心跳的 `pong` 不带摘要，修改等下一个心跳，至多晚约 `PING_INTERVAL_MS + DIGEST_INTERVAL_MS`（约 25 s）（收尾整理，评审 wrapup-b 的 RW-B1：它的 `t3b-lost-schedule-targeted` 的 `leaves` 时间线里，算出摘要的成员提交一次之后离开，房间里没有别的成员的心跳、提交或 `check` 来 `flush` 这个修改，修改之后 23 499 ms 提交；用房间的选项 `DIGEST_INTERVAL_MS: 0` 关掉间隔的对照 8 499 ms；随机的 60 000 个世界（一个成员在随机的时刻离开）里 3 个超过 16 s，最长 20 342 ms；`session.tidy.test.ts` 的 "RW-B1" 钉住这条时间线：修改之后第一个心跳的 `pong` 不带摘要，修改在第二个心跳提交，关掉间隔时在第一个）。修改不丢，只是晚。没有改：会话分不出一个回调是还没到还是丢了，不靠时间猜它（猜错时同一个 `pump` 安排两次，`schedule` 的延迟是宿主的），能做的就是这里对"一直不回调"做的：等下一次 `pump`，它清掉标记。

> 依据（第十轮的敌意调用者测试，`session.hostile.r10.test.ts`）：`schedule` 抛出的值从编辑器的 `onDirty` 回调传出（改前 92 种里 52 种）；"已安排"的标记只在安排的回调里清掉，一个丢掉的安排使之后的修改不再被安排。

**REQ-C4 撤销栈**：本地撤销栈只含自己的操作；撤销、重做产生的 mutation 像普通本地修改一样被捕获和同步。`UniverEditor` 在应用一批非空的远端操作之后，按选项 `undo` 处理撤销栈：
- `'structure'`（默认）：这批操作里只要有一个不属于 `cells.set`、`rows.set`、`cols.set`、`sheet.set`、`book.set`（即行列结构操作、`merges.*`、`sheet.insert/remove/move`、`opaque`、`exclusive`），就清空该工作簿的撤销栈；
- `'any'`：每批都清空；
- `'never'`：从不清空（LIM-3 完全适用）。

`load()`（快照替换文档）之后总是清空。"清空"就是调用选项 `clearUndo`：用 `UniverEditor.of(univer, unitId, opts)` 构造时它默认是 Univer 的 `IUndoRedoService.clearUndoRedo(unitId)`（该方法不存在时什么也不做）；直接用构造函数且不给 `clearUndo` 时，以上各处都不清空任何东西。适配器层面的细节见 04。

> 依据：撤销栈里是按坐标记录的 Univer mutation；远端改了结构之后坐标失效，执行会写到错误的位置。不清空的那几类只会造成"我的撤销覆盖了别人后来的修改"，这是 LWW 语义下接受的结果（LIM-3）。

## 12. WebSocket 连接器

**REQ-C30 `webSocketConnect(url, WebSocketImpl?)`** 返回一个 `Connect`，每次调用新建一个 WebSocket：
1. `url` 是字符串，或每次连接时调用的函数。
2. 构造函数取 `WebSocketImpl`，否则取全局 `WebSocket`；两者都没有时 `connect` 同步抛出异常（因此 `start()` 抛出，会话回到没有开始的样子，可以再 `start()`：REQ-C64）。
3. 构造 WebSocket 抛异常时，返回一个什么也不做的 `Wire`，并在一个微任务之后报告 `close`（如同连接失败）。这个 `Wire` 的 `send` 不抛异常也不发送，与 §1.1 的契约不符；但它永远不会报告 `open`，而会话只在 `opened` 时调用 `Wire.send`（§5.3 的 `send`），所以这个 `send` 不会被调用。
4. `onopen` → `handlers.open()`；`onmessage` → `handlers.message(data)`（`data` 不是字符串时先 `String(data)`）；`onclose` → `handlers.close()`；`onerror` → 关闭套接字并 `handlers.close()`。`handlers.close()` 至多调用一次；之后（以及 `Wire.close()` 之后）不再调用任何回调。
5. `Wire.send(raw)`：套接字的 `readyState` 不是 1（OPEN）时抛异常，不发送（满足 §1.1 的契约：抛异常即没有交出；会话因此放弃这个连接），否则发送。`Wire.close()`：标记为已关闭（之后不再调用任何回调，也不调用 `handlers.close()`），然后关闭套接字。
6. 它满足 REQ-C111（收尾整理 pw3）：每个 `onmessage` 交给 `handlers.message` 一次（第 4 点），`Wire.send` 对一帧调用一次套接字的 `send`（第 5 点），WebSocket 按调用的顺序在一条 TCP 连接上发出、按到达的顺序报告收到的帧；套接字不是 OPEN 时 `send` 抛出而不是跳过（第 5 点）；读不了的帧使套接字关闭（浏览器的 WebSocket 与 `ws` 都是：RFC 6455 的"使连接失败"，`ws` 先发 `error`），发送缓冲满时浏览器关闭连接，`onerror`、`onclose` 都报告 `handlers.close()`（第 4 点）。`ws.pw3.test.ts` 用 `ws` 的 WebSocket 断言：与 `serveWebSocket` 之间两个方向各 400 帧，每帧恰好一次、按顺序；服务端发来一个读不了的帧时，会话收到它之前的帧，之后的一个也没有，被告知关闭一次，此后 `Wire.send` 抛出（06 REQ-S210）。变异 C556–C558（每条消息交两次；每帧发两次；不是 OPEN 时不抛出）都被它杀死。浏览器里没有运行这个测试。

## 13. 待决问题

1. **推迟的快照 `hello` 的超时从排定时算起**（新增）。
   位置：`packages/client/src/session.ts` 的 `Session.resync`（排定快照 `hello` 时设 `helloAt`、`hellos` 加一，推迟的 `hello` 由 `sendHello` 发出时再设 `helloAt`）、`Session.tickNow`（`hellos > 0` 且 `now − helloAt > ACK_TIMEOUT_MS` 时放弃连接，REQ-C32）。（第二轮规范评审 SR2-B5：这里原来写的是行号，已过时，改写成函数名。）
   现状：连续重新同步时快照 `hello` 被推迟 `backoff(n − 1)`；REQ-C32 的计时从排定时开始。`backoff.maxMs ≥ ACK_TIMEOUT_MS` 时，连接可能在 `hello` 发出之前就被放弃（随后重连，`needSnapshot` 仍为真，不丢东西，只是多一次连接）。默认参数（`maxMs` 30 s < 60 s）下不会发生。
   评估：只是配置约束（§1.1 的 `backoff` 一行）；会话不检查它。
### 已解决

- 原第 1 条，补发后的重发失败时阶段停在 `live`：重发之后检查 `!opened`（REQ-C16）。
- 原第 2 条，过大的 presence 引起没有退避的循环：`setPresence` 对过大的状态抛异常（REQ-C27 第 1 点）；`attempts` 不再在 `welcome` 处清零（REQ-C10）。
- 原第 3 条，无法解析的 `welcome` 使会话永远等待：等待回答时的解析失败放弃连接，下一个连接要快照（REQ-C9）；另有 hello 超时（REQ-C32）。
- 原第 4 条，两个会话共用 client id 时互相挤下线：被取代的连接收到 `REPLACED`，会话换用新密钥（REQ-C21、REQ-C19）；client id 由密钥派生（05 REQ-P22），正常情况下不会共用。
- 原第 5 条，`seqs` 清理之后已提交的在途变更集被报告为丢弃：去向判定（REQ-C34）与 `uncertain`。
- 原第 6 条，没有连接超时：REQ-C31。
- 原第 7 条，`close()` 与致命错误不报告未确认的修改：`close()` 返回 `Lost`，致命错误发 `stopped` 事件（REQ-C29）。
- 第一次加载之前的本地修改，在会话停止时不被报告（规范更新时发现）：`unconfirmed()` 不论是否已加载都调用 `editor.flush()`，这些修改进入 `stopped` 事件和 `close()` 返回值的 `discarded`（REQ-C25、REQ-C29）。测试："INV-10 / REQ-C25: edits made before the first load are reported when the session stops before it" 及其 `close()` 版本；变异体 C61。
- 补发时在途变更集是孤儿，补发里的条目先被应用（规范更新时发现）：孤儿检查移到应用补发条目之前，补发里的任何条目都不被应用，直接以 `protocol` 重新同步（REQ-C19、REQ-C34）。此前旧 id 下已提交的在途变更集会作为"别人的"条目叠加在本地同一修改之上，原因可能被记成 `conflict` 或 `apply-failed`。测试："REQ-C19 / REQ-C34: when the server gives the session another id, nothing of a continuation is applied…"；变异体 C60。

## 14. 已废弃的编号

无。
