# Recto 开发指南（源码结构、构建与可配置服务）

本仓库的 `main.js` 现在是**构建产物**。请不要直接改 `main.js`——改 `src/`，然后重新构建。

- 源码入口：`src/main.js`
- 构建产物：`main.js`（仓库根目录，Obsidian 实际加载的文件）
- 源映射：`main.js.map`（构建时生成，不入库）

---

## 1. 构建

```sh
npm install          # 只需要一次
npm run build        # 生成 main.js 与 main.js.map
npm run build:watch  # 监听 src/，改完自动重建
```

`npm run build` 等价于：

```sh
esbuild src/main.js --bundle --format=cjs --platform=node --target=node18 --packages=external --sourcemap=external --outfile=main.js
```

要点：

- `--format=cjs` + `src/main.js` 直接 `module.exports = require("./plugin").RectoPlugin;`
  是为了让导出对象的 `name` 保持 `RectoPlugin`（Obsidian 与冒烟测试都检查这一点）。
- `--packages=external` 让 `obsidian` 保持为运行时 `require`，不被打进包里。
- `manifest.json` 与 `styles.css` **不参与构建**，保持原样即可。

### 校验

```sh
npm run check        # 冒烟测试：用桩替换 obsidian，加载 main.js，检查导出与注册面
npm test             # 提供方单测 + 冒烟测试
npm run verify       # 构建 + 冒烟测试 + 提供方单测
npm run verify:equivalence        # 与原始 main.js 做结构比对（允许已登记的新增）
npm run verify:equivalence:strict # 严格模式：禁止任何新增
```

`scripts/verify-equivalence.cjs` 会依次比对：插件类名、原型成员、`__test` 测试钩子、
`DEFAULT_SETTINGS`、8 个纯函数探针、20 个本地化命令 ID。基线按以下顺序解析：

1. 环境变量 `RECTO_BASELINE_MAIN`
2. `%TEMP%\recto-main-original.js`
3. `git show HEAD:main.js`

---

## 2. 源码结构

`src/` 按功能分层。括号里是原 `main.js` 中的行号区间（`scripts/split-main.cjs` 里
有一张完整的对照表）。

### 顶层模块

| 模块 | 原 main.js 行号 | 职责 |
| --- | --- | --- |
| `src/main.js` | — | 构建入口，导出插件类 |
| `src/runtime.js` | 1-69 | Obsidian / Node 运行时引用、异步上下文 |
| `src/ui/i18n.js` | 71-2977 | 界面语言包、Notice、通知批处理 |
| `src/net/http.js` | 2979-3213 | 原生 HTTP、宿主网络能力、哈希 |
| `src/settings/defaults.js` | 3215-3518 | 常量、默认设置、引导流程状态 |
| `src/reader/theme.js` | 3520-3627 | 阅读主题、宽度、行高、字体预设 |
| `src/reader/editor-extensions.js` | 3628-4241 | CodeMirror 装饰、锚点、图片尺寸 |
| `src/ui/brand.js` | 4242-4390 | 品牌信息、图标、侧边栏定义 |
| `src/utils.js` | 4391-4705 | 前言、文件名、Zotero 路径、设置工具 |
| `src/backend/model.js` | 4709-4783 | 后端任务字段、文档语言、处理阶段 |
| `src/document/metadata.js` | 4785-5090 | 文档身份、语言、前言、格式基线 |
| `src/document/alignment.js` | 5094-5480 | 段落对齐、对照会话、译文目标 |
| `src/document/markdown.js` | 5482-6107 | Markdown 分块、Sidecar、PDF 映射、图片几何 |
| `src/translation/validation.js` | 6113-6816 | 译文渲染、块级对齐校验、公式回退 |
| `src/backend/tasks.js` | 6818-7160 | 在途任务、偏好、套餐、额度展示 |
| `src/update.js` | 7171-7462 | 自更新决策、清单、发行包下载 |
| `src/account.js` | 7471-7628 | 账号、额度、结算、登录态 |
| `src/backend/client.js` | 7632-7776 | 后端 JSON 与 multipart 请求 |
| `src/diagnostics.js` | 7778-8258 | 诊断、宿主探测、公开错误、重试 |
| `src/zotero/metadata.js` | 8264-8730 | Zotero 元数据、分类树 |
| `src/hub/model.js` | 8736-9577 | Hub 过滤、条目、笔记存储、排序 |
| `src/hub/progress.js` | 9583-9907 | 批次进度、Hub 选择、队列展示 |
| `src/library/paths.js` | 9909-10300 | 论文路径、文件命名、记录、阅读位置 |
| `src/library/public-api.js` | 10309-10526 | 对外扩展 API、库变更事件 |
| `src/library/naming.js` | 10532-10832 | 论文命名模板、stem、重命名计划 |
| `src/library/citations.js` | 10839-11562 | 引用样式、参考文献、BibTeX/RIS |
| `src/library/notes.js` | 11567-11750 | 笔记引用、稿件、参考文献输出 |
| `src/zotero/database.js` | 11752-12305 | Zotero 本地 API、SQLite 元数据、PDF 选择 |
| `src/library/intake.js` | 12311-13064 | 论文接入、DOI/arXiv 解析、浏览器交接 |
| `src/zotero/intake.js` | 13069-13370 | Zotero 接入、Agent 请求、进度 |
| `src/library/setup.js` | 13383-13621 | 安装状态、Zotero 候选、已导入 PDF |
| `src/library/external.js` | 13638-13792 | 库外 PDF 输出目录、stem、去重记录 |
| `src/reader/outline.js` | 13798-13944 | 大纲、笔记模板、语言识别 |
| `src/reader/compare.js` | 13949-15750 | 双栏 / PDF 对照、阅读操作、选区、导航 |
| `src/hub/pane.js` | 28504-28624 | Hub 面板尺寸与拖拽 |
| `src/ui/confetti.js` | 28628-29161 | 品牌彩带、Hub 视图工厂钩子 |
| `src/views/hub.js` | 29165-32290 | Hub 视图、分类选择器、列表 / 详情 UI |
| `src/tours.js` | 32301-34394 | 引导、Hub、转换、阅读导览 |
| `src/modals.js` | 34395-36236 | 决策、账号、反馈、Zotero、重命名等弹窗 |
| `src/tasks/ui.js` | 36251-36981 | 任务进度、反馈面板、状态栏进度 |
| `src/settings/tab.js` | 36991-38309 | 设置页与全部设置分区 |
| `src/sleep.js` | 38311-38327 | 可中断的 sleep |
| `src/testing.js` | 38328-38710 | Node 测试钩子 `RectoPlugin.__test` |

