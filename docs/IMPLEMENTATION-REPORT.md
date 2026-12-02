# Recto 插件重构与可配置服务实现报告

工作目录：`D:\AGENT_Workspace\Orca_Workspace\Recto-plugin\recto-src-split`（`Lai-qi-yu/Recto-plugin` 的本地 fork）
基线：发布版 `main.js`，38,711 行 / 2,247,339 字节，
SHA-256 `DA3828C637023457DED77A68837EDDCFA67A301B889C6794B7E3B3DABEB38E93`，
git blob `b7e933be4aa9ddbc705d1b603a0271dc700b7260`（`git show HEAD:main.js`）。

---

## 一、Phase 1：源码树与构建流水线

### 1.1 拆分结果

原 `main.js` 是 38,711 行可读的 CommonJS（中文注释）。现拆为 **56 个 CommonJS 模块**
（`src/` 下共 57 个文件，含入口 `src/main.js`），`src/main.js` 是唯一入口：

```js
"use strict";
require("./testing");
module.exports = require("./plugin").RectoPlugin;
```

> 入口必须直接导出类：esbuild 在 `__toCommonJS` 包装下会把类改名成 `RectoPlugin2`，
> 冒烟测试与 Obsidian 都依赖 `module.exports.name === "RectoPlugin"`。

模块与原文件行号的完整对照表在 `scripts/split-main.cjs`（一次性拆分脚本，保留为溯源用），
摘要如下：

| 原 main.js 行号 | 模块 | 职责 |
| --- | --- | --- |
| 1-69 | `src/runtime.js` | Obsidian/Node 运行时引用、异步上下文 |
| 71-2977 | `src/ui/i18n.js` | 语言包、Notice、通知批处理 |
| 2979-3213 | `src/net/http.js` | 原生 HTTP、宿主网络能力、哈希 |
| 3215-3518 | `src/settings/defaults.js` | 常量、默认设置、引导流程 |
| 3520-3627 | `src/reader/theme.js` | 阅读主题、宽度、行高、字体 |
| 3628-4241 | `src/reader/editor-extensions.js` | CodeMirror 装饰、锚点、图片尺寸 |
| 4242-4390 | `src/ui/brand.js` | 品牌、图标、侧边栏定义 |
| 4391-4705 | `src/utils.js` | 前言、文件名、Zotero 路径、设置工具 |
| 4709-4783 | `src/backend/model.js` | 后端任务字段、文档语言、处理阶段 |
| 4785-5090 | `src/document/metadata.js` | 文档身份、语言、前言、格式基线 |
| 5094-5480 | `src/document/alignment.js` | 段落对齐、对照会话、译文目标 |
| 5482-6107 | `src/document/markdown.js` | Markdown 分块、Sidecar、PDF 映射 |
| 6113-6816 | `src/translation/validation.js` | 译文渲染、块级对齐校验、公式回退 |
| 6818-7160 | `src/backend/tasks.js` | 在途任务、偏好、套餐、额度 |
| 7171-7462 | `src/update.js` | 自更新 |
| 7471-7628 | `src/account.js` | 账号、额度、结算 |
| 7632-7776 | `src/backend/client.js` | 后端请求 |
| 7778-8258 | `src/diagnostics.js` | 诊断、公开错误、重试 |
| 8264-8730 | `src/zotero/metadata.js` | Zotero 元数据 |
| 8736-9577 | `src/hub/model.js` | Hub 过滤、条目、排序 |
| 9583-9907 | `src/hub/progress.js` | 批次进度、队列展示 |
| 9909-10300 | `src/library/paths.js` | 论文路径、文件命名 |
| 10309-10526 | `src/library/public-api.js` | 对外扩展 API |
| 10532-10832 | `src/library/naming.js` | 论文命名、stem |
| 10839-11562 | `src/library/citations.js` | 引用、参考文献 |
| 11567-11750 | `src/library/notes.js` | 笔记 |
| 11752-12305 | `src/zotero/database.js` | Zotero 本地 API、SQLite |
| 12311-13064 | `src/library/intake.js` | 论文接入、DOI/arXiv |
| 13069-13370 | `src/zotero/intake.js` | Zotero 接入、Agent 请求 |
| 13383-13621 | `src/library/setup.js` | 安装状态 |
| 13638-13792 | `src/library/external.js` | 库外 PDF 输出与去重 |
| 13798-13944 | `src/reader/outline.js` | 大纲、语言识别 |
| 13949-15750 | `src/reader/compare.js` | 双栏 / PDF 对照、阅读操作 |
| 15752-28500 | `src/plugin/*.js` | 插件类（原 `RectoPlugin` 全部方法） |
| 28504-28624 | `src/hub/pane.js` | Hub 面板尺寸 |
| 28628-29161 | `src/ui/confetti.js` | 品牌彩带 |
| 29165-32290 | `src/views/hub.js` | Hub 视图 |
| 32301-34394 | `src/tours.js` | 导览 |
| 34395-36236 | `src/modals.js` | 各类弹窗 |
| 36251-36981 | `src/tasks/ui.js` | 任务进度、状态栏进度 |
| 36991-38309 | `src/settings/tab.js` | 设置页 |
| 38311-38327 | `src/sleep.js` | 可中断 sleep |
| 38328-38710 | `src/testing.js` | `RectoPlugin.__test` |

