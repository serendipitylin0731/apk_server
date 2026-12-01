# Android Emulator Windows TCG repair

The Android Emulator is downloaded from Google on the user's machine and keeps its original license files. The extension does not redistribute the emulator or Android system images.

`source.patch` modifies the Android Open Source Project's `windows/src/setjmp.asm`, copyright 2019 The Android Open Source Project, licensed under GNU GPL version 2. A copy of that license is included as `COPYING`. The modification changes two register-save and two register-restore operands to preserve R13/R14. The same correction is applied to a separately named, hash-validated copy of the user's managed runtime.

Original source: <https://android.googlesource.com/platform/hardware/google/aemu/+/b4a3736e94ce934f52633f99a5f36b8b3f6082f2/windows/src/setjmp.asm>

The ABI regression assembly and its encoded test fixture in `test/fixtures/` include the original jump routines under the same GPLv2 license. They are developer test assets and are excluded from the extension package.
