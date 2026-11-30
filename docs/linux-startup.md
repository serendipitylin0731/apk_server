# Linux 启动优化

本轮交付优先验证 Linux x64。首次使用仍由插件自动下载官方 Android 环境，无需预装 SDK、Java、真机或云服务。

## 原生进程转储与临时文件

WSL 的内核转储处理器可能把 Linux 模拟器的内存写入 Windows `Temp/wsl-crashes`，即便 SDK 位于其他磁盘，且 `ulimit -c 0`。0.2.1 起为插件管理的原生工具加载经过 SHA-256 校验的保护库，通过进程级 `PR_SET_DUMPABLE=0` 禁止内核转储，并防止工具通过 `prctl` 重新开启。SDK 启动器重新执行 QEMU 时也继承该保护。

临时目录设为运行环境的 `android-home/temp`。Linux 软件模式关闭时先同步私有设备磁盘，再终止自己的模拟器，避免上游 TCG 清理阶段的崩溃。源码和可重建的预编译库随插件提供，见 [保护库说明](../native/linux-x64/README.md)。

此保护不修改全局 `core_pattern`、WSL 配置或其他应用。WSL 的交换文件属于系统设置，若其位置在 C 盘，迁移仍需要用户配置并重启 WSL。

## 每次加载的行为

1. 检查 APK 缓存并更新最近访问时间；缓存损坏或来源变化时重新获取。
2. 检查已下载的运行环境；同一运行环境不会重复下载。
3. 当前预览已有 Android 进程时复用它。新会话在硬件模式默认恢复设备快照；纯软件模式或没有可用快照时开机。
4. 核对设备中已安装 APK 的实际 SHA-256。与待预览文件相同时直接打开应用并复用仍在运行的进程，否则安装后启动。不会只凭文件名或版本号跳过安装。
5. 设置手机或平板模式并显示真实 Android 截图，接收触控和按键。
6. 关闭预览时，硬件模式保存设备快照，随后结束本会话的模拟器和独立 ADB。

硬件和软件设备数据分开保存。运行环境、设备数据及快照均在工作区 `.apk_server/runtime/`，与最多 5 个 APK 的缓存独立。

## 软件模式首次启动

Android 15 的软件设备使用由官方 ramdisk 生成的独立副本，保留全部启动文件和 vendor 数据，仅添加启动属性，关闭启动前 ART 批量刷新并为软件执行设置合理的系统超时。设备 ADB 就绪后，在插件自己的 Google APIs userdebug 设备内配置按需编译；不修改主机权限或已有设备。

实现不需要额外的原生解压依赖：识别串接的 legacy LZ4 块和 CPIO，校验长度、回溯范围及目录边界，生成独立文件。官方 ramdisk 原文件不变；副本损坏时重新生成。该启动配置仅用于 Linux / API 35 的纯软件模式。

按需编译仍使用真实 Android ART 执行应用代码。首次打开新的应用可能发生按需初始化，不能把未下载环境的首次使用、Android 首次开机和已有快照的恢复视为相同耗时。

实现依据：

- [Android ART 运行时](https://source.android.com/docs/core/runtime)
- [Android 15 odrefresh 启动属性处理](https://android.googlesource.com/platform/art/+/refs/tags/android-15.0.0_r1/odrefresh/odrefresh_main.cc)
- [Android 15 ART 编译策略](https://android.googlesource.com/platform/art/+/refs/tags/android-15.0.0_r1/libartservice/service/java/com/android/server/art/model/DexoptParams.java)
- [Android 设备快照](https://developer.android.com/studio/run/emulator-snapshots)

## 快照恢复与回退

`apkPreview.quickBoot` 默认开启，仅在 Linux 硬件加速模式生效。设备正常开机后，关闭时允许模拟器保存快照；未完成的开机不会被插件视为就绪。恢复已有快照最多等待设置的开机超时或 90 秒中的较小值，失败后先结束旧进程及其独立 ADB，再以相同执行方式冷启动。取消不会触发重试，硬件加速故障仍按原有自动回退规则处理。

快照与系统镜像、模拟器及设备配置有关；更新这些内容可能需要重新开机。Emulator 37 的纯软件 TCG 快照在本机存在 RAM 状态恢复不兼容，因此软件模式不保存或加载快照，避免无效恢复拖慢启动。硬件模式如遇快照兼容问题，可关闭 Quick Boot 使用冷启动。

## 本机验证

Android 15 / Google APIs x86_64、API Demos，以下均不包含下载耗时：

| 场景 | 从加载到 APK 首屏 | 同页再次打开相同 APK |
| --- | ---: | ---: |
| KVM，恢复快照 | 启动画面 19.7 秒，应用列表已验证 21.8 秒 | 0.15 秒 |

实际速度随主机 CPU、磁盘、内存、APK 和 Android 镜像变化。验证包含真实 Android 启动和截图，不把模拟进程的单元测试当成实机性能。

纯软件模式的真实测试通过手机 720×1280、平板 1920×1200、点击与返回，以及 API Demos 3.1.0 → 6.0.18 → 3.1.0 的签名变化与降级重装。首次系统开机及屏幕准备约 315 秒，仍需额外安装和应用初始化时间；软件模式不作为秒级启动能力宣传。

KVM 最终完整回归通过手机 / 平板、点击 / 返回和两个签名版本的升降级；升级约 3.7 秒，降级约 2.6 秒。参考数据为本机测试值，不承诺其他主机具有相同速度。
