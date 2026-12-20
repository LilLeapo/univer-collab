# 05 · 协议

> **规范性**。本文件规定客户端与服务端之间的线上协议：标识、帧、每条消息的每个字段及其校验、历史哈希、握手、顺序保证、幂等与重发、拒绝码与错误码（含客户端必须的反应）、心跳、限制、版本。
> 服务端如何处理见 [06-server.md](06-server.md)，客户端状态机见 [07-client.md](07-client.md)。实现：`packages/protocol/src/index.ts`（消息类型、`parseClientMessage`、`parseServerMessage`、`chainHash`、`nestsDeeperThan`、`LIMITS`）；client id 的推导在 `packages/server/src/identity.ts`。

| 常量 | 值 |
|---|---|
| `PROTOCOL_VERSION` | `7`（变化见 REQ-P13） |
| `OT_VERSION` | 转换库版本，定义在 `@univer-collab/ot`（`types.ts`），`@univer-collab/protocol` 重新导出；当前为 `8`（变化见 02 的开头；第 8 版之前这一格一直写着 `4`，没有随第 5–7 版更新） |

## 1. 一次会话的全貌

```
客户端                                                服务端
hello{v, ot, unit, key, token?, have?, families?}     ──►
                                                      ◄── welcome{rev, h, client, seq, forgot, snapshot | ops, role, user, peers, caps}
                                                      ◄── presence{client, user, state | leave}   （其他成员的进出与状态）
submit{seq, base, ops}                                ──►
                                                      ◄── ack{seq, rev, h}                     （发给作者：已提交）
                                                      ◄── op{rev, client, seq, user, ops, h}   （发给其他成员）
                                                      ◄── reject{seq, code, msg}               （发给作者：未提交）
                                                      ◄── check{rev, digest}                   （保存快照时发给全体）
presence{state}                                       ──►   （转发给其他成员）
ping{t, rev?}                                         ──►
                                                      ◄── pong{t, rev?, digest?}               （ping 带的 rev 等于 head 时带摘要）
                                                      ◄── error{code, msg, fatal}，随后服务端关闭连接
```

同一连接上可以再次发送 `hello`（重新握手：请求快照、换用新的密钥），见 §6。

## 2. 标识与基本类型

| 名称 | 取值 | 说明 |
|---|---|---|
| `unit` | id（见下） | 文档 id。存储实现可以更严（`FileStorage` 只接受 `^[\w.-]{1,128}$`，见 06） |
| `key` | id | 会话的**密钥**，只出现在 `hello` 里（REQ-P22）。会话在 07 规定的情况下换新密钥 |
| `client` | id | 一个会话在线上的公开身份，由服务端从 `key` 推导（REQ-P22），出现在 `welcome`、条目、`presence` 里 |
| `seq` | count，≥ 1 | 同一 `client` 的变更集序号（REQ-P10） |
| `rev` | count | 服务端提交序号。0 是文档的初始状态；第 r 个提交的变更集得到 rev r。至多 2^53 − 1：服务端不提交更大的（REQ-P41） |
| `h` | hash | 历史哈希（§5）。服务端产生的值总是 16 个小写十六进制字符 |
| `digest` | hash | 模型状态摘要 `digestBook`（§5.3） |
| `user` | 字符串 | 鉴权得出的用户标识，由服务端填写；客户端自报的任何东西都不作为 `user` |
| `role` | `'writer'` \| `'reader'` | 鉴权得出；只有 `writer` 能提交 |

解析时使用的谓词：

| 谓词 | 定义 |
|---|---|
| count | `typeof x === 'number' && Number.isSafeInteger(x) && x >= 0` |
| id | 字符串，长度 1..`MAX_ID_LENGTH`（128）个 UTF-16 码元 |
| hash | 字符串，长度 ≤ 64 个 UTF-16 码元（空串也合法） |
| families | 数组（`Array.isArray`），长度 ≤ `MAX_FAMILIES`（64），下标 0 到 `length − 1` 的每个元素都是 id；空位读作 `undefined`，不是 id（REQ-P39） |

**REQ-P22 client id 由密钥推导**：
1. 会话自己生成密钥 `key`，只在 `hello.key` 里发出，不存储、不与别人共享。默认取值：有 `crypto.getRandomValues` 时为 24 个随机字节的十六进制（48 个字符）；否则 `crypto.randomUUID()`；两者都没有时为 48 个 `Math.random` 十六进制字符（只够区分会话，算不上秘密）。
2. 服务端以 `clientIdOf(key)` 得出 `client`：`key` 的 UTF-8 编码的 SHA-256，base64url 编码后取前 22 个字符（132 位）。客户端自报的任何 id 都不被采用；`welcome.client` 告诉会话它的 id。`RoomOptions.clientId` 可以替换这个函数，只供测试（测试用恒等函数让 id 可读）；部署不得替换。
3. 推论：只知道一个 id（它出现在每个 `op` 和 `presence` 里）的人无法以这个 id 提交或把它的连接挤下线；能做到这些的只有持有同一密钥的人。

> 依据：client id 曾由客户端自报。任何通过鉴权的参与方都能用别人的 id 握手，把对方挤下线，并让对方在途变更集的命运判断出错（R2P-2）。密钥本身不出现在任何广播里，单向函数使公开的 id 不泄露它。

**REQ-P10 变更集身份**：一个变更集由 `(client, seq)` 唯一标识。同一 `client` 下，会话取一个随机起点 `seq0`（`[0, 2^40)` 内均匀的整数，`Math.floor(random() × 2^40)`），它的变更集依次编号 `seq0 + 1, seq0 + 2, …`：每产生一个**新**变更集加 1；重发沿用原来的 `seq`；同一个 `(client, seq)` 永远只代表一个变更集（它的 `ops` 可以因转换而改写，见 REQ-P11）。会话换用新密钥（也就是新 `client`）时重新取 `seq0`。这是会话的编号规则，服务端不强制它：服务端只记住每个 client 最后一个已提交的 seq（REQ-P4），不记住被拒绝的，忘记这个 client 之后连已提交的也不记得（REQ-P23）。所以持有这个密钥的客户端不守它时：用一个被拒绝的 seq 再发送（原样或换了内容），它可能被提交（REQ-P76 第 1 点，`hub.pw3.test.ts`）；被忘记之后用一个已提交的旧 seq 写新的 `submit`，它被提交，日志里这个 `(client, seq)` 有两个条目（08 INV-6 的例外，`hub.pw4.test.ts`）。两种情形对别人都与这个写者写一个新的变更集一样（REQ-P76 第 3 点）。诚实的会话守这条规则：新变更集取新的 seq，收到拒绝后不再发送那个变更集（07 REQ-C15），只按 REQ-P11 重发在途的；07 REQ-C34 第 3 行依赖的就是它自己的编号（收尾整理 pw4，RWP2-B2）。

> 依据：两个会话持有同一密钥时（复制了浏览器配置、随机源损坏），若序号都从 1 开始，服务端记得的"该 client 的最后 seq"会被另一个会话误认为自己的变更集已提交，从而静默丢失修改（R2P-3）。随机起点使两个会话的序号区间重叠的概率可以忽略（n 个变更集约为 n / 2^40），而会话可以用 `welcome.seq` 是否落在自己用过的区间 `(seq0, seq]` 内来发现别人在用这个 id（REQ-C18）。

**条目（`Entry`）**：一个已提交的变更集。日志里存的、`op` 消息和 `welcome.ops` 里发的都是它。

| 字段 | 类型 | 含义 |
|---|---|---|
| `rev` | count | 它的 rev |
| `client` | id | 作者的 client id |
| `seq` | count | 作者给它的 seq |
| `user` | 字符串 | 提交时作者连接的 `user` |
| `ops` | `Op[]` | 服务端转换之后、实际提交的 COP 列表（02）。可以为空 |
| `h` | hash | 截至并包括本条的历史哈希 |

**REQ-P41 rev 的上限**：rev 是 count，所以至多 2^53 − 1（`Number.MAX_SAFE_INTEGER`）。服务端不提交会得到更大 rev 的变更集：它以 `reject TOO_LARGE`（`the document has as many revisions as a frame can count`）回答，什么也不提交（06 REQ-S83）。文档在 2^53 − 1 处照常打开、读取，只是不能再修改（10 LIM-76）。

> 依据（第七轮评审 R7P-B5）：存储在 2^53 − 1 处的文档，房间照样提交下一个变更集，得到 rev 2^53；`ack`、`op` 带着这个 rev，客户端的解析拒绝它们（不是 count），每个会话重新同步，`welcome` 的 `rev` 同样不能通过，从此没有会话能打开这个文档。一秒提交一百万次也要约 285 年才到这个数，所以只有存储被写坏或伪造时才会遇到；但服务端发出的每一帧都要通过客户端的解析（REQ-P30），这是它唯一不在值进入处检查的数。

## 3. 帧

**REQ-P8 帧**：
1. 每个 WebSocket **文本**帧恰好承载一个 JSON 值，且该值必须是对象（不能是数组、`null` 或标量）。服务端传输收到二进制帧时以关闭码 1003 关闭连接（06）。
2. 客户端发出的帧，其 JSON 文本长度（UTF-16 码元）不得超过 `MAX_FRAME_CHARS`（默认 4 194 304，可由 `HubOptions.maxFrameChars` 配置）。服务端解析时检查；会话每次都会重发的帧（`hello`、`presence`）超长时按 REQ-P40 回答。
3. 客户端解析服务端的帧时，文本长度上限是 268 435 456 个 UTF-16 码元（`parseServerMessage` 的默认参数，不在 `LIMITS` 中）。
4. 两个方向的帧，嵌套深度都不得超过 `MAX_FRAME_DEPTH`（128 层；顶层对象是第 1 层）。这项检查在 `JSON.parse` 之后、任何递归处理（规范形式、校验、大小计算）之前进行，检查本身用显式栈遍历，不递归（`nestsDeeperThan`）。
5. 解析按以下顺序检查，第一个不满足的给出原因：不是字符串（`frame is not text`）、超长（`frame too large`）、有解码后含反斜杠的键（`frame has a key with a backslash`，REQ-P29）、不是 JSON（`frame is not JSON`）、不是对象（`frame is not an object`）、过深（`frame is nested too deeply`）、含反斜杠而不是 `JSON.stringify` 写出的样子（`frame with an escape is not written as JSON.stringify writes it`，REQ-P28）、未知 `type`、字段不合格（§4）。REQ-P29 的检查在 `JSON.parse` 之前，所以一个不是 JSON 的文本，只要 REQ-P29 的扫描在里面找到含反斜杠的键（例如 `{"\\":}`），原因就是 `frame has a key with a backslash`；扫描没有找到（包括字符串没有闭合）时才是 `frame is not JSON`。
6. 帧解析失败时：
   - 服务端：发 `error{code:'PROTOCOL', msg:<原因>, fatal:false}`，随后关闭连接。
   - 客户端，正在等待某个 `hello` 的回答时：把它当作服务端发来的 `error{PROTOCOL}` 处理（发 `error` 事件，放弃这个连接，重连并要快照，见 REQ-C9）。其余时候：重新同步，原因 `protocol`（07）。

**REQ-P40 会话每次都会重发的超长帧**：服务端收到长于 `MAX_FRAME_CHARS` 的帧时，若它是会话每次尝试都会原样再发的帧，回答 `error{VERSION, fatal:true}`（`frame too large: this server takes frames of at most N characters`，N 是服务端的 `maxFrameChars`）并关闭连接，同时告诉运维（06 REQ-S84）；别的超长帧照旧是 `error{PROTOCOL, fatal:false}`（`frame too large`，REQ-P8 第 6 点）。超长的帧不解析，所以按它的开头与长度判断（`unshrinkable`，由 `@univer-collab/protocol` 导出）：
1. 以 `{"type":"hello",` 开头、长度不超过 `MAX_HELLO_CHARS` 的帧是 `hello`。`MAX_HELLO_CHARS` = 6 × (`MAX_TOKEN_CHARS` + (2 + `MAX_FAMILIES`) × `MAX_ID_LENGTH` + 64) + 4 096 = 104 320：每个字段取最长（`unit`、`key`、64 个族名各 128 个码元，`token` 8 192 个，`have.h` 64 个），每个码元都写成 6 个字符的转义，再加上其余字段与引号的余量。本仓库的会话写出的 `hello` 都以这 16 个字符开头（`JSON.stringify`，`type` 在最前）。
2. 以 `{"type":"presence","state":` 开头、长度不超过 `MAX_PRESENCE_FRAME_CHARS` = 28 + `MAX_PRESENCE_CHARS` = 4 124 的帧是 `presence`：会话把检查过的状态的文本（第二十二轮起是读回再写出的文本，REQ-P68）原样放进这个外壳（07 REQ-C44），每个 `welcome` 之后再发一次（REQ-C27）。

> 依据（第七轮评审 R7P-B8）：部署把 `maxFrameChars` 设得比会话的 `hello` 小（例如 60），或比会话可以设的在线状态（至多 `MAX_PRESENCE_CHARS`）的帧小，Hub 对每次尝试都以不致命的 `PROTOCOL` 拒绝；会话重连、要快照、发出同样的帧，永远如此，应用只看到一串不致命的错误，运维什么也不知道。`maxFrameChars` 是服务端的设置，会话改变不了它：答复应让它停下，并让能改的人知道。不在 Hub 构造时要求 `maxFrameChars` 不小于 `MAX_HELLO_CHARS`：`hello` 的实际长度通常只有一两百个字符，而测试与部署用小的 `maxFrameChars` 是合法的（`hub.test.ts` 接受 1，`ws.test.ts` 用 200 与 1 000）。按开头判断的代价：另一个实现写出的 `hello` 若键的次序不同，超长时得到的仍是 `PROTOCOL`（照旧）；一个长度在上限之内、以这些字符开头的帧即使不是合法的 `hello`，也以 `VERSION` 结束那个连接，这对发出它的客户端无害——它的下一次尝试是同样的帧。

> 依据：第 4 点——V8 的 `JSON.parse` 能解析很深的嵌套，而之后的 `canon`、`JSON.stringify` 是递归的；一个深嵌套的帧曾让 Node 客户端进程因栈溢出退出（R2P-12），让服务端的解析函数抛出异常（R2P-13）。第 6 点——等待回答时若只"重新同步"，会话会继续等待一个可能永远不会再来的回答（被丢弃的那一帧也许就是 `welcome`）。

**REQ-P28 含转义的帧**：帧的文本含有反斜杠（`\`，也就是含有 JSON 转义）时，两个解析函数只在 `JSON.stringify(JSON.parse(帧))` 与帧的文本逐字相同时接受它；否则按 REQ-P8 视为解析失败。不含反斜杠的帧照旧：任何空白、任何键的次序都可以。`JSON.stringify` 指 ECMAScript 2019 起的（"well-formed"）`JSON.stringify`，不带缩进参数。这项检查在深度检查之后（它递归）、字段校验之前。第十三轮（评审 R13P-B1，REQ-P58 第 3 点）：`JSON.parse` 读出的值写不回帧的文本时，帧由不经过引擎 JSON 解析的 `readText` 再读一次，读出的值写得回原文就接受它；仍写不回（帧不是 `JSON.stringify` 写的样子，或不是 JSON）才按 REQ-P8 视为解析失败，原因不变。所以 10 LIM-46 那样被引擎读错的帧不再被拒绝。这是接收方的规则，发送方照旧写 `JSON.stringify` 的样子：两端各自按自己的版本接收，旧的一端拒绝的帧新的一端接受，不需要提升版本（§15）。

两端都用 `JSON.stringify` 写帧，所以本仓库的客户端与服务端发出的帧总能通过。用别的语言写的客户端，在帧里有任何需要转义的字符（`"`、`\`、U+0000–U+001F、单独的代理码元）时，必须写出与 `JSON.stringify` 逐字相同的文本：没有空白；键的次序是 ECMAScript 对象的属性次序（像数组下标的键——`0` 到 2³² − 2 的十进制、没有前导零——按数值升序在前，其余按出现的次序）；数按 ECMAScript 的 `Number::toString`（最短的往返形式，`1e21` 起与小于 `1e-6` 用指数，没有 `+`、没有多余的 `0`；`-0` 写作 `0`）；字符串里只转义 `"`、`\` 和控制字符（`\b \f \n \r \t`，其余写作小写十六进制的 `\u00xx`），单独的代理码元写作小写的 `\udxxx`，其余一切（包括 `/`、非 ASCII 字符、U+2028）原样写出。最简单的做法是：帧里不需要转义时随便写，需要时照这个规则写。

> 依据：Node 24（V8 13.6）的 `JSON.parse` 在一种情形下把对象的键读错：同一个进程里先有过一个对象——`JSON.parse` 得到的，或者由对象字面量建成的（例如代码里写的 `{ a: 0, '\\': 1 }`）——其中某个位置（前面的键相同）是一个含反斜杠的键 K1；之后解析的对象在同一位置有一个写成转义形式的键 K2，而 K2 的原文按 K2 解码后的长度截下来恰好等于 K1 时，返回的对象里这个键是 K1 而不是 K2，值放在错误的键下，没有任何报错（例如先 `{"a":0,"\\":0}`，再 `{"a":0,"\n":0}`，得到键 `a` 与 `\`）。这是 V8 已知的缺陷，据说后来的版本已修正，Node 22 据说没有；本仓库没有核实哪个版本修正了它。后果：一个变更集被提交成作者没有写的东西（`hub.test.ts`「R4T-F2 …」在修正前就是这样失败的：提交的键是 `\`）。作者的会话在 `ack` 处发现哈希不符，以 `diverged` 重新同步、把这个变更集报告为 `uncertain`，但提交了的错误内容留在历史里，别的成员照样应用了它（R4T-F2）。读错的键与原文必然不同，而原文没有转义就无从读错，所以"含反斜杠时 `JSON.stringify` 写回原文"排除了它，且不依赖知道是哪个引擎、哪个版本。代价：没有反斜杠的帧只多一次 `includes`；有反斜杠的，一次 `JSON.stringify` 与一次比较，以及一个与帧一样长的临时字符串。本机测得（线程 CPU 时间，中位数）：约 4.2 Mi 字符、32 万个转义的 `submit`，`parseClientMessage` 由 53 ms 到 63 ms；64 Mi 字符的 `welcome`，`parseServerMessage` 由 872 ms 到 1 009 ms。只要求含反斜杠的帧是规范形式，而不是每个帧都是：不含转义的帧不受这个缺陷影响，要求它们也是规范形式只会让用别的语言写的客户端更难写，换不来什么。被拒绝的帧按 REQ-P8 第 6 点处理：服务端回 `PROTOCOL`，作者的会话重新同步、把未确认的修改报告为丢弃（INV-10）；还剩下的见 10 LIM-46。在试过的情形里，对象的第一个键不受影响，对 `{}` 逐个赋值建成的对象（只试过一种）没有引起读错。REQ-P29 之后，帧本身不再能在进程里建出这样的对象（带这种键的帧在解析之前就被拒绝）；这项检查留作网，因为进程里的其他东西仍能建出它：嵌入的应用或库自己的 `JSON.parse` 与对象字面量、存储读入的文件（06 REQ-S64，10 LIM-49）。

**REQ-P29 含反斜杠的键**：帧里任何一个对象键，解码之后含有反斜杠（`\`）时，两个解析函数在 `JSON.parse` 之前就拒绝这个帧（`frame has a key with a backslash`），按 REQ-P8 视为解析失败。不论这个键在哪一层、哪个字段里（`presence` 的 `state`、操作、`welcome` 的快照、解析时会被丢弃的多余字段），在任何引擎上都是这样。值里的反斜杠不受影响。

检查只在文本含反斜杠时进行（没有反斜杠就没有转义，也就没有含反斜杠的键），是对文本的一遍扫描（`hasKeyWithBackslash`），时间与帧长成正比：从头起，每个 `"` 开始一个字符串，字符串到下一个没有被转义的 `"` 为止，其中 `\` 与它后面的一个码元一起跳过；字符串里有转义 `\\` 或 `\u005c`（末位的 `c` 大小写不限），且字符串之后跳过 JSON 空白（空格、制表、换行、回车）紧接着 `:` 时，帧有这样的键；没有闭合的字符串结束扫描，结果是没有。对合法的 JSON 文本，这恰好是"有一个解码后含反斜杠的键"。对不是 JSON 的文本，扫描的结果没有意义，只决定给出哪个原因（REQ-P8 第 5 点）。

本仓库的两端都不发这样的键：会话的 `setPresence` 对有这种键的状态抛出异常（07 REQ-C27），操作里本来就不能有（02 REQ-M41，`validateOp`；`ModelEditor` 与适配器在修改发生的地方拒绝）。服务端发出的键来自 `presence` 状态、操作与快照，前两者在进入服务端时已经过这条规则与 REQ-M41；快照与日志例外：在 `OT_VERSION` 4 之前存下、本来就带这种键的文档，服务端照原样发出，会话拒绝它（10 LIM-46）。

> 依据：REQ-P28 只让读错了键的帧不能通过，帧本身仍能触发缺陷：一个带 K1 的帧被解析（哪怕随后因为字段不合格被拒绝），进程里就有了那个形状的对象，此后谁的帧在同一位置带 K2，都被 REQ-P28 拒绝，直到进程重启。所以任何能连上服务端的人，用一个帧（`hello` 之前的 `presence`、带多余字段的 `ping`、`submit` 里单元格的自定义数据，都试过）就能让别人的一类修改在这个进程里一律提交不了（第五轮协议处置的跟进，`hub.test.ts`「REQ-P29 …」在修正前是这样失败的）。在解析之前拒绝，帧就不会在进程里建出这样的对象。拒绝而不是删去这些键：删去要先解析，而解析正是要避免的。代价：带这种键的帧在任何引擎上都被拒绝；操作里本来就不能有（REQ-M41），`presence` 的状态与多余字段里从此也不能有。扫描的代价（本机，线程 CPU 时间）：4 Mi 字符的恶意文本（全是 `"`、全是转义的引号、全是反斜杠、`"\` 交替、没有闭合的字符串、键后跟一长串空白、全是 `"\\"` 字符串、几乎全是转义的合法 `submit`）各 23–47 ms；约 4.2 Mi 字符、32 万个转义的 `submit`，扫描本身约 6.6 ms，`parseClientMessage` 由 63 ms（只有 REQ-P28）到 70–71 ms（两次运行）；64 Mi 字符的 `welcome`，`parseServerMessage` 由 1 009 ms（一次运行）到 1 157–1 189 ms（两次运行；每次运行取 5 次的中位数）。扫描在合法 JSON 上与解码后的键逐一比较过（`keys.scan.test.ts`：2 万个随机生成的值，键与值里有反斜杠、引号、`\u005c`、冒号、空白、控制字符、单独的代理码元，写成 `JSON.stringify` 的样子和随机转义的样子）。REQ-P28 不变：进程里的其他东西仍能建出那个形状的对象（10 LIM-46）。

**REQ-P30 服务端发出的每一帧都通过客户端的解析**：服务端发出的每一帧，`parseServerMessage` 都接受它。服务端在值进入它的地方检查它，而不是在发出时：
1. 在线状态：`presence.state` 的嵌套不超过 `MAX_PRESENCE_DEPTH` = `MAX_FRAME_DEPTH` − 3 = 125 层（`state` 本身是第 1 层）。状态最深处在 `welcome` 里：帧（第 1 层）、`peers`（第 2 层）、成员（第 3 层）之下。`parseClientMessage` 在大小检查之后拒绝更深的状态（`presence: too deep`），服务端按 REQ-P8 第 6 点回 `error{PROTOCOL, fatal:false}` 并关闭连接：发出者的会话按 `PROTOCOL` 重连、要快照（它自己有缺陷：本仓库的会话在 `setPresence` 处就拒绝这样的状态，07 REQ-C44）；状态不被保存，之后加入的成员照常得到 `welcome`。
2. 存储里的文档：快照里进入 `welcome` 的字段（`rev`、`h`、`forgot`、`seqs` 的键与值）和日志条目的字段（`rev`、`client`、`seq`、`user`、`ops`、`h`）按解析函数的谓词检查（06 REQ-S73）；条目只以这六个字段发出，存储给出的别的成员不进入帧。
3. 部署给出的函数：`authenticate` 返回的身份与 `clientId` 返回的 id 在 Hub 里检查（06 REQ-S74）；不合格时 `hello` 以 `INTERNAL`（不致命）拒绝，原因只告诉运维（`onError`），从不发出。
4. 房间的 `families` 在构造时检查（06 REQ-S76）。

谓词与解析函数共用：`isCount`、`isId`、`isHash`、`isEntry`（`entryFault` 说出哪个字段不合格）、`familiesOf`（REQ-P39）由 `@univer-collab/protocol` 导出。

**REQ-P39 族列表只有一个谓词**：`hello.families`、`welcome.caps.families`、`RoomOptions.families`（06 REQ-S86）、`HubOptions.room.families`、`SessionOptions.families`（07 REQ-C53）都由 `familiesOf` 检查：它是 §2 的 families 谓词，按下标 0 到 `length − 1` 逐个读元素（每个只读一次，空位读作 `undefined`），合格时返回读到的元素组成的新数组，否则返回 `null`。用它的地方保存它返回的副本，此后只用副本：给出的数组之后被改动（或元素是每次读都不同的 getter），发出的帧不受影响。第二十一轮（评审 R21P-A3）：它经 REQ-P50 的 `arrayFrom(x, MAX_FAMILIES)` 读，从不抛出：撤销的代理、抛出的陷阱或元素的 getter、抛出任何东西的 `length` 是 `null`（之前 `Array.isArray`、`length` 与元素是直接读的，部署的 `room.families` 与会话的 `families` 使 `new Hub`、`Room.create` 与 `new Session` 抛出引擎的 `TypeError` 或那个值抛出的东西，06 REQ-S76、07 REQ-C53；`protocol.r21.test.ts` 的 "R21P-A3"）。

> 依据（第七轮评审 R7P-B4）：会话、Room、Hub 各自用 `Array.isArray(x) && x.length <= MAX_FAMILIES && x.every(isId)` 检查，而 `every` 跳过空位：`['cf', , 'x']`（或 `new Array(2)`）通过，`JSON.stringify` 把空位写成 `null`，于是每个 `hello` 带 `null`，服务端以 `VERSION` 拒绝；在服务端则每个 `welcome` 的 `caps` 带 `null`，每个会话拒绝它、重连，永远如此，没有一个人能打开文档。检查之后保存的是给出的数组本身，之后的改动同样进入帧。解析函数收到的是 `JSON.parse` 的结果，没有空位，它们用同一个谓词只是为了只有一个定义。

> 依据（第六轮评审 R6P-A1、A4、B6）：一个只读者设了 126 层深的在线状态（服务端的帧上限只要求它不超过 127 层），之后每个加入者的 `welcome` 都有 129 层，会话拒绝它、以 `PROTOCOL` 重连，又拿到同样的 `welcome`，没有一个人能再进入这个文档，直到那个只读者离开。存储里 `forgot` 为 −1、`h` 为 65 个字符的快照，`seq` 为 1.5 的条目，被房间照样打开、照样发出，每个会话都拒绝。鉴权函数返回 `role: 'editor'` 或数值的 `user` 时，`welcome` 同样不能通过。所以在值进入的地方检查，用与客户端相同的谓词；仿真把 Hub 发出的每一帧交给 `parseServerMessage`，有一帧不通过即失败（09，`net.ts` 的 `refused`）。

**REQ-P31 不能被接受的 `hello` 以致命错误拒绝**：`hello` 的字段里，会话不能在下一次尝试时改变的，解析失败时服务端以使会话停止的错误码回答：`v`、`ot` 不是 count，`unit` 不是 id，`conn` 不是 count，`have` 不合格，`families` 不合格 → `VERSION`（这些由客户端的构建或选项决定）；`token` 不是字符串或超过 `MAX_TOKEN_CHARS`（8 192）→ `AUTH`。消息就是解析的原因（`hello: bad version`、`hello: bad unit or key`、`hello: bad conn`、`hello: bad have`、`hello: bad families`、`hello: bad token`），`fatal: true`。`key` 不是 id 时仍是 `PROTOCOL`（不致命）：会话每次重连都换新的密钥（10 LIM-59）。帧本身的缺陷（不是 JSON、过深、未知 `type` 等）仍是 `PROTOCOL`。解析函数的失败结果带 `code`（`VERSION` 或 `AUTH`）时 Hub 用它，没有时用 `PROTOCOL`。

本仓库的会话在这些值进入的地方就拒绝它们（07 REQ-C43）：选项在构造时，token 函数的返回值在发出 `hello` 之前。

> 依据（第六轮评审 R6P-B5）：一个 9 000 个字符的 token、一个 129 个字符的族名，服务端都以 `PROTOCOL`（不致命）拒绝；会话重连、要快照、发出同一个 `hello`，永远如此，应用只看到一串不致命的错误。客户端不能改变的东西，答复就应让它停下。

**REQ-P32 调用不展开长度由用户决定的数组**：协议、服务端、客户端的源代码里，没有一个调用把长度由用户决定的数组展开成参数（`f(...xs)`、`new C(...xs)`、`f.apply(t, xs)`）：一个调用至多接受约 12.4 万个参数（V8 13.6），更多时抛出 `RangeError`。按元素逐个追加。`spread.r6.test.ts` 用 TypeScript 的解析器列出这些目录里每一个这样的调用，每一个都必须列为有界（写明原因）；适配器里的两处列为适配器修复的事项（10 LIM-61）。

> 依据（第六轮评审 R6P-B2）：会话以 `buffer.push(...local)` 收下编辑器一次 flush 交出的修改；一次 flush 交出约 13 万个操作时这一句抛出 `RangeError`，修改已经离开编辑器，哪里都没有报告（INV-10）。

**REQ-P7 字段**：每条消息必须满足 §4 表中的校验，否则按 REQ-P8 视为解析失败。`type` 不是本文件列出的值也是解析失败。两个解析函数都**只保留表中列出的字段**，从这些字段重新构造消息，其余字段被丢弃（包括 `welcome.peers` 的元素和 `caps`）。解析通过不代表消息被接受：例如 `submit.ops` 的内容由房间校验，不合格得到 `reject`（06）；条目里 `ops` 的内容由会话在使用前校验（07）。

## 4. 消息

### 4.1 客户端 → 服务端

#### `hello`

| 字段 | 必需 | 校验 | 含义 |
|---|---|---|---|
| `type` | 是 | `'hello'` | |
| `v` | 是 | count | 协议版本。≠ `PROTOCOL_VERSION` → `VERSION`（REQ-P12）。不是 count → `VERSION`（REQ-P31） |
| `ot` | 是 | count | 转换库版本。≠ `OT_VERSION` → `VERSION`。不是 count → `VERSION`（REQ-P31） |
| `unit` | 是 | id | 要打开的文档。不是 id → `VERSION`（REQ-P31） |
| `key` | 是 | id | 本会话当前的密钥（REQ-P22）。不是 id → `PROTOCOL`，不致命（10 LIM-59） |
| `conn` | 否 | count | 本连接是这个会话打开的第几个连接：每个新连接加一，换密钥不清零。省略按 0 计。同一 client id 的两个连接谁留下由它决定（REQ-P24）。不是 count → `VERSION`（REQ-P31） |
| `token` | 否 | 字符串，长度 ≤ `MAX_TOKEN_CHARS`（8 192） | 原样交给服务端的鉴权函数（06）。不合格 → `AUTH`（REQ-P31） |
| `have` | 否 | 对象 `{rev: count, h: hash}` | 客户端持有的历史位置：已应用到 `rev`，该处的历史哈希是 `h`。省略表示要快照。不合格 → `VERSION`（REQ-P31） |
| `families` | 否 | families（§2，REQ-P39） | 客户端能应用的 opaque 族。不合格 → `VERSION`（REQ-P31） |

客户端总是发送 `families`（可以是空数组）和 `conn`；有 token 时发送 `token`；当且仅当它已有文档且不需要快照时发送 `have`（07）。同一连接上的各个 `hello` 带同一个 `conn`。

#### `submit`

| 字段 | 必需 | 校验 | 含义 |
|---|---|---|---|
| `type` | 是 | `'submit'` | |
| `seq` | 是 | count 且 ≥ 1 | 变更集的 seq（REQ-P10） |
| `base` | 是 | count | 发送这一帧时客户端已应用到的 rev；`ops` 定义在该 rev 的服务端状态之上 |
| `ops` | 是 | 数组 | COP 列表。内容不在解析时校验 |

#### `presence`

| 字段 | 必需 | 校验 | 含义 |
|---|---|---|---|
| `type` | 是 | `'presence'` | |
| `state` | 是 | 对象或 `null`；`JSON.stringify(state).length ≤ MAX_PRESENCE_CHARS`（4 096；`state` 是解析帧读到的值，量的是它再写出的文本，REQ-P68）；嵌套不超过 `MAX_PRESENCE_DEPTH`（125 层，`state` 本身是第 1 层；更深：`presence: too deep`，REQ-P30）；任何深度上都没有解码后含反斜杠的键（REQ-P29，在解析之前对整个帧检查） | 本用户的在线状态（选区、名字等），内容由应用定义。缺少该字段即解析失败 |

#### `ping`

| 字段 | 必需 | 校验 | 含义 |
|---|---|---|---|
| `type` | 是 | `'ping'` | |
| `t` | 是 | 有限数 | 原样回在 `pong.t` 里。会话填本地时钟的毫秒数 |
| `rev` | 否 | count | 客户端已应用到的 rev，只在它没有任何未确认的修改时发送；请求该 rev 的摘要（REQ-P19） |

### 4.2 服务端 → 客户端

#### `welcome`

| 字段 | 校验 | 含义 |
|---|---|---|
| `type` | `'welcome'` | |
| `rev` | count | 服务端当前的 head |
| `h` | hash | head 处的历史哈希 |
| `client` | id | 服务端从 `hello.key` 推导出的本会话的 client id（REQ-P22） |
| `seq` | count | 服务端记得的、该 `client` 最后一个已提交变更集的 seq；0 表示没有，或已被遗忘（REQ-P23） |
| `forgot` | count | 遗忘水位（REQ-P23）；0 表示从未遗忘过 |
| `snapshot` | 若出现，必须是对象 | head 处的模型，`bookToJson` 格式（02） |
| `ops` | 若出现，必须是数组且每个元素是合格的条目 | `(have.rev, rev]` 的全部条目，按 rev 升序；可以是空数组 |
| `role` | `'writer'` 或 `'reader'` | 本连接的角色 |
| `user` | 字符串 | 本连接的用户 |
| `peers` | 数组，每个元素是合格的成员 | 其他成员。合格的成员：对象，`client` 是 id，`user` 是字符串，`state` 省略、为 `null` 或为对象；解析结果是 `{client, user, state}`，省略的 `state` 成为 `null`。任何一个元素不合格，整条 `welcome` 解析失败 |
| `caps` | 对象，`families` 合乎 families 谓词（§2，REQ-P39），`exclusive` 是布尔值 | 服务端复制的 opaque 族；是否接受 `exclusive` 操作 |

`snapshot` 与 `ops` **恰好出现一个**，否则解析失败。

合格的条目：`rev` 是 count，`client` 是 id，`seq` 是 count，`user` 是字符串，`ops` 是数组，`h` 是 hash。

#### `ack`

| 字段 | 校验 | 含义 |
|---|---|---|
| `type` | `'ack'` | |
| `seq` | count | 被确认的变更集的 seq（作者是本连接的 `client`） |
| `rev` | count | 它得到的 rev |
| `h` | hash | 该 rev 处的历史哈希 |

#### `op`

`{type:'op'}` 加上一个条目的全部字段（`rev`, `client`, `seq`, `user`, `ops`, `h`），校验同上面"合格的条目"。发给作者以外的成员。

#### `reject`

| 字段 | 校验 | 含义 |
|---|---|---|
| `type` | `'reject'` | |
| `seq` | count | 被拒绝的变更集的 seq |
| `code` | §9 表中的一个 | 拒绝原因 |
| `msg` | 字符串 | 给人看的说明，不供程序解析 |

#### `check`

| 字段 | 校验 | 含义 |
|---|---|---|
| `type` | `'check'` | |
| `rev` | count | 摘要对应的 rev（发送时的 head） |
| `digest` | hash | 服务端模型在 `rev` 处的 `digestBook` |

#### `presence`

| 字段 | 校验 | 含义 |
|---|---|---|
| `type` | `'presence'` | |
| `client` | id | 哪个成员 |
| `user` | 字符串 | 该成员的用户 |
| `state` | 省略、`null` 或对象；没有含反斜杠的键（REQ-P29，对整个帧） | 该成员的在线状态；`null` 表示没有 |
| `leave` | 不校验；只有 `leave === true` 算数 | 该成员离开 |

解析结果只有两种形状：`leave === true` 时为 `{client, user, leave: true}`，否则为 `{client, user, state}`（省略的 `state` 成为 `null`）。服务端只发三种形状：加入 `{client, user, state: null}`、更新 `{client, user, state}`、离开 `{client, user, leave: true}`。

#### `pong`

| 字段 | 校验 | 含义 |
|---|---|---|
| `type` | `'pong'` | |
| `t` | 数 | 对应 `ping` 的 `t` |
| `rev` | 与 `digest` 同时出现或同时省略；出现时是 count | 摘要对应的 rev |
| `digest` | 同上；出现时是 hash | 服务端模型在 `rev` 处的 `digestBook`（REQ-P19） |

只出现 `rev`、`digest` 之一是解析失败。

#### `error`

| 字段 | 校验 | 含义 |
|---|---|---|
| `type` | `'error'` | |
| `code` | §10 表中的一个 | |
| `msg` | 字符串 | 给人看的说明 |
| `fatal` | 解析为 `fatal === true` | 服务端的分类，见 §10。客户端不依据它行动 |

服务端发出 `error` 之后总是关闭该连接。

## 5. 历史哈希与摘要

### 5.1 定义

**REQ-P6 历史哈希**：文档的每个 rev 都有一个历史哈希 `h(rev)`：

```
h(0) = genesis                                           // 创建文档时生成，见 5.2
h(r) = chainHash(h(r−1), client_r, seq_r, ops_r)         // r ≥ 1；ops_r 是实际提交（转换之后）的 ops

