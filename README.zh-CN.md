# Eevee

[English](README.md) | **简体中文**

Eevee 是一个陪你长期工作的个人智能体，它基于 [Pi Durable](https://github.com/earendil-works/pi) 构建。

## 快速开始

**Windows**

```powershell
iex ([Net.WebClient]::new().DownloadString('https://github.com/ming-kang/Eevee/releases/latest/download/install.ps1'))
```

**macOS / Linux**

```sh
curl -fsSL https://github.com/ming-kang/Eevee/releases/latest/download/install.sh | sh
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
| `ev update` | 安装更新，下次启动生效；`ev update --check` 只检查不安装 |
| `ev stop` | 停止 Eevee |

## License

[MIT](LICENSE)
