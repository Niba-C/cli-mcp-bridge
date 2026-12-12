# 第三阶段路径工作区验收

日期 2026-12-12 UTC。分支 `codex/stage3-workspace-path`，工作树 `zcode-bridge-stage3`。实现提交 `c180c07a46095e5191b7a0e4e23683f42b6ab8db`，基线 `8900de5c3063d07785b4743435a64fef456221ad`。桥接版本 0.2.0，MCP 契约 v11，SQLite 迁移 v11，Node v24.18.0，macOS 27.2.1 arm64。实际运行使用临时入口和合成项目。第二阶段工作树在验收后仍位于基线提交且干净。

## 实际宿主

- **Codex CLI `0.174.0` app-server 通过。** 单次临时配置只启用测试 stdio 入口。RPC 驱动两个临时项目的 `thread/start`，读取宿主回复的 cwd，再把目录作为 `agent_start.workspacePath` 提交。实际桥接、Unix IPC、daemon 和 Seatbelt 生效。后端使用合成 CodeBuddy SDK，在真实隔离副本中读取标记。宿主没有发起模型轮次。
- **切换、并发和重载通过。** A → B → A 返回对应副本的标记。授权时新增副本数为 0。并发四次请求含一次相同键重试，新增 2 份副本和 3 次派发。两端重载后副本数不变，v11 ID 与 v10 ID 各完成一轮，v10 可用原期限重放旧回执。整组共 8 次派发。省略工作区选择明确报错，并引导使用已有 ID 或本机选目录。未经授权及同时提交路径和 ID 的请求均未建立副本。
- **ChatGPT Work 本机未验证。** 桌面版为 `26.1209.22210`，构建号 `38863`，内嵌 Codex CLI 为 `0.177.1`。读取 plist 和内嵌 CLI 版本命令退出 0。桌面工具 `cua.getApp("ChatGPT")` 明确拒绝访问应用 `com.openai.codex`，没有执行 Work MCP 调用。本机 Work 的 A → B → A、并发和重载均未验证。网页 Work 在云端运行。公开的桌面本地 stdio 插件入口需要安装，现有工具未提供可用于此次 Work 测试的临时本机入口。 [Work 与 Codex](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex) · [自定义 MCP](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [桌面 stdio 插件部署](https://developers.openai.com/plugins/deploy/desktop-only)

## 合成产品与防御检查

| 第三阶段要求 | 观察到的结果 |
| --- | --- |
| 授权范围与只读副本 | 本机授权先保留 ID，验证目录的规范路径、所有者、设备号、inode 和创建时间。拒绝宽泛、敏感和状态重叠目录。可以用新 ID 首次受理。Seatbelt 对本副本读取退出 0，对源目录读取、其他副本读取及本副本写入均退出 1。 |
| 代际和源新鲜度 | 固定副本与已扫描源的 SHA-256 清单一致。样例保留已修改的受版本控制文件和未跟踪文件，排除 Git 元数据。旧会话绑定原代际。源变化时，排队和活动任务、未核对写入或待交付工件会阻止刷新。 |
| 工件保护 | 按代际保留交付或放弃的时间、工件清单和摘要。合成验收中第一代标记交付，第二代标记放弃。刷新保留原来的副本。未核对的副本字节继续阻断刷新。 |
| 撤权 | 撤权后路径、旧 ID、旧回执和等待访问失效，排队项取消且派发数为 0，待批项取消。daemon 重启后仍拒绝原授权。重新授权分配新 ID，目录被同名替换时拒绝既有授权。 |
| 单次许可 | 路径工作区保持只读。测试中 `edit`、自动补丁和本机的 `allow_once` 请求均未通过。可选的 `sandbox_auto` 保持关闭，第三阶段没有新增自动写入授权。 |

副本和代际证据保留。Swift 面板和旧副本回收留待独立任务。

## 命令与退出状态

| 命令 | 退出 | 结果 |
| --- | --- | --- |
| `codex --version`、`node --version`、`sw_vers -productVersion` | 0 | Codex CLI 0.174.0、Node v24.18.0、macOS 27.2.1 |
| `npm run typecheck && npm run lint && git diff --check` | 0 | TypeScript、lint、差异格式检查通过 |
| `ZB_STAGE3_CODEX_HOST=1 node --test --test-reporter=tap tests/integration/stage3-workspace-path.test.ts` | 0 | 1/1，通过真实 Codex 宿主 |
| `node --test --test-concurrency=4 --test-reporter=tap tests/unit/*.test.ts` | 0 | 413/413 |
| `node --test --test-concurrency=2 --test-reporter=tap tests/security/config-guards.test.ts tests/security/dangerous-fields.test.ts tests/security/oc05-gateway.test.ts tests/security/stage1-source-isolation.test.ts` | 0 | 24/24 |
| `node --test --test-concurrency=4 --test-reporter=tap tests/integration/*.test.ts` | 1 | 250/253，第三阶段 5 项均通过，三项已有受控命令检查失败 |
| `node --test --test-reporter=tap --test-name-pattern='始终允许绑定登记命令\|Qoder review 按本轮选择\|两个副本的受控命令并行' tests/integration/oc10-controlled-command-flow.test.ts` | 1 | 对独立解包的第二阶段 SHA 运行，三项受控命令检查均失败 |

已有的三项受控命令测试在第二阶段和第三阶段出现同样的结果。一项任务收敛为 `cancelled`，另两项因工作副本待核对返回 `PROFILE_NOT_ALLOWED`。这三项列为基线问题。网关防御测试使用规范绝对路径创建撤权夹具，并等待收尾完成后读取工件。

[本机操作员命令](USAGE.md#按项目路径登记只读工作区) · [MCP 路径与 ID 契约](MCP.md#路径工作区与兼容)
