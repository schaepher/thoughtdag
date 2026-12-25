# AGENTS.md

ThoughtDAG：把 LLM 对话变成无限画布上可编辑的思维 DAG（节点=一轮问答，边=上下文流）。React 19 + Vite + TypeScript 前端，Express 代理后端。状态：活跃开发中的开放原型（github.com/chenxiachan/thoughtdag）。

## 常用命令

```bash
npm run dev      # Vite 前端 (默认 5173)
npm run server   # LLM 代理 server.mjs (端口 3001，前端默认指向它)
npm run build    # tsc -b && vite build
npm run smoke    # scripts/smoke.mjs 冒烟测试
npm run test:mobile  # 手机断点布局回归（需先 npm run dev）
npm run lint
```

需要 `.env`（见 `.env.example`）：至少一把 LLM key（`ZHIPU_API_KEY` 免费档 glm-4.5-flash，或 `DASHSCOPE_API_KEY` 付费）。

## 架构

- `server.mjs` — 唯一后端文件：Express 代理，用 Vercel AI SDK（`ai` + `@ai-sdk/openai-compatible` + `zhipu-ai-provider`）调 LLM；含 agentic 网页搜索 + 行内引用（搜索后保证有综合回答）。
- `src/store/` — zustand 全局状态；持久化用 idb-keyval（IndexedDB）。
- `src/components/` — 画布基于 `@xyflow/react`（React Flow）：`ThoughtNode`、`ThoughtEdgeView`、`SelectionToolbar`（圈选对齐，对齐前有确认提示）、`focus-panel/`。
- `src/lib/api.ts` — 前端到 server.mjs 的调用层。
- `runtime/sessions-atlas.cjs` — Session Atlas 的一次性快照：遍历启用的文件根目录和 DSH 持久会话，按内容识别 runner，16 KB 首读（识别失败才 256 KB）、按 root+rel+size+mtime 缓存，并发受限；`/api/sessions/atlas` 返回 `{ snapshotId, cards }`，`/events` 推送单文件变化。`src/lib/atlas/discover.ts` 优先用它，失败才回退桌面桥接逐文件扫描。
- 导入的节点只保存工具摘要 `toolSummary` / `toolTokenCount` / `toolDetailsDeferred`，不保存每次工具附件和成功轨迹全文；打开节点时由 `src/lib/atlas/tool-details.ts` 按 runner 单流读取原会话补齐。子代理分支用 `agentSession.sessionId` 指向子会话文件，过程旁白保存在 `processTexts`。
- `src/i18n/` — 中英双语。
- Markdown 渲染：react-markdown + KaTeX + highlight.js；PDF 附件用 pdfjs-dist。

## 约定

- 布局必须遵守箭头（上下文流）顺序，同一对话链节点竖向对齐——这是用户明确要求过的行为，改布局逻辑时不要破坏。
- 与用户交流用中文；代码标识符和注释保持英文。
- UI 文案（i18n、tooltip、toast、placeholder）不出现第三方品牌名。功能性标识除外：环境变量名、导入格式的身份（如 ChatGPT 导出文件）、实际数据源（arXiv、Semantic Scholar）。举例、推荐、宣传式的品牌提及一律用通称（"外部 OCR 工具""其他助手"）或扩展名（.docx）替代。

## 手机适配

- 断点 767px；样式用 `max-md:` / CSS media query，需要 JS 分支时用 `useIsMobile`（`src/lib/use-mobile.ts`）。定位卡片时用 `phoneNodeZoom`，避免 520px 宽的节点在手机视口溢出。
- 画布工具栏在手机端变成底部 dock，节点面板是全屏 sheet，选中节点时底部出现「详情 / 更多」操作条（右键菜单的手机替代）；触屏长按选字用 `useTouchTextSelection`。
- 手机改动不影响桌面布局：新增手机样式优先放在 `src/index.css` 的手机媒体查询或带 `max-md:` 的类里；`npm run test:mobile` 同时验证 390/360 两种宽度与桌面布局。
