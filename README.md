<p align="center">
  <img src="assets/nekomi.png" width="94" alt="">
</p>

<h1 align="center">NekomiMusicPlayer</h1>

<p align="center">一边听歌，一边翻自己的唱片架。适用于 Windows x64 的本地音乐播放器。</p>

![简洁模式下的专辑封面、同步歌词和歌曲列表](docs/screenshots/simple.png)

打开一个音乐文件夹就能听。用简洁模式选下一首，或切到完整模式整理专辑、制作歌单、收藏某一句歌词。切换时音乐继续播放。

> **v0.1.0 早期测试版** · 功能仍在开发，可能遇到崩溃或数据保存异常。建议先备份存档，用少量歌曲试用。

## 下载与上手

在本仓库的 **Releases** 找到标有 **Pre-release** 的 **v0.1.0**，展开 **Assets**。[发行说明](CHANGELOG.md)列出了文件名、升级步骤和校验方法。

1. 下载便携版 EXE 直接打开。需要独立启动器时，下载完整 ZIP 并解压到同一目录。
2. 拖入音频文件或音乐文件夹，点击歌曲播放。点封面进入歌词页。
3. 点右上角 **简洁模式**，或按 **Ctrl+Shift+M**。从右侧的 **＋** 添加音乐，通过 **…** 访问更多功能。再次点击 **完整模式** 即可返回。

桌宠和迷你窗都才刚起步，功能和交互还不完善，当前版本仅供体验。

关闭窗口默认收进系统托盘。要彻底退出，请右键托盘图标选择退出。

## 两种界面，一份曲库

| 简洁模式 · 暮色 | 完整模式 · 曲库 |
| --- | --- |
| ![深色主题](docs/screenshots/night.png) | ![完整模式](docs/screenshots/library.png) |
| 歌曲、喜欢、最近和歌单随手切换。 | 按艺人、专辑和文件夹浏览，也可以创建智能歌单。 |

| 沉浸歌词 | 音乐星图 |
| --- | --- |
| ![沉浸歌词](docs/screenshots/lyrics.png) | ![音乐星图](docs/screenshots/atlas.png) |
| 支持 LRC 和 TTML，可校时、查看译文、收藏喜欢的片段。 | 从一张专辑出发，沿相近的声音生成一段有时长的听歌旅程。 |

<details>
<summary>查看未开始播放时的简洁界面</summary>

![简洁模式的猫咪与湖面插画](docs/screenshots/idle.png)
</details>

截图使用演示曲库。程序不附带歌曲。

## 键盘操作

| 按键 | 功能 |
| --- | --- |
| Ctrl+Shift+M | 切换简洁和完整模式 |
| Ctrl+F / Ctrl+K | 搜索当前列表 / 全局查找 |
| Ctrl+Q | 打开或收起队列 |
| Ctrl+L / Ctrl+I | 歌词 / 沉浸播放 |
| Ctrl+D | 创建声音书签 |
| Ctrl+G | 打开音乐星图 |

## 数据与隐私

本地播放无需账号。新用户默认关闭自动联网补全。主动搜索或开启自动补全后，音乐服务会收到相应的查询。可选聊天使用自行配置的服务，聊天和相关上下文会发给该服务。

便携版也会在本机保存数据。新安装使用 `%APPDATA%\NekomiMusicPlayer`。升级前请退出旧版并备份旧目录。如果尚未建立新存档，程序会沿用 `%APPDATA%\an-player` 或 `%APPDATA%\AnPlayer`。保留旧版存储键与主题格式是为了兼容已有数据。请勿同时启动两个版本。

报告问题时请附上系统版本、播放器版本、界面模式和复现步骤。请遮住真实文件路径、聊天内容和 API 密钥，无需提交整个存档。

## 从源码运行

推荐使用 Windows x64、Node.js 24 LTS 与 npm。在项目根目录打开 PowerShell。

```powershell
npm ci
npm run setup:runtime
npm start
```

首次安装需要下载 Electron。图标、背景和桌宠已随源码提供。仅在重新生成美术资源时才需要运行 `npm ci --prefix tools/art` 和 `npm run build --prefix tools/art`。

### 检查和打包

```powershell
npm run verify
npm run check:upgrade
npm run check:playback
npm run check:smart-lyrics
npm run dist
npm run check:package
npm run release
```

- `npm run verify` 用于不启动播放器的源码检查。升级测试通过三个隔离会话验证旧歌单、音量和简洁模式偏好。播放与歌词测试使用临时存档和测试音频。
- `npm run dist` 生成 Windows x64 便携程序。`npm run release` 还需要 Go 1.24 或以上版本，用于编译可选启动器并生成完整包、源码归档和 SHA-256 清单。默认输出到 `dist/`，不会自动发布。
- 仅生成源码包可运行 `npm run source`。不要把个人音乐目录、测试存档或 API 配置放进发布目录。

要验证打包后的程序，可以把 Windows ZIP 解压到空文件夹，让启动器自动寻找同目录的便携程序。在源码目录执行下面的命令，把路径替换成解压目录下的主程序路径。

```powershell
node tools/dev/verify-playback-extras.mjs ".\dist\NekomiMusicPlayer-0.1.0.exe" --auto-launcher
```

## 开源许可

项目使用 [MIT 许可](LICENSE)。第三方库和运行时许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
