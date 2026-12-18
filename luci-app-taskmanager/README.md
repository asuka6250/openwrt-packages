# luci-app-taskmanager

[![Release](https://img.shields.io/github/v/release/nuo12138/luci-app-taskmanager?label=Release)](https://github.com/nuo12138/luci-app-taskmanager/releases)
[![Build & Release](https://github.com/nuo12138/luci-app-taskmanager/actions/workflows/release.yml/badge.svg)](https://github.com/nuo12138/luci-app-taskmanager/actions/workflows/release.yml)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](https://www.apache.org/licenses/LICENSE-2.0)

仿 **Windows 11 任务管理器** 风格的 OpenWrt 24.10 / 25.x / ImmortalWrt LuCI 实时监控插件。

采用 OpenWrt 原生 **ucode (`rpcd-mod-ucode`) + LuCI Client-side JS + HTML5 Canvas** 架构，零 C 依赖、全架构通用（`all`：x86_64 / ARM64 / MIPS / RISC-V），同时提供 **`.ipk`（opkg）** 与 **`.apk`（OpenWrt 25.x apk）** 安装包。

## 界面预览

### 性能监控（CPU 实时曲线 / 分核视图 / 内存 / 网络）
<img width="3331" height="1458" alt="Snipaste_2026-12-15_14-31-20" src="https://github.com/user-attachments/assets/3f812598-e6b6-4718-b5de-b564e91196ae" />

<img width="3280" height="1415" alt="Snipaste_2026-12-15_14-31-39" src="https://github.com/user-attachments/assets/1ba7242f-8262-469a-972a-cd79f6b234e5" />


## 功能特性

- **性能监控（仿 Win11 性能页）**
  - **CPU 实时曲线**：60 秒滚动网格图、支持切换 **总体利用率 / 逻辑处理器分核视图**、支持 **显示内核时间（Kernel times）** 叠层、鼠标悬停显示精确时间点明细（总计 / 用户 / 内核 / I/O 等待 / 中断）。
  - **CPU 关键指标**：实时利用率、当前/最大频率、SoC 温度（支持 `thermal_zone` 与 `hwmon`）、进程数、线程数、平均负载、正常运行时间、中断/秒、上下文切换/秒、CPU 时间分布条。
  - **内存监控**：紫色实时占用曲线、仿 Win11 **内存组合条**（使用中 / 缓冲区 / 缓存 / 空闲）、可用内存、Swap 状态。
  - **网络吞吐**：按活跃网卡自动排列，绿色实时曲线（实线接收 / 虚线发送），纵轴自动缩放（100 Kbps ~ 10 Gbps），显示链路速率与累计流量。
  - **可调刷新频率**：高（0.5s）/ 正常（1s）/ 低（2s）/ 暂停。
- **进程管理（仿 Win11 进程页）**
  - 实时统计每个进程的 **CPU 占比**、**内存占用（RSS）**、线程数、运行状态、所在核心，支持 Win11 风格热力底色高亮。
  - 支持按名称 / PID / 用户 / 命令行实时搜索、全列排序、切换显示内核线程。
  - 选中进程查看完整命令行，支持发送 `SIGTERM`（结束任务）或 `SIGKILL`（强制终止），内置保护禁止操作 `PID <= 1`。
- **界面与主题**
  - 自动跟随系统与 LuCI 浅色/深色主题（兼容 Argon / Bootstrap / Material / OpenWrt2020），并支持右上角手动切换（自动 / 浅色 / 深色）。
  - 内置简体中文（`zh-cn`）与英文界面。

## 安装方式

前往 [Releases](https://github.com/nuo12138/luci-app-taskmanager/releases) 页面下载最新版本的 `.ipk` 或 `.apk` 安装包：

### OpenWrt 24.10 / ImmortalWrt（`.ipk` / `opkg`）

上传 `.ipk` 到路由器 `/tmp` 目录（或在 LuCI **系统 → 软件包 → 上传软件包** 直接安装）：

```sh
opkg install /tmp/luci-app-taskmanager_*_all.ipk
```

### OpenWrt 25.x（`.apk` / `apk`）

上传 `.apk` 到路由器 `/tmp` 目录后执行：

```sh
apk add --allow-untrusted /tmp/luci-app-taskmanager-*.apk
```

安装完成后刷新 LuCI 页面，在 **状态 (Status) → 任务管理器 (Task Manager)** 中打开。

### Windows 一键免打包直传调试（可选）

```powershell
.\deploy-to-router.ps1 -RouterHost 192.168.1.1
```

## 目录结构

```text
luci-app-taskmanager/
├── .github/workflows/release.yml                         # GitHub Actions 自动编译 .ipk + .apk 并发布 Release
├── Makefile                                              # OpenWrt 24.10 / 25.x 通用 SDK 编译脚本
├── VERSION                                               # 版本号
├── build_ipk.py                                          # 跨平台 Python 打包 .ipk 与编译 .lmo 脚本
├── build-ipk.sh                                          # Linux/WSL Shell 打包脚本
├── deploy-to-router.ps1                                  # Windows 一键 SSH/SCP 部署脚本
├── docs/screenshots/                                     # 界面截图
├── htdocs/luci-static/resources/view/taskmanager/
│   ├── index.js                                          # LuCI 前端主视图与高 DPI Canvas 绘图引擎
│   └── taskmanager.css                                   # Win11 Fluent 风格样式表（支持明暗主题）
├── root/usr/share/
│   ├── luci/menu.d/luci-app-taskmanager.json             # 菜单注册（状态 -> 任务管理器）
│   ├── rpcd/acl.d/luci-app-taskmanager.json              # rpcd 读写 ACL 权限配置
│   └── rpcd/ucode/taskmanager.uc                         # ucode 后端（直读 /proc 与 /sys）
├── po/
│   ├── templates/taskmanager.pot                         # 翻译模板
│   └── zh_Hans/taskmanager.po                            # 简体中文翻译
└── preview/
    └── index.html                                        # 本地浏览器模拟预览页
```

## 本地构建与预览

- **本地一键打包 `.ipk`（含 `.lmo` 中文语言包）**：
  ```bash
  python3 build_ipk.py
  ```
- **本地浏览器模拟预览**：
  ```bash
  python3 -m http.server 8080
  # 浏览器访问 http://localhost:8080/preview/
  ```
- **OpenWrt SDK 编译（支持生成 `.ipk` 或 `.apk`）**：
  将本项目放入 SDK 的 `package/luci-app-taskmanager/` 后执行：
  ```bash
  make package/luci-app-taskmanager/compile V=s
  ```

## 常见问题排查

1. **打开页面提示 `luci.taskmanager` 不可用**：
   - 确认已安装 `rpcd-mod-ucode`（OpenWrt 24.10+ 默认已内置）。
   - SSH 登录路由器重启 `rpcd` 并验证注册：
     ```sh
     /etc/init.d/rpcd restart
     ubus -v list luci.taskmanager
     ubus call luci.taskmanager stats
     ```
2. **菜单中没有出现“任务管理器”**：
   - 清理 LuCI 缓存并强刷浏览器：
     ```sh
     rm -rf /tmp/luci-indexcache* /tmp/luci-modulecache
     ```