chainHash(prev, client, seq, ops) = hashStr(prev + "\n" + client + "\n" + decimal(seq) + "\n" + canon(ops))
```

线上出现的每个 `h`（`welcome.h`、`ack.h`、条目的 `h`）都是它所在 rev 的 `h(rev)`；`hello.have.h` 是客户端认为的 `h(have.rev)`。

`hashStr(s)`：双通道 32 位哈希，输出 16 个小写十六进制字符。

```
h1 = 0x811c9dc5 ; h2 = 0x01000193                     // 32 位无符号整数，下面的运算都取 mod 2^32
for ch in s 的每个 UTF-16 码元（按顺序）:
    h1 = (h1 XOR ch) × 0x01000193
    h2 = (h2 XOR ch) × 0x85ebca6b
    h2 = rotl32(h2, 13)
return hex8(h1) ‖ hex8(h2)                            // 各自补零到 8 位
```

`canon(x)`（02 给出完整定义）：`null`、布尔、数、字符串按 ECMAScript `JSON.stringify` 输出；数组为 `[` + 各元素的 `canon` 以 `,` 连接 + `]`；对象的键按 JavaScript `Array.prototype.sort()` 的默认顺序（UTF-16 码元序）排序，跳过值为 `undefined` 的键，输出 `{` + `JSON.stringify(键) + ":" + canon(值)` 以 `,` 连接 + `}`。

**REQ-P9 校验链**：客户端必须核对它接受的每一段历史（细节与反应见 07）：
- 每个远端条目：先按 02 校验 `e.ops` 的格式（不合格 → 重新同步，`apply-failed`），再核对 `chainHash(本地 h, e.client, e.seq, e.ops) = e.h`，否则重新同步（`diverged`）。
- 每个确认（`ack`，以及补发历史里自己的条目）：`chainHash(本地 h, 本会话 client, seq, 本地在途 ops) = h`，否则重新同步（`diverged`），见 REQ-C1。
- 补发（`welcome.ops`）处理完之后：本地 `(rev, h)` 必须等于 `(welcome.rev, welcome.h)`，否则重新同步（`protocol`）。
- 收到快照时，客户端直接采用 `welcome.h`。

服务端在打开文档时用同一公式核对存储里的日志（06）。

> 依据：只比较 rev 数字时，服务端从旧备份恢复后，客户端手里"同一个 rev、不同内容"的历史会被当成可以继续（R1P-3）；`ack` 不带 `ops`，没有哈希时客户端无法知道服务端提交的内容是否与它本地应用的相同（R1P-1、R1P-6）。哈希把整个历史压成一个值，这两种情况都会在下一次比较时暴露。格式校验在哈希之前，是因为 `canon` 递归遍历 `ops`，必须先确认它的深度有界（R2P-12）。

### 5.2 genesis

服务端创建文档时生成 `genesis = hashStr(unit + "\n" + 当前毫秒时间 + "\n" + Math.random() + "\n" + digestBook(初始状态))`，与 rev 0 的快照一起存储，此后不变。客户端只把它当作不透明的值。唯一的要求是：同一个 `unit` 被删除后重新创建，新历史的 `h(0)` 与旧的不同，从而旧客户端的 `have` 不会被当成新历史的前缀。

### 5.3 摘要

`digestBook(book) = hashStr(canon(bookToJson(book)))`（02）。它覆盖模型的全部可复制状态，包括 `opaque` 链。用于 `check` 和 `pong`（§12）。

### 5.4 性质

`hashStr` 不是密码学哈希。历史哈希和摘要用来发现**故障**造成的分叉（备份恢复、两端转换结果不同、两个会话共用密钥、适配器缺陷），不防有意伪造，见 ASM-3。协议里唯一的密码学函数是 REQ-P22 的 SHA-256。

## 6. 握手

**REQ-P14 连接与文档**：
1. 连接上的第一帧必须是 `hello`；之前收到其他类型的帧 → `error{PROTOCOL, fatal:false}` 并关闭。
2. 一个连接只服务一个 `unit`：之后的 `hello` 若 `unit` 不同 → `error{PROTOCOL, fatal:false}` 并关闭。
3. 同一连接上可以再次发送 `hello`（同一个 `unit`）。每个 `hello` 都会被重新鉴权，并且**至多**得到一个回答：一个 `welcome`，或一个 `error` 之后连接关闭（REQ-P17）。连接没有在它之前被关闭时，它**恰好**得到一个；一个 `error` 关闭了连接之后（更早的 `hello` 的回答，或别的关闭连接的 `error`），同一连接上在那之后到达的 `hello` 不再得到回答，也不起作用：服务端不再处理这个连接上的帧（`hub.pw4.test.ts`：版本不对的 `hello` 与紧跟着的正确的 `hello` 只得到一个 `error{VERSION}`；以 `REPLACED` 拒绝的 `hello` 后面紧跟的 `hello` 不得到回答，也不取代任何连接；收尾整理 pw4，评审者 A 的疑点 QWA1）。回答按 `hello` 的发送顺序到达：服务端按这个顺序回答，传输按发出的顺序、每帧一次地交付（REQ-P75）。
4. 两个 `hello` 的回答之间到达的其他消息属于前一个 `hello`；客户端在收到最新一个 `hello` 的 `welcome` 之前，只处理 `welcome`、`error`、`pong`（REQ-C9）。
5. 一个连接在任意 `HELLO_WINDOW_MS`（10 000 ms）的时间窗内至多发 `MAX_HELLOS`（20）个 `hello`；第 21 个 → `error{PROTOCOL, 'too many hellos', fatal:false}` 并关闭。计数只包括通过了第 2 点和版本检查（REQ-P12）的 `hello`。
6. 服务端正在停机时（06 的 `Hub.close`），任何 `hello` → `error{UNAVAILABLE, fatal:false}` 并关闭。

> 依据：第 5 点——每个不带 `have` 的 `hello` 都让服务端在房间的串行队列里序列化整个模型；一个不读取的连接连发 60 个 67 字节的 `hello`，曾让服务端排出 134 MB 待发送的数据并阻塞其他人的提交（R2P-8）。正常会话在一个连接上只在重新同步和换密钥时再次握手，远低于这个频率。

**REQ-P12 版本与能力**：
- `hello.v ≠ PROTOCOL_VERSION` 或 `hello.ot ≠ OT_VERSION` → `error{VERSION, fatal:true}`，关闭。这项检查在鉴权和文档加载**之前**（06 REQ-S16）：版本不同的客户端在服务端为它查找或装载任何东西之前被告知。
- 服务端复制的 opaque 族（`caps.families`）中有任何一个不在 `hello.families` 里 → `error{VERSION, fatal:true}`（`msg` 列出缺少的族），关闭。这项检查在鉴权和文档加载之后、加入文档时进行（06 REQ-S9）。

每个 client id 只有一个有效连接，是 `conn` 较大的那个：持有同一 `client` 的连接的 `conn` 不小于新 `hello` 的 `conn` 时，新连接收到 `error{REPLACED}` 后被关闭；否则旧连接收到 `error{REPLACED}` 后被关闭（REQ-P2 第 2 点，REQ-P24）。

**REQ-P15 `welcome` 的内容**：
1. `rev`、`h` 是发送时的 head 及其历史哈希。
2. 服务端在下列条件**全部**成立时发 `ops`，否则发 `snapshot`（判定的精确步骤见 06 的"补发判定"）：`hello` 带 `have`；`have.rev ≤ head`；服务端内存里还有 `have.rev` 之后的全部条目；`head − have.rev ≤ MAX_BEHIND`；服务端在 `have.rev` 处的历史哈希等于 `have.h`；这些条目的 JSON 长度之和 ≤ `MAX_CATCHUP_CHARS`。
3. `ops` 恰好是 `(have.rev, rev]` 的条目；`snapshot` 是 head 处的模型。
4. `client` 是 `clientIdOf(hello.key)`（REQ-P22）。
5. `seq` 与 `forgot` 见 §4.2 与 REQ-P23。客户端用它们判断自己的在途变更集是否已提交（REQ-C34），以及 client id 是否被别人用过（REQ-C18）。
6. `peers` 是发送时该文档其他成员的列表；`caps` 是该文档的服务端配置。

**REQ-P23 遗忘水位 `forgot`**：
1. 服务端可以忘记一个 client 的最后一个已提交变更集（从 06 的 `seqs` 中删除），但只能在保存快照时、只对当时**没有连接在该文档里**的 client、并且只在它最后一个已提交变更集的 rev 小于 `快照 rev − MAX_BEHIND` 时。
2. 每忘记一个，`forgot` 更新为 `max(forgot, 快照 rev − MAX_BEHIND)`；`forgot` 随快照持久化，新文档为 0。
3. 由此在任何时刻成立：**若一个 client 最后一个已提交变更集的 rev ≥ `forgot`，服务端记得它**（`welcome.seq` 就是它的 seq）。被忘记的变更集的 rev 一定小于忘记它时的水位，而水位只会升高；从存储重新装载时，水位与 `seqs` 取自同一个快照，同样满足这一点（快照写入失败时，内存里忘记的比存储里多，重新装载后只会记得更多）。
4. 推论：一个 client 只要有连接在该文档里，就不会被忘记（第 1 点）。
5. `welcome.forgot` 是发送时的水位。

> 依据：没有水位时，一个变更集已提交、确认在路上丢失、之后作者离线太久的会话，回来时只看到 `welcome.seq = 0`，分不清"没有提交"与"提交了但服务端已经忘记"；它把修改报告为丢弃，而修改其实在文档里（R2P-6）。有了水位，会话能判断"服务端一定还记得"的情况，其余情况如实报告为"结果未知"（07 的 `uncertain`）。第 4 点使"同一连接上的在途变更集"总能判断（REQ-C34 第 4 行）。

## 7. 顺序保证

**REQ-P75 连接的传输合约**（收尾整理 pw3；第三十一轮评审 R31P-A1、R31P-A2、R31P-B1）：一个连接是一条有序、恰好一次的双向的流。对每个连接的每个方向：
1. 到达的是对端在这个连接上发出的帧，按发出的顺序，每帧恰好一次：不多出任何一方没有发出的帧，同一帧也不到达第二次。
2. 一帧没有到达时，这个方向上它之后发出的帧也都不到达：连接断了。两端由传输报告的关闭（会话的 `handlers.close()`，07 §1.1；Hub 的 `Peer.closed()`，06 REQ-S32）或心跳（REQ-P18）得知。所以到达的总是发出的帧的一个前缀。
3. 做不到第 1、2 点的传输必须关闭这个连接，而不是跳过、重复或重排一帧。

这里说的帧是发送者发出的帧，每发一次算一帧。**传输违反合约**是：同一个保持打开的连接上，发送者只发了一次的帧被传输自己重复、丢掉或重排。**客户端自己再发送一帧**不是：同一个连接上也一样，它发了两次，传输把两帧各交付一次，合约没有被违反。有意的重发、重连之后的重发、跨连接的重放（旧连接上迟到的帧，会话在新连接上的重发）也都不是。它们是不可信的输入，两端必须处理正确（REQ-P76、REQ-P2 第 3 点）。前者是环境失约，后果写在 10 的限制里（下面一段）。

这是对传输的要求，不是线上的规则：帧的格式与意义不变，两端都不为它做专门的检查（也查不全：`welcome` 不说它回答哪个 `hello`；`ack`、`op` 的 rev 只发现一部分违反，REQ-P1）。以它为前提的规则：REQ-P1、REQ-P3（一个连接上收到的 rev 的顺序）、REQ-P14 第 3、4 点（回答按 `hello` 的顺序到达）、REQ-P2 第 3 点（那里的"重复的帧"是跨连接的副本）；07 REQ-C9（第 k 个 `welcome` 回答第 k 个 `hello`）、REQ-C34 第 1、4 行的论证；08 INV-1、INV-10。本仓库的两端满足它：服务端的 `serveWebSocket`（06 REQ-S210）与会话的 `webSocketConnect`（07 REQ-C111），都是 TCP 上的 WebSocket（RFC 6455：TCP 在一个连接里按序、可靠地交付字节，WebSocket 的帧在其中逐个解析，解析不了时关闭连接）。宿主自己写的 `Connect`（07 REQ-C111）与部署自己接在 `hub.accept` 上的传输（06 REQ-S32、REQ-S210）必须同样满足它；一个"至少一次"投递、会在同一个逻辑连接里重放帧，或丢掉一帧而不关闭连接的中继或适配器，不满足。

传输违反它时会怎样，写在 10：LIM-234（打开的连接里丢一帧：副本停在旧修订上，直到房间的下一个条目）、LIM-235（同一连接里多一份 `welcome` 或 `hello`：一个修改提交了又报告为丢弃，副本停在旧修订上）、LIM-236（同一连接里多一份 `submit`：报告为丢弃的修改被提交）。重排多数由 rev 的缺口发现，引起 `protocol` 的重新同步（REQ-P1；第三十一轮评审 A 的世界里重排 1 000 次，没有别的问题）。一个 `welcome` 被它后面的 `op` 超过时不是这样：那个 `op` 在 `welcome` 之前到，按 07 REQ-C9 被忽略，副本在 `welcome` 之后 `live`、`settled` 地停在旧修订上，直到房间的下一个条目使 rev 出现缺口，与 LIM-234 同形（第二轮收尾评审 RWP2-B1：评审者 B 的 `t3-reorder`；B 的扫描 `t11-reorder-sweep` 在 18 000 个世界里各换一对相邻的下行帧，以滞后结束的只有 `welcome`/`op` 这一对，607 个里 55 个；`session.pw4.test.ts`；收尾整理 pw4）。客户端忽略 rev ≤ 已知 rev 的条目（REQ-P3 之后的一段）、把不是在途变更集的自己的条目当作协议错误（REQ-P5），这使同一个条目不被应用两次，不使同一连接里的副本无害。

> 依据（第三十一轮评审 R31P-A1、R31P-A2、R31P-B1，处置记录 `2026-12-16-r31-triage-protocol.md`；收尾整理 pw3）：上面列出的规则一直默认这一点而没有写出来。评审者在同一个连接里重复一帧，得到两条分叉（一个修改提交了又报告为丢弃，会话 `live`、`settled` 地停在旧修订上）；丢掉一个打开的连接上的最后一个 `op` 得到另一条（滞后的副本，没有东西发现它）。第三十一轮协调人这样裁定边界，用户 2026-12-16 确认了它，并作了区分：同一个保持打开的连接上，发送者只发了一次的帧被传输自己重复、丢掉或重排，是环境失约，是限制，本身不阻塞；客户端主动再发送一帧（同一个连接上也算）、有意的重发、重连、跨连接的重放仍是不可信的输入，必须处理正确（REQ-P76）。规范以这个合约为前提，部署的传输满足它（`ws.pw3.test.ts`），违反它的后果与加固的方向在 10。帧与两端的规则都没有变（写出的是一直默认的前提），所以 `PROTOCOL_VERSION` 不变（REQ-P13）。

**REQ-P76 客户端自己再发送的帧**（收尾整理 pw3；用户 2026-12-16 对第三十一轮边界的决定）：客户端自己再发送一帧，不论是在同一个连接上、有意的重发、重连之后，还是跨连接的重放，都不是传输违反 REQ-P75，是不可信的输入。服务端按它收到的每一帧处理，不靠"这一帧以前见过"：
1. `submit`：先按 REQ-P4 查 seq。等于记住的 seq：回同一个 `ack`；小于：不回答；大于：一次新的提交，经过整个提交流水线（06）。服务端不记住被拒绝的 seq，所以一个被拒绝的 seq 再发送时，可能被提交，也可能再被拒绝。REQ-P16 的"不会被提交"说的是会话发出、收到了拒绝的那一份，不包括客户端之后自己再发的。**原样再发送的帧**（同一个 `seq`、`base`、`ops`）不会使一个已提交的变更集再被提交：服务端记得它时，06 REQ-S6 第 1a 步回同一个 `ack`（带当初的 rev，REQ-P1）、第 1b 步丢弃它；忘了这个 client 之后（REQ-P23，06 REQ-S12），它满足 `base < 提交时的 rev < forgot`，走到第 4b 步以 `TOO_OLD` 被拒绝，即使重启时调大了 `MAX_BEHIND`（RWP2-A1，`hub.pw3.test.ts` 的第四个测试，`hub.pw4.test.ts`）。持有密钥的客户端在被忘记之后，用旧的 seq 写一个新的 `submit`（新的 `base`），那是写一个新的修改，与任何写者能做的相同（10 LIM-22），不是再发送：它照常经过流水线，可能被提交，这时日志里这个 `(client, seq)` 有两个条目（08 INV-6 的例外；评审者 B 的 `t8-inv6` S2，`hub.pw4.test.ts`）。
2. `hello`：每个至多得到一个回答，连接没有在它之前被 `error` 关闭时恰好一个（REQ-P14 第 3 点，`hub.pw4.test.ts`）。
3. 对别人，再发送的 `submit` 与这个写者写的一个新的变更集一样：它在房间的队列里占这个身份的位置（06 REQ-S181）；它的追加失败时房间停机，与任何写者的一样（10 LIM-22、LIM-146）；它被提交了，就是一个普通的条目，发给每个成员，房间与诚实的成员保持相同，别人的修改不丢。此外的后果只落在这个客户端自己的副本与账上。原样再发送的帧不使已提交的 `(client, seq)` 在日志里再多一个条目；用旧 seq 写的新 `submit` 可以（第 1 点）。诚实的会话不这样做：收到拒绝后不再发送那个变更集（07 REQ-C15，REQ-C34 第 1 行）；只在新连接上重发没有得到回答的在途变更集（REQ-P11，由 REQ-P4 回答）。它的拒绝随连接丢失时，它重发的那一份可能被提交，它照常收到 `ack`，交代仍然对（REQ-P16，`session.pw4.test.ts`）。

`hub.pw3.test.ts` 固定第 1 点：一个被拒绝的 seq 在状态变了之后再发送，被提交，房间与诚实的成员相同，再发一次得到同一个 `ack`；在这个 client 一个更晚的 seq 提交之后再发送，不回答、不提交；已提交的 seq 在新连接上再发送，得到同一个 `ack`；被忘记之后原样再发送，以 `TOO_OLD` 被拒绝；重启时调大了 `MAX_BEHIND` 之后也一样（第四个测试，RWP2-A1）。`hub.pw4.test.ts`（收尾整理 pw4）固定余下的：被忘记之后原样再发送以 `TOO_OLD` 被拒绝，同一个 seq 换一个新的 `base` 写的新 `submit` 被提交，日志里这个 client 有两个 seq 相同的条目，房间与诚实的成员相同，再原样发送第一份得到第二个条目的 `ack`、不再提交（第 1、3 点）；以关闭连接的 `error` 回答的 `hello` 之后紧跟着送出的 `hello` 不得到回答、不起作用（第 2 点）。`session.pw4.test.ts` 固定第 3 点的最后一句。

> 依据（用户 2026-12-16 对第三十一轮边界的决定；收尾整理 pw3）：REQ-P16 曾写"没有被提交，也不会被提交"，不加限定。对主动再发送被拒绝的 seq 的客户端，这不成立：服务端只记住最后一个已提交的 seq（REQ-P4），把再发送的那一份当作新的提交。评审者 A 的 `p2-dup-rejected` 里房间与 B 都有那一行（1 048 576 行），只有再发送的 A 自己的副本与账不对。这是规范写得不准，不是缺陷：会话的交代只依赖它收到了拒绝的那一份（07 REQ-C34 第 1 行）。收尾整理 pw4（第二轮收尾评审 RWP2-A1、RWP2-B2 与评审者 A 的疑点 QWA1、QWA2，处置记录 `2026-12-17-pw4-triage-protocol.md`）又改了三处写得不准的地方，行为都不变：第 1 点只说原样再发送的帧，日志里同一个 `(client, seq)` 有两个条目的情形（被忘记之后用旧 seq 写的新 `submit`，评审者 B 的 `t8-inv6` S2）写在 06 REQ-S12，08 INV-6 与 REQ-P10 却不加限定；第 2 点说每个 `hello` 恰好得到一个回答，连接被 `error` 关闭之后的 `hello` 却得不到回答；第 3 点说后果只落在这个客户端自己身上，再发送的 `submit` 却像任何写者的变更集一样占队列、可能使房间停机。

**REQ-P1 每个连接上的 rev 顺序**：对每个连接，服务端为提交发出的 `ack` 与 `op` 合在一起按 rev 严格递增、连续，每个 rev 恰好一条：提交时的每个成员都收到该 rev，作者收到 `ack`，其他成员收到 `op`。`check{rev}` 总在该 rev 的 `ack`/`op` 之后。这说的是服务端发出的顺序；会话按这个顺序、每帧一次地收到它们，靠的是传输（REQ-P75）。REQ-P4 的重复 `ack` 不在这个序列里：它回答 seq 等于记住的 seq 的 `submit`，不提交、不占新的 rev，带的是当初提交时的 `rev`、`h`；这个 rev 不大于这个连接此前已有的最大 rev（`welcome.rev` 或之后的 `ack`/`op`），之后的序列照样从那里连续地接下去。会话忽略它（REQ-P3 之后的一段，07 REQ-C14：它的 seq 不是在途变更集的，或它的 rev ≤ 已知 rev）。只有客户端自己再发送一个已提交的 seq 时才有它（REQ-P76 第 1 点）；传输满足 REQ-P75 时，诚实的会话收不到它：它只在新连接上重发在途变更集（REQ-P11），而在途变更集若在旧连接上被提交了，新连接的 `welcome` 的补发里有它（REQ-P5），或快照说明它（07 REQ-C34）。评审者 A 的 `p4-old-ack`、`hub.pw3.test.ts` 的第三个测试（`welcome` 在 rev 1 之后得到 `ack 1@1`）与 `hub.pw4.test.ts` 固定服务端的这个行为；L5 仿真的 `replayUp`（R6P-B7）把已提交的 `submit` 再送一次，会话收到重复的 `ack` 并忽略它（收尾整理 pw4，RWP2-A2）。

**REQ-P3 `welcome` 与之后的流首尾相接**：一个连接收到某个 `hello` 的 `welcome` 之后，它收到的第一个 `ack`/`op` 的 rev 是 `welcome.rev + 1`（REQ-P4 的重复 `ack` 除外：它的 rev ≤ `welcome.rev`，不在序列里，REQ-P1）。若 `welcome` 带 `ops`，`ops` 加上之后的流恰好覆盖 `(have.rev, …]`，没有空洞和重复。连接上第一个 `hello` 得到回答之前，服务端在该连接上只可能发 `error`。"收到"以传输满足 REQ-P75 为前提。

客户端据此：rev ≤ 已知 rev 的条目与 `ack`（包括 REQ-P4 的重复 `ack`）是重复，忽略（07 REQ-C14）；rev > 已知 rev + 1 是协议错误，重新同步（07）。

## 8. 提交、幂等与重发

**REQ-P2 每个 client id 至多一个未确认的变更集、一个有效连接**：
1. 客户端只在没有在途变更集时发送新的 `submit`（新的 seq）。服务端不检查这一点。
2. 同一文档里，一个 `client` 同时只有一个有效连接，按 REQ-P24 决定是哪一个。被取代的连接收到 `error{REPLACED, fatal:false}` 后被服务端关闭（不发该 client 的离开通知）；被拒绝的新连接同样收到 `error{REPLACED, fatal:false}` 后被关闭，它从未成为成员，其他成员听不到它。被取代或被拒绝的连接不再有任何作用：之后从它上面到达的帧一律被忽略。取代发生在被取代的连接在新的 `hello` 之前送到房间的变更集处理之后（06 REQ-S205，第二十五轮评审 R25P-A1）：那个变更集为它的身份在队列外等着时（06 REQ-S181），`hello` 等它，它作为旧连接的帧处理，不被跳过；没有什么从旧连接带给新连接。
3. 第 2 点与 REQ-P4 一起保证：旧连接上的或重复的帧不会造成重复提交。这里的"重复的帧"是**跨连接**的副本：旧连接上迟到的帧（第 2 点），以及会话在新连接上重发的在途变更集（REQ-P11，同一个 `(client, seq)` 由 REQ-P4 回答）。同一个打开的连接里的副本不在其中：按 REQ-P75 传输不产生它；传输产生了时见 10 LIM-235、LIM-236（收尾整理 pw3）。客户端自己再发送的帧（同一个连接上也算）不是传输的副本，是它发出的又一帧，按 REQ-P76 处理。

> 依据：被取代的连接通常是它的会话已经放弃的旧连接，这时 `REPLACED` 无人接收。若会话仍在使用它，说明另有人持有同一密钥；`REPLACED` 让它换用新密钥（REQ-C19），否则两个会话会在谁也没有提交时互相挤下线（R2P-3）。第三轮之前这里写的是"会话从不同时持有两个连接，所以它正在用的连接收到 `REPLACED` 就说明别人在用它的密钥"——不成立：会话已经放弃的连接上，`hello` 可能还在路上（停滞的 TCP 流会先送达关闭之前写下的数据），它晚于会话下一个连接的 `hello` 到达时，服务端曾用死连接取代活连接；会话换掉密钥、把在途变更集报告为结果未知，第四次时以 `CLIENT_ID` 永久停止，而根本没有别人持有它的密钥（R3P-4）。REQ-P24 用连接序号区分"自己的旧连接"与"别的持有者"。

**REQ-P24 连接序号**：
1. 会话给它打开的每个连接一个序号 `conn`：第一个为 1，每个新连接加一，换密钥不清零（同一会话的序号只增不减）；同一连接上的每个 `hello` 带同一个序号（07 REQ-C38）。一个新会话有新的随机密钥，所以序号只需在一个会话之内递增。
2. 服务端为每个成员记住其 `hello` 的 `conn`（省略按 0 计；同一连接再次握手时取新值）。带 `conn = n` 的 `hello` 要成为 client id `c` 的有效连接时：
   - 若另一个连接以 `c` 为成员且其序号 ≥ `n`：拒绝新连接（`error{REPLACED}`，关闭），成员不变。若新连接此前以另一个 id 为成员，该 id 照常离开（REQ-P20 第 4 点）。
   - 否则：以 `c` 为成员的其他连接被取代（`error{REPLACED}`，关闭），新连接成为成员。
3. 推论：同一会话的旧连接迟到的 `hello` 永远取代不了它的新连接（旧连接的序号更小），所以会话正在使用的连接收到 `REPLACED`，确实说明另有人持有它的密钥；两个持有同一密钥的会话同时在线时，恰好一个收到 `REPLACED` 并换用新密钥（REQ-C19）——序号较小（或相同而后到）的那个。
4. 序号不在别处使用；它不是秘密，也不证明什么：知道密钥的人本来就能以该 id 握手（§16）。

**REQ-P4 服务端幂等**：服务端为每个 `client` 记住最后一个已提交变更集的 `(seq, rev, h)`（随快照持久化，并可由日志重建，06；可以按 REQ-P23 被忘记）。收到 `submit{seq}`：
- `seq` 等于记住的 seq → 不提交，回 `ack{seq, rev, h}`，`rev`、`h` 是当初提交时的值；
- `seq` 小于记住的 seq → 不提交，**不回答**（这是一份迟到的旧副本）；
- 否则按 06 的提交流水线处理。

这条检查先于所有其他检查（包括权限）。`seq` 大于记住的 seq + 1 是正常的：被拒绝的变更集不会被记住。所以客户端自己再发送一个被拒绝的 seq（大于记住的）时，服务端把它当作新的提交处理，它可能被提交（REQ-P76）；诚实的会话从不这样做（07 REQ-C15、REQ-C34 第 1 行）。

**REQ-P5 历史里自己的条目就是确认**：客户端在 `op` 或 `welcome.ops` 里遇到 `client` 等于自己当前 client id 的条目时，必须把它当作对在途变更集的确认处理（与 `ack{e.seq, e.rev, e.h}` 相同，含 REQ-C1 的哈希核对），而不是当作远端操作应用。若此时没有在途变更集，或 `e.seq` 不等于在途变更集的 seq，是协议错误（重新同步，`protocol`）。

**REQ-P11 重发**：在途变更集未被确认而连接断开时，客户端在新连接的 `welcome`（补发）处理完之后重发它：`seq` 不变；`ops` 是它**当前**的值（已与期间收到的远端条目转换过）；`base` 是客户端**此刻**已应用到的 rev。在新的 client id 下（换了密钥之后）不重发旧 id 下发出的变更集（REQ-C16）。

> 依据：在途变更集与远端条目转换后，`ops` 已经定义在更新的 rev 之上；若沿用最初的 `base`，服务端会把同一批历史再转换一次，结果静默分叉，而 `ack` 的 rev 检查仍然通过（R1P-1）。

**空变更集**：转换后 `ops` 为空的变更集照常提交，占用一个 rev，作者收到 `ack`，其他成员收到 `ops: []` 的 `op`（REQ-S7）。

## 9. 拒绝码

**REQ-P16 拒绝**：`reject{seq, code, msg}` 表示服务端处理的这一份变更集**没有**被提交；会话收到它之后，会话发出、收到了拒绝的那一份此后也不会被提交。理由有四：同一个 `(client, seq)` 更早的副本要么已处理过（提交了的话，这一份得到的是 `ack`，REQ-P4），要么在被取代的连接上，永不处理（REQ-P2）；传输不重复这一份（REQ-P75）；会话收到拒绝后不再发送这个变更集（07 REQ-C15）。这个承诺只说会话收到了拒绝的那一份。服务端不记住被拒绝的 seq（REQ-P4），同一个 seq 之后到达的 `submit` 是一次新的提交，可能被提交，有两种：(1) 拒绝随它的连接丢失，会话没有收到：变更集仍在途，会话按 REQ-P11 在新连接上重发它（新的 `base`，转换过的 `ops`），这一份可能被提交，会话照常收到 `ack`、按提交了交代（评审者 A 的 `p3-lost-reject`、B 的 `t6-lostreject`；`session.pw4.test.ts`；收尾整理 pw4，RWP2-A3、RWP2-B3）；(2) 客户端自己再发送同一个 seq（REQ-P76，收尾整理 pw3）。服务端产生每个拒绝码的条件和顺序见 06 的提交流水线。

| `code` | 含义 | 服务端何时发出 |
|---|---|---|
| `FORBIDDEN` | 连接只读 | `role ≠ 'writer'` |
| `TOO_LARGE` | 超过大小限制 | op 个数 > `MAX_OPS_PER_CHANGESET`；或 `cells.set` 的单元格总数 > `MAX_CELLS_PER_CHANGESET`；或文档已在 rev 2^53 − 1（REQ-P41）；或转换后的 op 个数 > `MAX_OPS_PER_ENTRY`（REQ-P26）；或条目（转换后的，没有转换时就是提交的 ops）的 JSON 长度 > `MAX_FRAME_CHARS`（REQ-P27） |
| `INVALID` | 格式不合法 | `validateOps` 不通过（02 的格式校验，不看族是否登记）；或 `base > head` |
| `UNSUPPORTED` | 服务端不复制这类修改 | 变更集含 `exclusive` 而服务端不接受 `exclusive`；或含 `opaque`，其族不在服务端的 `caps.families` 里 |
| `TOO_OLD` | 基于服务端不再转换的 rev，或转换太费事 | `base < floor`、`base < forgot` 或 `head − base > MAX_BEHIND`；或转换工作量的计量超过 `MAX_TRANSFORM_WORK`（REQ-P25） |
| `CONFLICT` | 与 `base` 之后已提交的修改没有转换规则 | `transformSeq` 返回冲突（03） |
| `APPLY_FAILED` | 转换后在当前状态上不合法 | `precheck` 或资源限制 `limitCheck`（02）不通过 |
| `UNSTORABLE` | 存储一再拒绝保存它，却保存了别的东西 | 06 REQ-S44、REQ-S71：它的追加失败里有 `max(1, MAX_APPEND_FAILURES − 1)` 次（默认 2 次）是 strike，即失败之前存储刚存下过别的东西（别的变更集，或任何快照，例如房间在追加之前存的探测快照），失败带不带 06 REQ-S57 的标记都一样（06 REQ-S103；第十轮评审 R10P-A3 之前这一行还写着"不带标记"）；存储拒绝一切的故障中，一个变更集至多得到一次 strike（06 REQ-S72 (2)） |

客户端的反应（所有拒绝码相同）：若 `reject.seq` 等于在途变更集的 seq，把它记为"被拒绝"并重新同步，原因取 `code`，`detail` 取 `msg`；本地未确认的修改在快照到达时被丢弃并通过 `resync` 事件报告（REQ-C2、REQ-C15）。否则忽略这条 `reject`（它回答的是已经了结的东西）。

客户端也会**不经服务端**以原因 `TOO_LARGE` 重新同步：一个无法拆分的 op 单独成批后，帧长超过 `MAX_FRAME_CHARS − 1024` 时，会话不发送它（REQ-C22）。

> 依据（`UNSTORABLE`）：一个存储总是拒绝的变更集（例如磁盘只剩下小追加的空间，ENOSPC）曾被会话在每次重连后重发，每次都让房间停机、断开全部成员、从存储重新装载文档：30 分钟里 86 次（R3P-9）。现在作者在失败之后等待逐次加倍的时间才被允许重试，等待期间只有作者被打发走（`UNAVAILABLE`）；存储照常保存别人的变更集、唯独不保存它时，它被永久拒绝，会话把它报告为丢弃。只有作者在写时，当时无法区分"存储坏了"与"存储只是不收它"，所以什么都不拒绝（R2P-7）；结果是这样的变更集在没有别人写的文档里永远不被拒绝、也不被报告，作者之后的修改都排在它后面发不出去，其他成员在每次重试时被断开（模拟 2 小时：30 次追加失败，读者被断开 31 次，R4P-A3）。所以失败过的文档在下一次尝试之前先保存一个快照（探测）：快照也被拒绝，就当作存储故障，只有作者被打发走，什么都不拒绝；快照存下了，再失败一次就是 strike。第六轮把账按性质重写（06 REQ-S70–S72）：存储一直拒绝的变更集至多被试 `MAX_APPEND_FAILURES` 次、在有界的时间里被拒绝；存储拒绝一切的故障中没有变更集因此被拒绝；存储收追加之后每个变更集都在有界的时间里被提交。默认限制下，存储一直拒绝的变更集在 0、1、3 s 的 3 次失败之后被拒绝。仍会误判的情形见 10 LIM-30。
> 依据（`UNSUPPORTED`）：`INVALID` 表示格式不合法（客户端缺陷），`UNSUPPORTED` 表示"这类修改在共享文档里不可用"。客户端能应用、服务端不复制的族属于后者；会话不按 `welcome.caps` 过滤本地修改，这种拒绝在正常使用中会出现，不能被当作缺陷。
> 依据（本地 `TOO_LARGE`）：这样的帧会被服务端以 `PROTOCOL` 关闭（超过 `MAX_FRAME_CHARS`）或被传输以 1009 关闭（超过 `maxPayload`），客户端分别以"协议缺陷"重新同步或在 4 次发送后以 `undeliverable` 放弃；同样是"太大"，却得到三种结果，没有一种说出原因。

## 10. 错误码

**REQ-P17 错误**：服务端发出 `error` 后总是关闭连接。客户端按 `code`（不看 `fatal`）决定反应：

| `code` | `fatal` | 服务端何时发出 | 客户端必须的反应 |
|---|---|---|---|
| `VERSION` | true | REQ-P12：协议或转换库版本不一致；客户端缺少文档使用的 opaque 族；`hello` 的 `v`、`ot`、`unit`、`conn`、`have`、`families` 不合格（REQ-P31）；`hello` 或 `presence` 长于服务端的 `maxFrameChars`（REQ-P40） | 停止：交代未确认的修改（`stopped` 事件），发 `error` 事件（`fatal: true`），会话进入 `closed`，不再重连（REQ-C29） |
| `AUTH` | true | 鉴权函数返回假值（`null`、`undefined`、`false`、`0`、空串，06 REQ-S85）；`hello` 的 `token` 不合格（REQ-P31） | 停止，同上 |
| `NOT_FOUND` | true | 文档不存在，且服务端不创建它 | 停止，同上 |
| `PROTOCOL` | false | 帧解析失败（REQ-P7/P8），REQ-P31 列出的 `hello` 字段与 REQ-P40 的超长帧除外；`presence.state` 过深（REQ-P30）；第一帧不是 `hello`；`hello` 换了 `unit`；`hello` 过于频繁（REQ-P14 第 5 点） | 发 `error` 事件（`fatal: false`）；放弃这个连接，重连，并在下一个 `hello` 里要快照；快照到达时完成重新同步（原因 `protocol`） |
| `INTERNAL` | false | 鉴权函数抛异常，或返回的身份不合格（06 REQ-S74）；`clientId` 抛异常或返回的不是可用的 id（06 REQ-S74）；文档装载抛异常；房间因未预期的异常停机（06 的 fail-stop）；处理帧时出现未预期的异常 | 发 `error` 事件（`fatal: false`）；放弃这个连接，按 07 的规则带退避重连；本地状态保留，在新连接上补齐并重发 |
| `UNAVAILABLE` | false | 服务端暂时不能服务该文档，而客户端发来的东西没有问题：服务端正在停机（`Hub.close`、`Room.close`）；存储追加失败使房间停机；加入一个已停机的房间；连续三次装载到已停机的房间；该连接提交的变更集刚追加失败过、等待时间未到（06 REQ-S44，只发给作者） | 同 `INTERNAL`；此外，若在途变更集最后一次发送就在这个连接上，这次发送不计入 `MAX_SENDS`（REQ-C21） |
| `REPLACED` | false | 同一文档里另一个持有同一 client id 的连接留了下来（REQ-P24）：它的 `conn` 更大而取代了本连接，或它的 `conn` 不小于本连接的而本连接的 `hello` 被拒绝 | 发 `error` 事件（`fatal: false`）；换用新密钥（REQ-C19，连续三次换密钥之后再要换时以 `CLIENT_ID` 停止，REQ-C36）；放弃这个连接，重连 |

客户端自己产生、不经线上传输的致命错误码（`CLIENT_ID`、`LOAD_FAILED`）见 07。

> 依据（`UNAVAILABLE`）：存储故障曾以 `INTERNAL` 报告，会话把每次失败的重发都计入发送次数，而每次重连都立即成功握手；几毫秒的存储故障就让所有在途修改以 `undeliverable` 丢弃（R2P-7）。服务端说明"错在自己"，客户端就不把这次发送记在变更集头上。存储的失败慢于会话的确认超时时，这个 `UNAVAILABLE` 落在会话已经放弃的连接上；所以会话按自己的计时放弃的连接上的发送也不计数（07 REQ-C49，R7P-A3，第七轮起），而计入这个变更集的 `timeouts`：载着它的连接被会话这样放弃 4 次之后，它以 `undeliverable` 报告（07 REQ-C102，第二轮规范评审 QSB1 起；有在途变更集时确认超时与静默随之加倍，REQ-P18 第 2 点）。

## 11. 心跳

**REQ-P18 心跳**：
1. 客户端每 `PING_INTERVAL_MS`（15 000 ms）检查一次；若上一个 `ping` 之后已收到过帧（或从未发过 `ping`），发一个新的 `ping{t}`，没有未确认的修改时带上 `rev`（REQ-P19）。服务端对每个 `ping` 回 `pong{t}`（`t` 原样）；`ping.rev` 等于 head、且摘要可以给出时（REQ-P19 第 2 点）回 `pong{t, rev, digest}`。
2. 客户端从一个没有得到任何回音的 `ping` 算起，超过 `PING_TIMEOUT_MS`（45 000 ms）仍未收到任何帧时，放弃该连接并重连（07 REQ-C11）。检查发生在每次心跳检查时，因此默认参数下静默在 60–75 s 之间被发现。有在途变更集、会话已自己放弃过 k 个载着它的连接时，这个时长与它的确认超时都乘以 2^k（07 REQ-C102：静默 45、90、180、360 s，确认 60、120、240、480 s；第 4 个之后它以 `undeliverable` 放弃）。
3. 服务端的 WebSocket 传输另有协议层心跳（WebSocket ping 帧）：一个连接在一个完整检测周期（默认 `PING_TIMEOUT_MS`）里既没有发来帧也没有回 pong，就被主动断开；因此静默的连接在 45–90 s 之间被断开（06）。
4. 服务端的 WebSocket 传输在要发送下一帧时，若该连接已有超过 `maxBufferedBytes`（默认 64 MiB）的数据等待发送，直接终止该连接，不发 `error`（06 REQ-S31）。

> 依据：第 2 点——静默曾从"最后一次收到帧"算起，并在发 `ping` 之前判断；浏览器节流后台标签页的定时器时，空闲而健康的连接每分钟被断开一次（R2P-15）。从未被回答的 `ping` 算起，迟到的定时器不会冤枉连接。第 4 点——不读取的连接会让服务端无限缓存发给它的帧（R2P-8）。

## 12. `check` 与摘要

**REQ-P19 一致性核对**：
1. 服务端每次保存快照时（06）向该文档的全部成员发 `check{rev: head, digest: digestBook(模型)}`。
2. 客户端没有未确认的修改时（`live`、没有在途变更集、`buffer` 为空），在 `ping` 里带上自己的 rev；服务端的 head 等于它时，`pong` 带上该 rev 的摘要——条件是服务端已经算过该 rev 的摘要，或者在 `DIGEST_INTERVAL_MS`（10 000 ms）之内没有算过任何摘要；否则 `pong` 不带摘要（06 REQ-S45）。服务端为每个 rev 至多计算一次摘要；为一个 `pong` 新算出的摘要，同时以 `check{rev, digest}` 发给该文档的其他成员（R4P-A2）。
3. 客户端收到 `check`，或带摘要的 `pong` 时，若处于**静止**状态（`live`、本地 rev 等于摘要的 rev、没有在途变更集、`buffer` 为空、编辑器没有未取走的本地修改），比较 `editor.digest()` 与摘要，不同则重新同步（`diverged`）；不静止时忽略（07 REQ-C20）。

> 依据：没有运行期核对时，适配器缺陷造成的分叉在生产环境里无法发现（R1P-30）。只在快照时核对，会在会话恰好不静止时错过，此后安静的文档可能 200 个 rev 都不再核对（R2P-14）；随心跳请求摘要使每个静止的会话每 15 s 左右核对一次。摘要是 O(文档大小) 的计算，所以按 rev 缓存，且只回答 rev 相同的请求。缓存不够：文档一直在变时，每个新 rev 上的第一个 `ping` 都要整份重算；20 万格的文档每次 131 ms，与每次提交 24.6 ms 的代价相加，单个会话的心跳就能让提交的吞吐减半（R3P-12）。按时间间隔限制新算摘要之后，第三轮写道"静止的会话最迟在下一个间隔之后的心跳得到核对"——不成立：两个静止会话的心跳相差不到 10 s、文档又一直有提交时，后 ping 的那个总落在前一个刚算过摘要的间隔里，而它要的 rev 每次都是新的；它的分叉 996 s 之后才在第 200 个 rev 的快照核对里被发现，期间另一个会话收到 66 次摘要、它 0 次（R4P-A2）。现在新算出的摘要也作为 `check` 发给其他成员：每个间隔里至多算一次，算出来的那一次对所有此刻静止在这个 rev 上的会话都有用；不在这个 rev 上的会话忽略它（第 3 点）。快照时的 `check` 不受影响。

## 13. 在线状态

**REQ-P20 presence**：
1. 服务端不存储、不持久化 presence，只在内存里记住每个成员最近的 `state` 并转发。
2. 收到 `presence{state}` → 记下，发给该文档的其他成员 `{client, user, state}`。第二十二轮（评审 R22P-A1，06 REQ-S187）：同一个连接上一个还在房间队列里等着的 `presence` 之后紧接着来的 `presence`（两者之间这个连接没有别的帧）不另占位置，把它的 `state` 交给前一个的位置：轮到时记下、转发的是后来的那个状态，在前一个本来转发的地方；中间的状态别的成员看不到（10 LIM-36 本来就这样说：会话节流时中间的状态也看不到）。所以服务端不再转发每一个 `presence`，只保证每个连接的最新状态按它在连接的帧里的位置生效。会话从不依赖每个 `presence` 都被转发：旧的会话照常工作。
3. 新成员加入（不是同一连接以同一 client id 重新握手）→ 发给其他成员 `{client, user, state: null}`；新成员的 `welcome.peers` 列出其他成员及其最近的 `state`。
4. 成员离开（连接关闭），或同一连接用新的 client id 重新握手 → 发 `{client: 旧 id, user, leave: true}`。同一 client id 的旧连接被新连接取代（REQ-P2）时不发离开通知。
5. presence 的大小上限与深度上限（`MAX_PRESENCE_DEPTH`，REQ-P30）见 §4.1；超过即解析失败（REQ-P8）。状态里任何深度有含反斜杠的键时，帧在解析之前就被拒绝（REQ-P29）。会话不发送这两种 presence：`setPresence` 直接抛出异常（REQ-C27）。

## 14. 限制

所有限制集中在 `LIMITS`（`Limits` 类型）。服务端房间用 `RoomOptions.limits` 覆盖，会话用 `SessionOptions.limits` 覆盖；`MAX_FRAME_CHARS` 在服务端由 `HubOptions.maxFrameChars` 覆盖，传输层的字节上限和发送缓冲上限由 `WsOptions.maxPayload`、`WsOptions.maxBufferedBytes` 覆盖。`MAX_FRAME_DEPTH`、`MAX_HELLOS`、`HELLO_WINDOW_MS`、`MAX_ID_LENGTH`、`MAX_PRESENCE_CHARS`、`MAX_FAMILIES` 在两个解析函数和 `Hub` 里直接取自 `LIMITS`，不能覆盖（会话的 `setPresence` 用会话自己的 `MAX_PRESENCE_CHARS`，它只能不大于 `LIMITS` 的值，07 REQ-C52）；`MAX_PRESENCE_DEPTH` 由 `MAX_FRAME_DEPTH` 算出，也不能覆盖。覆盖时给出 `undefined` 的限制等于没有给出，取默认值（06 REQ-S55，R7SB-3：展开在默认值之上的 `undefined` 曾取代默认值，与它的比较全部为假）。

| 常量 | 默认值 | 单位 | 检查方 | 超出时 |
|---|---|---|---|---|
| `MAX_FRAME_CHARS` | 4 194 304（4 Mi） | 帧的 JSON 文本，UTF-16 码元；也是一个已提交条目的 `JSON.stringify` 长度。`Hub` 的 `maxFrameChars` 给出时两者都取它（06 REQ-S55） | 服务端解析；服务端（条目，REQ-P27）；会话（单个 op，见下） | 服务端解析：`error{PROTOCOL}` 并关闭（`hello`、`presence`：`error{VERSION}`，致命，REQ-P40）；条目：`reject TOO_LARGE` |
| 单个 op 的帧长（客户端） | `MAX_FRAME_CHARS − 1024` | 一个单独成批的 op 的 `JSON.stringify` 长度 | 会话发送前 | 不发送，重新同步，原因 `TOO_LARGE`（REQ-C22） |
| 传输层 `maxPayload` | 12 582 912（= 3 × `MAX_FRAME_CHARS`） | 字节（UTF-8） | 服务端 WebSocket 传输 | 传输以关闭码 1009 关闭连接，无 `error` 帧 |
| 传输层 `maxBufferedBytes` | 67 108 864（64 Mi） | 等待发送的字节 | 服务端 WebSocket 传输 | 终止连接，无 `error` 帧 |
| 服务端帧解析上限（客户端） | 268 435 456（256 Mi） | UTF-16 码元 | 客户端解析 | 同解析失败（REQ-P8 第 6 点） |
| `MAX_FRAME_DEPTH` | 128 | JSON 嵌套层数 | 双方解析 | 解析失败 |
| `MAX_CHANGESET_CHARS` | 2 097 152（2 Mi） | 一个变更集内各 op 的 `JSON.stringify` 长度之和，UTF-16 码元 | 只有客户端分批（07 的 `takeBatch`）；服务端**不检查**这个和；一个条目的大小由服务端在转换之后按 `MAX_FRAME_CHARS` 检查（REQ-P27：转换可以让 op 变大，T-M2 把对面被挤掉的合并放进它产生的 `merges.remove`） | 分成多个变更集；无法拆分的单个 op 单独成为一个变更集 |
| `MAX_OPS_PER_CHANGESET` | 2 000 | op 个数 | 客户端分批；服务端 | 服务端：`reject TOO_LARGE` |
| `MAX_OPS_PER_ENTRY` | 4 000 | 一个已提交条目（转换之后）的 op 个数 | 服务端（提交前）；会话（收到条目时） | 服务端：`reject TOO_LARGE`；会话：重新同步，原因 `protocol`（REQ-P26） |
| `MAX_CELLS_PER_CHANGESET` | 200 000 | `cells.set` 中单元格的个数之和（`cellCount`） | 客户端分批（拆分 `cells.set`）；服务端 | 服务端：`reject TOO_LARGE` |
| `MAX_BEHIND` | 5 000 | rev | 服务端 | `submit`：`reject TOO_OLD`；`hello.have`：改发快照；也决定内存日志的保留和 `seqs` 的遗忘（REQ-P23，06） |
| `MAX_TRANSFORM_WORK` | 40 000 000 | 一次转换的工作量单位（REQ-P25、REQ-P34；一个单位约 50 ns 的 CPU，REQ-P35） | 服务端（对一个提交）；会话（对一个远端条目，07 REQ-C35） | 服务端：`reject TOO_OLD`，不提交任何东西；会话：重新同步，原因 `too-much-work` |
| `MAX_CATCHUP_CHARS` | 4 194 304（4 Mi） | 补发条目的 `JSON.stringify` 长度之和，UTF-16 码元 | 服务端 | 改发快照 |
| `MAX_LOG_CHARS` | 33 554 432（32 Mi） | 房间留在内存里的条目的 `JSON.stringify` 长度之和 | 服务端 | 丢弃最老的条目、抬高 floor（06 REQ-S43）：基于更老 rev 的提交 `TOO_OLD`，`hello.have` 改发快照 |
| `PING_INTERVAL_MS` | 15 000 | ms | 客户端 | — |
| `PING_TIMEOUT_MS` | 45 000 | ms | 客户端（静默、连接建立；有在途变更集时静默按 07 REQ-C102 乘以 2^k）；服务端传输的检测周期 | 断开连接 |
| `ACK_TIMEOUT_MS` | 60 000 | ms | 客户端（在途变更集，按 07 REQ-C102 乘以 2^k；`hello` 的回答，不乘） | 断开并重连（07）；在途变更集的第 4 次之后以 `undeliverable` 放弃（07 REQ-C102） |
| `SNAPSHOT_EVERY` | 200 | rev | 服务端 | 保存快照并发 `check` |
| `SNAPSHOT_CHARS` | 33 554 432（32 Mi） | 上次快照之后提交的条目的 `JSON.stringify` 长度之和 | 服务端 | 同上（06 REQ-S42） |
| `DIGEST_INTERVAL_MS` | 10 000 | ms | 服务端 | `pong` 不带一个还没算过的摘要（REQ-P19，06 REQ-S45） |
| `APPEND_RETRY_MS` / `APPEND_RETRY_MAX_MS` | 1 000 / 300 000 | ms：追加失败后同一变更集要等待的时间，从前者起每失败一次加倍；存储看起来坏了的文档在第二次失败的尝试之后的等待，从前者的 2 倍起每次失败的尝试加倍；都至多后者。后者也是强制追加的间隔：文档坏着时，上次停机之后过了这么久，下一次尝试就是追加本身（06 REQ-S44 第 3 点、REQ-S70、REQ-S72） | `Hub`（06 REQ-S44） | 等待期间作者收到 `error{UNAVAILABLE}` 并被断开 |
| `MAX_APPEND_FAILURES` | 3 | 同一变更集至多被试的次数 | `Hub`（06 REQ-S44） | 它的 strike 达到 `max(1, 值 − 1)` 次时：`reject UNSTORABLE`（06 REQ-S71）。文档的存储看起来坏了时，追加之前房间先保存一个快照（探测）；例外是强制追加与带标记的失败之后的那一次（06 REQ-S44 第 3 点） |
| `APPEND_WAITER_MS` | 60 000 | ms：被送走的写者算作在等文档的轮次的时间（为什么被送走的才算见 06 REQ-S168 第 2 点、REQ-S177）；文档最后一次失败之后 2M 再加上它，轮次结束。至少 `APPEND_WAITER_LEAST_MS`：写者的最长退避（`RECONNECT_MOST_MS`）再加同样长的连接、`hello` 与之后发出的变更集（第十六轮 R16P-A2，之前默认 30 000、没有下限） | `Hub`（06 REQ-S168、REQ-S178） | 过了就不再让给它；`Hub` 构造时小于下限或不是整数：`RangeError` |
| `RECONNECT_MOST_MS` / `APPEND_WAITER_LEAST_MS` | 30 000 / 60 000 | ms：会话的最长退避（07 `backoff.maxMs` 的上限，两次连接之间至多等这么久）与 Hub 的 `APPEND_WAITER_MS` 的下限（前者的 2 倍）。不在 `LIMITS` 中，单独导出 | 会话构造时（07 REQ-C82）；`Hub` 构造时（06 REQ-S178） | `RangeError`。两端都守的规则，不是协议字段：旧的会话（`maxMs` 更大）照样被服务，只失去 06 REQ-S168 的界（第十六轮） |
| `MAX_ID_LENGTH` | 128 | UTF-16 码元 | 双方解析 | 解析失败 |
| `MAX_PRESENCE_CHARS` | 4 096 | `JSON.stringify(state)` 的 UTF-16 码元，`state` 是读到的值（REQ-P68：两处量的都是读到之后再写出的文本） | 服务端解析；会话 `setPresence`（会话的值只能更小，构造时检查，07 REQ-C52） | 服务端：`error{PROTOCOL}` 并关闭；会话：抛出异常。状态里有含反斜杠的键时（REQ-P29）两处同样处理，不论大小 |
| `MAX_PRESENCE_DEPTH` | 125（= `MAX_FRAME_DEPTH` − 3） | `presence.state` 的嵌套层数，`state` 本身是第 1 层 | 服务端解析；会话 `setPresence` | 服务端：`error{PROTOCOL}`（`presence: too deep`）并关闭；会话：抛出异常（REQ-P30，07 REQ-C44） |
| `MAX_FAMILIES` | 64 | `hello.families`、`RoomOptions.families` 的元素个数（families 谓词，REQ-P39） | 服务端解析；`Hub`、`Room` 构造时；`Session` 构造时 | `hello`：`error{VERSION}`（致命，REQ-P31）；选项：`RangeError`（06 REQ-S76，07 REQ-C43） |
| `MAX_TOKEN_CHARS` | 8 192 | `hello.token` 的 UTF-16 码元（不在 `LIMITS` 中，单独导出） | 服务端解析；`Session` 构造时与 token 函数返回时 | `hello`：`error{AUTH}`（致命，REQ-P31）；会话：构造时 `RangeError`，token 函数返回时以 `AUTH` 停止（07 REQ-C43） |
| `MAX_HELLOS` / `HELLO_WINDOW_MS` | 20 / 10 000 | 一个连接在窗口（ms）内的 `hello` 个数 | `Hub` | `error{PROTOCOL}` 并关闭（REQ-P14 第 5 点） |

**一次提交在服务端的 CPU**（第六轮 OT 处置；校验一项第八轮 OT 处置加上，R8T-A2；校验的系数与应用的 `R` 第九轮 OT 处置改，R9T-A2、R9T-A1；校验测得的形状与应用的 `V` 第十轮 OT 处置改，R10T-A2、R10T-A1；样式的形状与应用的 `M` 第十一轮 OT 处置加上，R11T-A1、R11T-A2）：以 REQ-P35 的标尺 `y` 计（评审机器上 45–55 ns），默认限制下一次提交至多：
- 校验：`y × 8 × MAX_FRAME_CHARS`，约 1.51–1.85 s（02 REQ-M53：`validateOps` 每字符至多 8 个标尺，刚解析的文本上的第一次调用也是；测得最贵的形状是一个有很多短键的对象（键是两个 CJK 字符时最贵）放在行的自定义数据、单元格内容或 `sheet.insert` 的 `raw` 里，每字符 3.6–5.7 个，一帧约 0.75–1.15 s（第十轮之前 9.6–17.0 个，越过了陈述，R10T-A2）；细的深嵌套（`[[[…]]]`）2.1–2.8 个；一个很长的、元素很小的数组 1.6–2.3 个；样式里的一个颜色是很多短键的对象时 1.6–4.9 个，第十一轮之前写出、排序 `canon` 文本并把颜色复制进每个装饰，至多 34.8 个，越过了陈述，R11T-A1）。房间对每个提交付一次；打开文档时对每个存储的条目也付一次（重放日志），会话对每个远端条目付一次（07）。第八轮之前这里没有这一项，第九轮之前系数是 4（约 0.75–0.92 s），细的深嵌套越过它；
- 转换：`K × MAX_TRANSFORM_WORK × y`，即 1.5 × 4e7 × y，约 2.7–3.3 s（REQ-P35 第 1 点）；
- 应用：`y × (16 × (MAX_APPLY_WORK + 第一个操作的工作量 + R + 2) + 2 × MAX_FRAME_CHARS + 2 × MAX_FRAME_CHARS)`，第一个操作之外约 3.6–4.4 s（02 REQ-M47；第二个 `2 × MAX_FRAME_CHARS` 是 `opaque` 与 `exclusive` 的 `muts` 的字符数 `M` 的上界，应用把指纹链换成 `hashStr(旧值 | canon(muts))`，`canon` 排序每个对象的键，第十一轮 R11T-A2 加上，之前一帧很多短键的 `params` 的应用越过陈述 1.07–1.36 倍；第十一轮之前约 3.3–4.0 s；`+ 2` 是每次调用的常数项，第八轮 QA1；`R` 是被拒绝的操作遇到的表数，全部接受时为 0，默认上限下至多 256，约 0.2 ms，第九轮 R9T-A1；第一个操作总被接受，它的工作量只受文档大小的限制，02 §8，第十轮起照实记下）。REQ-M47 的陈述里另有被预算拒绝的列操作数过的行数 `V`（`4 × V` 个标尺，第十轮 R10T-A1）；`V` 至多是剩余的预算加一行（每行至少一格），所以 `16 × W + 4 × V` 不超过 `16 × (MAX_APPLY_WORK + 第一个操作的工作量) + 4`：这一项的上界只多 4 个标尺。系数 16 是测出来的：每行新建一个对象的操作受内存限制，很大的堆上每单位可以超过 16 个标尺（第十轮处置在 420 万行的表上测得至多约 1.3 倍；它也随机器上别的工作而变，10 LIM-156）。

三项合计，第一个操作之外约 7.8–9.6 s（第十一轮加 `M` 之前写约 7.5–9.1 s，第九轮之前约 6.8–8.2 s）。房间还算条目的历史哈希（REQ-P6 的 `chainHash`：`canon(ops)` 再 `hashStr`），它与指纹链一样排序每个对象的键，不在这三项里（10 LIM-131）：第十一轮处置经真实的房间（`server/test/validate.r11ot.test.ts`）在一帧很多两个 CJK 字符的键的 `params` 或文字颜色上量它。

发给成员（第十三轮评审 R13P-A1，06 REQ-S151）：房间在第 5e 步量条目大小时写一次它的文本，发给其余成员的 `op` 帧的文本由它得出（作者的 `ack` 很短），Hub 把同一个字符串交给每个成员的传输。所以默认限制下一次提交在 Hub 与房间里的 CPU 至多是上面三项，加上写一次条目的文本（`JSON.stringify`，与条目的长度成正比，至多 `MAX_FRAME_CHARS` 个码元；下面这个提交约 15 ms），加上每个成员一次常数的交出：与成员数无关，也没有成员数的上限。评审 A 的 `r13a-fanout`（一个 4 110 932 个字符、2 000 个 `cells.set` 的提交，本机线程 CPU，Hub 与房间，传输只数字符，每个成员数量两次）：0、100、200、400 个成员 371–397、375–376、366–376、371–378 ms；改前 372–385、1 868–1 927、3 400–3 581、6 463–6 671 ms（每个成员写一次文本，约 15 ms）。传输为每个成员编码、缓冲那个字符串的代价不在这里（10 LIM-116：`ws` 每个成员约 3.4 ms（ASCII）到 15 ms（CJK））。

**REQ-P25 转换工作量**：转换的工作在做的时候计量，有预算（`createTransformSeq` 的 `budget`，03 §1 的 T-4 的网格组合不变，计量见 03 T-4 之后）。常量都定义在 `ot` 包。
1. 一次带预算的转换先记 `SEQ_WORK = 500` 个单位：调用本身的准备，和可能结束它的一次冲突（第七轮之前冲突是两个带调用栈的 `Error`；现在冲突与超出预算都不是 `Error`，不抓调用栈，`meter.test.ts` 的 "QA2 / QB5" 与 "R8T-B5"，REQ-P35 第 1 点）。
2. 网格里每做一次逐对转换 `transform(a, b)`，在做之前记 `pairWork(a, b) = PAIR_WORK + walked(a, b)` 个单位（`PAIR_WORK = 16`）：`walked` 是这一对的规则要遍历的 `a`、`b` 的内容，按 REQ-P34 的表，用一次不比规则自己的遍历更长的遍历数出来。单位只取决于 `a`、`b` 此刻的样子，不取决于它们从哪来：一对转换产生的操作再遇到下一个时重新数（R4P-A1；操作不带着大小走）。一个操作不经逐对转换而原样通过（对面已经转换为空）记 1 个单位。
3. 累计超过预算时转换立即停止，结果是第三种：`exceeded`（不是冲突，也不是结果）。没有预算时不计量，结果与以前相同。
4. 服务端：提交的变更集 C 基于 `base`，并发的操作序列 B 是 `(base, head]` 的全部条目的 ops；以 `MAX_TRANSFORM_WORK` 为预算转换，`exceeded` → `TOO_OLD`，不提交任何东西（06 REQ-S6 第 5b 步）。转换之前不估计（第六轮删去，REQ-P35 第 3 点）。
5. 会话：对一个远端条目，转换在途变更集与 `buffer` 共用一份 `MAX_TRANSFORM_WORK` 的预算；`exceeded` → 重新同步，原因 `too-much-work`（07 REQ-C35）。两端用同一个 `transformSeq`、同样的常量和 REQ-P34 的表，对同样的转换记同样的单位；改动其中任何一项都是两端必须一起遵守的不兼容变化（REQ-P13、REQ-P21）。

**REQ-P34 每种对记多少**：`walked(a, b)` 按下表，"结构"指 `rows.insert`、`rows.remove`、`rows.move`（行操作）与 `cols.insert`、`cols.remove`、`cols.move`（列操作），结构与内容的一对不论谁是 first 都一样。除了两边都给表起名字的一对（REQ-P37），`a`、`b` 不在同一张表上（或有一边没有表）时为 0：只有同一张表上的两个操作走到结构与内容的规则（03 §3）。权重：`ENTRY_WORK = 10`（一行、一个下标）、`CELL_WORK = 8`（一个单元格）、`STYLE_WORK = 2`（一项样式）、`RECT_WORK = 3`（结构操作调整的一个矩形）、`RECT_PAIR_WORK = 10`（两个同种 `merges.*` 比较的一个矩形）。每一行写的是 03 那条规则遍历的东西（03 §4.7、§4.9 的"代价"）。

| 一对 | 规则（03） | `walked` |
|---|---|---|
| 行操作 × `cells.set o` | T-S1a | `ENTRY_WORK ×` `o` 的行数 |
| 列操作 × `cells.set o` | T-S1a（每一行重建） | `Σ_{o 的行} (ENTRY_WORK + CELL_WORK ×` 该行的单元格数`)` |
| 行操作 × `rows.set`，列操作 × `cols.set` | T-S1b | `ENTRY_WORK ×` 下标数 |
| 行操作 × `cols.set`，列操作 × `rows.set` | T-S1b（原样） | 0 |
| 结构 × `merges.add` / `merges.remove` | T-S1c | `RECT_WORK ×` 矩形数 |
| `cells.set a` × `cells.set b` | T-C1 | `Σ_{a 的行 r} (ENTRY_WORK + [b 有行 r] × Σ_{a[r] 的列 c} (CELL_WORK + [b 有 (r, c)] × STYLE_WORK × a[r][c].s 的项数))`；只遍历 first，second 只查找 |
| `rows.set a` × `rows.set b`，`cols.set` × `cols.set` 同 | T-C2 | `Σ_{a 的下标 i} ENTRY_WORK × ([b 有 i] ? 2 : 1)`；只遍历 first |
| `merges.add` × `merges.add`，`merges.remove` × `merges.remove` | T-M2、T-M3 | `RECT_PAIR_WORK × (a 的矩形数 + b 的矩形数)` |
| `sheet.set` / `sheet.insert` × `sheet.set` / `sheet.insert`，两边都有 `nameSetBy`（不论是否同一张表） | T-P3 | `NAME_WORK × (nameSetBy(a) 的码元数 + nameSetBy(b) 的码元数)`（REQ-P37） |
| 其余：结构 × 结构，`merges.add × merges.remove`，不同种的内容，表（只有一边或两边都没有名字）、属性、不透明、独占 | | 0 |

**REQ-P35 计量的保证**（第六轮，R5T-A1、R5T-A2）：单位由标尺定义：4 × 4 个交错的 `merges.add`（每个 5 000 个一行的矩形，一边偶数行、一边奇数行）不带预算转换一次，所用的线程 CPU 时间（`process.threadCpuUsage()`）算作 801 600 个单位（从 R4P-A1 到第六轮计量对它记的数；单位从此不随计量改动）。评审机器上每单位 45–55 ns。标尺运行的代码是第六轮时 `intersectingFlags` 的一份冻结的副本（`packages/ot/test/yardstick.ts`），不随 `ot` 的代码改动：第六轮 OT 处置把这段代码改快了 1.7–9 倍（02 REQ-M44），标尺若跟着变快，同样的单位就对应少得多的时间（R6T-A5 的处置；副本与改前的代码在同一进程里交替测过八次，快 2–5 %）。
1. **可靠**：对任何输入，带预算的转换所用的 CPU 时间不超过 `K × 所记的单位 × 标尺`，`K = 1.5`；一对的单位在它的规则运行之前就已知（REQ-P25 第 2 点：计量能停止工作，而不只是记账）。`meter.kinds.test.ts` 对 18 × 18 种有序的对生成使它们昂贵的形状（每格很多样式项、很多行、稀疏的行列、长的矩形表、远的坐标、拆分、改名、冲突，各作长网格、很多次单对调用、大操作对几个小操作），共 2 065 种（第六轮 OT 处置加入评审 A 的形状：长 255 个码元、V8 经 ICU 转换小写的表名，随机顺序与随机列、远坐标上的矩形，每格样式项顺序各不相同的 T-C1），与同一进程里测得最快的一次标尺比较（开始时两次，之后约每 50 个形状一次，结束时一次）。每个时间都取几批中最好的一批，一批重复到约 0.5 ms，小形状（第一次运行短于 5 ms）8 批、大形状 3 批：机器的负载只会让时间变长，负载下一批可能被调度到效率核上或与负载共用一个核，慢 2–3 倍，最好的一批是没有的那一批。每个形状还量第一次运行（REQ-P38）。这样测得超过 0.8 K 的形状立即重新测量，至多 8 次：每次夹在紧挨着前后量的两次标尺之间，与其中较快的一次（同一时刻的标尺）比较，并在计时之前做一次完整的垃圾回收；取比值最低的一次，仍超过 K 才算失败（第七轮 OT 处置：负载下调度器会让这个线程在效率核或共用的核上跑上几秒，同一时刻的标尺同样变慢；看来还有：V8 的辅助线程跟不上时，主线程替它们做标记，记在之后分配内存的代码上，低负载时这部分在别的线程上）。测得每单位至多约 0.92 个标尺（第一次运行 0.94；每格样式项顺序各不相同的 T-C1，R6T-A3，负载约 2.5）；8 核的机器上 1 分钟负载 21–130 时，20 次运行每次至多 1.20–1.28（第七轮 OT 处置记录 §6）。以冲突结束的小转换约 3–4 µs（约 0.15），由 `SEQ_WORK` 承担：冲突在转换内部抛出的不是 `Error`。第七轮之前抛两个 `Error`，V8 在构造时捕获调用栈，代价随进程里即时编译的状态而变，在测试进程里一次冲突 6–62 µs，越过 K（516 单位约 23 µs；第七轮评审 QA2、QB5，`meter.test.ts` 的 "QA2 / QB5"）。所以 `MAX_TRANSFORM_WORK` 对应至多约 1.5 × 4e7 × 55 ns ≈ 3.3 s 的 CPU。
2. **对诚实的工作不荒唐**：诚实的客户端产生的形状，所记单位减去这次调用的 `SEQ_WORK`，至多是实际代价（以标尺计）的 `F = 40` 倍（`meter.honest.test.ts`）。测法：先运行一次得到所记单位，再以约 20 ms 一批重复，取 3 批中最好的一批，与紧挨着前后量的两次标尺中较快的一次比较；这样测得超过 0.8 F 的形状立即重新测量，至多 6 次，每次先做一次完整的垃圾回收，夹在紧挨着前后量的两次标尺之间（各自之前也回收）、与其中较快的一次比较，取比值最低的一次（第八轮 OT 处置，R8T-A1；与第 1 点对 K 的做法相同）。评审机器上低负载（1 分钟负载 3–6）时测得至多约 35 倍，不必重测。负载下第一次测量会越过 F：多记最多的同键形状（见下）是对小对象的紧循环，几乎不分配，标尺大部分时间在分配与遍历矩形表，负载下（V8 的辅助线程跟不上、主线程替它们做标记时）标尺比它们慢得多，比值上升。第八轮评审 A 只用第一次测量，在负载 90–117 时测得 38–42，4 次运行中 2 次越过 40（R8T-A1）；第八轮 OT 处置在负载 28–111 时 5 次运行，第一次测量至多 47.5（3 次运行里越过 40），重测之后至多 35.2，没有越过 F（处置记录 §5）。F 与权重都没有为此改动：同一时刻的标尺下没有越过 F；按密集的同键另定权重会改变两端都要遵守的计量（REQ-P25 第 5 点），要提升 `PROTOCOL_VERSION`，而评审 A 估计的后果只是默认预算拒绝的诚实转换至少花上限所允许的 1/42 而不是 1/40。`SEQ_WORK`（500 单位，约 25 µs）是为一次冲突留的，每次调用只记一次，与转换的大小无关，所以不计入 F：最小的转换（一格对一格、一格对行插入、两个列宽）实际 0.1–0.5 µs，连它一起记 516–536 单位，是实际代价的 52–239 倍，除去它 2.6–7.4 倍（第七轮 OT 处置逐个测量，`meter.honest.test.ts` 的 "R7T-A3"；第七轮之前这里没有把它除外，测量里也没有单个的小转换，R7T-A3）。它不导致拒绝：服务端一个提交调用一次（对连起来的并发历史），会话每个远端条目调用一次、各有自己的预算（07 REQ-C35），500 单位从不累积；所以 `SEQ_WORK` 不改。形状有：整个变更集的粘贴、填充（至多 `MAX_OPS_PER_CHANGESET` 个操作、`MAX_CELLS_PER_CHANGESET` 个单元格）对几百个并发的单格修改，两种顺序；很多单格修改对一个大的结构操作；整张表的行高、列宽（全选后调整）对单个的调整或结构操作，一列的填充，同一区域上的两次粘贴，区域上的样式（R6T-A6）；模拟器的工作负载。多记最多的是两边写同样的键或单元格的 T-C1、T-C2：100–10 000 个列宽或行高对同样的键 27–35 倍（第七轮评审 A 的中等大小，R7T-A3；低负载，负载下见上），16 384 列的列宽对同样的列约 27 倍，同一区域上的两次粘贴约 8–19 倍（随负载），10 万行的行高对同样的行约 18 倍（权重按稀疏的键标定，密集的键便宜得多，10 LIM-63）。所以默认预算拒绝的诚实转换，实际至少要花上限所允许的 1/40（约 0.05 s）：被拒绝时所记单位超过 `MAX_TRANSFORM_WORK`，除去 `SEQ_WORK` 仍超过它减 500。第六轮之前写的是 `F = 15`、"至多约 11 倍"，测量里没有这些形状（R6T-A6，第六轮 OT 评审 A）。全选调整 10 万行的行高之后，并发的 300 个单行调整记约 3 亿单位而被拒绝：这是真实的代价（每个单行调整都要复制那 10 万个键，约 3 s，比值 4.8），见 10 LIM-70。R5T-A2 的形状（720 × 100 的粘贴对它所在行里 300 个单格提交）在服务端的顺序里记 500 + 300 × (16 + 10 + 8) = 10 700 个单位，与粘贴多大无关；反过来记 500 + 300 × (16 + 720 × 10 + 100 × 8) = 2 405 300 个单位，粘贴的行数再多 16 倍也在预算之内。
3. **两端一个规则**：会话与服务端对同样的转换记同样的单位（REQ-P25 第 5 点）。服务端转换之前不再估计：估计不是计量的下界（对面已经转换为空之后的操作只记 1，冲突在第一对就结束转换），会拒绝计量会接受的提交（R5T-A2 就是被估计拒绝的），所以删去（06 REQ-S6 第 5a 步）。

**REQ-P37 表名的比较计费**（第六轮 OT 处置，R6T-A1）：两边都给表起名字的一对（`sheet.set` 带字符串 `props.name`，或 `sheet.insert`；03 T-P3 的 `nameSetBy`），在规则运行之前记 `NAME_WORK × (两个名字的码元数之和)`，`NAME_WORK = 1`，不论两个操作是否在同一张表上：T-P3 要把两个名字都折叠来比较（02 REQ-M49）。折叠的代价与名字的码元数成正比，每个码元查一次表：基本平面的码元平均约 6.6 ns，补充平面的码点查 `ASTRAL` 映射，最贵；第八轮评审 A 按块扫描全部码点，最贵的单个码点（U+4CC5B、U+1095CE）每码元约 22 ns，0.39 个标尺（QA3；这里原来写"至多约 9 ns（U+0130），约 0.2 个标尺"，只量了 U+0130 与少数字符）。第七轮之前用 V8 经 ICU 的 `toLowerCase()`，对 U+0130、U+03A3 这类字符每个码元 15–21 ns，约 0.4 个标尺。所以 1 个单位每码元仍留有 2.5 倍以上的余量（30 × 30 个 254–255 码元的改名，评审 A 测得每单位至多 0.23 个标尺，K 是 1.5）。这是两端都执行的计量规则（REQ-P25 第 5 点），改变它要提升 `PROTOCOL_VERSION`。

> 依据：第六轮之前这样的一对只记 `PAIR_WORK`，名字多长都一样。30 × 30 个长 255 个 U+0130 的改名每单位 10.6–13.9 个标尺（改前的代码，`meter.kinds.test.ts`），一个 612 KB 的提交在服务端要 22 s CPU 并被接受，被拒绝时也一样贵、可以重发（R6T-A1，第六轮 OT 评审 A）。现在这些形状每单位至多约 0.45 个标尺（与整个 OT 测试目录并行运行时；单独运行约 0.35）。

**REQ-P38 第一次运行也算**（第六轮 OT 处置，R6T-A3）：REQ-P35 第 1 点的保证对每次转换成立，不只是对重复运行的最好一次：`meter.kinds.test.ts` 对每个形状另外量新建的输入（从文本重新解析，样式项每次以新的随机顺序排列）上的第一次运行，同样要求不超过 K。一批新输入的个数使一批约 0.5 ms（至多 40 个，每个只运行一次），小形状 6 批、大形状 2 批，取最好的一批（第七轮 OT 处置；第六轮一律两批，负载下两批都被拖慢时，以冲突结束的小形状越过 K，第七轮评审 QB5）。

> 依据：V8 为每种键顺序的对象建一个隐藏类。T-C1 逐项丢掉两边都写的样式项时，每格样式项顺序不同的输入在第一次运行时为每种顺序建一个新的隐藏类，比之后的运行贵 2–3 倍；只取最好一次的测量看不见（R6T-A3，第六轮 OT 评审 A：第一次运行 1.9–2.8 个标尺）。现在 `dropKeys` 把保留的样式项放进字典模式的对象（与键的顺序无关），第一次运行至多约 0.9 个标尺。

**REQ-P26 条目的操作个数**：转换可以拆分操作（一个 `rows.remove` 被它范围内的每个并发插入分成两段），所以条目可以比提交它的变更集长。服务端不提交转换后多于 `MAX_OPS_PER_ENTRY` 个操作的条目（`TOO_LARGE`）；会话把多于 `MAX_OPS_PER_ENTRY` 个操作的条目当作协议错误（重新同步，`protocol`），因为它对这样的条目所做的校验和应用不受 REQ-P25 的预算约束。

**REQ-P27 条目的大小**：转换也可以让操作变大（T-M2 把对面被挤掉的合并放进它产生的 `merges.remove`），所以条目的 JSON 可以比提交它的帧长得多。服务端不提交 `JSON.stringify` 长度超过 `MAX_FRAME_CHARS` 的条目（`TOO_LARGE`；`msg` 为 `too large after the transform`，没有经过转换的为 `too large as an entry`：帧里的 ops 不超过帧，加上条目的其余字段之后仍可能超过），检查在 `MAX_OPS_PER_ENTRY` 之后、校验之前（06 REQ-S6 第 5e 步）。`MAX_FRAME_CHARS` 是服务端实际收的帧的上限：`Hub` 的 `maxFrameChars` 不是默认值时，条目也按它检查（06 REQ-S55）。于是存储保存、发给成员的每个条目都不比服务端收下的一个客户端帧大。

> 依据：第三轮在 §14 写道"转换不会让 op 变大，只可能拆分"，所以服务端不检查条目的大小。T-M2 推翻了它：一个基于 0、只有一个盖住全部矩形的 `merges.add` 的 119 字符提交，在 25 个各含 1 万个矩形的 `merges.add` 之后被提交成 9 779 055 字符的条目（`MAX_FRAME_CHARS` 的 2.3 倍），存进存储，并原样发给每个成员（R4P-A5）。条目的长度只算一次，同一个值也计入 `MAX_LOG_CHARS`、`SNAPSHOT_CHARS`（06 REQ-S42、REQ-S43）。

单个 COP 的格式限制（JSON 深度 64、每个 op 至多 10 000 个矩形、子表 id 长度 128、下标上限 `MAX_INDEX = 2^24` 等）和文档的资源限制（`MAX_ROWS = 1 048 576`、`MAX_COLS = 16 384`、`MAX_SHEETS = 256`）由 `ot` 包定义，见 02；违反前者得到 `INVALID`，后者得到 `APPLY_FAILED`。客户端会话自己的常量（`MAX_SENDS`、`MAX_TIMEOUTS`、`MAX_ID_CHANGES`、退避参数）见 07；存储常量 `TAIL_KEPT`、`compactAboveBytes` 见 06。

**REQ-P21 限制不协商**：限制值不在握手中交换。部署必须保证客户端的 `MAX_OPS_PER_CHANGESET`、`MAX_CELLS_PER_CHANGESET` 不大于服务端的值，客户端的 `MAX_FRAME_CHARS` 不大于服务端的值，且 `MAX_CHANGESET_CHARS` 加上信封和 op 之间的分隔符（至多 `MAX_OPS_PER_CHANGESET − 1` 个逗号）后小于服务端的 `MAX_FRAME_CHARS`；否则客户端会构造出服务端拒绝（`TOO_LARGE`）或无法解析（`PROTOCOL`）的变更集。另有两项方向相反：客户端的 `MAX_OPS_PER_ENTRY` 和 `MAX_TRANSFORM_WORK` 不得**小于**服务端的值。服务端按自己的值接受并广播条目（REQ-P26、REQ-P25）；客户端的值较小时，一个合法的条目会被会话当作协议错误（op 个数超限）或以 `too-much-work` 重新同步，而重新同步之后拿到的仍是同一段历史（第四轮评审的疑点，按读代码得出，没有构造这样的部署）。

> 依据：`MAX_CHANGESET_CHARS` 是 `MAX_FRAME_CHARS` 的一半，留出信封的余量；传输层字节上限是码元上限的 3 倍，因为一个 UTF-16 码元在 UTF-8 里至多 3 字节（代理对是 2 个码元、4 字节）。转换工作量曾只按操作个数计（`|B| × |C|`），而一对操作的转换代价与它们触及的单元格数成正比：一个 150 000 格的 `cells.set` 只算 1，一次提交曾阻塞整个服务进程 11 s（R1P-13、R2P-5）。第二轮改成在转换之前按权重估计（`|B| × (|C| + size(C)) + |C| × (|B| + size(B))`），当时写道"按权重计后，几个巨大的操作与许多小操作同样昂贵"——不成立，有两处错（R3P-1、R3P-2）：(1) 估计不是上界：一个 `rows.remove` 被它范围内的 k 个并发插入拆成 k + 1 段，此后每个插入都要与所有段转换，实际是 O(k²) 对，估计只有 2k；k = 8 000 时一次提交 4.4–7.9 s，k = 32 000 时 43–121 s（两次运行，差别来自机器负载），提交出一个 32 001 个操作的条目；两边都是 `merges.add`、被挤掉的合并在前面插入 `merges.remove` 时同样（R3T-1）。(2) 每对只算 2 单位，而一对操作有与大小无关的固定代价：大格块被并发行插入移动，估计 1e6 时 9 ms；4 000 个插入对 2 000 个单格写入，估计 2.4e7 时 6 s；按旧上限 1e8 外推，几种形状在上限处从 0.9 s 到 25 s 不等，实测一个估计为 7.2e7 的提交 9.5 s。现在在做的时候计量（不管怎样拆分，超出预算就停），并按实测标定单位。第三轮的标定（2026-12-07，评审机器，负载下）：逐对转换的代价从约 100 ns（两个插入；拆分的 `rows.remove` 与插入）、250 ns（两个单格写入）、500–800 ns（插入对单格写入）到约 5 µs（一个落在第 1 000 行附近的单格写入在长序列里被插入或删除移动）；携带的条目在最贵的情形下每个约 50 ns（被列插入或删除移动的单元格 35–52 ns、被行插入移动的带属性行 52 ns），被行插入移动的单元格只要 0.3–0.5 ns（只重排行）；`PAIR_WORK = 100` 使两者每单位都约 50 ns，`MAX_TRANSFORM_WORK = 4e7` 时在上限处约 2 s。第四轮 OT 评审推翻了"携带的条目在最贵的情形下每个约 50 ns"（R4T-A1）。那 5 µs 不是逐对转换的固定代价，而是转换以赋值新建的行对象：V8 给一个只以接近 1 000 的下标 k 赋值的空对象一次分配约 1.5 × k 个槽（k = 1 000 时约 12 KB），`JSON.parse` 得到的同样对象约 200 B（02 REQ-M40）。逐对时每对付一次，标定形状付的就是它；但列操作移动一个 `cells.set` 时，转换把**每一行**都这样重建，计量每格只记 1：每行一格、格在第 200–1 023 列时每单位是标定的 34–92 倍，一个 36 863 字符、记 3.96e7 单位（在上限以下）的提交占服务进程 181 s 并被确认；T-C1（每单位 3 111 ns）与会话一侧（3 670 ns）同样。修正分两步。(1) 以数据为键的对象一律经 `keyedObject` 建成，稀疏时按 `JSON.parse` 的方式建（02 REQ-M40），这个代价消失，第三轮的标定形状本身也降到每单位约 5 ns，不能再作标尺。(2) 去掉这个效应之后，重建一行仍要 200–320 ns，键在 V8 里成为字典的稀疏对象（行或列相隔 64；从第 5 000 列起的 100 格）每个条目 150–190 ns，而原来每行记 0、每格记 1（被行插入移动的格块便宜，是因为只重排行，不重建行）；所以 `cells.set` 的每一行和每个单元格、`rows.set`/`cols.set` 的每个键都记 `ENTRY_WORK = 4`。之后测量（2026-12-07，`process.threadCpuUsage()`，同一进程、同一时刻，每种形状取 3 次中最好的）：标尺换成这次修正不涉及的 R4P-A1 最贵形状（两边各 10 个、每个 1 万个交错矩形的 `merges.add`），每单位 51–60 ns，与第三轮标定形状在修正前的 52–55 ns 相当；113 种形状（每行 1、2、10、100 格 × 第 1、30、200、1 000、1 023、1 024、5 000 列 × 列插入、删除、移动；T-C1；被插入移动的稀疏 `rows.set`、`cols.set`、`cells.set`；评审的 S1–S3；逐对形状）每单位都不超过标尺的 1.04 倍（最贵约 54 ns），在上限处约 2.2 s（`room.test.ts` 的 R3P-2：评审的 S1 形状记 3.99978e7 单位，2.2 s）。逐对转换现在约 0.2–0.6 µs，`PAIR_WORK = 100` 保留为余量。评审的 36 863 字符提交当时记约 2.9e8 单位，被估计立即拦下（第六轮之后每对记 18 016 单位，约 2 220 对后被计量拦下，约 1 s）。代价是便宜的形状停得更早：被行插入移动的大格块每单位约 0.15–0.25 ns，约 6–10 ms 的工作就到了上限；只含单格写入与插入的提交，上限是约 37 万对（每对 108 单位）。估计当时保留为廉价的第一道门：它在拆分时偏低、在操作被丢弃时偏高，所以只能决定"明显太多"，计量决定其余（偏高时它拒绝计量会接受的提交，第六轮删去，见下）。权重最初只数单元格；带上万个矩形的 `merges.*`、带几万行属性的 `rows.set` 同样只算 1，第二轮处置时补上（`size`）。第三轮让转换产生的操作沿用输入的大小，理由是"转换不增加单元格、行列、矩形"——对 T-M2 不成立：两个 `merges.add` 相遇时，first 被挤掉的 1 万个矩形装进 second 一边新的 `merges.remove`，它沿用 second 的大小 1，此后每个移动它的结构操作只记 101，实际要移动 1 万个矩形；一个 117 字符的提交只记了预算的 20%–81%，却阻塞服务进程 10–28 s，并被确认（R4P-A1）。当时产生的操作改按自己的大小计。一边不携带条目时仍沿用输入的大小（第六轮起不再沿用，每对重新数自己的两个操作，见下）：那时数一遍（遍历行号在 1 000 附近的稀疏对象）与逐对转换本身一样贵，按 `opSize` 全数时标定形状慢了 1.5 倍、行插入对大格块慢了 4.7 倍（这是 R4T-A1 修正之前的测量）。按自己的大小计之后重新测量（2026-12-07，`process.threadCpuUsage()`，与同一时刻的标定形状比较，标定形状每单位 42–49 ns）：两边各 1 万个矩形、互不相交的 `merges.add` 对 `merges.add` 每单位 315–332 ns，`merges.remove` 对 `merges.remove` 378–416 ns，是标定的 4–5 倍，所以这两种对的矩形按 `RECT_PAIR_WORK = 5` 计；之后它们每单位 59、63 ns（同时标定 49 ns），在上限处约 2.4–2.5 s，其余 `merges.*` 形状 0–55 ns。T-M2 形状（1 万个被挤掉的矩形再被 K 个插入移动）每单位 21 ns；评审的 117 字符提交从 K = 4 000 起被计量拦下（`TOO_OLD`），用时约 0.7 s。`SNAPSHOT_CHARS`、`MAX_LOG_CHARS` 使一次装载要重放的、一个房间留在内存里的条目在字符数上有界，不只是在个数上（R3P-8）。`MAX_CATCHUP_CHARS` 使补发不会产生无界的帧（R1P-28）；快照没有对应的上限，见 LIM-15。`MAX_FRAME_DEPTH` 见 REQ-P8，`MAX_HELLOS` 见 REQ-P14。
>
> 第六轮（R5T-A1、R5T-A2，`docs/reviews/2026-12-07-r6-triage-meter.md`）：计量两个方向都错。(1) 少记：`ENTRY_WORK` 对每个单元格记 4，不论它的样式有多少项，而 T-C1 对两边都写的单元格逐项 `dropKeys`；样式多于 16 项、逐项重建时在 V8 里成为字典，27 项时每格约 1.5 µs，每单位是标尺的 4.0 倍（R5T-A1）。(2) 多记：每对记两个操作的全部 `size`，不论这一对的规则遍历什么；一个单格写入对一个 72 000 格的粘贴只查一行，却记约 29 万单位，约 4 000 倍；138 个并发单格提交之后的这次粘贴被估计记 40 156 344 单位而拒绝（`TOO_OLD`），实际转换 0.5 ms（R5T-A2）。现在每对按它的规则实际遍历的东西计（REQ-P34），在规则运行之前用一次不更长的遍历数出来（同样用 `Object.keys`：数字典的键时 `for…in` 慢 2 倍以上）；单位由标尺的固定记数定义（REQ-P35），权重在评审机器上用 `meter.kinds.test.ts` 标定（标尺每单位 45–50 ns）：最便宜的 O(1) 对约 100–320 ns，`PAIR_WORK = 16`；一次冲突在测试进程里约 7–30 µs（两个带调用栈的 `Error`，随机器负载），由每次调用的 `SEQ_WORK = 500` 承担；相隔 64 的行、键（V8 的字典）每个约 250 ns，`ENTRY_WORK = 10`；稀疏列上的单元格 `CELL_WORK = 8`；样式每项 `STYLE_WORK = 2`；两边各 5 000 个相同矩形的 `merges.add` 最贵，`RECT_PAIR_WORK = 10`，`RECT_WORK = 3`。修正之前 1 605 种形状里有 R5T-A1（4.01）、冲突的对（2.0–3.3：每对只记 100，冲突要 11–15 µs）、被结构操作移动的稀疏 `rows.set`/`cols.set`（1.17–1.35）等超过 1，58 种对超过 1.5；之后没有超过 1.5 的（至多约 1.2，在冲突与机器负载上）。代价：权重按稀疏（字典）的键标定，密集的键便宜 4–10 倍，所以密集的粘贴被行或列操作移动、或作为 first 遇到小修改时多记 7–11 倍，很小的转换因 `SEQ_WORK`、`PAIR_WORK` 多记 2–5 倍（REQ-P35 第 2 点的 `F = 15`，LIM-63）。估计删去（REQ-P35 第 3 点）；没有估计，一个明显过大的提交也要计量到上限才被拒绝，至多约 3 s（R3P-2 的形状现在约 0.8 s）。

**REQ-P45 服务端与会话给以下标为键的映射加盐**（第七轮 OT 处置的交接，02 REQ-M50，10 LIM-83）：`@univer-collab/protocol` 导出 `seedIndexKeysOnce()`：转换库的盐还是 0（没有设过）时，用 `crypto.getRandomValues` 取一个不为 0 的 30 位随机数调用 `seedIndexKeys`（没有 `crypto` 时用 `Math.random`；取几次、取不到时怎样，见 REQ-P47）；已经设过的盐不变。每个 `Room` 的构造（`Room.open`、`Room.create`，Hub 的房间也经过它）与每个 `Session` 的构造在读任何状态之前调用它，所以服务进程与客户端在第一份文档进入模型之前有了盐；之后不再换（每个映射记住建它时的盐，02 REQ-M50）。宿主在建第一个房间或会话之前自己建有行的工作簿时，那些映射的盐是 0，所以要先自己调用 `seedIndexKeys`（或 `seedIndexKeysOnce`）。盐不出现在任何消息、存储或日志里，状态、JSON、摘要与判定都不随它变（02 REQ-M50），所以不需要提升版本。

> 依据（第七轮 OT 处置把调用留给服务端与会话，那时它们不在处置的范围内）：没有调用时盐是 0，键原样进入 V8 的哈希表。第八轮协议处置测得（`seed.r8.test.ts`，本机，线程 CPU 时间）：评审 A 选出的 1 900 个同桶行号，经 Hub、房间与会话的真实路径提交时，房间上的 `cols.insert` 是 02 REQ-M47 陈述的 3.57 倍（随机行号的 22.6 倍），行的插入与删除 1.56 倍（32 倍），一行上的 `cells.set` 1.48 倍（39.7 倍）；会话一侧 3.23、1.57、1.46 倍。加盐之后都不超过陈述的 0.26 倍、随机行号的 1.32 倍。

**REQ-P46 捕获的值的描述**（第九轮评审 R9P-B5、R9P-B6）：`@univer-collab/protocol` 导出 `reasonOf(e)`：`Error` 时是它的 `message`（不是字符串时 `String(message)`），否则 `String(e)`（`undefined`、`null`、字符串、数）；`String` 转不了的值（没有原型的对象、`toString` 抛出或不返回字符串的对象、撤销了的代理……）是 `Object.prototype.toString` 给的名字（`[object Object]`），连它也抛出时是 `an unreadable value`。它从不抛出。服务端（06 REQ-S104、REQ-S56）与会话（07 REQ-C62）把捕获的异常、拒绝的理由写进消息、事件与报告时都用它。

> 依据：`(e as Error).message` 对 `undefined`、`null` 在 `catch` 里面又抛出 `TypeError`：存储以 `undefined` 拒绝 `saveSnapshot` 时房间停机（06 REQ-S10 说不该停），编辑器 `throw undefined` 时会话以 `protocol` 不停地重新同步，而不是以 `LOAD_FAILED` 停止。

**REQ-P47 取盐有界**（第九轮评审 R9P-B7）：`seedIndexKeysOnce()` 至多从 `crypto.getRandomValues` 取 8 次（读它被交给的数组，不看它返回什么；它不是函数或抛出时不再取；怎样读与调用见 REQ-P52），再至多从 `Math.random` 取 8 次，取到低 30 位不为 0 的数就用它。都取不到时用一个固定的盐（`0x2545f491` 的低 30 位，不为 0），返回 `false`；取到了，或盐之前已经设过，返回 `true`。所以每个 `Room` 与 `Session` 的构造在有限步内结束，不抛出。用固定的盐的进程像所有人都知道盐一样（10 LIM-96）。

> 依据（R9P-B7）：之前取盐"直到不为 0"：总给 0 的来源（一个确定性的替身、什么也不填的 `getRandomValues`）使循环永不结束，每个房间与会话的构造跟着挂住；返回 `undefined` 的 `getRandomValues`（`vi.fn()` 那样）使构造抛出 `TypeError`（`undefined[0]`）。真的随机源 8 次都给 0 的机会是 2^−240。选固定的盐而不是在构造时抛出：取不到随机数的环境（测试、受限的运行时）照样能用，代价只是 02 REQ-M50 的那一层防护（LIM-96）。

**REQ-P50 读外来的值**（第十轮评审 R10P-B2、R10P-B4）：服务端与会话读部署、存储、编辑器或传输交给它的值（捕获的异常、拒绝的理由、回调的返回值）时，只经过 `@univer-collab/protocol` 导出的两个函数：`memberOf(x, key, own?)` 读一个成员，一次：`x` 不是对象或函数、没有这个成员（给了 `own` 时：没有这个自有成员）、读它抛出（抛出的 getter、撤销的代理、陷阱抛出的代理）时是 `undefined`，读到的值先交给 `handled`（REQ-P64）；`arrayFrom(x, most)` 把一个数组的长度读一次，长度是不超过 `most` 的数时把每个元素各读一次，复制下来：不是数组、长度不是数或超过 `most`、读时抛出时是 `null`（REQ-P54）。两者从不抛出。其余代码不读这样的值的任何成员，也不对它用 `instanceof`、`Array.isArray`（二者在撤销的代理上抛出），写进消息时用 `reasonOf`（REQ-P46）或 `shownValue`（REQ-P53）。例外有两个：(1) 存储的 `load` 交出的文档由房间的构造按 06 REQ-S94 读（每个字段读一次，读进副本，再按 REQ-S73、REQ-S65 检查）；读其中一个字段抛出时打开失败，Hub 以非致命的 `INTERNAL`（`the document could not be loaded`）回答这个 `hello`，并把原因告诉运营者（06 REQ-S56），没有异常逃出 Hub（第十一轮评审 R11P-A3）。(2) 部署的 `create`（06 REQ-S123）交出的 Book 由 `Room.create` 的 `normalizeBook`（02）直接读（`order`、`sheets` 等，一个字段可能读几次）：读它抛出时结果与 (1) 相同，打开失败，`hello` 得到非致命的 `INTERNAL`，原因告诉运营者，别的文档照常打开（第十二轮评审 R12P-A4，`hub.r12.test.ts` 的 "R12P-A4"）。这两样都是要整个读进来的文档，读不了的正确结果是打不开，与经 `memberOf` 读成 `undefined` 再当作别的合法值不同（下面 R11P-A3 的依据）。它们按数据读，字段的 getter 造出的值不交给 `handled`：一个返回被拒绝的 promise 的 getter 使进程以退出码 1 结束（第十五轮，存储评审 R16SA-4；10 LIM-113 (d)）。还有两处看接住的值是不是引擎自己的失败，也不经这两个函数，而只用模块加载时取下的内建函数（`Object.getOwnPropertyDescriptor`、`Object.getPrototypeOf`、`String.prototype.startsWith`）在 `attempt` 里读它的描述符与原型：不运行 getter，读不了（撤销的代理、抛出的陷阱）就是"不是"，读到的只用来比较：会话的 `stackOut`（07 REQ-C71，第二十一轮）与 `writtenWithin` 的 `engineTooLong`（REQ-P67 (2)，第二十三轮评审 R23P-B1；第二十二轮在这里用了 `instanceof RangeError`，评审 B 的 q8）。

> 依据（R10P-B2、R10P-B4）：会话读编辑器抛出的值的 `captured`、房间读存储拒绝的理由的 `reload`，都直接读成员：一个读它会抛出的值（撤销的代理、抛出的 getter）使 `close()` 抛出、会话停不下来，使房间对一次没存下的快照以 `INTERNAL` 停机、追加的失败不进账。一个函数读一次，所有地方用它，读几次、读到什么才一致。

> 依据（R11P-A3，收窄而不是改用两个函数）：`load` 的结果若经 `memberOf` 读，读不了的 `forgot` 就成了 `undefined`，而 REQ-S73 允许"不给"，文档会以 0 个遗忘的修订打开，与存下的不同；`seqs`、`h` 也一样会被当成别的合法值。存下的文档读不了，正确的结果是打不开（与 REQ-S65 的检查不通过一样），而这本来就是今天的行为：抛出的是房间的构造，Hub 的 `hello` 处理接住它（`hub.r11.test.ts`）。

**REQ-P51 调用外来的函数**（第十轮评审 R10P-B1、R10P-B3、R10P-B5）：服务端与会话调用别人给的函数时，按调用之后要做的事用下面之一，都从不抛出：
1. `attempt(call)`：调用一次，返回 `{value}`，或 `{error}`（抛出的任何值，`undefined` 也算）。
2. `whenRejected(x, onRejected?)`：按 REQ-P57 的规则得到 `x` 的结果，是失败时（拒绝、读或调用 `then` 抛出、套得太深）经 `quietly` 告诉 `onRejected`；没有没人处理的拒绝。别人返回、没人等待的值都这样处理。第十七轮（作者在最后的运行里发现，R17P-B2 之后会话把复制时拒绝的元素交给它，07 REQ-C71：`session.r17.test.ts` 的扫描里 16 个没人处理的拒绝）：调用者的栈快用完时，规则自己可能在它的 promise 的执行函数里耗尽栈（读 `then`、`attach`、`handled`），那个 promise 以 `RangeError` 被拒绝，没人处理；规则也可能在它接住异常的地方耗尽栈，结果是失败而 `x` 还没有处理。现在 `whenRejected` 给那个 promise 挂上拒绝的处理，在那里把理由与 `x` 交给 `handled`（不告诉 `onRejected`：`x` 怎样不知道）；结果是失败时也先把 `x` 交给 `handled`，再告诉 `onRejected`，两者都在回调的新栈上。`protocol.r17.test.ts`：递归到每个深度再调用 `whenRejected`（被拒绝的 promise、没有 `then` 的对象、拒绝的 thenable，约 10 000 个深度）：旧代码上被拒绝的 promise 有 3 个、拒绝的 thenable 有 6 个规则自己的拒绝没人处理，现在 0 个。剩下的是 Node 的（10 LIM-182）：在栈允许的最后十几个深度上交出的被拒绝的 promise，规则给了它处理，Node 却在同一个栈上运行自己记账的 JavaScript（V8 的 PromiseRejectCallback，"拒绝之后加了处理"）而耗尽栈，于是把这个有处理的 promise 报告为没人处理（10 008 个深度里最深的 15 个）。在那样的深度上 `whenRejected` 自己也可能抛出 `RangeError`（REQ-P66 的"从不抛出只对值而言"同样适用）：调用者接住它时要自己处理那个值。第十八轮（评审 R18P-B6）：上面的两件（结果是失败时先把 `x` 交给 `handled`；规则自己的 promise 被拒绝时把它与 `x` 交给 `handled`）各有一个注入的测试（`protocol.r18.test.ts`：`attach` 用的固有 `then` 失败两次；执行函数里耗尽栈），去掉任何一件时 `x` 的拒绝没人处理（评审 B 的变异体 P01、P03）。第十七轮的处置说前一件的窗口只在栈的最后一两个深度、留下的报告与 Node 的那一种分不开，没有给它测试（它的变异体 P133 存活、没有提出）；注入在固定的一处失败，与栈的深度无关，分得开。
3. `settle(call)`：调用一次，得到一个本 realm 的、从不拒绝的 promise，兑现为 `{value}` 或 `{error}`：同步抛出与拒绝一样是失败；返回的值按 REQ-P57 的规则得到结果（promise 以固有的 `then` 挂上处理；别的 thenable 的 `then` 读一次、调用一次，读或调用抛出是失败，它返回的 promise 有处理；兑现成的 thenable 照样跟随，至多 8 层，`THENABLE_DEPTH`，更深是失败）；兑现的值包起来交出，不再被读 `then`。每一层只算第一次回调（兑现、拒绝，或 `then` 先回调再抛出：先来的那个），之后的回调什么也不读、不调用：兑现两次的 thenable 的第二个值不被读 `then`，交出两次的同一个内层 thenable 的 `then` 只被调用一次（第十一轮评审 R11P-B4）。一直不回调的 thenable 使这个 promise 一直挂着（10 LIM-107）。
4. `quietly(call)`：调用一个观察者（监听器、`onEvent`），它抛出的与它返回的值的拒绝都不管。

所以外来的函数无论怎样失败，都没有异常进入传输的处理函数、定时器或事件循环，也没有没人处理的拒绝（REQ-P57 之外的构造出来的值除外，10 LIM-113）。会话一侧第二十八轮（评审 B 的疑点 QB3，07 REQ-C107）起这句也包括宿主的栈用尽与时钟抛出的：没有宿主调用者的步（定时器、传输的处理函数、`schedule` 的回调）经 `quietly`，之前定时器的步里宿主的 `toJSON` 抛出的栈 `RangeError` 进入运行时。Hub 的 `authenticate`、`create`（06 REQ-S123）、房间对存储的调用（06 REQ-S124）、会话的 `token`、`connect` 与它给的 `Wire`、编辑器的方法、`random`、`newKey`、`firstSeq`、`schedule`、监听器（07 REQ-C28、REQ-C63–C67）都这样调用。时钟不在其中：Hub 与房间的 `now` 经 06 REQ-S142 的保护读（第十二轮），会话的 `clock` 是受信任的（10 LIM-105）。

> 依据（R10P-B1、R10P-B5）：抛出的 `token` 函数、`connect` 与 `saveSnapshot` 各在一处没有处理：异常进入传输的 `open` 处理函数、重连的定时器，或使房间对一个已确认的变更集之后没存下的快照以 `INTERNAL` 停机；`then` 写成 `async` 方法的 thenable 被 `await` 之后，它的 `then` 返回的 promise 没人处理，Node 进程因此结束。第十轮的敌意调用者测试（`session.hostile.r10.test.ts`、`hub.hostile.r10.test.ts`）以每一种失败调用每一个外来的函数。

**REQ-P52 取盐不抛出**（第十轮评审 R10P-A5 = R10P-B3）：REQ-P47 的两个来源都按 REQ-P50、REQ-P51 读与调用：`globalThis.crypto` 读不了、它的 `getRandomValues` 读不了或不是函数（只读一次）、调用（以 `crypto` 为 `this`）抛出，这个来源就取不到，不再调用；`Math.random` 抛出、或给的不是 0 到 1（不含 1）之间的数（符号、BigInt、NaN、`valueOf` 抛出的对象）时不再取。盐是取到的 32 位数的低 30 位。所以 `seedIndexKeysOnce()` 以及每个 `Room`、`Session` 的构造不因随机源而抛出。`Room.create` 给 genesis 取的随机数也一样，取不到时用 0（genesis 还含时间与文档的摘要，§5.2）。

> 依据（R10P-A5、R10P-B3）：`Math.random` 抛出时（SES 的 `lockdown()` 换上的就是这样的 `Math.random`）`seedIndexKeysOnce()` 抛出，每个房间与会话的构造跟着抛出；读 `globalThis.crypto` 抛出时也一样。

**REQ-P53 `shownValue` 从不抛出**（第十轮）：消息里命名一个没通过检查的值时用 `shownValue(x)`：`JSON.stringify` 写不出的值按种类命名（`an array`、`an object`），连种类也分不出的（撤销的代理，`Array.isArray` 在它上面抛出）是 `an object`。它在处理失败的路上被调用，所以不能再失败。

**REQ-P54 `arrayFrom` 至多读调用者用得上的**（第十一轮评审 R11P-B3）：`arrayFrom(x, most)` 先读 `length` 一次；它不是不超过 `most` 的数时，一个元素也不读，结果是 `null`。每个调用者以它自己的上限为 `most`：会话读编辑器 `flush` 的结果与失败的 `captured` 时是 `MAX_FLUSH_OPS`（07 REQ-C69：一个远端操作在 `MAX_TRANSFORM_WORK` 之内至多能对着转换的本地操作数，`⌊MAX_TRANSFORM_WORK / PAIR_WORK⌋` = 2 500 000）。所以一次读的代价至多是 `most` 次元素读取（本机以一个每次读都走陷阱的 `Proxy` 计约 0.25 s 线程 CPU），与对方声称的长度无关。第十二轮（评审 R12P-A2、R12P-B3，疑点 QB1）：读到的 `length` 必须是数（`typeof` 为 `number`）且不超过 `most`，比较与循环用的是读到的那个数；不是数的（字符串 `"3"`、`valueOf` 每次给不同的数的对象、`undefined`）与 `NaN` 一样是 `null`，一个元素也不读。REQ-P39 的 `familiesOf` 以 `MAX_FAMILIES` 为界，同样读一次、同样要求是数（`protocol.r12.test.ts` 的 "R12P-A2"）。

> 依据（R12P-A2、R12P-B3）：长度在检查与循环里各转换一次：字符串 `"3"` 被读出 3 个元素；`valueOf` 先给 0、之后给 100 000 的对象使 `most` = 3 读了 100 000 个元素，之后给 `Infinity` 的循环没有尽头。

> 依据（R11P-B3）：`arrayFrom` 照 `length` 一直读下去：一个长度为 2³²−1 的 `Proxy` 使会话的一次 `flush` 同步地花掉约一小时的 CPU，长度 5×10⁷ 的稀疏数组用尽堆（`protocol.r11.test.ts` 在旧代码上以 `JavaScript heap out of memory` 结束）。

**REQ-P55 随机源的返回值也经过 `whenRejected`**（第十一轮评审 R11P-B5）：`unawaited(call)` 是 `attempt(call)` 加上对返回值的 `whenRejected`。服务端与会话调用随机源（`crypto.getRandomValues`、`crypto.randomUUID`、`Math.random`：REQ-P52 的盐、`Room.create` 的随机数、07 REQ-C70 的默认密钥）都经过它：一个 `async` 的源返回的 promise 被拒绝时没有没人处理的拒绝（Node 默认因此结束进程），这次调用当作这个源没给出值。

**REQ-P56 消息里的外来值有界**（第十一轮评审 QB1）：`reasonOf` 至多给出外来值的说明的前 `REASON_CHARS`（2 000）个码元，更长的截断并注明原来的长度；`shownValue` 至多读外来值的 `SHOWN_VISITS`（1 000）个成员与元素（`JSON.stringify` 的 replacer 计数，超过时按种类命名，REQ-P53）。所以每个 `error` 事件、`resync` 的 `detail`、运营者的消息都有界，写一条消息的代价也有界，无论存储或编辑器抛出、交出了什么（5×10⁷ 个字符的 `message` 原样进了消息；一个声称有 2³²−1 个元素的数组在 `arrayFrom` 一个也不读之后，被 `shownValue` 逐个读了）。第十二轮（评审 R12P-A3、R12P-B5）：`shownValue` 也数写出的字符：每个字符串先截到 `SHOWN_STRING`（80）个码元，键与字符串的码元合计超过 `SHOWN_CHARS`（4 000）时按种类命名；所以一次至多写出约 `SHOWN_CHARS` + 32 × `SHOWN_VISITS` 个字符，与成员共享的字符串多长无关。`reasonOf` 写数组（作为值或作为 `message`）时用 `shownValue`，不用 `String`（`protocol.r12.test.ts` 的 "R12P-A3"：评审的那些值，1 000 个成员共享一个 1 MiB 的字符串之类，本机线程 CPU 每次少于 5 ms；之前评审 B 量到 476 ms、评审 A 量到 144.5 ms）。第十三轮把界从访问推到工作（REQ-P61）。

> 依据（R12P-A3、R12P-B5）：界数的是访问的成员，不是写出的字符：999 个引用指向同一个 25 万字符的字符串的数组，`shownValue` 先写出约 2.5 亿字符再截到 80 个（144.5 ms）；1 000 个成员共用一个 1 MiB 的字符串，476 ms、约 330 MiB。`reasonOf` 对数组用 `String`，把每个元素连起来，同样。

**REQ-P57 一条规则处理可能是 thenable 的值**（第十二轮评审 R12P-B1，存储评审 R13SA-5）：别人返回、可能是 thenable 的值（回调、存储方法、观察者的返回值），服务端与会话都只按下面这一条规则得到它的结果（`@univer-collab/protocol` 的 `outcomeOf`；`whenRejected`、`settle`、`unawaited`、`quietly` 与 06 REQ-S30 的 `observe`、`handleRejection` 都是它）：
1. 不是对象或函数：值本身。
2. 任何 realm 的 promise：像 `await` 那样以模块加载时取下的固有 `Promise.prototype.then` 挂上兑现与拒绝的处理，不读它自己的 `then`（自己的 `then` 抛出、或是抛出的 getter 的 promise 与别的 promise 一样）。规则自己的 promise（`outcomeOf` 的结果，跟随一层时内层的结果）也以这个固有的 `then` 挂上处理（第十八轮评审 R18P-B3）：`whenRejected` 与 `quietly` 之前调用的是那一刻的 `Promise.prototype.then`，宿主在模块加载之后把它换成抛出的函数时它们抛出（REQ-P51 说从不抛出），换成什么也不做的函数时 `x` 没有处理（`protocol.r18.test.ts` 的 "R18P-B3"，评审 B 的 `p4-then-patched.mjs`）。服务端自己的代码（Hub、房间对它们自己的 promise 调用的 `.then`）照常用那一刻的 `then`：服务端的进程是部署自己的环境（10 §4）；会话的代码不调用 `.then`（`await` 不读 `then`），会话所在的页面里宿主的代码与会话同在一个 realm，所以这里保证的是协议包的这几个辅助函数。第十九轮（评审 R19P-B4）：`Promise` 构造函数与 `Promise.resolve` 也在模块加载时取下（`outcomeOf`、`settle` 用它们）：宿主之后把 `Promise.resolve`、或全局的 `Promise` 换成抛出的函数时，`settle`、`whenRejected`、`quietly` 之前抛出（`protocol.r19.test.ts` 的 "R19P-B4"，评审 B 的 `p1-intrinsics.mjs`）。固有的 `then` 自己读的 species（promise 的 `constructor` 与它的 `Symbol.species`）不取下，也取不下：宿主使它抛出时这个 realm 的 promise 挂不上处理，这是 10 LIM-113 的"species 构造函数用不了的"；这时 `whenRejected` 不抛出（规则自己的 promise 也经 `attach` 挂上处理，挂不上时 `x` 交给 `handled`），也接不住什么。
3. 别的：读 `then` 一次（读时抛出就是失败）；不是函数时是值本身，读到的 `then` 交给 `handled`（REQ-P64：getter 造出的被拒绝的 promise 有处理，第十五轮 R16SA-4）；是函数时以这个值为 `this`、以一个兑现函数与一个拒绝函数调用一次（两者只算第一次，R11P-B4），调用抛出就是失败，它返回的值若是 promise 给它一个什么也不做的处理（R11SA-2）。兑现成的值按同一规则跟随，至多 `THENABLE_DEPTH`（8）层 thenable，更深是失败；promise 在任何深度都按第 2 点挂上（它的代码不运行）。读与调用 `then` 是同步的，在交出这个值的那次调用之内（外来的函数返回之后、`settle`、`whenRejected` 等返回之前），不像 `await` 那样在之后的微任务里（存储评审 A 第十五轮的疑点 QA2）：所以 `then` 是交出它的那段外来代码的一部分，对那段代码的限制对它的 `then` 同样适用（06 REQ-S111：`onNotice` 不能同步地调用同一个存储，它返回的 thenable 的 `then` 也不能）。`outside.r14.test.ts` 的 "QA2" 固定这一点。

结果是一个本 realm 的、从不拒绝的 promise：`{value}` 或 `{error}`。一直不回调的 thenable 使它一直挂着（10 LIM-107）。接不住的只有构造出来的、要改动这个值才能接住的被拒绝的 promise：包在 `Proxy` 里的、species 构造函数用不了的、套在多于 8 层 thenable 之后的，不论它在哪里出现（10 LIM-113 按值说明这三类）；还有按数据读、写成文本的值里 getter 造出的（第四类，LIM-113 (d)，REQ-P64）。`thenable.r12.test.ts` 在子进程里以每种形状调用每一处（23 处，加上外来代码抛出的 8 处，REQ-P62）：自然的形状退出码 0，LIM-113 的形状退出码 1。

> 依据（R12P-B1、R13SA-5）：第十二轮存储处置给房间的 `observe` 写了 `await` 的语义，协议包的 `whenRejected`、`settle` 仍是旧的：`then` 抛出的 thenable、兑现成这样的 thenable 的、自己的 `then` 抛出的 promise、套了九层的，在 `whenRejected`、`unawaited`、`quietly`、会话的监听器与 `editor.load`、服务端经 `settle` 调存储、`authenticate`、`create` 的各处使 Node 进程以退出码 1 结束（旧代码上 69 格失败）。两套规则合成一条，所有地方读到的一样。

**REQ-P58 本进程写下的文本按帧的规则读回**（第十三轮评审 R13P-B1）：协议包、服务端的房间、Hub 与身份、会话、编辑器接口、会话的 WebSocket 传输、测试工具的模拟、网络、检查器与存储替身里，把文本读成对象的只有两处：帧由两个解析函数共用的 `parseJson` 读（REQ-P28、REQ-P29），其余的文本（编辑器交出的操作的副本、在线状态、房间写下又读回的状态、模拟记下的副本）由 `parseWritten(text)` 读，它的结果是 `{value}` 或 `{fault}`，从不抛出：
1. 文本有解码后含反斜杠的键时，在 `JSON.parse` 之前就拒绝（`has a key with a backslash (02 REQ-M41)`）：操作、在线状态与状态里都不能有这样的键，所以不从它建出 10 LIM-46 那个形状的对象（REQ-C60 的次序）；
2. 文本有反斜杠时，`JSON.parse` 读出的值只在 `JSON.stringify` 写回原文时被接受（REQ-P28 的办法）；
3. 写不回时是引擎读错了键（LIM-46：进程里别的东西建过那个形状的对象），文本由 `readText` 再读一次：它逐个成员建出每个对象（键 `__proto__` 是自己的成员，与 `JSON.parse` 一样），不经过引擎的 JSON 解析，所以不会把键读错；读出的值也要写回原文，否则拒绝（`is not read back as written`）。没有反斜杠的文本只有一次 `includes` 的代价。

`parse.r13.test.ts` 在这些文件里找每一处读文本的写法（`JSON` 除 `stringify` 之外的任何用法、`JSON[…]`、把 `JSON` 拆开、`readText` 的调用、`eval`、`Function`、`structuredClone`、`.json()`、`deserialize`、`v8`），要求它们只在 `parseJson` 与 `parseWritten` 里；新的读文本的地方不经过这两个函数，它就失败。第十四轮（评审 B 的疑点 QB2）：按文本的查找看不见把 `JSON` 交出去或按名字取它的写法（`Reflect.get(JSON, 'parse')`、`f(JSON)`、`globalThis['JSON']`），所以它另按语法树查：每一个名字 `JSON` 都只能是 `.stringify` 的对象（`parseJson`、`parseWritten` 里也可以是 `.parse` 的），字符串 `'JSON'` 不出现。仍看不见的是算出来的名字（10 LIM-137）。

> 依据（R13P-B1）：第十二轮起会话把编辑器交出的每个操作写成文本再读回（07 REQ-C71），两条规则都不经过：(1) 一个键含反斜杠、本来就被拒绝的操作也被解析，于是在客户端进程里建出了 LIM-46 的形状；(2) 在已经有这个形状的进程里，自定义数据的键写成转义的合法修改被读成先前那个键，副本被拒绝，修改既没有提交，也不在任何 `Lost` 里，只出现在一个原因写错的 `CAPTURE_FAILED` 里（评审 B 的 x1a、x1b；第十二轮之前同样的修改被提交）。修正前，这些文件里有 8 处读文本，只有帧的一处按规则（处置记录的清单）。第 3 点而不是拒绝：被读错的文本是本进程用 `JSON.stringify` 写的，拒绝它只会让作者的修改在这个进程里每次都丢；逐个成员再读一次得到的正是写下的东西，再比一次原文证明了这一点。

**REQ-P59 没人等待的外来值也有处理**（第十三轮，存储评审 R14SA-3）：REQ-P57 的规则不跟随、也没有人会等待的值，是任何 realm 的 promise 时，给它一个什么也不做的处理，挂法与 REQ-P57 第 2 点相同（不读它自己的 `then`）：`attempt` 抓住的值（`throw log.write(m)` 抛出的 promise）、失败的理由（拒绝的理由、读或调用 `then` 抛出的值）、thenable 在第一次回调之后交出的值。别的值不动：不是 promise 的 thenable 在有人调用它的 `then` 之前不拒绝任何东西，这里不调用。所以这些值不改动、`then` 不多读一次、深度的界不变（REQ-P57 第 3 点），进程也不因它们以退出码 1 结束。`thenable.r12.test.ts` 加了这些形状（在 `onNotice`、Hub 的 `onError`、`whenRejected` 等每一处，子进程退出码 0）。第十四轮（评审 R14P-A3）：这个处理对它的拒绝理由同样处理，至多 `THENABLE_DEPTH` 层（被拒绝、理由又是被拒绝的 promise：`throw Promise.reject(Promise.reject(e))`），服务端与会话每一处接住东西的地方都先交给它（REQ-P62）。

**REQ-P60 读过并拒绝的值也有处理**（第十三轮评审 R13P-B3）：服务端与会话读了一个外来的值、判定它不合格而不用它时（会话的 `takeOp` 拒绝的 `flush` 结果与失败的 `captured` 的元素，07 REQ-C71；06 REQ-S74 拒绝的 `authenticate` 结果的 `user`、`role`），对它调用 `whenRejected`：被拒绝的 promise 有了处理，进程不结束（修正前退出码 1，违反 REQ-P51）。第十九轮（评审 R19P-B5）：会话拒绝的值（`flush` 的结果不是列表时的结果，被拒绝的元素）不在拒绝它的地方交给规则，而是记下（`refused`），在这一步的末尾（07 REQ-C68 的 `drain`：再做一次停止的 `shut()` 之后、等着的事之前，会话已关闭时也一样）交给 `whenRejected`。快照 welcome 的最终 `flush`（07 REQ-C57）返回 thenable 时，规则在拒绝它的地方同步地调用它的 `then`，那是 `flush` 与装载之间的宿主代码（10 LIM-183），在里面做的修改既没有提交也不在任何账里（评审 B 的 `p13-thenable-flush.mjs`）；现在 `then` 在装载之后才被调用，在里面做的修改是一次普通的修改。复制因宿主的栈用尽而放回（07 REQ-C71、REQ-C85 的 `copyHanded`）时，这次复制记下的值一起拿回，再复制时再记一次：规则只给一次。第一次修正把它们交给 `handled`（REQ-P59），`then` 不被调用；但被 thenable 包着的被拒绝的 promise 于是没人处理（绑定 `then` 的被拒绝的 promise 的 Proxy、八层 thenable 之后的被拒绝的 promise：`thenable.r12.test.ts` 的自然形状里 flush 的元素与 `captured` 的元素各两个以代码 1 退出，最后的运行发现），违反本条，所以改为推迟。`session.r19.test.ts` 的 "R19P-B5"：结果与元素两种（`then` 在装载之后被调用一次，里面的修改提交了）、复制重做时规则只给一次、`close()` 的最终 `flush` 在关闭了的会话上也给。被拒绝的 promise 照样有处理；不是列表的结果照样是失败的 `flush`（07 REQ-C69）。服务端拒绝的 `user`、`role` 不变。第二十八轮（评审 B 的 R28P-B2，REQ-P73）：上面"放回时……再复制时再记一次"留下一个空当：放回到再复制之间，这次复制记下的值与它没有走到的元素都没有处理，其中被拒绝的 promise 在这一轮事件循环的末尾被 Node 报告为没人处理（B 的 p9：会话没有关闭，`pump()` 抛出栈用尽，放回的 `flush` 或失败的 `captured` 里的被拒绝的 promise 在抛出的元素之前或之后，4 种情形各 1 个；`p9-exit.mjs` 在默认设置下退出码 1，对照 0）。现在放回时这次复制记下的值、复制停下时它还没走到的元素（`flush` 的与 `captured` 的）当场交给 `handledEach`（REQ-P73：每个 promise 一个什么也不做的处理，不读 thenable 的 `then`，REQ-P59）；再复制时规则照旧给一次（被 thenable 包着的由那时的规则处理）。B 建议在交出的那一刻给每个是 promise 的元素一个处理：那要在每次 `flush` 上多走一遍元素（每个不是 promise 的对象一次抛出的品牌检查），而放回是罕见的路，所以只在放回时做，代价至多一次复制的元素个数次品牌检查；B 的 `fix-b2.json` 只管抛出的元素之前的，之后的那两种它不管。`session.p28.test.ts` 的 "R28P-B2"（p9 的四种，没有一个被拒绝的 promise 没人处理；旧代码 4 个都有一个），`session.cold.p28.test.ts` 的 "R28P-B2"（p9-exit 在子进程里，退出码 0；旧代码 1），`protocol.p28.test.ts`。第二十九轮（评审 B 的 R29P-B1；R29P-B3 的同族，07 REQ-C109）：复制拒绝的值当场进 `refused`（之前在复制自己的列表里，复制做完才并入；放回时在 `finally` 里交给 `handledEach`，`finally` 没有走完时那些值没有处理）；同一个对象在会话的一生里只交给规则一次（`ruled`：放回的复制拒绝过、再复制时又拒绝的那一个），所以上面"放回时……拿回，再复制时再记一次：规则只给一次"现在是"当场记下，这一步的末尾给一次"（`session.r19.test.ts` 的"复制重做时规则只给一次"与 `session.r20.test.ts` 的 Q08 改为数这个：第一步的末尾就给，之后不再给）。`drain` 一次一个地给，给过才从 `refused` 拿出（之前一次全拿出再给，中途抛出时剩下的没有处理），并且在重做停止的 `shut()` 之前：之前在它之后，`shut()` 抛出时（时钟的 `clearTimeout` 两次抛出栈用尽的 `RangeError`，`RESHUTS`）`close()` 的最终 `flush` 交出的被拒绝的 promise 留到下一步，宿主不再调用时 Node 以退出码 1 结束（B 的 `p1-shut-refused.mjs`，对照 0）。选了改顺序：规则不依赖 `shut()`，先给它不改变别的。复制停下的那个元素与之后的照旧在放回时交给 `handledEach`（REQ-P73）。`session.p29.test.ts` 的 "R29P-B1"（B 的 p1：到这一轮的末尾没有没人处理的拒绝；旧代码 1 个）与 "R29P-A4" 的 p5（复制停下的那个被拒绝的 promise 自己的 `toJSON` 第一次抛出栈用尽：没有没人处理的拒绝；A 的变异体 MA9、MA10 与 B 的 H4、H5 的杀手）。

**REQ-P61 写外来值的工作有界**（第十三轮评审 R13P-A4）：REQ-P56 的界数访问与写出的字符，引擎在 replacer 看到之前做的工作不在其中。`shownValue` 因此：
1. 类型化数组（`Buffer` 也是）与 `DataView` 按种类与长度命名（`a Uint8Array of 10000000 elements`、`a DataView`），一个元素也不读：它们的种类与长度经模块加载时取下的固有 getter 读，不运行这个值的任何代码；它们作为成员时也是这样（`JSON.stringify` 在 replacer 之前调用成员的 `toJSON`，`Buffer` 的 `toJSON` 建出每个元素的数组）；
2. 别的对象先在这里复制一次再交给 `JSON.stringify`：每个对象只列一次（`Object.keys`；同一个对象的别的引用用同一份副本），数组按长度，列出的键与元素计入 `SHOWN_VISITS`，多了就按种类命名；成员与元素按描述符读：数据成员取它的值，访问器（getter）写成 `"a getter"`，不调用（第十五轮，R16SA-4：之前调用每个 getter，它造出的被拒绝的 promise 没有处理，REQ-P64）；
3. `reasonOf` 写数组与类型化数组时用 `shownValue`。

所以一次 `shownValue` 至多访问 `SHOWN_VISITS` 个成员、写出约 `SHOWN_CHARS` + 32 × `SHOWN_VISITS` 个字符，读过的每个对象只列一次键，不论它被引用多少次；类型化数组不论多长都不列。剩下的是那一次列出：`Object.keys` 看一个对象所有自己的键，键很多的对象（多于 `SHOWN_VISITS` 个也一样，列完才知道多了）付一次与键数成正比的代价（10 LIM-115）。`protocol.r13.test.ts` 的 "R13P-A4"：评审的形状（类型化数组、`Buffer`、`DataView`、10⁵ 个不可枚举的键）每次少于 5 ms，本机线程 CPU；200 个引用指向一个有很多键的对象，少于列一次键的两倍加 5 ms。

> 依据（R13P-A4）：引擎在任何 replacer 看到之前列出类型化数组的每个下标（10⁷ 个元素 0.4 s）、为 `Buffer` 调用 `toJSON`（5×10⁷ 个元素 1.4 s），对每个对象看它所有自己的键，包括不可枚举的（200 个引用指向一个有 10⁵ 个键的对象，0.28 s）；评审量到 15 ms 到 1.7 s，REQ-P56 说少于 5 ms。

**REQ-P62 接住的东西都先有处理**（第十四轮评审 R14P-A3）：协议包、服务端的房间、Hub 与身份、会话、编辑器接口、会话的 WebSocket 传输、测试工具的模拟、网络、检查器与存储替身里（REQ-P58 的那些文件），每一处接住东西的地方（`catch` 子句，`.catch(f)`，`.then(f, g)` 的 `g`）先把接住的值交给 `handled`（REQ-P59 的处理），再做别的；外来的代码抛出的值从不被等待，它是被拒绝的 promise 时由此得到处理，进程不结束（REQ-P51）。例外只有两处，各有理由：`attach` 接住的是固有的 `then` 挂处理时抛出的（species 构造失败，10 LIM-113 (b)：再交给 `handled` 也挂不上）；`parseJson` 接住的是固有的 `JSON.parse` 抛出的 `SyntaxError`，没有外来的代码运行。`handled` 给被拒绝的 promise 的处理对拒绝理由同样处理，至多 `THENABLE_DEPTH` 层。修正前有八处以普通的 `catch` 接住外来代码抛出的值、只报告或忽略（Hub 的 `sink.send`、`sink.close`、`clientId`，房间 `join` 的 `clientId`，会话的 `wire.send`、`w.close()`、`editor.load`、`editor.apply`）：抛出被拒绝的 promise 时进程以代码 1 结束。现在这八处经 `attempt` 或先交给 `handled`；Hub 的 `Connection.send` 在传输抛出时回答 `false`（06 REQ-S154）。`outside.r14.test.ts` 按语法树找出这些文件里每一处接住东西的地方，要求它按这条规则或在例外的清单里（新的一处不按规则，它就失败；旧代码上 31 处里 28 处不合）；`thenable.r12.test.ts` 在这八处抛出 `THROWN` 的十种形状（退出码 0）与 LIM-113 的九种（退出码 1）。

> 依据（R14P-A3）：REQ-P59 只在 `attempt` 与几处失败的理由上给抛出的值处理；这八处写的是普通的 `try`/`catch`，接住的 promise 没有人处理。按处找漏不完，所以写成一条对每一处都查的性质，与 REQ-P58 查读文本的地方一样。

**REQ-P63 在线状态的检查有界**（第十四轮评审 B 的疑点 QB3）：`nestsDeeperThan(value, max, most)` 与 `JSON.stringify` 走的是路径，不是对象：成员共用子对象的值（宿主自己的对象，30 层的菱形）有 2³⁰ 条路径，没有一层是深的。所以会话的 `setPresence`（07 REQ-C80）先以 `nestsDeeperThan(state, MAX_PRESENCE_DEPTH, MAX_PRESENCE_CHARS + 1)` 查层数：它至多看 `most` 个值，之后回答否（在看过的里面没有更深的）；再以 `valuesMoreThan(state, MAX_PRESENCE_CHARS)` 查大小：`JSON.stringify` 要写的值（每个至少一个字符）多于 `most` 个时为真，至多看 `most + 1` 个（数字对象与布尔对象算一个值，在同一遍里以品牌检查认，REQ-P69）；写成空的成员（`undefined`、函数、symbol）不算（symbol 的那一种第二十七轮之前没有测试固定，评审 B 的 R27P-B3：把它算进去的变异体 V7 在 21 个测试文件下都活着；`protocol.p27.test.ts` 的 "R27P-B3"：4 200 个各持有一个 symbol 的成员写成 `{}`，不多于 4 096 个值），带 `toJSON` 的对象算一个（它给出的不看）。两者都以自己的栈走，读成员抛出的照样抛出。所以两次检查至多看 2 × (`MAX_PRESENCE_CHARS` + 1) 个值，之后才写文本，文本又受 `MAX_PRESENCE_CHARS` 限制。一个既深又大的状态可能先被判为太大（两者都抛出，消息不同）。`toJSON` 给出 `undefined` 的对象在文本里什么也不写，却算一个：这样的成员多于上限的状态被判为太大，虽然它的文本短（只有构造出来的状态会这样；之前它被接受）。`session.r14.test.ts` 的 "QB3"：22 层的菱形在 50 ms 之内被判为太大。

第十五轮：(1) 评审 R15P-B5：`nestsDeeperThan` 取一个对象或数组的成员时，不多于预算还留下的（已看过的加上栈里的少于 `most`），所以它的工作与栈都受 `most` 限制，与值有多宽无关；之前它先把每个成员压栈再数预算，长度 2³² − 1 或 3 × 10⁷ 的稀疏数组（宿主的几个字节）使进程耗尽内存，10⁶ 个成员的对象读 10⁶ 次（`valuesMoreThan` 读 101 次）。预算是看的值的个数：0 一个也不看（回答否）。(2) 评审 R15P-B4：第四个参数 `written` 为真时（会话的第一次检查），带 `toJSON` 函数的对象是一个值，不走它自己的成员，与 `valuesMoreThan` 和 `JSON.stringify` 一致；之前一个 `toJSON` 写出短文本、自己的成员成环、很深或有抛出的 getter 的对象被 `setPresence` 拒绝，服务端却收下它的文本。它给出的由读回的文本的第二次检查查（07 REQ-C27）。`session.r15.test.ts` 的 "R15P-B4"、"R15P-B5"。

第二十二轮（评审 R22P-B1）：`JSON.rawJSON(text)`（Node 22 起）给出的原始 JSON 值被 `JSON.stringify` 原样写成 `text`，多长都一样，它里面什么也不交给 replacer。`valuesMoreThan` 把它算作它的文本那么多个值（每个字符至少一个），不走进它。`rawText` 按形状认它：没有原型、自有的键只有一个 `rawJSON`、它是可枚举的数据成员、值是至少一个字符的字符串（数组、类型化数组、字符串对象不算）；看的时候不运行对象的代码，代理运行它对自有的 `rawJSON` 的陷阱，有这个成员时再运行原型、键与这个成员的陷阱（与 REQ-P65 看 `length` 一样）。不用引擎的品牌检查 `JSON.isRawJSON`：REQ-P58 的审查要这些文件在两个读的函数之外只用 `JSON.stringify`（第一版的修法用了它，`parse.r13.test.ts` 失败）。所以只有这个形状的别的对象（宿主造的、原始值的代理）也按它的文本数：引擎把它写成含有这段文本的一个对象，更长（这个形状的数字对象、布尔对象除外，REQ-P72），所以算的从不多于写出的；`writtenWithin` 在引擎走进它时把它改算成对象（REQ-P67）。之前算一个（再加它的一个成员）：引用同一个 2 × 10⁵ 位的原始数 2 000 次的状态（宿主持有几 KB）通过了这次检查。`protocol.r22.test.ts` 的 "R22P-B1"。

> 依据（QB3）：修正前 22 层的菱形在 `setPresence` 里花了 571 ms 才被拒绝（本机线程 CPU，`nestsDeeperThan` 与 `JSON.stringify` 各走一遍 2²² 条路径；层数每加一，时间加倍，30 层约两分半钟）。

**REQ-P64 读了又丢下的值也有处理**（第十五轮，存储评审 R16SA-4）：服务端与会话按名字读一个外来对象的成员、之后丢下读到的值（不用、只写成文本、判定不合格）时，读到的值先交给 `handled`（REQ-P59 的处理）：`memberOf` 读到的每个值（不是 `true` 的 `reload`、不是函数的 `Wire.send`、身份的 `user` 与 `role`、拒绝的各个成员）、REQ-P57 第 3 点不是函数的 `then`、`reasonOf` 写成文本的 `Error` 的 `message`、会话的失败的 `captured` 不是数组时（07 REQ-C71）。所以部署的 getter 返回的普通的被拒绝的 promise 不再使进程以退出码 1 结束（存储评审 A 的 `p4-getters`：20 格里 7 格，REQ-P57 的四处）。`shownValue` 不调用 getter（REQ-P61 第 2 点）。不在其中的是按数据走或由引擎写成文本的值（10 LIM-113 (d)）：会话把编辑器交出的操作写成文本再读回（07 REQ-C71 的 `takeOp`，`JSON.stringify` 调用每个 getter）、引擎的 `String`、`Object.prototype.toString` 与 `toJSON` 的转换、REQ-P50 整个读进来的两样文档。`thenable.r12.test.ts` 的 "R16SA-4"：23 处 × 3 种（`then` 的 getter、理由的 `message` 的、`reload` 的）、接住抛出的 8 处 × 1（`message` 的 getter）、按名字读的 13 个成员各在自己的地方，共 90 格；旧代码上 51 格退出码 1，现在 2 格（`takeOp` 的两格，LIM-113 (d)，固定在退出码 1）。`protocol.r15.test.ts` 在进程内数挂上的处理（一个数构造次数的 `Promise` 子类：固有的 `then` 每挂一次处理就构造一个）。

> 依据（R16SA-4）：LIM-113 说接不住的只有三类构造出来的值；一个返回普通的被拒绝的 promise 的 getter 不在其中，代码读了它、丢下，没有人处理那个 promise。把 `shownValue` 读到的每个成员都交给 `handled` 量过：1 000 个成员的对象从 85 µs 变成 3.3 ms（每挂一次处理约 2.3 µs，本机），所以改成不调用 getter，而不是调用之后再处理。

**REQ-P65 不列出的对象：类型化数组、字符串对象**（第十六轮评审 R16P-B3，REQ-P61、REQ-P63）：在线状态的两次检查（`nestsDeeperThan`、`valuesMoreThan`）与 `shownValue` 不对两类对象调用 `Object.keys`（它为每个元素先造一个字符串，之后才数预算）：(1) 类型化数组（含 `Buffer`；按固有的 `%TypedArray%.prototype` 的 `Symbol.toStringTag` 与 `length` 的 getter 认，不读它自己的成员）：`valuesMoreThan` 把它算作一个值加上它的元素个数（`JSON.stringify` 写出的就是这么多：按下标的对象，或 `Buffer` 的 `toJSON` 给出的数组），从长度读出；第二十一轮（评审 R21P-B4）：与 `JSON.stringify` 一样先看 `toJSON`：它有 `toJSON` 函数（自己的、它的类的）而不是 Node 的 `Buffer.prototype.toJSON`（模块加载时经 `memberOf` 取下，没有 `Buffer` 的环境里没有）时，它是一个值，它给出的由 `writtenWithin` 数（REQ-P67），与别的有 `toJSON` 的对象相同；之前按元素算，评审 B 的 p6：10⁴ 个元素、`toJSON` 给出 `"x"` 的类型化数组作为状态的成员被当作太大拒绝，而它的文本是 9 个字符（`protocol.r21.test.ts`、`session.r21.test.ts` 的 "R21P-B4"）。`Buffer` 照旧按元素算：它的 `toJSON` 给出全部元素，先算才不会被造出来；`nestsDeeperThan` 不走进它（元素是数，在它下面一层）；`shownValue` 按种类与长度命名（REQ-P61 第 1 点，原样）。(2) 字符串对象（`new String(…)`；以固有的 `String.prototype.valueOf` 认，只在它有自己的 `length` 而不是数组时试；第二十七轮起只在那个 `length` 是不可写、不可枚举、不可配置的数据成员时试，REQ-P71）：`JSON.stringify` 把它写成它持有的字符串，所以两次检查把它当作一个值、不走进它，`shownValue` 写成 `a String object ("…")`，长的写成 `a String object of N characters`（之前写成每个字符一个成员的对象，与 `JSON.stringify` 写的不同）。别的对象（`DataView`、`ArrayBuffer`、`Map`、`Set`：`JSON.stringify` 写成 `{}`）照旧按 `Object.keys` 列出，列出的就是它们写出的成员，没有元素；数字对象与布尔对象被写成它持有的数或布尔，自有的成员不在文本里：`valuesMoreThan` 把它算作一个值（收尾之后的修复，REQ-P69；之前它也按 `Object.keys` 列出，"列出的就是它们写出的成员"对它不成立，评审 B 的 RWP-B2）。所以对这些种类，一次 `setPresence` 或 `shownValue` 的工作与它们的宽度无关：`presence.kinds.r16.test.ts` 在每种（类型化数组四种、`Buffer`、`DataView`、`ArrayBuffer`、字符串对象、数字对象、稀疏数组）× 宽度 10³ 到 2 × 10⁷ × 三个位置（状态的成员、更深的对象里、数组里）上量本机线程 CPU：每次至多 50 ms（2 × 10⁷ 个字符的字符串对象 11.4 ms，`JSON.stringify` 写它持有的字符串一次，与一个同样长的字符串相同；其余至多 1 ms），堆的增长小于 16 MiB（字符串对象另加它的文本一份）。修正前，宽度 4 × 10⁶ 时 34 格超出（`Uint8Array` 294 ms、堆 113 MiB；字符串对象 1 071 ms），评审 B 的 `p2b`：2 × 10⁷ 个元素的 `Uint8Array` 使 512 MB 的堆耗尽、进程中止。宿主自己一个一个造出的键（多键的对象、类型化数组的 `Proxy`、`arguments`）照旧整个列出，与 `JSON.stringify` 一样：10 LIM-169。

> 依据（R16P-B3）：REQ-P63 的预算数的是值，但值在数之前已经列出：`Object.keys` 对一个类型化数组造出它的每个下标的字符串，对一个字符串对象造出每个字符的下标。这两类的宽度不是宿主一个一个造出来的（一次 `new Uint8Array(n)`），所以不能像多键的对象那样当作宿主自己付的代价（LIM-169）。

第二十五、二十六轮的收尾（评审 B 的 R26P-B3，07 REQ-C27 第 1 点）：`nestsDeeperThan(value, max, most, written)` 带 `written` 时量的是文本的深度。找到一个更深的值时，只有它与它所在的每个对象都写成一层才算更深：数字对象与布尔对象（`new Number(1)`、`new Boolean(true)`；以模块加载时取下的固有的 `Number.prototype.valueOf`、`Boolean.prototype.valueOf` 认，品牌检查不运行值的代码）被 `JSON.stringify` 写成它持有的数或布尔，原始 JSON 值（`rawText` 的形状，REQ-P63 的看法）写成它的文本，都是一个值、不是一层，它们自有的成员不在文本里。之前它们各算一层：最里面是其中一个的 `MAX_PRESENCE_DEPTH` 层的在线状态，`setPresence` 以 "nested too deeply" 拒绝，服务端收下它的文本（B 的 `p5-boxed.mjs`、`pr1.test.ts`；`p3-written.test.ts` 的 "boxed over"、"rawJSON over"）。品牌检查不是数字对象时抛出，所以只问找到的更深的值与它路径上的对象，每个至多一次（记下的 `level`）：深度之内的值不付这个代价，深度之外的至多付它看到的对象的个数次。收尾之后的修复（评审 B 的 RWP-B3、RWP-B5，REQ-P70）：这里原来写的"每次约 2 µs"不对，抛出的代价主要是引擎为它抓的栈（默认设置下一个对象 10.4 µs）；现在品牌检查时栈的帧数是 0，先问路径、路径都写成层时才问这个值（数字对象里面的成员不问），"每个至多一次"由 `protocol.pw2.test.ts` 的 PM2 的杀手固定。只有这个形状的别的对象（宿主造的，引擎写成 `{"rawJSON":…}`）也当作一个值，比它的文本少一层（不用 `JSON.isRawJSON`，REQ-P63 写了为什么）；会话的第二次检查量读回的文本，照样拒绝它。不带 `written`（服务端读到的、JSON 读出的值）不变：那样的值里没有这几种对象，形状相同的对象照旧是一层。这是两端的同一条规则（服务端量它读到的文本的深度，REQ-P30，会话量它要写出的文本的深度）：帧不变，版本号不变；旧的会话只是更严（拒绝服务端会收下的状态），旧的服务端不受影响。`protocol.pwrap.test.ts` 的 "R26P-B3"（11 种叶子在界上下、2 000 个随机值在 1–7 层的界上与读回的文本的回答相同）、`session.pwrap.test.ts` 的 "R26P-B3"（会话与服务端在界上一致）。

**REQ-P66 第二次读的层数与深度检查一致；`parseWritten` 从不因文本抛出**（第十六轮，评审 B 的变异体 G08，REQ-P58 第 3 点；第十七轮改正标题与范围，见本条最后）：`readText`（引擎读错了的文本的第二次读）数的层是对象与数组的层，与 `nestsDeeperThan` 一样：至多 `MAX_FRAME_DEPTH`（128）层，更深的抛出 `nested deeper than 128 levels`，`parseWritten` 以 `is not read back as written (nested deeper than 128 levels)` 拒绝。之前最深的对象下面一层的字符串或数也算一层：128 层深、引擎读错了的文本被拒绝，一个通过了深度检查的帧（例如 127、128 层的在线状态帧）被 `parseClientMessage` 当作不是 `JSON.stringify` 写的拒绝，而不是按它的内容（`presence: too deep`）。`parseWritten` 把写回读到的值的 `JSON.stringify` 也放进 `attempt`：约 20 000 层深、带转义的文本 `JSON.parse` 读得了，写回时栈耗尽，之前异常从 `parseWritten` 抛出（它说"从不抛出"），现在是 `is not read back as written (Maximum call stack size exceeded)`。不带转义的文本照旧不写回（REQ-P58 第 2 点），多深都由调用者查。`protocol.r16.test.ts` 的 "G08"：在先造了 10 LIM-46 形状的子进程里，对象、数组、两者交替的 2 到 140 层，及 5 000、100 000 层：取的恰好是 `nestsDeeperThan` 不判为太深的，按原样；拒绝的都因为层数；旧代码上 128 层的三种被拒绝、100 000 层的抛出、128 层的帧以"不是 JSON.stringify 写的"拒绝；去掉层数限制（G08）时 129 到 140 层与 5 000 层被取。第十七轮（评审 B 的 R17P-B2，`p4-stack-parsewritten`）："从不抛出"说多了：调用者自己的帧几乎用尽了栈时，`parseWritten` 里面的调用（`hasKeyWithBackslash`、`attempt`）进不去，`RangeError` 从它抛出：B 的六段文本每段都在栈的最后 3 到 5 个深度（B 的对照 `p4b-stack-control`：同样的深度上一个空函数还能返回，所以是它里面的调用溢出，不是入口）。它照旧把这个异常传给调用者，不改成一个 `fault`：会话复制编辑器交出的 op 时（07 REQ-C71）一个 `fault` 的意思是"这个元素不是 op"，修改就只以 CAPTURE_FAILED 告诉、不报告；传出的异常使复制抛出，交出的东西留在会话里，下一次取（07 REQ-C85）。在它的 `attempt` 里面溢出的（`JSON.parse`、写回的 `JSON.stringify`）却是一个 `fault`，对好的文本也是：那里分不出"文本太深"（第十六轮要它是 `fault`）与"调用者的栈不够"。所以"从不抛出"只对文本而言：任何文本，在调用者的栈够用时，结果是 `{value}` 或 `{fault}`，与栈无关；栈几乎用尽时它可能抛出 `RangeError`，也可能对好的文本答 `fault`（10 LIM-182）。第十九轮（评审 R19P-B1）：`fault` 另带 `error`，是 `attempt` 接住的东西（`JSON.parse`、写回、再读之后的写回三处），会话的复制据此认出 `RangeError`，把那次 `flush` 交出的东西整个留到下一次再复制，至多两次（07 REQ-C71、10 LIM-182 (2)）。


**REQ-P67 按预算写出：`writtenWithin`**（第二十轮评审 R20P-B3，REQ-P63、REQ-P65）：`writtenWithin(value, most)` 是 `JSON.stringify(value)`，一旦它的文本肯定长于 `most` 个字符就放弃，给出 `TOO_LONG`。`valuesMoreThan` 把有 `toJSON` 的对象算一个值，不看它给出的东西，之后 `JSON.stringify` 写出它给的一切：深 24 层的菱形（2^24 条路径）1.3 s、537 MiB，5 × 10^7 个元素的类型化数组 5.8 s、2.2 GiB（评审 B 的 p5）。这里一个 replacer 看到每个被写出的值（在它的 `toJSON` 之后）：每个至少占文本的一个字符，字符串再加它自己的每个字符，字符串对象加它包着的字符串的长度（REQ-P65 的看法，`valuesMoreThan` 也这样看：一个共用一千次的被写一千次）；类型化数组的每个元素写成一个成员，引擎在写第一个之前列出全部，所以长度大于 `most` 的在那之前就停下。写成没有的值（`undefined`、函数、符号）作为对象的成员不算，作为数组的元素算一个（写成 `null`；空位也是：10^8 个空位的数组是 5 × 10^8 个字符）。所以它从不把一个文本算得比它长：在 `most` 之内的文本与 `JSON.stringify` 写的相同（`protocol.r20.test.ts` 的性质，2 000 个随机的值）。值自己的代码只运行 `JSON.stringify` 也会运行的（每个 `toJSON`、getter 一次，与之前一样），加上 `Proxy` 的对自有的 `length` 的陷阱（REQ-P65 的看法）。`toJSON`、getter 或转换抛出的照样抛出。会话的 `setPresence` 用它写状态（07 REQ-C80）。这是一个函数，不是帧的改变：版本号不变。

第二十一轮（评审 R21P-A1）：(1) **键也数**：对象的每个被写出的成员再算它的键，键的长度加 3（引号与冒号；转义只会更长，仍是下界），每条到它的对象的路径一次（顶层的值没有键；数组的元素没有键；类型化数组按下标的成员有）。之前不数：10 层的菱形、两个 10⁵ 个字符的键（宿主持有约 200 KB）写出 2.05 × 10⁸ 个字符才交出，3 × 10⁵ 个字符时 `JSON.stringify` 抛出引擎的 `RangeError: Invalid string length`（评审 A 的 b3-written）；现在 2 × 10³ 到 3 × 10⁵ 个字符的键都在几毫秒之内 `TOO_LONG`。(2) **引擎自己的失败**：数的每个字符至多是文本的 25 个（一个数算 1，至多写 24 个字符，再加它前面的逗号；字符串的每个字符至多 6 个），所以放弃之前写出的文本至多 25 × `most` 个字符，远小于任何引擎最长的字符串（会话的 `most` 至多 4 096，07 REQ-C52）：长度的失败到不了。引擎对 replacer 交回的值的另两种失败先看出来，给出新的 `NOT_JSON`：BigInt（它的 `toJSON` 之后），与正在写的路径上已有的对象（环：引擎记着同一条路径，replacer 以 `this` 认出当前的对象）。一个共用的对象在两条路径上不是环。所以除了栈（10 LIM-182）只剩一种引擎的失败会从它抛出：包起来的 BigInt（`Object(1n)`，引擎先拆开再抛出 `TypeError`），要对每个对象试一次 BigInt 的品牌检查才认得出（与 `boxedString` 一样每次失败约 2.5 µs），没有做。之前环与 BigInt 也是引擎的 `TypeError`（`protocol.r20.test.ts` 改成了 `NOT_JSON`）。(3) **没有改的**（评审 R21P-B3，10 LIM-169）：replacer 在一个值的 `toJSON` 之后才看到它；`toJSON` 给出的对象里的 `Buffer` 已被 Node 的 `Buffer.prototype.toJSON` 展开成元素的数组（10⁸ 字节 2.25 s、1.49 GB，评审 B 的 p1-presence-buffer），之后才被数到。看 replacer 看到的每个对象的成员（找类型化数组）要为每个成员多读一次描述（`Proxy` 的陷阱多跑一次，与上面"只运行 `JSON.stringify` 也会运行的"相反），所以没有做。`protocol.r21.test.ts` 的 "R21P-A1"，带长键、空键与转义的键的性质（2 000 个随机的值）。

第二十二轮（评审 R22P-B1）：(1) **原始 JSON 值按它的文本数**：replacer 看到的 `JSON.rawJSON` 的值（`rawText`，REQ-P63）算它的文本的长度（不再算一个字符）。`rawText` 按形状认，只有这个形状的对象（不是原始值）也先这样算，也放到路径上；引擎只在它不是原始值时走进它，那时下一次 replacer 的调用就是它的成员（`this` 是它），从那里起它改算成一个对象（它的文本只算一个字符），它的成员照常算：写出的是含有这段文本的对象，所以算的不多于写出的（`protocol.r22.test.ts` 的 "an object only shaped as a raw JSON value"：冻结的、原始值的代理、100 个字符的、要转义的，都恰好在写出的长度内给出文本；变异体 P163 去掉改算时失败）。引擎不走进它而写成别的的（去掉原型、带这个成员的布尔对象写成 `true`；列键时没有键了的代理写成 `{}`）保留它的文本的数，至少一个字符，写出的至多五个，在第二十一轮 (2) 的"数的每个字符至多是文本的 25 个"之内。之前算一个：引用同一个 2 × 10⁵ 位的原始数 2 000 次的状态被写出 400 002 007 个字符（381 MiB，131 ms 线程 CPU，RSS 增长 632 MiB）才交给 `setPresence` 量长度；2.7 × 10⁵ 位时引擎抛出自己的 `RangeError: Invalid string length`，从 `setPresence` 传出（评审 B 的 q1）；现在第一个原始值之后就是 `TOO_LONG`（几毫秒之内）。(2) **引擎自己的长度失败**：这样数之后，(2) 里说的"长度的失败到不了"对原始值也成立；作为最后的防线，`JSON.stringify` 抛出的本 realm 的 `RangeError`，自有的 `message` 以 V8 的 `Invalid string length` 开头时，`writtenWithin` 给出 `TOO_LONG` 而不抛出（`toJSON` 自己抛出这样的 `RangeError` 也被这样看；别的 `RangeError`、别的文字照样抛出；别的引擎的文字不认）。`protocol.r22.test.ts` 的 "R22P-B1"。

第二十三轮（评审 R23P-B1）：(2) 的看法按 REQ-P50、REQ-P62 读接住的值。第二十二轮先问 `instanceof RangeError`，直接对 `toJSON` 抛出的值：撤销的 `Proxy` 使它抛出引擎的 `TypeError`（`Cannot perform 'getPrototypeOf' on a proxy that has been revoked`），从 `writtenWithin` 与 `setPresence` 出去的不是宿主抛出的那个值；任何被抛出的 `Proxy` 的 `getPrototypeOf` 陷阱都运行（评审 B 的 q8 (a)、(b)）。现在 `engineTooLong` 先按描述符读它自有的 `message`（数据成员、字符串、以 `Invalid string length` 开头），是时才读它的原型、与本 realm 的 `RangeError.prototype` 比较，两步都在 `attempt` 里、只用模块加载时取下的内建函数（REQ-P50 的例外，与会话的 `stackOut` 相同）；读不了的、不是的，那个值原样抛出。所以：撤销的代理原样抛出；代理的对自有的 `message` 的陷阱运行一次，原型的陷阱只在那个回答是引擎的文字时运行；回答得与引擎的 `RangeError` 一样的代理（自有的 `message` 是那段文字、原型是 `RangeError.prototype`）是 `TOO_LONG`，这是设计（评审 B 的 q8 (c)：它的答案是宿主自己给的，与 REQ-P65 看 `length` 一样运行它的陷阱；q8 的判据"陷阱运行过"对它仍会标出）。认的范围比第二十二轮窄：`RangeError` 的子类、另一个 realm 的 `RangeError`（`instanceof` 本来就不认）、访问器或继承来的 `message` 都照样抛出（第二十二轮的子类是 `TOO_LONG`）；宿主换掉 `String.prototype.startsWith` 或 `Object.getPrototypeOf` 不改变答案。这一处没有新的 `catch`（`attempt` 的，REQ-P62）。`protocol.r23.test.ts` 的 "R23P-B1"、`session.r23.test.ts` 的 "R23P-B1"（`setPresence` 原样抛出撤销的代理）。

**REQ-P68 在线状态按读到之后再写出的文本量，会话发的就是这段文本**（第二十二轮评审 R22P-B2）：服务端解析 `presence` 帧，量的是读到的 `state` 再由 `JSON.stringify` 写出的文本（规范化的文本）。对普通的值（数、字符串、布尔、`null`、对象、数组，`toJSON` 给出的也是），`JSON.stringify` 写出的文本读回再写出与它相同，所以会话量自己写出的文本与服务端量的一样；`JSON.rawJSON` 的值打破这一点：它的文本原样写出，读回之后是一个数或字符串，再写出可能更长或更短。更长的：指数写法（`1e5` → `100000`，`1E2` → `100`，`1e20` → 21 位，`1e21` → `1e+21`，`1.5e3` → `1500`）、原始字符串里没有转义的单独代理（`"\ud800"` 再写出是 6 个字符的转义）；更短的：`-0` → `0`，`1.0` → `1`，`0.0000001` → `1e-7`，30 位的整数 → `1.2345678901234568e+29`，`1e400` → `null`。带转义的原始字符串（`"\u0041"`）读回再写出不同，会话已经拒绝（`parseWritten`，REQ-P58：`cannot be read back`）。所以：
1. **会话**（07 REQ-C27 第 1 点）：`setPresence` 读回它写出的文本之后，把读到的值再写一次，量这段文本（超过 `MAX_PRESENCE_CHARS` → `presence state is too large`），记下并发送的就是这段文本。它读回再写出与它自己相同，服务端量到的就是它的长度。之前会话量自己写出的文本：1 000 个 `JSON.rawJSON('1e5')` 的状态在会话里 4 007 个字符、在服务端 7 007 个，`setPresence` 收下，服务端以 `presence: too large` 拒绝，会话在每个 `welcome` 之后再发：40 分钟里连接 86 次，一个修改也没有提交，41 个全部报告为 `discarded`（评审 B 的 q2）。
2. **服务端的拒绝的文字**：服务端因为 `presence` 的 `state` 拒绝这个帧时（不是对象也不是 `null`、太大、太深），`error.msg` 以 `presence:` 开头（`presence: bad state`、`presence: too large`、`presence: too deep`）；本仓库的 Hub 一向如此。会话据此认出被拒绝的是它的在线状态（07 REQ-C88）。
3. 这是会话一侧的检查与一条服务端一向遵守的文字，帧与它的意义不变：版本号不变（`PROTOCOL_VERSION` 7）。旧的会话发出的原始值的文本照旧可能被服务端拒绝（它们照旧循环，只在宿主给出 `JSON.rawJSON` 时）；新的会话对旧的服务端照常工作。
4. **会话比服务端严**（第二十三轮，评审 B 的疑点 QB4）：会话还量它自己写出的文本（`writtenWithin` 给出的文本，读回之前），长于 `MAX_PRESENCE_CHARS` 的就是 `presence state is too large`，即使规范化的文本更短（`-0` → `0`、`1.0` → `1`）：1 400 个 `JSON.rawJSON('-0')` 的状态写出 4 207 个字符、规范化 2 807 个，会话拒绝，服务端收下这段规范化的文本。这是设计：这次检查也限定了 `parseWritten` 读回的文本的长度（`writtenWithin` 数的是下界，写出的文本可以长到 `most` 的约 25 倍，第二十一轮 (2)），去掉它要读回更长的文本；被拒绝的只是宿主以 `JSON.rawJSON` 给出的、写得比规范的长的值，宿主把它们写成普通的数或字符串就照常发送（第二十七轮之前还有一种：没有原型、带自有的 `rawJSON` 的布尔对象，引擎写成 `true` 或 `false`，会话按它的 `rawJSON` 的长度算而拒绝，评审 B 的 R27P-B2；现在不是原始值，REQ-P72）。会话从不发出服务端会以 `presence: too large` 拒绝的文本（第 1 点），反过来不成立。`session.r23.test.ts` 的 "C4"（评审 B 的 W05）。

`session.r22.test.ts` 的 "R22P-B2"：B 的 q2 的形状与上面每一种原始文本（发出的是规范化的文本，服务端的解析函数收下这个帧、量到的是同一段文本），以及 300 个带原始值的随机状态（会话收下的服务端都收下）；`protocol.r22.test.ts` 的 "R22P-B2"（服务端量到 7 007 个字符；拒绝的文字）。

**REQ-P69 大小的预算数的是写出的值：数字对象与布尔对象是一个值**（第二十五、二十六轮收尾之后的修复，评审 B 的 RWP-B2；REQ-P63、REQ-P65，07 REQ-C27 第 1 点）：`valuesMoreThan` 把数字对象与布尔对象（`new Number(1)`、`new Boolean(true)`，以 `boxedValue` 的品牌检查认，REQ-P70）算作它写成的一个值，不列它自有的成员：`JSON.stringify` 写的是它持有的数或布尔（原型改过的也是：写成 `ToNumber` 给出的数，`NaN` 写成 `null`），成员不在文本里。之前它按 `Object.keys` 列出成员：状态 `{a: box}`、盒子里有 5 000 个自有成员（文本 `{"a":1}`）被 `setPresence` 以 `presence state is too large` 拒绝，服务端收下它的文本（B 的 d2）；深度一侧在 R26P-B3 已经按文本量（REQ-P65 末段），这是同一类对象在第二个函数里。它要列出的每个对象先问一次（同一遍里，在 `Object.keys` 之前；品牌检查不运行值的代码），所以没有值被读两次，看的值照旧至多 `most + 1` 个（REQ-P63，第十五轮 R15P-B5 的界）；代价是每个被列出的对象一次品牌检查（REQ-P70：栈的帧数为 0 时约 2.5 µs，真实的在线状态只有几个对象）。修复时的第一版先照旧数、多于 `most` 时才带品牌检查再数一遍，预算之内的状态不付这个代价，但被拒绝的状态被读两遍，`session.r15.test.ts`、`session.killers.r15.test.ts` 的读数的界（101 次、120 次）被它破坏（202 次），所以改为一遍。规则是"数写出的值"，两端相同：服务端数它读到的文本（读出的值里没有盒子），会话数它要写出的文本；改的只是会话这一侧，从更严变成一样：帧不变，版本号不变，旧的会话只是更严，旧的服务端不受影响。`protocol.pw2.test.ts` 的 "RWP-B2"（B 的形状，原型改过的盒子，2 000 个带盒子的随机状态与读回的文本的回答相同，旧代码上 795 个不同；有没有盒子都只读一遍，至多 `most + 1` 个）、`session.pw2.test.ts` 的 "RWP-B2"（`setPresence` 收下服务端收下的状态）。

**REQ-P70 品牌检查的代价：栈的帧数为 0，先问路径**（第二十五、二十六轮收尾之后的修复，评审 B 的 RWP-B3、RWP-B5、疑点 QWPB2；REQ-P65，10 LIM-222）：`boxedValue` 以固有的 `Number.prototype.valueOf`、`Boolean.prototype.valueOf` 认数字对象与布尔对象（按内部槽，准确：原型、键、`Symbol.toStringTag` 都不影响；不运行值的代码，`Proxy` 不是）。不是的对象每个检查抛出两次（它自己的 `TypeError`，`attempt` 交给 `handled` 时 `attach` 的又一个），引擎为每次抛出抓 `Error.stackTraceLimit` 帧的栈：评审 B 量得默认设置（10 帧）下一个对象 10.4 µs（4 000 个 41.7 ms），100 帧时 101–103 ms，调用栈 150 帧深时 454–460 ms，`Infinity` 时 746–758 ms，而 0 帧时 2.5 µs（B 的 d2、d3，本机 Node v24；REQ-P65 为同类写的"每次至多 50 ms"在前几种下不成立）。所以：(1) 品牌检查运行期间，模块加载时找到的 `Error` 的 `stackTraceLimit` 是它自己的可写的数据成员时设为 0，之后无论如何还原（读描述符、写它都不运行谁的代码；其间只运行两次品牌检查与 `handled`，没有别人的错误被少抓栈）；不是可写的数据成员时（别的引擎没有它；宿主冻住了 `Error` 或把它换成访问器）不动它，访问器不调用。(2) `nestsDeeperThan` 找到一个更深的值时先问它的路径（每个对象至多一次，记下的 `level`），路径都写成层时才问这个值：在一个写成一个值的对象里面的（B 的 d2：一个数字对象的 4 000 个成员）不再各问一次。(3) `valuesMoreThan` 在同一遍里问它要列出的每个对象（REQ-P69），至多 `most + 1` 个。不再有比品牌检查更便宜又准确的预先判断：按原型、`Object.prototype.toString` 判断不准确（原型改过的、带 `Symbol.toStringTag` 的盒子），或在 `Proxy` 上运行宿主的陷阱。现在的数（`protocol.pw2.test.ts` 的 "RWP-B3"，本机线程 CPU，3 次里最好的，`stackTraceLimit` 为 10、100、`Infinity`，调用栈 5 帧、150 帧深，六种组合的数相同到 0.3 ms 之内）：B 的 d2 形状（数字对象里 4 000 个对象）0.6–0.9 ms（之前 42.9–758 ms）；深度之外 4 000 个布尔对象、路径是普通的层（每个一次失败的检查）4.7–5.3 ms（之前 21.5–27.7 ms，100 帧以上更多）；`valuesMoreThan` 问满它看的 4 097 个空对象（5 000 个的数组）8.8–9.6 ms。所以一次 `setPresence` 里两次检查的品牌检查至多约 15 ms，在 REQ-P65 的 50 ms 之内；第二十七轮（REQ-P72）原始 JSON 值的形状的对象在 `rawText` 里各再问两次（`valuesMoreThan` 与 `writtenWithin` 各一遍），4 096 个 `JSON.rawJSON('1')` 的状态两遍共 19.7 ms（之前 1.2 ms；4 096 个空对象 9.4 ms），仍在 50 ms 之内（`.review-scratch/p27-fix/probes/b-cost.mts`）。别的引擎（QWPB2）：能承诺的是次数，不是时间：每次调用至多问 `most + 1` 个对象、每个至多两次检查（`nestsDeeperThan` 再加路径上的对象，每个一次）；每次抛出的代价是那个引擎的（JavaScriptCore 也读 `Error.stackTraceLimit`；SpiderMonkey 没有它，按它自己的方式抓栈），我们没有在别的引擎上量，见 10 LIM-222。只是会话一侧的代价，答案不变：帧不变，版本号不变，不是两端都要遵守的规则。`protocol.pw2.test.ts`："RWP-B3"（六种组合各至多 50 ms，之后 `Error.stackTraceLimit` 还原；冻住的与访问器的不动、访问器不被调用、答案相同；数字对象里面的成员一个也不看）、"RWP-B5"（B 的 PM2：路径上的每个对象只问一次，不论下面有多少个值；PM11：没有原型而不是原始 JSON 值的对象是一层）。

**REQ-P71 服务端读到的帧不使品牌检查抛出**（第二十七轮评审 B 的 R27P-B1；REQ-P30、REQ-P65、REQ-P70，10 LIM-222）：`boxedString`（REQ-P65 (2) 的字符串对象的看法）先读对象自有的 `length` 的描述符：字符串对象的 `length` 总是不可写、不可枚举、不可配置的数据成员（StringCreate），只有这样的才去做固有的 `String.prototype.valueOf` 的品牌检查（声称有这样一个 `length` 的 `Proxy`、宿主这样造的对象照旧付一次抛出的检查）。之前有自有的 `length` 就试：每个带 `length` 键的 JSON 对象（任何客户端的，在它被认识之前：服务端解析每个帧时 `parseJson` 用 `nestsDeeperThan` 走遍它，REQ-P30）付一次抛出两次的品牌检查（它的 `TypeError` 与 `attach` 为 `handled` 抛出的），在默认的 `stackTraceLimit` 下：3.9 MB 的 `{"length":1}` 的帧花服务端 1.35–1.65 s 的 CPU，同样的帧换一个键 24–27 ms（B 的 p5、p6；`hello` 之前的第一个帧就这样，认证之前）。JSON 读出的对象的成员都可写、可枚举、可配置，所以服务端读到的任何帧都不使任何品牌检查抛出；会话收到的帧（在线状态的 `nestsDeeperThan`，07 REQ-C80）也是。查过的服务端在认证之前与会话的在线状态路上的别的品牌检查：`boxedValue`（REQ-P70）只在 `nestsDeeperThan` 带 `written`（会话自己的状态）、`valuesMoreThan` 与 `rawText` 的形状之后（REQ-P72：没有原型的对象，JSON 读出的没有）里问；`bulkName`、`typedLength` 的固有 getter 对别的对象答 `undefined`，不抛出；`shownValue` 看 `boxedString` 与 `bulkName`（同上），读至多 `SHOWN_VISITS` 个。所以一个帧的代价是它的解析与一次走遍：本机（Node v24.13.0，线程 CPU，5 次里最好的）`MAX_FRAME_CHARS`（4 MiB）的 `submit` 帧里装满 `{"length":1}`、`{"length":[]}`、`[{"length":{"length":0}}]`、`{"a":1,"length":"x"}` 的对象时 24–45 ms，装满 `{"lengtx":1}` 时 28 ms（修改之前 1 029–1 644 ms 与 23 ms；`.review-scratch/p27-fix/probes/b-cost.mts`）。只是代价，答案不变：帧不变，版本号不变，不是两端都要遵守的规则；旧的会话与服务端照常互通（旧的服务端照旧付这个代价）。`protocol.p27.test.ts` 的 "R27P-B1"（数品牌检查的次数，与机器的负载无关：模块加载之前把三个固有的 `valueOf` 换成数次数的包装，载入之后还原；服务端解析 `submit`、`ping`、`presence` 帧，会话解析服务端的帧、看在线状态、`shownValue`：0 次；旧代码上 2 × 10⁴ 个对象 2 × 10⁴ 次，每次都抛出）、`hub.p27.test.ts` 的 "R27P-B1"（Hub 在 `hello` 之前收到的第一个帧：0 次，旧代码上 2 × 10⁴ 次）。

**REQ-P72 原始 JSON 值的形状的数字对象、布尔对象不是原始值**（第二十七轮评审 B 的 R27P-B2；REQ-P63、REQ-P67、REQ-P68 第 4 点、REQ-P69）：`rawText` 认形状（REQ-P63）之后再以 `boxedValue` 问一次（REQ-P70，只问没有原型、只有一个自有键 `rawJSON` 的对象）：数字对象、布尔对象不是原始值，按 REQ-P69 是它写成的一个值。引擎按内部槽写它们，不论原型与成员：布尔对象写成 `true` 或 `false`，没有原型的数字对象的 `ToNumber` 抛出 `TypeError`（`writtenWithin` 照样抛出它，与别的转换抛出的一样，REQ-P67）。之前没有原型、带一个自有的可枚举字符串 `rawJSON` 的布尔对象被当作原始值、按那段文本算：文本 `{"k":true}` 的状态被算作 5 000 个、30 万个字符，`setPresence` 以 `presence state is too large` 拒绝，服务端收下这段文本（B 的 p10：10 格里 6 格），与 REQ-P63 的"算的从不多于写出的"、REQ-P68 第 4 点的"被拒绝的只是 `JSON.rawJSON` 给出的"不符。服务端读到的值都有原型，不走到这一问。规则是"数写出的值"，两端相同（REQ-P69）；改的只是会话这一侧，从更严变成一样：帧不变，版本号不变，旧的会话只是更严，旧的服务端不受影响。代价见 REQ-P70 末尾。`protocol.p27.test.ts` 的 "R27P-B2"（B 的三种位置 × 三种长度；数字对象；引擎的原始值与宿主造的形状照旧按文本）。

**REQ-P73 `handledEach(xs, from)`：一串值从某处起每个都有处理，安静地**（第二十八轮评审 B 的 R28P-B2；REQ-P59、REQ-P60，07 REQ-C85）：对 `xs` 从下标 `from` 起的每个值调用 `handled`（REQ-P59：promise 得到一个什么也不做的处理，thenable 的 `then` 不读）。其间 `Error.stackTraceLimit` 为 0（与 REQ-P71 的 `boxedValue` 一样：不是 promise 的对象的品牌检查抛出的错误不收集栈帧，约 2.5 µs 一个，默认的 10 帧约 10 µs），之后无论怎样都还原；它不是可写的数据属性时不动它。其间可能运行的宿主代码只有固有的 `then` 读 promise 的 species（宿主的 `constructor` getter），在那里造的错误没有帧。它不抛出（除非宿主的栈在调用处已经用尽）。会话在放回的复制里用它（REQ-P60 的第二十八轮）；不改帧，不是两端都要遵守的规则。`protocol.p28.test.ts`：从 `from` 起每个 promise 的 species 读一次、之前的不读，其间 `Error.stackTraceLimit` 为 0、之后还原，不可写的不动。第二十九轮（评审 A 的 R29P-A1，07 REQ-C110）：它只在放回时被调用，而真实的栈上放回只在复制耗尽了栈时发生（A 的疑点 QA5：整个区间都是"栈快用完"），所以一个进程里它第一次被调用总在栈的尽头：V8 在那里第一次编译它，放不下，在调用处抛出，之后每次放回都一样（A 的冷扫描约 7 000 个世界，`p3-exit` 退出码 1）。现在会话的模块装入时调用它一次，之后每一步的末尾经 REQ-P74 再调用。

**REQ-P74 `warmRules()`：给处理的函数与规则运行一次，不调用调用者的代码**（第二十九轮，评审 A 的 R29P-A1 的残余，评审 B 的疑点 QB5；REQ-P57、REQ-P73，07 REQ-C110）：对一个不是 promise、`then` 不是函数的对象调用 `handledEach` 与 `whenRejected`：品牌检查抛出的 TypeError 被接住，规则的结果当场兑现，它的处理是一个什么也不做的任务；其间 `Error.stackTraceLimit` 为 0（REQ-P73），之后还原，不可写时不动。运行的调用者的代码只有固有的 `then` 读规则自己的 promise 的 species（10 LIM-113）；它不抛出（除非宿主的栈在调用处已经用尽）。给要使这些函数保持编译的调用者：V8 在函数第一次被调用时编译它，它在 `--bytecode-old-age`（6）次主回收里没有运行时丢掉字节码，下一次调用再编译；那一次调用在宿主的栈的尽头时编译放不下。不改帧，不是两端都要遵守的规则。`protocol.p29.test.ts`：返回、不抛出、不留下拒绝，其间读一次规则自己的 promise 的 `constructor`、那时 `Error.stackTraceLimit` 为 0、之后还原；不可写的不动；读 `constructor` 的 getter 抛出时照样返回。

## 15. 版本

**REQ-P13 版本号**：消息格式、字段语义、校验规则或本文件中任何客户端必须遵守的规则发生不兼容的变化时，必须提升 `PROTOCOL_VERSION`；转换规则或模型语义的任何变化必须提升 `OT_VERSION`（REQ-A3，01；ENG-5，08）。两者任一不一致的连接在握手时被拒绝（REQ-P12），没有降级或兼容模式。`PROTOCOL_VERSION` 从 2 提升到 3 的变化：`hello.client` 换成 `hello.key`（REQ-P22），`welcome` 增加 `client` 与 `forgot`，`ping`/`pong` 增加 `rev`/`digest`，错误码增加 `UNAVAILABLE`、`REPLACED`。从 3 提升到 4 的变化（第三轮评审，R3P-1..R3P-4、R3P-9、R3P-12）：`hello` 增加 `conn`，同一 client id 的两个连接按它决定谁留下，新连接也可能收到 `REPLACED`（REQ-P24）；拒绝码增加 `UNSTORABLE`（06 REQ-S44）；`TOO_LARGE` 也用于转换后超过 `MAX_OPS_PER_ENTRY` 的变更集，会话把超过它的条目当作协议错误（REQ-P26）；转换工作量改为计量，单位与 `MAX_TRANSFORM_WORK` 的值都变了，会话也执行它（REQ-P25，07 REQ-C35）；`pong` 不一定带摘要（REQ-P19）。版本 3 的客户端不发 `conn`、不认识 `UNSTORABLE`、不执行预算；与版本 4 的服务端混用时，旧客户端会把自己的旧连接与别的持有者混为一谈（R3P-4），所以这是不兼容的变化。从 4 提升到 5 的变化（第四、五轮评审）：转换工作量的单位变了两次而当时没有提升（矩形对的权重 `RECT_PAIR_WORK`，R4P-A1；一个操作携带的大小按 `ENTRY_WORK` 计，R4T-A1；REQ-P25），会话也执行这项计量（07 REQ-C35，REQ-P21），单位不同的两端对同一段历史算出的工作量最多相差约 8 倍，新会话会对旧服务端已经接受的条目以 `too-much-work` 重新同步；含转义的帧必须是 `JSON.stringify` 写出的样子（REQ-P28，R4T-F2），不这样写帧的客户端被拒绝；任何键含反斜杠的帧都在解析之前被拒绝（REQ-P29），所以 `presence` 的状态里不能再有这样的键；消息的格式、字段、错误码没有变。`OT_VERSION` 同时从 3 提升到 4（02 REQ-M41 等，见 02 的开头）。从 5 提升到 6 的变化（第六轮协议、账本与计量处置，第五轮 OT 处置）：`presence` 的状态至多 `MAX_PRESENCE_DEPTH` 层，更深的帧被服务端拒绝（REQ-P30，07 REQ-C44）；服务端对任何重试都不会接受的 `hello` 以致命的 `VERSION`、`AUTH` 拒绝，不再是非致命的 `PROTOCOL`（REQ-P31）；部署的 `authenticate`、`clientId` 返回客户端读不了的值时，`hello` 以非致命的 `INTERNAL` 拒绝（06 REQ-S74）；转换工作量按每种对实际走过的东西计（REQ-P25、REQ-P34、REQ-P35），单位与上一版不同，两端都执行，服务端不再先做估计；版本 5 的会话会对版本 6 的服务端接受的条目以 `too-much-work` 重新同步，所以这是不兼容的变化。`OT_VERSION` 同时从 4 提升到 5：提取只接纳操作能携带的值，`validateOp` 在几个位置少容一到几层（02 REQ-M42，见 02 的开头）。从 6 提升到 7 的变化（第七轮协议与账本处置、第六轮 OT 处置，2026-12-08）：两端对同一段转换记的单位变了，两边都给表起名字的一对多记两个名字的码元数（`NAME_WORK`，REQ-P37），版本 6 与版本 7 的两端对同一段历史算出的工作量不同，一端接受的条目另一端可能以 `too-much-work` 重新同步，或者反过来以 `TOO_OLD` 拒绝（REQ-P25 第 5 点把计量列为两端都要遵守的规则）；会话按自己的计时放弃的连接上的那次发送不计入发送次数（07 REQ-C49），会话不再因确认的哈希不符而以 `CLIENT_ID` 停止（07 REQ-C54），这两项只改变会话一侧的计数与停止，与旧服务端混用无害，随同一次提升记在这里。帧的格式、字段与错误码没有变；超长的 `hello`、`presence` 改为致命的 `VERSION`（REQ-P40）、rev 到了 2^53 − 1 的提交改为 `TOO_LARGE`（REQ-P41），用的都是版本 6 的会话已经认识的回答。`OT_VERSION` 同时从 5 提升到 6：`-0` 与数组的空位不是纯 Json，表列表上的操作与写时复制计入工作量，上限先于合并重叠检查（02 REQ-M43、REQ-M45、REQ-M46、REQ-M48，见 02 的开头）。`OT_VERSION` 从 6 提升到 7（第七轮 OT 处置，2026-12-08）而 `PROTOCOL_VERSION` 仍是 7：表名按模型自己的折叠比较、`validateOp` 拒绝进程内交来的非纯数据对象、工作量多算写时复制的表映射与 `sheet.remove` 的指纹链（02 REQ-M46、REQ-M49、REQ-M51、REQ-M43，见 02 的开头）；帧的格式、字段、错误码与计量（REQ-P25）都没有变。同一波的第八轮协议处置（处置记录 2026-12-09-r8-triage-protocol §9）只改变服务端对存储内容的判断与会话一侧的本地检查，用的都是版本 7 的会话已经认识的回答。`OT_VERSION` 从 7 提升到 8（收尾处置，2026-12-14，处置记录 2026-12-14-wrapup-triage-ot）而 `PROTOCOL_VERSION` 仍是 7：服务端的 `limitCheck` 拒绝使一张表的合并的权重超过 `MAX_MERGE_WEIGHT` 的操作（02 REQ-M55，见 02 的开头），第 7 版的服务端接受它们、第 7 版的客户端的捕获不拒绝它们；拒绝用的是版本 7 的会话已经认识的 `APPLY_FAILED`，帧的格式、字段、错误码与计量都没有变，所以协议版本不变。第 8 版之前存下的、合并已经超过这个界的文档照原样打开（02 REQ-M56）。两端的 `OT_VERSION` 不同时连接在握手时被拒绝（REQ-P12；`server/test/merges.otw.test.ts` 的 `ot` 为 7 的 `hello` 得到致命的 `VERSION`）。第二轮规范评审（疑点 QSB1，处置记录 2026-12-14-qsb1-triage-protocol）两个版本都不变：会话自己放弃的载着在途变更集的连接另计，至多 4 个之后以 `undeliverable` 放弃它，其间它的确认超时与静默逐次加倍（07 REQ-C102）；与第七轮的 REQ-C49、REQ-C54 一样只改变会话一侧的计数与停止，与旧服务端混用无害，`undeliverable` 是已有的原因，帧的格式、字段、错误码与计量都没有变。第二十五轮协议处置（R25P-A1，处置记录 2026-12-14-p25-triage-protocol）两个版本也都不变：取代一个连接的 `hello` 等那个连接在它之前送来、为它的身份在队列外等着的变更集处理完（06 REQ-S205）；只改变服务端处理的先后，帧与它们的意义不变，旧的会话照常工作（它的 `hello` 的回答晚一些，与那个变更集在队列里时一样；它照常按 07 REQ-C32 放弃、重连）。第二轮收尾评审之后（RWP2-A1，处置记录 2026-12-17-rwp2-a1-fix 与 2026-12-17-pw4-triage-protocol）两个版本也都不变：服务端在第 4b 步也以 `TOO_OLD` 拒绝 `base < forgot` 的提交（06 REQ-S6、REQ-S12），用的是版本 7 的会话已经认识的回答，诚实的会话也从不因此得到原来不会得到的拒绝（论证见 06 REQ-S12 的依据，`hub.pw4.test.ts`）；其余是规范写准了已有的行为（REQ-P1、REQ-P3、REQ-P10、REQ-P14 第 3 点、REQ-P16、REQ-P76，08 INV-6），帧的格式、字段、错误码与计量都没有变。

## 16. 信任假设

**ASM-3 参与方可信**：
1. 没有配置鉴权函数时，服务端把每个连接当作匿名的 `reader`；部署以 Hub 的选项 `anonymousWriters: true` 明说时当作匿名的 `writer`（06 REQ-S169；那时所有写者是一个身份，一个追加一直失败的写者挡得住所有人，10 LIM-146）。没有鉴权的服务端只适用于可信网络（谁都能读每个文档）；其他部署必须配置鉴权。
2. 密钥在传输中不被窃听：部署必须使用加密的传输（`wss:`）。知道一个会话密钥的人可以以它的 client id 提交、把它挤下线（REQ-P2）；只知道 client id 的人做不到（REQ-P22）。client id 由密钥决定，与用户无关：服务端不把 id 与鉴权得出的 `user` 绑定。
3. 通过鉴权的参与方不是攻击者：`hashStr` 不是密码学哈希，历史哈希和摘要不防伪造。服务端对提交内容做格式、权限、大小、前置条件和资源限制的检查（06），对每个连接的 `hello` 频率和发送缓冲设上限（REQ-P14、REQ-P18），这些检查之外的恶意行为（例如以合法的提交清空文档，以 presence 洪泛其他成员）不在防护范围内。

## 17. 待决问题

当前没有待决问题。

### 已解决

- 原第 1 条，未登记族的 opaque 被拒为 `INVALID` 而不是 `UNSUPPORTED`：现在是 `UNSUPPORTED`（§9 的表，06 的提交流水线第 3 步）。
- 原第 2 条，超过帧长的单个变更集得到 `PROTOCOL` 或 1009，客户端按"缺陷"或 `undeliverable` 处理：会话在发送前检查，以 `TOO_LARGE` 重新同步（§9 末段，REQ-C22）。
- 原第 3 条，快照大小没有上限：仍然如此，作为已知限制记录在 LIM-15；客户端解析失败时不再永久等待（REQ-P8 第 6 点、REQ-C9）。

## 18. 已废弃的编号

无。