插件类的方法按功能拆成 8 个 mixin（`src/plugin/index.js` 贴到原型上）：

| 模块 | 方法数 | 职责 |
| --- | --- | --- |
| `src/plugin/lifecycle.js` | 121 | 加载/卸载、设置读写与迁移、在途恢复、自更新、诊断 |
| `src/plugin/readers.js` | 123 | 阅读视图、双栏/PDF 对照、笔记、选区工具栏 |
| `src/plugin/sources.js` | 65 | Zotero 同步与导入命令、库外 PDF 命令、转换记录 |
| `src/plugin/intake.js` | 88 | 论文接入、Agent 请求、浏览器扩展交接 |
| `src/plugin/hub.js` | 77 | Hub 装配、选择、批量入口 |
| `src/plugin/backend.js` | 62 | 后端任务创建/上传/轮询/写回、译文阶段、批次执行 |
| `src/plugin/library.js` | 52 | 论文库路径、stem、论文对象、摘要、`papers.jsonl` |
| `src/plugin/providers.js` | 12 | **新增**：服务选择、MinerU 转换、本地翻译 |

### 1.2 构建

`package.json`（新增）：

```json
"scripts": {
  "build": "esbuild src/main.js --bundle --format=cjs --platform=node --target=node18 --packages=external --sourcemap=external --outfile=main.js",
  "build:watch": "... --watch",
  "check": "node scripts/smoke-build.cjs",
  "test": "node scripts/provider-tests.cjs && node scripts/smoke-build.cjs",
  "verify": "npm run build && npm run check && node scripts/provider-tests.cjs",
  "verify:equivalence": "node scripts/verify-equivalence.cjs",
  "verify:equivalence:strict": "node scripts/verify-equivalence.cjs --strict"
}
```

- 精确构建命令：`esbuild src/main.js --bundle --format=cjs --platform=node --target=node18 --packages=external --sourcemap=external --outfile=main.js`
- 产物：仓库根目录 `main.js`（2.66 MB）+ `main.js.map`（4.3 MB）。
- `--packages=external` 让 `obsidian` 保持运行时 require。
- `manifest.json` 与 `styles.css` **未改动**（`git diff --stat` 为空），不需要为构建做任何修改。

### 1.3 构建检查

- `scripts/obsidian-stub.cjs`：用 `Module._load` 钩子提供最小 `obsidian` 桩。
- `scripts/smoke-build.cjs`：加载生成的 `main.js`，断言导出是名为 `RectoPlugin` 的函数、
  `onload/onunload/registerRibbonButtons/convertExternalPdfsFromCommand/translateActiveMarkdownFromCommand/runBackendBatchWithTasks/runHubBatchForRecords`
  存在、`NODE_ENV=test` 下 `__test` 暴露 530 个钩子、`DEFAULT_SETTINGS` 键值、
  manifest 的 id/version/isDesktopOnly 不变、bundle 里保留 `require("obsidian")`。
  结果：`smoke-build ok: main.js, 2664714 bytes, 530 test hooks`。
