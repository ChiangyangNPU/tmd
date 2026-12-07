# 改造 vs 新建：TMD IDE 化决策文档

> 状态：决策草案（待评审）
> 适用对象：TMD 桌面端（Tauri 2）
> 结论先行：**默认走「改造」；只有在放弃 Markdown 写作、或把启动/内存/超大文件性能当作硬指标时，「新建」才更划算。**

---

## 1. 结论摘要

| 问题 | 结论 |
| --- | --- |
| 能否在现有工程上做成功能级 IDE | 可以。编辑底座（CodeMirror 6）已存在，外壳资产（文件树/标签/设置/主题/搜索/发布链路）复用率高 |
| 是否不如新建一个工程 | 不是。只有「纯代码 IDE + 不要 Markdown」时新建才明显更干净 |
| 能否做到 Winc 的性能（95ms 启动 / 35MB 内存 / GB 级文件） | 不能。Tauri + WebView 是物理上限，那是另一条 Rust 重写路线 |
| 推荐动作 | 先做阶段 0 的 PoC，用真实仓库验证架构阻力，再在「继续改造」与「新建」之间落锤 |

核心判断：**TMD 的问题不是技术栈选错，而是 Markdown 假设渗透到了文件层、标签层、存储层。** 这是分层重构，不是推倒重来。

---

## 2. 参考对象与目标定义

### 2.1 Winc 的技术本质

