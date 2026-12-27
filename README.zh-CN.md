# Eevee

[English](README.md) | **简体中文**

Eevee 是一个陪你长期工作的个人智能体，它基于 [Pi Durable](https://github.com/earendil-works/pi) 构建。

## 快速开始

[独立发行版](https://github.com/ming-kang/Eevee/releases/latest)自带 Node.js，安装不需要 npm 或管理员权限。

> **之前用 npm 安装过？** 先用 `ev stop` 停止旧版，再执行 `npm uninstall -g @astralyn/eevee`。[早期版本的数据不兼容](CHANGELOG.md)，请在首次启动新版前备份原有数据，并使用全新的 `EEVEE_HOME` 和浏览器站点数据。

**Windows x64 · PowerShell**

```powershell
iex ([Net.WebClient]::new().DownloadString('https://github.com/ming-kang/Eevee/releases/latest/download/install.ps1'))
```

**macOS 或 Linux（glibc）· x64 / arm64**

```sh
curl -fsSL https://github.com/ming-kang/Eevee/releases/latest/download/install.sh | sh
```

安装后，打开新终端运行 `ev`。如需自定义安装位置，可在安装前设置 `EEVEE_INSTALL_DIR` 指定专用目录，或设置 `EEVEE_NO_MODIFY_PATH=1` 自行管理 PATH。

Engine 启动时及之后每六小时会检查更新，兼容的新版本只下载发生变化的部分。正在运行的 Engine 不会被打断，下次启动才切换版本。若要关闭后台更新，请在启动 Engine 前设置 `EEVEE_NO_AUTO_UPDATE=1`。

### 常用命令

| 命令 | 用途 |
| --- | --- |
| `ev` 或 `ev start` | 启动 Eevee 并打开浏览器 |
| `ev open` | 打开 Web 界面 |
| `ev status` | 查看运行状态，支持 `--json` |
| `ev logs -f` | 实时查看日志 |
| `ev restart` | 重启 Eevee，加 `--open` 可同时打开浏览器 |
| `ev doctor` | 诊断本地环境问题 |
| `ev update` | 安装更新，下次启动生效；`ev update --check` 只检查不安装 |
| `ev stop` | 停止 Eevee |

### 卸载

为每个数据目录分别执行 `ev stop`，删除专用安装目录，并从 PATH 或 shell 配置中移除对应的 `bin` 路径。默认安装目录是 Windows 的 `%LOCALAPPDATA%\Eevee` 或 macOS / Linux 的 `~/.local/share/eevee`。保留 `EEVEE_HOME`（默认 `~/.eevee`）即可保留用户数据。

## 开发

需要 Node.js 26 或更高版本。

```bash
git clone https://github.com/ming-kang/Eevee.git
cd Eevee
npm install --ignore-scripts
npm run build          # 构建 Eevee
npm run check          # 运行检查和测试
npm run dev -- status  # 从源码运行 CLI
npm run dev:web        # 启动 Web 开发服务器
```

调试时可用 `ev start --foreground` 在前台运行 Engine，默认使用 `~/.eevee`，可通过 `EEVEE_HOME` 指定其他目录。

## 文档

- [发布](docs/releases.md)：自动更新的兼容边界、发布签名与故障处理
- [设计](DESIGN.md)：愿景、原则与核心概念
- [架构](docs/architecture.md)：项目结构、依赖边界与构建方式

## License

[MIT](LICENSE)
