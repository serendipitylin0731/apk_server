// SPDX-License-Identifier: MIT
// Limit this policy to the extension's native runtime processes, not the host.
#define _GNU_SOURCE
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

__attribute__((constructor)) static void disable_core_dumps(void) {
    if (syscall(SYS_prctl, PR_SET_DUMPABLE, 0UL, 0UL, 0UL, 0UL) != 0) _exit(125);
    const char *logging = getenv("APK_PREVIEW_DUMP_GUARD_LOG");
    if (!logging || strcmp(logging, "1") != 0) return;
    char executable[4096];
    ssize_t size = readlink("/proc/self/exe", executable, sizeof(executable) - 1);
    if (size > 0) {
        executable[size] = '\0';
        const char *name = strrchr(executable, '/');
        char line[4300];
        int length = snprintf(line, sizeof(line), "[APK Preview no-dump] %s\n", name ? name + 1 : executable);
        if (length > 0 && (size_t)length < sizeof(line) && write(STDERR_FILENO, line, (size_t)length) < 0) return;
    }
}

int prctl(int option, ...) {
    // Native crash handlers must not re-enable kernel core capture afterwards.
    if (option == PR_SET_DUMPABLE) return (int)syscall(SYS_prctl, option, 0UL, 0UL, 0UL, 0UL);
    if (option == PR_GET_DUMPABLE) return (int)syscall(SYS_prctl, option, 0UL, 0UL, 0UL, 0UL);
    va_list args;
    va_start(args, option);
    unsigned long a2 = va_arg(args, unsigned long), a3 = va_arg(args, unsigned long);
    unsigned long a4 = va_arg(args, unsigned long), a5 = va_arg(args, unsigned long);
    va_end(args);
    return (int)syscall(SYS_prctl, option, a2, a3, a4, a5);
}