[Winc](https://github.com/DEEIX-AI/Winc) 是 Rust + 自研 UI 工具包 CPUI，界面用 Rust 编写，渲染由 `cpui-render` 在 CPU 上完成，**没有 WebView**。其公开指标：冷启动 95ms、100MB 文件占 35MB 内存、3.9GB / 4100 万行文件 154ms 打开、击键到出帧 1.0ms。

它的 crate 划分值得借鉴，但不代表要照搬实现：

| crate | 职责 | 对 TMD 的启示 |
| --- | --- | --- |
| `winc-core` | 文本、编辑、撤销、diff，与 UI 解耦 | TMD 需要自己的「文档模型」层 |
| `winc-syntax` | 编译期 DFA 语法高亮 | TMD 用 CM6/Lezer 替代 |
| `winc-editor` | 文档、文件树、搜索、Git、格式化 | 对应 TMD 的领域层 |
| `winc-backend` | 本地与远程文件系统抽象 | TMD 的 Rust 侧需补抽象 |
| `winc-pty` | 终端模拟与 PTY 助手进程 | TMD 完全缺失 |
| `winc-preview` | 图片/SVG/Markdown/PDF/Word/表格预览 | TMD 的 Markdown 预览更强 |

### 2.2 目标分档

先明确「功能级 IDE」到底指哪一档，不同档位决定了完全不同的路：

| 档位 | 定义 | 可达性（Tauri + WebView） |
| --- | --- | --- |
| L1 代码文本编辑 | 多语言高亮、多光标、折叠、查找替换、格式化 | 完全可达，工作量小 |
| L2 工程编辑 | 文件树、项目搜索替换、Git、集成终端、Vim 模式 | 可达，中等工作量 |
| L3 智能编辑 | LSP 补全/诊断/跳转定义、符号索引 | 可达但成本高，需独立进程与 JSON-RPC 桥 |
| L4 原生性能 | 百 MB~GB 级文件、毫秒级启动、低内存 | **不可达**，需 Rust 重写 UI |

本文默认目标为 **L1–L3**。若目标是 L4，请直接跳到第 5 节的路线 C。

---

## 3. 现状盘点

### 3.1 代码规模

| 部分 | 行数 | 说明 |
| --- | --- | --- |
| 前端 TypeScript（排除测试） | 22,619 | 编辑器、外壳、Markdown 业务 |
| Rust（src-tauri） | 11,332 | 文件、搜索、历史、导出、图床、AI、窗口 |

### 3.2 技术底座

- 桌面壳：Tauri 2，macOS 使用 WKWebView，Windows 使用 WebView2。
- 所见即所得：Milkdown（ProseMirror 封装），见 [editor-core.ts](../src/editor-core.ts)。
- 源码模式：**CodeMirror 6**，见 [sourcemode-cm.ts](../src/sourcemode-cm.ts)，已按需懒加载（注释记录压缩后约 300–400KB）。
- 文件读写：通用文本通道（`readFile` / `saveFile`），不校验内容格式，桌面端有 50MB 上限。
- 全局搜索：Rust 侧扩展名白名单已覆盖 `js/ts/py/rs/go/java/css/html/yaml/toml/sql` 等，见 [search.rs](../src-tauri/src/search.rs)。
- 发布链路：双平台 CI、ad-hoc 签名、更新检查、Gitee 附件分流，均已成熟。

### 3.3 关键耦合点

这些是改造时真正会疼的地方：

| 位置 | 耦合表现 |
| --- | --- |
| [files.ts](../src/files.ts) | 打开对话框 `accept = '.md,.markdown,.txt'`；新建自动补 `.md`；脏比对按 Markdown 规范化 |
| [tabs.ts](../src/tabs.ts) | `DocTab` 以 `markdown` 字符串为唯一内容模型 |
| [store.ts](../src/store.ts) | 恢复副本、最近列表围绕 Markdown 组织 |
| [editor-core.ts](../src/editor-core.ts) | 视图模式只有 `wysiwyg/source/split`，没有「代码文档」概念 |
| [history.ts](../src/history.ts) / Rust `history.rs` | 快照按文本可复用，但入口绑在 Markdown 保存流程上 |
| [menu.rs](../src-tauri/src/menu.rs) | 菜单项按 Markdown 功能组织，代码模式需要另一套可见性规则 |

---

## 4. 模块复用清单

复用度分三级：**A 直接复用 / B 改造后用 / C 代码模式下禁用**。C 类代码并非删除，而是在代码文档上下文中不加载、不显示。

### 4.1 前端

#### A. 直接复用（约 5,200 行）

| 模块 | 行数 | 说明 |
| --- | ---: | --- |
| `native.ts` | 581 | Tauri 命令桥，与文档格式无关 |
| `filetree.ts` | 378 | 文件树渲染与懒加载 |
| `quick-switch.ts` | 254 | 快速切换文件 |
| `command-palette.ts` | 146 | 命令面板，需补充代码类命令 |
| `context-menu.ts` | 263 | 右键菜单，需按类型过滤菜单项 |
| `shortcuts.ts` | 404 | 快捷键框架 |
| `i18n.ts` | 156 | 中英文案 |
| `theme.ts` / `theme-presets.ts` / `theme-preset-css.ts` | 817 | 主题与 CSS 变量 |
| `settings/*` | 1,254 | 设置面板，需新增代码相关分组 |
| `autosave.ts` | 50 | 自动保存 |
| `history.ts` | 190 | 历史快照，入口需泛化 |
| `external-change.ts` | 144 | 外部修改监视 |
| `dragdrop.ts` | 126 | 拖放打开 |
| `error-report.ts` | 103 | 错误上报 |
| `font-zoom.ts` / `fs-path.ts` / `icons.ts` | 248 | 通用工具 |
| `pdf-options.ts` | 65 | 导出参数（保留即可） |

#### B. 改造后用（约 6,300 行）

| 模块 | 行数 | 说明 |
| --- | ---: | --- |
| `main.ts` | 1,127 | 装配层，需注册代码视图与类型路由 |
| `editor-core.ts` | 1,133 | **核心改造点**：拆为编辑器宿主 + 文档模型 |
| `files.ts` | 888 | **核心改造点**：扩展名、新建、脏比对、恢复 |
| `tabs.ts` | 408 | 增加 `kind`/`language` 字段 |
| `sourcemode.ts` + `sourcemode-cm.ts` | 174 | 直接演进为代码编辑器主体 |
| `find.ts` + `findbar.ts` | 639 | 查找替换需从 ProseMirror 解耦到 CM |
| `split.ts` | 125 | 分屏逻辑可借鉴重写 |
| `outline.ts` + `toc.ts` | 481 | 代码侧改为符号大纲 |
| `tab-menu.ts` | 196 | 标签右键菜单，需按类型过滤 |
| `search.ts` | 313 | 搜索可复用，结果打开需按类型分流 |
| `statusbar.ts` | 294 | 需扩展语言标识、缩进、行列 |
| `store.ts` | 386 | 最近/文件夹可复用，恢复副本需抽象 |
| `html-sanitize.ts` | 99 | 粘贴清洗逻辑可继续用于代码模式 |

#### C. 代码模式下禁用（约 11,200 行）

| 模块 | 行数 | 说明 |
| --- | ---: | --- |
| `export*.ts` 系列 | 2,377 | 导出链，仅 Markdown 文档可用 |
| `ai*.ts` 系列 | 1,597 | 写作向 AI 能力 |
| `graph.ts` / `local-graph.ts` | 1,201 | 双链图谱 |
| `frontmatter.ts` / `mark-ext.ts` / `wikilink*.ts` / `backlinks.ts` | 1,779 | Markdown 语义扩展 |
| `mermaid.ts` / `math-lazy.ts` / `prism-lazy.ts` | 860 | 文档内图表与公式 |
| `table-*.ts` | 746 | Markdown 表格编辑规则 |
| `image-attrs.ts` / `image-resolver.ts` / `paste-image.ts` | 867 | 图片处理 |
| `paste-html.ts` / `paste-tsv.ts` / `raw-html.ts` / `text-escaping.ts` | 570 | 富文本/HTML 粘贴 |
| `typography.ts` / `writing-modes.ts` / `pinyin-index.ts` / `task-list.ts` | 482 | 中文写作增强 |
| `format.ts` / `link-nav.ts` | 416 | Markdown 格式化与链接导航 |
| `link-rewrite.ts` / `templates/*` | 231 | Markdown 辅助 |

**前端口径小结**：A 类约 5,200 行（23%），B 类约 6,300 行（28%），C 类约 11,200 行（49%）。

### 4.2 Rust

| 模块 | 行数 | 级别 | 说明 |
| --- | ---: | :---: | --- |
| `bootstrap/*` | 1,017 | A | 启动、窗口、事件、探针 |
| `commands/files.rs` / `commands/shell.rs` / `commands/system.rs` | 615 | A | 文件与系统命令 |
| `error.rs` / `logger.rs` | 772 | A | 错误与日志 |
| `fsops.rs` / `text_file.rs` | 306 | A | 文件系统操作、文本读写 |
| `search.rs` | 305 | A | 全局搜索 |
| `watcher.rs` | 530 | A | 文件监视 |
| `history.rs` | 585 | A | 历史快照 |
| `menu.rs` | 460 | B | 菜单需按模式拆分可见性 |
| `window_state.rs` / `win_anim.rs` / `acceptance.rs` | 549 | A | 窗口几何、动画、验收探针 |
| `recent.rs` / `themes.rs` / `updater.rs` | 876 | A | 最近文档、主题、更新 |
| `shell.rs` | 276 | B | 可扩展为外部命令执行通道 |
| `wikilinks.rs` | 440 | C | 双链索引 |
| `picgo/*` | 883 | C | 图床 |
| `exporter/*` + `export_native*` + `export_assets.rs` | 1,907 | C | Word/PDF 导出链 |
| `ai_client.rs` / `ai_config.rs` / `ai.rs` | 1,511 | C | AI 服务 |
| `export_probe.rs` | 171 | C | 导出调试探针 |

**Rust 口径小结**：A 类约 5,600 行（49%），B 类约 740 行（7%），C 类约 4,900 行（43%），其余为零散入口文件。

### 4.3 复用率结论

| 路线 | 前端复用 | Rust 复用 | 需新增 |
| --- | --- | --- | --- |
| 改造（保留 Markdown） | 约 51%（A+B） | 约 56%（A+B） | 代码编辑体验、Git、终端、LSP |
| 改造（纯代码主线） | 约 23%（仅 A） | 约 49%（仅 A） | 同上，且要维护双栈或删 C 类 |
| 新建（Tauri + Web 前端） | 0，但可抄 CM6 方案 | 0，可参考 Rust 模块 | 全套外壳 + 发布链路 |
| 新建（Rust 自研 UI） | 0 | 部分逻辑可参考 | 渲染、布局、输入法、全部 UI |

---

## 5. 三条路线对比

### 路线 A：现有工程改造（推荐）

保留 Tauri + WebView + Milkdown + CodeMirror，按文档类型分流。

- 优点：外壳与发布链路零重建；Markdown 写作能力保留，形成对 Winc 的差异化；可渐进交付，每阶段可发布。
- 缺点：需要抽象文档模型，回归面覆盖标签/文件/存储三处核心；双栈带来体积与维护成本。
- 适用前提：产品定位是「写作 + 编码」，或至少近期不砍 Markdown。

### 路线 B：新建 Tauri 工程

从零搭前端，但沿用 Tauri 壳与 Rust 文件层，把 TMD 中验证过的壳层代码搬过去。

- 优点：没有 Markdown 包袱，架构干净，可一步到位设计文档模型。
- 缺点：文件树、标签、设置、主题、i18n、更新、双平台签名这些坑要重新踩一遍；两套产品并行维护。
- 适用前提：确定砍掉 Markdown 写作，且愿意接受重做发布体系。

### 路线 C：Rust 自研 UI 重写

对齐 Winc 的架构与性能指标。

- 优点：唯一能达到 L4 性能的路线。
- 缺点：等于重做一个产品，现有前端资产全部作废；需要自研或引入 UI 框架、文本渲染、输入法适配。
- 适用前提：性能是硬性卖点，且能接受长期投入。

### 对比表

| 维度 | A 改造 | B 新建 Web 工程 | C Rust 重写 |
| --- | --- | --- | --- |
| 首版可用速度 | 最快 | 中 | 最慢 |
| 现有资产利用率 | 高 | 低 | 极低 |
| 架构干净度 | 中 | 高 | 高 |
| 维护成本 | 中（双栈） | 中 | 高 |
| 功能上限（L1–L3） | 可达 | 可达 | 可达 |
| 性能上限（L4） | 不可达 | 不可达 | 可达 |
| 主要风险 | 文档模型重构回归 | 重复踩发布/壳层坑 | 投入与生态 |

---

## 6. 决策树

```mermaid
flowchart TD
    A[目标：功能级 IDE] --> B{是否保留 Markdown 写作？}
    B -- 保留 --> C[路线 A：改造现有工程]
    B -- 不保留 --> D{是否要求 Winc 级性能？}
    D -- 否 --> E[路线 B：新建 Tauri 工程]
    D -- 是 --> F[路线 C：Rust 重写]
    C --> G[先做阶段 0 PoC 验证耦合度]
    G --> H{改动是否集中在少数模块？}
    H -- 是 --> I[继续改造]
    H -- 否，处处受阻 --> E
```

---

## 7. 分阶段路线（以路线 A 为默认）

每个阶段独立可交付、可验证、可提交。阶段 0 是决策门，未通过则回到第 5 节重选路线。

### 阶段 0：PoC 与架构阻力验证

目标：用最小改动让一个代码文件在现有应用里被正确打开、编辑、保存。

范围：

1. 在 `DocTab` 增加 `kind: 'markdown' | 'code'` 与 `language` 字段。
2. 按扩展名判定类型，代码文件挂载 CodeMirror，Markdown 文件保持 Milkdown。
3. 打开对话框 `accept` 扩展为常见代码后缀；新建文件不再强制补 `.md`。
4. 代码模式下隐藏 Markdown 专属面板（大纲、双链、导出、AI、表格工具栏）。
5. 保存、自动保存、历史快照、外部修改监视对代码文件生效。

验收：

- 打开真实代码仓库，编辑 TS/Python/Rust 文件并保存成功。
- 同一窗口内 Markdown 与代码文件交替切换，无内容串台、无脏状态误报。
- `npm test` 全绿，Markdown 既有行为无回归。

决策门：统计实际改动的文件数与新增分支数。若集中在 5 个文件以内、以类型判断为主，继续阶段 1；若 `tab.markdown`、脏比对、恢复副本处处阻塞，回到路线 B。

### 阶段 1：文档模型与双模式稳定

范围：

1. 抽出 `Document` 抽象：内容、类型、语言、编码、换行符、只读标记。
2. 文件树按类型显示图标；快速切换、最近列表、标签标题统一适配。
3. 状态栏补充语言、缩进、选区统计。
4. 设置面板新增「文件关联 / 默认编码 / 默认换行符」。

验收：

- 混合打开 10 个以上不同类型的文件，切换与保存稳定。
- 编码与换行符在保存后保持一致，不被隐式改写。

### 阶段 2：代码编辑体验对齐 L1

范围：

1. 语言包：JS/TS/JSON/HTML/CSS/Python/Rust/Go/Java/C/C++/Shell/YAML/TOML/SQL。
2. 编辑器能力：多光标、括号匹配、自动缩进、代码折叠、行号、当前行高亮。
3. Vim 模式（可开关）。
4. 查找替换跨类型统一。
5. 外部格式化：Prettier、Black、gofmt、rustfmt，Rust 侧调用子进程。
6. 轻量跳转定义与查找引用（语法树 + 正则，不依赖 LSP）。

验收：

- 对照能力清单逐项演示通过。
- 格式化失败时给出可读错误，不破坏文件内容。

### 阶段 3：工程能力对齐 L2

范围：

1. 项目根识别（`.git`、`package.json`、`Cargo.toml` 等）。
2. 项目级搜索替换，复用并扩展 `search.rs`。
3. Git：状态、diff、暂存、提交、blame、提交图（Rust 调用 git CLI）。
4. 集成终端：xterm.js + portable-pty，支持分屏。
5. 命令面板补充 Git、终端、格式化命令。

验收：

- 在真实仓库完成一次「改代码 → 看 diff → 暂存 → 提交」闭环。
- 终端与编辑器分屏共存，关闭标签后进程正确回收。

### 阶段 4：进阶能力对齐 L3

范围（按需取舍）：

1. LSP 桥：独立进程 + JSON-RPC，Rust 侧转发，优先 TypeScript/Python。
2. 大文件策略：超过阈值的文件降级为只读预览或分块加载。
3. SSH 远程文件与终端。
4. 符号大纲与面包屑。

验收：

- LSP 在至少一种语言上完成补全、诊断、跳转定义。
- 大文件打开有明确的降级提示，不出现界面卡死。

---

## 8. 风险与对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| 文档模型重构触及 tags/files/store 三处核心 | 回归面大 | 阶段 0 先做最小分流，阶段 1 再抽象；每阶段补回归测试 |
| 脏比对、恢复副本、历史快照写死 Markdown 语义 | 代码文件误判脏状态、丢恢复 | 统一改为按原始文本比较；补充代码文件用例 |
| Milkdown + CodeMirror 双栈体积 | 启动变慢 | 沿用现有懒加载策略，代码侧独立 chunk |
| 50MB 读文件上限 | 大代码文件打不开 | 阶段 1 调高阈值；阶段 4 做分块/只读降级 |
| Tauri WebView 性能天花板 | 无法对标 Winc | 在需求中明确性能目标为「可用」而非「极致」 |
| Git/PTY/LSP 新增 Rust 依赖 | 离线构建失败 | 优先调用系统已安装的 git/格式化工具；新依赖需评估离线可用性 |
| 菜单与快捷键在两套模式间冲突 | 行为不一致 | 菜单文案单源化，按文档类型计算可见项 |

---

## 9. 验收标准

阶段 0 通过即视为「改造可行」，需同时满足：

1. 代码文件的打开、编辑、保存、外部修改同步闭环可用。
2. Markdown 现有功能无回归，测试全绿。
3. 新增分支集中在文档类型判断，未出现跨模块的连锁修改。
4. 打开一个中型真实仓库（数百文件）时，文件树与搜索响应无明显劣化。

L1/L2/L3 的验收按第 7 节各阶段清单执行。

---

## 10. 待决事项

| 编号 | 事项 | 影响 |
| --- | --- | --- |
| Q1 | Markdown 写作能力是保留还是逐步弱化 | 决定路线 A 还是 B |
| Q2 | 性能是否为硬指标（是否需要对标 Winc） | 决定是否考虑路线 C |
| Q3 | 是否必须支持 Vim 模式、LSP、SSH 远程 | 决定阶段 2–4 的范围 |
| Q4 | 是否需要保留浏览器模式与移动端兼容 | 影响文件系统抽象的边界 |
| Q5 | 代码模式的默认视图是纯代码，还是保留 Markdown 预览分屏 | 影响编辑器宿主设计 |

---

## 附录：相关文档

- [架构设计](./架构设计.md)
- [详细设计](./详细设计.md)
- [路线图](./路线图.md)
- [打包发布](./打包发布.md)
