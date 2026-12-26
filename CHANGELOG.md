# NekomiMusicPlayer v0.1.0

本次从 AnPlayer 更名为 NekomiMusicPlayer，面向 Windows x64 发布。

## 界面与曲库

- 歌曲和专辑列表将未知艺人排在后面，最近播放保留时间顺序。
- Windows 11 主窗口边框跟随主题底色，桌宠隐藏系统边框。系统限制 PowerShell 时会保留默认边框。

## 开始使用

下载 `NekomiMusicPlayer-0.1.0-win-x64.zip`，解压后运行 `NekomiMusicPlayer-0.1.0.exe`。只需要播放器时也可以单独下载这个 EXE。两个版本使用同一份本机存档。可选启动器与主程序放在同一个目录。

发行文件未签名。可用 PowerShell 运行 `Get-FileHash .\NekomiMusicPlayer-0.1.0-win-x64.zip -Algorithm SHA256`，与同一版本的 `SHA256SUMS.txt` 比对。

## 值得一试

- 按 **Ctrl+Shift+M** 切换简洁模式。左侧保留封面、当前歌词和播放控件，右侧切换歌曲、喜欢、最近和歌单。再次打开会记住你的选择。
- 点击封面看歌词，用 **Ctrl+Q** 展开队列。切换界面保留正在播放的音源、进度和曲序。
- 统一主窗口、列表、设置与深浅色主题的间距和选中状态。侧栏收起后，左下角只保留设置。
- 调整沉浸歌词的进入与高亮显示，移除多余的横线。更新了应用图标和空闲封面。桌宠和迷你窗刚开始做，还有不少地方没弄好。
- 更新 Electron 运行时，修复本地音频在新版内核下频谱无信号的问题。新用户默认关闭自动联网补全。

## 从旧版升级

先在托盘退出旧版并备份存档。没有新版存档时，程序会优先沿用旧目录 `%APPDATA%\an-player` 或 `%APPDATA%\AnPlayer`，保留曲库、歌单与偏好。请勿同时运行新旧版。若要回退，请先关闭新版，用备份恢复旧版存档。

源码归档见 `NekomiMusicPlayer-0.1.0-source.zip`。本版不含音乐、网络服务账号或 API 密钥。

## 报告问题

请在 GitHub Issues 中选择「问题反馈」，写明 v0.1.0、Windows 版本、启动方式、复现步骤、预期和实际结果。请遮盖个人路径、聊天内容和 API 密钥。
