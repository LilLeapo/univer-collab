# univer-collab

Real-time collaboration for Univer Sheets using operational transformation (OT), WebSockets and file-backed storage. This is an experimental TypeScript implementation, not a hosted spreadsheet or an official Univer SDK.

这是一个为 [Univer Sheets](https://github.com/dream-num/univer) 编写的多人协作内核。它处理并发编辑、服务端定序、断线重连和持久化。仓库提供源码和可运行的无界面测试，不含浏览器编辑器或可直接部署的服务。

**当前版本不适合生产。** 第 29 轮适配器评审发现，部分公式在不同客户端上会显示不同结果，即使各端保存的数据一致。详见[已知问题](#已知问题)。

## 运行三端协作示例

准备 Node.js 22.18 或更高版本、Corepack 和 Git。仓库通过 `packageManager` 固定 pnpm 12.21.0。本次验证使用 Node.js 24.13.0。运行完整测试还需要 `PATH` 中的 OpenSSL 3，用于临时生成本机测试证书。

```sh
git clone https://github.com/LilLeapo/univer-collab.git
cd univer-collab
corepack pnpm install --frozen-lockfile
corepack pnpm exec vitest run --project unit packages/server/test/e2e.test.ts
```

看到 `3 passed` 表示三个测试都通过了。测试会监听本机回环地址，在临时目录写入数据，结束后关闭服务。

打开[第一个用例](packages/server/test/e2e.test.ts#L72)，可以看到一次并发编辑如何完成：

1. 两个 `ModelEditor` 和一个无界面的 `UniverEditor` 加入同一份工作簿。
2. 一端在顶部插入一行，另外两端同时写入 A4 和 C6。三端收到第 3 个版本后，写入内容分别出现在 A5 和 C7。
3. 服务端停止时，一个客户端继续编辑。服务重启后，三个客户端都收到第 4 个版本。测试从磁盘重新打开工作簿，核对结果。

## 一次编辑如何同步

`UniverEditor` 比较编辑前后的工作簿，把实际变化转换为模型操作。例如，插入一行用 `rows.insert` 表示。服务端不加载 Univer，也不直接重放 UI 命令。

```text
UniverEditor 或 ModelEditor
  ↕ Session（本地编辑、待确认操作、远端重放）
  ↕ WebSocket
Hub → Room（校验、转换、定序）→ FileStorage
```

`Room` 根据已提交的编辑调整并发操作，写入存储后才确认。不能转换的冲突会触发拒绝与重新同步。宿主需要处理会话事件，向用户说明哪些修改被放弃，哪些尚不能确认。

| 从哪里开始读 | 解决的问题 |
| --- | --- |
| [工作簿模型](packages/ot/src) · [转换规则](docs/spec/03-transform.md) | 单元格、样式、合并、行列和工作表的并发编辑 |
| [客户端](packages/client/src) · [适配器](docs/spec/04-adapters.md) | 捕获本地变更、应用远端操作、恢复会话 |
| [消息协议](docs/spec/05-protocol.md) · [服务端](packages/server/src) | 版本、房间、连接、快照和日志 |
| [测试工具](packages/testkit/src) · [回归用例](regressions) | 多端仿真、差分验证和已知缺陷复现 |

## 已知问题

这份快照包含第 28 轮合入的适配器代码，依赖 `@univerjs/*` 1.6.3。第 29 轮评审未通过，未完成的修复不在此版本中。

- **公式显示。** 协作层同步公式，不同步计算结果。共享公式组头改写再撤销后，已连接的用户可能看到空白，新加入的用户却看到 `0`（R29A-C3）。强制重算未能恢复这个案例，重新加载可以恢复。部分排序和撤销操作也可能让接收端显示旧值。
- **编辑范围。** 并发结构编辑下的公式引用自动改写、完整的协同撤销和长期离线合并不在本版支持范围内。会话能传递在线状态，但不绘制远端光标。
- **部署范围。** 文件存储面向单节点。请勿让多个进程同时写入同一份文档。示例只用于本机测试，不提供面向公网的身份认证和访问控制配置。

参见[已知限制](docs/spec/10-limitations.md)和[允许同步的 Univer 操作](docs/spec/A1-mutation-catalog.md)。

## 验证改动

```sh
corepack pnpm typecheck
corepack pnpm test:regress
corepack pnpm test
```

完整测试包含单元测试、性质测试和随机扫描。更大规模的仿真与变异测试另行运行，见[测试策略](docs/spec/09-test-strategy.md)和[工程约束](AGENTS.md)。测试通过不代表已知的显示问题已解决。

本项目独立实现，只使用 Univer 的开源包和公开文档，不依赖商业协作 SDK。公开快照保留[设计规范](docs/spec/00-overview.md)和回归语料，不包含内部评审日志、临时目录或其他计算引擎实验。源码中的评审编号供追溯使用。
