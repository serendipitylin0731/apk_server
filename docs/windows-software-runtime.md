# Windows 软件执行器

此开发分支为 Windows x64 无硬件加速的主机准备软件执行器。完整的设备启动与 APK 交互仍待实机验收。v0.4.0 已支持共享运行目录和原地复用系统 SDK，本分支还需将修复副本和备用模拟器统一存入插件管理的目录。

## 修复原因

Google Emulator 37.3.10 的 Windows `sigsetjmp_impl` / `siglongjmp_impl` 保存了 R8/R9，却漏存 R13/R14。Windows x64 ABI 将 R13/R14 定义为非易失寄存器。TCG 异常跳转后，`cpu_exec` 使用已改变的 R14 读取线程状态，导致 `CPU_GET_CLASS(NULL)` 原生访问异常。

上游实现和调用点：

- [AEMU setjmp.asm，固定源代码版本](https://android.googlesource.com/platform/hardware/google/aemu/+/b4a3736e94ce934f52633f99a5f36b8b3f6082f2/windows/src/setjmp.asm)
- [QEMU cpu-exec.c](https://android.googlesource.com/platform/external/qemu/+/refs/heads/emu-35-6-release/accel/tcg/cpu-exec.c)
- [Microsoft x64 调用约定](https://learn.microsoft.com/en-us/cpp/build/x64-calling-convention)

插件在独立副本中将两组保存/恢复指令的寄存器从 R8/R9 改为 R13/R14，沿用原有跳转缓冲区和指令长度。对应源代码修改位于 `third_party/windows-tcg/source.patch`，保留上游 GPLv2 许可。官方 SDK 原文件保持原样，硬件模式继续使用官方启动器。

硬件和软件模式各用独立 AVD 数据目录。硬件模式生成的 ART、CPU 特性和资源缓存不带入软件设备，避免在切换执行方式后使用不兼容的缓存。Windows 软件设备使用双核，APK 先推送再安装，安装和截图使用适合软件执行速度的超时。

## 完整性和版本控制

只接受以下已验证的官方版本；原始程序与修复副本分别校验完整文件 SHA-256，并校验固定位置的四个原始字节。不会向未知版本或布局的程序应用修复。

| 对象 | SHA-256 |
| --- | --- |
| 官方 Emulator 37.3.10 / build 16970787 Windows 压缩包 | `d069eab462ea1da4a18e21b0887c4f95ea240ffba26a1760db056a6f1b0c0338` |
| 官方 headless QEMU | `4e656d41b74247fee04a0acbfc6f7d562c46407063257d84fb92edcb87f4c5b5` |
| 软件执行器修复副本 | `406f8d4605f83142b9cd6b4134b8f75b5e4f6b57b2c8910901678344d6045f6f` |

官方包来源：[Google 模拟器版本归档](https://developer.android.com/studio/emulator_archive)。如果已下载 SDK 中的模拟器不是该构建，插件自动下载此固定版本，并校验压缩包、原始程序和修复结果。解压保留官方 LICENSE、NOTICE 和其他依赖。准备过程支持进度、取消、互斥锁和失败清理。

## 回归验证

`test/fixtures/windows-jump-abi.s` 是独立的 Windows x64 原生测试：设置寄存器哨兵值，调用 setjmp，改变寄存器，再执行 longjmp，检查哨兵值。原始实现退出 1，修复后退出 0；Windows CI 实际执行这两个程序。文本形式的 PE 测试文件通过同目录的 Python 构建脚本和 GNU binutils 重建，无需 Android SDK，不进入 VSIX。

其他测试覆盖原文件不变、修复副本损坏恢复、并发、取消、未知构建自动准备、下载校验失败和修复结果校验失败。真实 Android 验证使用 `-accel off`；测试机本身的 WHPX 是否可用不影响该执行模式。