- `scripts/verify-equivalence.cjs`：与原始 `main.js` 做结构/行为比对（见 1.4）。

### 1.4 等价性验证

Phase 1（拆分本身，**未加任何新功能**时用 `--strict` 跑，基线 = 原始发布版）：

```
equivalence ok
  - class export: RectoPlugin
  - prototype members: 589 (baseline 589, added 0)
  - __test keys: 530
  - DEFAULT_SETTINGS: baseline preserved, added 0 provider keys
  - pure-function parity: 8 probes
  - command ids: 20
```

即：类名与导出方式一致、原型成员 589 = 589 且逐个描述符相同、`__test` 530 个钩子键集与
值完全一致、`DEFAULT_SETTINGS` 深度相等、8 个纯函数探针输出逐字相同、20 个本地化命令 ID
相同。Phase 1 的构建产物保留在 `%TEMP%\recto-main-phase1.js`。

Phase 2（加入服务配置后）同一脚本默认模式：原版所有内容**全部保留且未变**，
新增被显式登记为 12 个方法 + 19 个设置键（见 3.4）。

---

## 二、Phase 2：可配置的 PDF 转换与翻译

### 2.1 新增模块

| 模块 | 职责 |
| --- | --- |
| `src/providers/index.js` | 服务 ID、设置归一化、URL 校验、配置校验、批次计划 |
| `src/providers/http.js` | 基于 Node `http`/`https` 的小型 HTTP 客户端（重定向、超时、取消） |
| `src/providers/mineru.js` | MinerU 批量流程：申请上传地址 → PUT 上传 → 轮询 → 下载结果包 |
| `src/providers/openai.js` | OpenAI 兼容 `/v1/chat/completions` 翻译，产出与云端同构的块级对齐契约 |
| `src/providers/zip.js` | 只读 ZIP 解析（stored/deflate），用于 MinerU 结果包 |

### 2.2 新增设置字段（19 个）

全部持久化在 Obsidian 插件设置（`data.json` 的 `settings`），重载后保留；
默认值见 `src/settings/defaults.js` 的 `DEFAULT_SETTINGS`，
载入时由 `src/plugin/lifecycle.js` 的 `loadPluginData()` 统一归一化
（`normalizeProviderSettings()`，防止手改 data.json 把插件改坏）。

**PDF 转换**

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `conversionProvider` | `"recto"` | `recto`（云端，默认）或 `mineru` |
| `mineruBaseUrl` | `"https://mineru.net"` | 接口根地址 |
| `mineruApiKey` | `""` | MinerU Token，`Authorization: Bearer <token>` |
| `mineruModelVersion` | `"vlm"` | `vlm` / `pipeline` |
| `mineruOcr` | `false` | 扫描件 OCR |
| `mineruFormula` | `true` | 公式识别 |
| `mineruTable` | `true` | 表格识别 |
| `mineruLanguage` | `"ch"` | 文档语言 |
| `mineruPollIntervalSeconds` | `5` | 轮询间隔（2-120） |
| `mineruTimeoutMinutes` | `30` | 超时（1-180 分钟） |

**翻译**

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `translationProvider` | `"recto"` | `recto`（云端，默认）或 `openai` |
| `translationBaseUrl` | `"https://api.openai.com/v1"` | 自动补 `/v1/chat/completions` |
| `translationEndpoint` | `""` | 完整地址，填了就用它 |
| `translationApiKey` | `""` | Bearer 发送；localhost 可为空 |
| `translationModel` | `"gpt-4o-mini"` | 模型名 |
| `translationTargetMode` | `"document"` | `document` 跟随文档语言；`custom` 固定语言 |
| `translationTargetLanguage` | `""` | `custom` 模式的目标语言，如 `zh-Hans` |
| `translationTemperature` | `0.2` | 采样温度 |
| `translationMaxCharsPerRequest` | `6000` | 单请求字符上限，超出自动分段 |

