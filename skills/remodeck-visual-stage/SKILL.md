---
name: remodeck-visual-stage
description: Render rich interactive visual cards, dashboards, SVG charts, tables, media previews (video/audio/image), action panels, and sandboxed HTML canvases directly inside RemoDeck threads and the Chief-of-Staff Visual Stage (展台) using `ac-view` JSON code fences. Use whenever presenting metrics, comparisons, telemetry, multimedia outputs, or custom interactive previews in RemoDeck.
---

# RemoDeck 统一视觉展台（remodeck-visual-stage）

在 RemoDeck 对话与总管指挥台中，当回复包含指标对比、趋势分布、结构化榜单、生成的音视频/图片预览或自定义交互画布时，可在 Markdown 正文中附上 ` ```ac-view ` JSON 代码块。RemoDeck 前端会自动将其渲染为可视化交互卡片，并同步收录进**「展台」**抽屉方便集中查阅。

## 语法规范

输出标准单对象 JSON，支持单组件直出或通过 `blocks` 数组组合多组件复合看板（严禁在 JSON 内写注释或尾逗号）：

```markdown
```ac-view
{
  "title": "看板主标题",
  "subtitle": "可选时间窗口或数据口径说明",
  "blocks": [
    {
      "type": "metrics",
      "items": [
        { "label": "核心指标", "value": "4,164", "delta": "+18%", "tone": "good", "hint": "补充说明" }
      ]
    },
    {
      "type": "chart",
      "chartType": "hbar",
      "heading": "排行对比（支持 donut | hbar | line）",
      "unit": " 次",
      "items": [
        { "label": "发送指令", "value": 1850 },
        { "label": "切换会话", "value": 612 }
      ]
    }
  ]
}
```
```

## 支持的 7 类通用原语（`type`）

1. **`metrics`（指标卡网格）**：`items: [{ label, value, unit?, delta?, hint?, tone?: "good" | "warn" | "urgent" | "accent" }]`。
2. **`chart`（矢量 SVG 图表）**：`chartType: "donut" | "hbar" | "line"`，`heading?`，`unit?`，`items: [{ label, value, color? }]`。
3. **`table`（对齐数据表）**：`heading?`，`columns: ["列1", "列2"]`，`rows: [["值1", "值2"]]`。
4. **`media`（本地工作区音视频/图片直览）**：`items: [{ kind: "video" | "audio" | "image", title, path: "相对或绝对路径", cwd: "项目根目录" }]`（自动走 RemoDeck 安全文件预览流，视频支持按需压缩流式播放）。
5. **`files`（源码与文档交互预览卡）**：`heading?`，`items: [{ path: "相对路径#L行号", cwd?: "项目根目录", label?, detail?, badge?: "已修改" | "#L42", tone?: "good" | "accent" }]`（点击卡片直接弹出本地源码预览并定位到行，替代纯文本文件列表罗列）。
6. **`panel`（快捷追问/派单动作面板）**：`heading?`，`description?`，`actions: [{ label, prompt, primary?: true }]`。
7. **`html`（零源沙箱自定义画布）**：`heading?`，`height?: 320`，`html: "<!doctype html>..."`（运行于 `sandbox="allow-scripts"` 零权限沙箱 iframe，适合自定义 SVG/Canvas 动效或特殊布局预览）。
