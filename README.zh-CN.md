# Eevee

[English](README.md) | **简体中文**

Eevee 是一个陪你长期工作的个人智能体。每个项目里，你只和 Router 对话。它负责安排 Worker、核查报告，再把成果带回对话。

比如，把论文初稿交给 Eevee，对照原始数据检查图表、修复排版。你可以先去休息，也可以从文档和报告里选取几处原文，写好批注一次发给 Router。需要你决定的问题就在对话里回答。想看进展、追溯某个疑点的依据或停止工作，打开黑板就好。第二天改了图，直接请 Router 再核对一遍。

Eevee 基于 [Pi Durable](https://github.com/earendil-works/pi) 构建。

## 快速开始

需要 Node.js 26 或更高版本：

```bash
npm install -g @astralyn/eevee --ignore-scripts
ev
```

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