### 插件类（`src/plugin/`）

`src/plugin/index.js` 定义 `class RectoPlugin extends obsidian.Plugin`，再把下列
「方法 mixin」贴到原型上。每个 mixin 就是一个普通对象，键名即方法名。

| 模块 | 方法数 | 职责 |
| --- | --- | --- |
| `src/plugin/lifecycle.js` | 121 | 加载 / 卸载、设置读写与迁移、在途任务恢复、自更新、诊断 |
| `src/plugin/readers.js` | 123 | 阅读视图、双栏对照、PDF 对照、笔记、选中工具栏 |
| `src/plugin/sources.js` | 65 | Zotero 同步与导入命令、库外 PDF 命令、转换记录 |
| `src/plugin/intake.js` | 88 | 论文接入（DOI / arXiv）、Agent 请求、浏览器扩展交接 |
| `src/plugin/hub.js` | 77 | Hub 视图装配、选择、批量操作入口 |
| `src/plugin/backend.js` | 62 | 后端任务创建、上传、轮询、结果写回、译文阶段、批次执行 |
| `src/plugin/library.js` | 52 | 论文库路径、stem 分配、论文对象、摘要、`papers.jsonl` 索引 |
| `src/plugin/providers.js` | 12 | **新增**：服务选择、MinerU 转换、本地翻译执行 |

### 服务提供方（`src/providers/`）

| 模块 | 职责 |
| --- | --- |
| `src/providers/index.js` | 提供方 ID、设置归一化、URL 校验、配置校验、批次计划 |
| `src/providers/http.js` | 基于 Node `http`/`https` 的小型 HTTP 客户端 |
| `src/providers/mineru.js` | MinerU 批量接口：申请上传地址 → 上传 → 轮询 → 下载结果包 |
| `src/providers/openai.js` | OpenAI 兼容 `/v1/chat/completions` 翻译，并产出与云端一致的块级对齐契约 |
| `src/providers/zip.js` | 只读 ZIP 解析（stored / deflate），用于 MinerU 结果包 |

---

## 3. 可配置的服务

设置页新增 **「转换与翻译服务」** 分区（`src/settings/tab.js` 的 `renderProviderSettings`）。
所有字段都存在 Obsidian 的插件设置里（`data.json` 的 `settings`），随插件一起保存，
重载后依然有效。

### 3.1 PDF 转换服务

`conversionProvider`：

