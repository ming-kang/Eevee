# Eevee

[English](README.md) | **简体中文**

Eevee 是一个主动型智能体。你和 Router 讨论目标，Worker 在后台处理耗时的任务。Eevee 只在需要你做决定时打扰你。

Eevee 基于 [Pi Durable](https://github.com/earendil-works/pi) 构建。

## 特性

- **协作**：一张任务单（Ticket）可以交给多位 Worker 并行处理。每位 Worker 只接受一次委托，遇到疑问时可以等 Router 答复后接着做。提交报告后，会话就结束了。需要补做时，Router 会在原任务单上另请一位 Worker。
- **进展**：Router 维护任务单上的待办清单。黑板按分工列出正在工作的 Worker 和各自的进展。选中一位正在工作的 Worker，就能查看日志，发送指令、截图或文件。你可以单独叫停它，也可以停止整项工作和相关后台服务。
- **报告**：按编号和简介找到报告，打开原文，查看改动文件。Router 逐份审阅报告，写下结论和简介。以后修改简介，审阅结论和原文都不受影响。要求变了，基于旧要求的报告会有标记。Worker 可以根据报告编号查阅当时的对话、工具调用和输出。需要独立验证时，Router 可以让新 Worker 只查看自己的记录和进展。
- **验收**：你或 Router 核对整项工作后，可以从通过审阅的报告中选择验收依据。以后接着做，仍能在时间线里查看历次验收结论和当时采用的原文。
- **今日**：每天一页大纲，随手记下想法和待办，挑一条和 Router 展开讨论。
- **回忆**：Router 可以检索过往交流、查阅原话。在设置中选择 Dreamer 模型，即可在后台按话题整理经历，让不重要的细节逐渐淡出上下文。
- **项目**：把相关的工作目录、对话和今日大纲放在同一个项目里。在项目设置中填写项目记忆，让 Router 和 Worker 共享项目约定。
- **模型**：为 Router 和 Worker 分别选择模型。每次委托都可以为 Worker 指定模型配置。
- **扩展**：通过 MCP 连接常用工具和服务，用技能（Skills）复用日常工作流程。

## 快速开始

需要 Node.js 26 或更高版本。

```bash
npm install -g @astralyn/eevee --ignore-scripts
ev
```

在浏览器中创建项目，选择工作目录，然后在设置中配置模型。试着问 Router：

> 我想了解这个项目是怎么启动的，应该从哪些文件读起？

### 常用命令

| 命令 | 用途 |
| --- | --- |
| `ev` 或 `ev start` | 启动 Eevee 并打开浏览器 |
| `ev open` | 打开 Web 界面 |
| `ev status` | 查看运行状态，支持 `--json` |
| `ev logs -f` | 实时查看日志 |
| `ev restart` | 重启 Eevee，加 `--open` 可同时打开浏览器 |
| `ev doctor` | 诊断本地环境问题 |
| `ev update` | 更新 Eevee，用 `ev update --check` 检查可用更新 |
| `ev stop` | 停止 Eevee |

## 开发

```bash
git clone https://github.com/ming-kang/Eevee.git
cd Eevee
npm install --ignore-scripts
npm run build          # 构建 Eevee
npm run check          # 运行检查和测试
npm run dev -- status  # 从源码运行 CLI
npm run dev:web        # 启动 Web 开发服务器
```

调试时可用 `ev start --foreground` 在前台运行 Engine。数据默认保存在 `~/.eevee`，可通过 `EEVEE_HOME` 指定其他目录。

## 文档

- [设计](DESIGN.md)：愿景、原则与核心概念
- [架构](docs/architecture.md)：项目结构、依赖边界与构建方式

## License

[MIT](LICENSE)