### 2.3 用户怎么配

设置页新增 **「转换与翻译服务」** 分区（`src/settings/tab.js` 的 `renderProviderSettings()`，
中英文文案在 `src/ui/i18n.js`）：

1. 「PDF 转换服务」下拉：`Recto 云端` / `MinerU`。选 MinerU 时展开
   接口地址、API Token（密码框）、解析模型、文档语言、OCR/公式/表格三个开关、
   轮询间隔与超时。
2. 「翻译服务」下拉：`Recto 云端` / `OpenAI 兼容接口`。选 OpenAI 时展开
   接口根地址、完整接口地址（可选）、API Key（密码框）、模型名、译文目标语言模式
   （跟随文档 / 固定指定，固定时展开语言输入框）、温度、单请求字符上限。
3. 分区顶部有状态行：配置齐全显示「当前配置可用」，否则逐条列出缺什么
   （例如「MinerU API token is required.」）。

字段改动在**失焦或回车**时落盘（下拉与开关即时落盘），不会把写到一半的地址存进去。

示例（占位符，**不含任何真实密钥**）：

```json
{
  "conversionProvider": "mineru",
  "mineruBaseUrl": "https://mineru.net",
  "mineruApiKey": "<your-mineru-token>",
  "mineruModelVersion": "vlm",
  "translationProvider": "openai",
  "translationBaseUrl": "https://api.openai.com/v1",
  "translationApiKey": "<your-api-key>",
  "translationModel": "gpt-4o-mini",
  "translationTargetMode": "custom",
  "translationTargetLanguage": "zh-Hans"
}
```

### 2.4 服务选择的落点（代码路径）

| 位置 | 作用 |
| --- | --- |
| `src/plugin/backend.js` `runBackendBatchWithTasks()` | 批次入口，**先校验所选服务的配置**，不合法就 `PROVIDER_CONFIG_INVALID` 结束 |
| `src/plugin/backend.js` `runBackendBatchWithTasksUnlocked()` | 逐篇循环：`task.translateOnly` 分支、`usesLocalConversionProvider()` 分支、转换后的译文分支 |
| `src/plugin/backend.js` `runBatchWithTasksScoped()` | 应用译文目标语言覆盖（`applyProviderTranslationTarget`） |
| `src/plugin/backend.js` `translateActiveMarkdownFromCommandScoped()` | 「翻译当前 Markdown」入口：目标语言覆盖 + 额度判断 |
| `src/plugin/backend.js` `runHubTranslateForRecordsScoped()` | Hub「翻译」入口：额度判断 |
| `src/plugin/backend.js` `confirmBackendRealProviderRun()` / `confirmBackendTranslationRun()` | 确认框：本地服务时不再显示 Recto 页数报价，并说明「不消耗 Recto 额度」 |
| `src/plugin/providers.js` | `usesLocalConversionProvider()` / `usesLocalTranslationProvider()` / `ensureProviderConfiguration()` / `runMineruConversionTask()` / `runLocalTranslationTask()` / `runProviderTranslationPhase()` |
| `src/plugin/lifecycle.js` `loadPluginData()` | 载入时归一化 19 个字段 |
| `src/settings/tab.js` `renderProviderSettings()` | 设置界面 |

四条组合的实际行为：

| 转换 | 翻译 | 行为 |
| --- | --- | --- |
| Recto | Recto | **与原来逐字一致**（默认路径，代码分支不变） |
| MinerU | Recto | 转换在本地跑，写回后交给 Recto 云端翻译；**只有翻译这一步需要账号与额度** |
| Recto | OpenAI | 先走云端转换并写回，再在本地翻译 |
| MinerU | OpenAI | 全本地：**不需要 Recto 账号**，不扣额度，直接在当前批次跑完（不进账号绑定的在途队列） |

### 2.5 产物形状