- `recto`（默认）——原来的 Recto 云端转换，行为与之前完全一致。
- `mineru`——直接调用 MinerU 接口，不经过 Recto 后端。

选择 `mineru` 时才会用到下面这些字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `mineruBaseUrl` | `https://mineru.net` | 接口根地址，必须是 http/https |
| `mineruApiKey` | 空 | MinerU Token，以 `Authorization: Bearer <token>` 发送。**留空即不可用** |
| `mineruModelVersion` | `vlm` | `vlm` 或 `pipeline` |
| `mineruOcr` | `false` | 扫描件需要 OCR |
| `mineruFormula` | `true` | 公式转 LaTeX |
| `mineruTable` | `true` | 表格转 Markdown 表格 |
| `mineruLanguage` | `ch` | 原文主要语言 |
| `mineruPollIntervalSeconds` | `5` | 轮询间隔（2–120 秒） |
| `mineruTimeoutMinutes` | `30` | 超时（1–180 分钟） |

调用流程（对应 MinerU 官方批量接口）：

1. `POST {baseUrl}/api/v4/file-urls/batch` → 拿到 `batch_id` 与上传地址
2. `PUT` PDF 字节到上传地址（上传完成后自动开始解析）
3. `GET {baseUrl}/api/v4/extract-results/batch/{batch_id}` → 轮询到 `done`
4. 下载 `full_zip_url`，解包出 `full.md` 与 `images/*`

写回仍然走云端同一段代码，所以**文件名、frontmatter、图片 wikilink、论文库记录、
`papers.jsonl` 都不变**。MinerU 没有版面坐标，因此论文的 `recto/sidecar-v1.json`
由落盘的 Markdown 现场合成（与「翻译任意 Markdown」同一条路径），页码 / bbox 能力
标记为 `missing`。

### 3.2 翻译服务

`translationProvider`：

- `recto`（默认）——原来的 Recto 云端翻译，消耗 Recto 额度。
- `openai`——任意 OpenAI 兼容的 `/v1/chat/completions`（OpenAI、DeepSeek、Ollama、
  one-api 等）。

选择 `openai` 时才会用到下面这些字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `translationBaseUrl` | `https://api.openai.com/v1` | 根地址，插件自动补 `/v1/chat/completions` |
| `translationEndpoint` | 空 | 完整地址；填了就用它，不再推导 |
| `translationApiKey` | 空 | 以 Bearer 方式发送；`localhost` 地址可不填 |
| `translationModel` | `gpt-4o-mini` | 模型名 |
| `translationTargetMode` | `document` | `document` 跟随文档语言设置；`custom` 固定语言 |
| `translationTargetLanguage` | 空 | `custom` 模式下的目标语言，例如 `zh-Hans` |
| `translationTemperature` | `0.2` | 采样温度 |
| `translationMaxCharsPerRequest` | `6000` | 单次请求字符上限，超出自动分段 |

翻译流程：插件把 Sidecar 切成块级片段（沿用 `src/translation/validation.js` 的
`getRectoTranslationSourceSegments`），按字符数分段请求模型，再用
`renderRectoTranslationMarkdown` 渲染出与 Recto 云端**完全同构**的对齐契约
（`recto-translation-alignment-v1`），最后走同一条写回路径。因此双栏对照、
译文文件命名、`recto-translation-language` 前言、Sidecar 里的派生关系全部保持一致。

### 3.3 失败与回退规则

- **绝不静默回退。** 选中的服务配置不全时，设置页直接列出缺什么；真正执行前
  `ensureProviderConfiguration()` 会再拦一次并弹出提示（`providers.invalidConfig`），
  批次以 `PROVIDER_CONFIG_INVALID` 结束，不会改用 Recto 云端。
- 本地服务不消耗 Recto 额度：走本地翻译时不再做额度校验（`translationUsesRectoCredits()`）。
- **整批都跑在本地服务上时不需要 Recto 账号**：批次不再走账号绑定的在途队列，
  直接在当前批次里执行完（`fullyLocalBatch`）。混用（本地转换 + Recto 翻译，
  或 Recto 转换 + 本地翻译）时仍走原有队列，账号只对真正走 Recto 的那一步是必需的。
- 只翻译的批次与「转换后翻译」的两段计费口径不变——云端翻译仍然单独扣费。

### 3.4 示例（占位符，**不要写真实密钥**）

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

---

## 4. 提交前自检

```sh
npm run verify                      # 构建 + 冒烟 + 单测
npm run verify:equivalence          # 与原始 main.js 结构比对
git diff --stat manifest.json styles.css   # 这两个文件不应该有改动
```