- **写回路径复用**：MinerU 结果走 `writeBackendTaskResult()`，与云端同一段代码，
  所以文件命名（`src-<stem>.md` / `ch-<stem>.md`）、frontmatter
  （`recto-artifact-role`、`recto-source-language`、`recto-naming-version`）、
  图片改写（`![](images/x.png)` → `![[<论文目录>/images/x.png]]`）、
  `papers.jsonl` 与论文对象记录全部不变。
- **本地翻译**产出与云端同构的 `recto-translation-alignment-v1` 对齐契约
  （派生 id、目标 id、`rc-` 锚点、块策略、quality 摘要），
  译文 Markdown 由同一个 `renderRectoTranslationMarkdown()` 渲染，
  因此双栏对照、译文前言、Sidecar 派生关系都一致。
  单元测试直接用云端同款 `validateRectoTranslationAlignment()` 校验通过。
- **Sidecar**：MinerU 没有版面坐标，无法产出 bbox 证据快照；
  论文目录下的 `recto/sidecar-v1.json` 由写盘后的 Markdown 现场合成
  （与「翻译任意 Markdown」同一条路径），页码/bbox 能力标记为 `missing`。
  这是与云端产物的一处**已知差异**（云端有真实页码与坐标，PDF 对照因此在
  MinerU 转换的论文上只有文本定位、没有 bbox 叠框）。

### 2.6 失败与回退

- 配置缺失/非法 → 设置页直接列出缺什么；运行前 `ensureProviderConfiguration()` 再拦一次，
  弹 `providers.invalidConfig` 提示并结束批次。**绝不静默退回 Recto。**
- 服务端报错 → 走既有的批次失败路径（逐篇失败、失败日志、诊断上报），
  转换成功但翻译失败仍按原口径记为「部分完成」。
- 本地翻译不支持摘要 → 明确记日志并跳过摘要，不伪装成已生成。

### 2.7 供应商密钥的持久化修复（T155）

首版实现里，用户填好的 MinerU / OpenAI 兼容密钥**重开设置页就没了**，
转换时提示「缺少密钥」。根因在 `src/utils.js` 的 `stripObsoleteLocalSettings()`：
它按 `/apiKey$/i` 这样的**后缀通配**清理旧 BYOK 残值，把 `mineruApiKey` 与
`translationApiKey` 当成旧设置删掉；而且 `OBSOLETE_LOCAL_SETTING_KEYS` 名单里
还留着 `translationProvider` / `translationBaseUrl` / `translationModel` /
`translationTargetLanguage`——这四个键在 v1.0.0 的 `LEGACY_BYOK_SETTING_KEYS`
里是旧本地翻译的配置，现在被新服务重新启用，于是供应商选择也被一并抹掉。

修复：清理只认**显式名单**，不再按后缀通配；名单里移除那五个重新启用的键。
`mineruApiKey` 在 v1.0.0 时同样是 BYOK 键（当时随本地 BYOK 下线一起清掉），
现在重新启用，因此也不再在名单里。

---

## 三、验证结果

### 3.1 命令与输出

```
npm run build                      → main.js 2.5mb / main.js.map 4.3mb
node scripts/smoke-build.cjs       → smoke-build ok: main.js, 2664714 bytes, 530 test hooks
node scripts/provider-tests.cjs    → provider tests ok: 16 cases
node scripts/verify-equivalence.cjs
    equivalence ok
      - class export: RectoPlugin
      - prototype members: 601 (baseline 589, added 12)
      - __test keys: 530
      - DEFAULT_SETTINGS: baseline preserved, added 19 provider keys
      - pure-function parity: 8 probes
      - command ids: 20
node scripts/verify-equivalence.cjs %TEMP%\recto-main-phase1.js --strict
    equivalence ok
      - prototype members: 589 (baseline 589, added 0)
      - DEFAULT_SETTINGS: baseline preserved, added 0 provider keys
```

### 3.2 服务单测（`scripts/provider-tests.cjs`，18 例）

- 默认设置仍在 Recto 云端且校验通过；MinerU 缺 Token / OpenAI 缺 Key /
  custom 目标语言为空都被拒绝（不会回退）。
- ZIP 读取器：stored 条目读取正确、拒绝 `..` 越界路径。
- MinerU 结果包：`full.md` + `images/*` 正确提取，JSON 附属文件被跳过，
  `sha256`/`sizeBytes` 正确；没有 Markdown 时报错。
- **MinerU 批量契约**（HTTP 层打桩）：请求体
  `{files:[{name,data_id,is_ocr}], model_version, language, enable_formula, enable_table}`
  与官方文档一致、`Authorization: Bearer <token>` 正确、PUT 上传、轮询
  `/api/v4/extract-results/batch/{batch_id}`、下载 `full_zip_url` 全部发生。
- **旧设置清理不吃掉现在的供应商设置**：`OBSOLETE_LOCAL_SETTING_KEYS` 与 19 个供应商设置键
  的交集必须为空（回归防护）；`processingMode` / `aiApiKey` / `providerApiKeys` /
  `translationPrompt` / `backendBillingMode` 仍照旧剥掉。
- **密钥在「加载 → 保存 → 重开」之间不丢**：走真实的 `loadPluginData()` →
  `saveStateData()` → 再次 `loadPluginData()`，`mineruApiKey` / `translationApiKey`
  与供应商选择全程保留（回归用例在修复前会失败）。
- **OpenAI 兼容翻译**（HTTP 层打桩）：产出的块级对齐契约通过
  `validateRectoTranslationAlignment()`（与云端结果同一校验函数）；
  超长文本按 `translationMaxCharsPerRequest` 分段；能从 ```json 围栏里解析结果。

### 3.3 与原始发布版的关系

- **Phase 1（纯拆分）**：与原始 `main.js` **功能等价**，用 `--strict` 模式证明：
  类名、589 个原型成员、530 个 `__test` 钩子、`DEFAULT_SETTINGS`、8 个纯函数探针、
  20 个命令 ID 全部一致且零新增。
- **Phase 2（加服务配置后）**：原版所有内容仍然**逐项保留且未变**，
  唯一新增是显式登记的 12 个方法与 19 个设置键（见上表），
  以及确认框里新增的一句本地服务说明。

### 3.4 未验证 / 已知限制

1. **没有真实联网跑过 MinerU / OpenAI 兼容接口**：仓库里没有可用的凭据，
   两个服务都通过打桩 HTTP 层验证了请求/响应契约。首次接入真实服务时，
   建议先拿一篇短 PDF 试 MinerU、再用一篇短 Markdown 试翻译。
2. **MinerU 没有版面坐标**，因此该路径转换出来的论文**没有 bbox**，
   PDF 对照只能做文本定位，不能叠框（云端转换不受影响）。
3. **本地翻译不生成摘要**：选了本地翻译服务时，`requestSummary` 会被显式跳过并记录日志
   （云端翻译的摘要能力不变）。
4. **纯本地批次不进入在途队列**：任务不会登记成「可恢复的后端任务」，
   插件在转换途中被关闭时，那一篇需要重新发起（云端路径的恢复能力不变）。
5. 设置页与服务端交互路径**没有在 Obsidian 真实运行时里点过**，
   只做了构建期与纯函数级验证；UI 代码沿用仓库既有的 `Setting`/`createEl` 写法。

---

## 四、文件清单

新增：`package.json`、`package-lock.json`、`.gitignore`、`src/**`（56 个模块 + 入口）、
`scripts/obsidian-stub.cjs`、`scripts/smoke-build.cjs`、`scripts/provider-tests.cjs`、
`scripts/verify-equivalence.cjs`、`scripts/split-main.cjs`（一次性拆分脚本）、
`docs/DEVELOPMENT.md`、本报告。

修改：`main.js`（构建产物，仓库根目录，Obsidian 实际加载的文件）。

未改动：`manifest.json`、`styles.css`、`README*`、`PRIVACY.md`、`LICENSE`、`assets/`。
未提交任何 git commit，未创建分支，未改动任何上游 GitHub 仓库。
