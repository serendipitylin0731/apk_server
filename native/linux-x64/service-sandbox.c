// SPDX-License-Identifier: MIT
// Applied in the private CPython process before opening any APK payload.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef __x86_64__
#error This service package requires a Linux x86-64 build host
#endif

static int allow_path(int ruleset, const char *path, unsigned long long access) {
    int fd = open(path, O_PATH | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) return -1;
    struct landlock_path_beneath_attr rule = {
        .parent_fd = fd,
        .allowed_access = access,
    };
    int status = syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
    close(fd);
    return status;
}

static int restrict_files(const char *library) {
    // ABI 3 added truncate restrictions. No access to the APK's parent
    // directory, VS Code settings or the user's other workspaces is needed.
    if (syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION) < 3) return -1;
    const unsigned long long read = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
    const unsigned long long scratch = read | LANDLOCK_ACCESS_FS_WRITE_FILE |
        LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |
        LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_TRUNCATE;
    struct landlock_ruleset_attr attr = { .handled_access_fs = (LANDLOCK_ACCESS_FS_TRUNCATE << 1) - 1 };
    int fd = syscall(SYS_landlock_create_ruleset, &attr, sizeof(attr), 0);
    if (fd < 0) return -1;
    int ok = allow_path(fd, library, read) == 0 && allow_path(fd, ".", scratch) == 0 &&
             syscall(SYS_landlock_restrict_self, fd, 0) == 0;
    close(fd);
    return ok ? 0 : -1;
}

#define RETURN(action) BPF_STMT(BPF_RET | BPF_K, action)
#define ON_CALL(name, action) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##name, 0, 1), RETURN(action)
#define ALLOW(name) ON_CALL(name, SECCOMP_RET_ALLOW)

static int restrict_syscalls(void) {
    // No network sockets, process launch, signals to peers or changes to
    // resource limits. Only threads sharing the caller's sandbox are allowed.
    const unsigned int thread = CLONE_THREAD | CLONE_VM | CLONE_SIGHAND | CLONE_FILES | CLONE_FS;
    struct sock_filter code[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
        RETURN(SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        ALLOW(read), ALLOW(write), ALLOW(close), ALLOW(fstat), ALLOW(newfstatat),
        ALLOW(stat), ALLOW(lstat), ALLOW(statx), ALLOW(lseek), ALLOW(pread64),
        ALLOW(readv), ALLOW(writev), ALLOW(openat), ALLOW(fcntl), ALLOW(getdents64),
        ALLOW(mkdir), ALLOW(mkdirat), ALLOW(rmdir), ALLOW(rename), ALLOW(renameat),
        ALLOW(renameat2), ALLOW(unlink), ALLOW(unlinkat), ALLOW(ftruncate),
        ALLOW(fsync), ALLOW(fdatasync), ALLOW(getcwd), ALLOW(readlink), ALLOW(readlinkat),
        ALLOW(access), ALLOW(faccessat), ALLOW(dup), ALLOW(dup2), ALLOW(dup3),
        ALLOW(mmap), ALLOW(munmap), ALLOW(mprotect), ALLOW(brk), ALLOW(mremap), ALLOW(madvise),
        ALLOW(rt_sigaction), ALLOW(rt_sigprocmask), ALLOW(rt_sigreturn), ALLOW(sigaltstack),
        ALLOW(sched_yield), ALLOW(sched_getaffinity), ALLOW(futex), ALLOW(set_robust_list),
        ALLOW(rseq), ALLOW(gettid), ALLOW(getpid), ALLOW(getppid), ALLOW(getuid), ALLOW(geteuid),
        ALLOW(getgid), ALLOW(getegid), ALLOW(uname), ALLOW(getrandom), ALLOW(umask),
        ALLOW(clock_gettime), ALLOW(clock_nanosleep), ALLOW(nanosleep), ALLOW(gettimeofday),
        ALLOW(getrusage), ALLOW(exit), ALLOW(exit_group),
        ON_CALL(clone3, SECCOMP_RET_ERRNO | ENOSYS),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone, 0, 4),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_STMT(BPF_ALU | BPF_AND | BPF_K, thread),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, thread, 0, 1),
        RETURN(SECCOMP_RET_ALLOW),
        RETURN(SECCOMP_RET_ERRNO | EPERM),
    };
    struct sock_fprog filter = { .len = sizeof(code) / sizeof(code[0]), .filter = code };
    return syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &filter);
}

int restrict_apk_service(const char *library) {
    if (prctl(PR_GET_DUMPABLE) != 0 || prctl(PR_SET_PDEATHSIG, SIGKILL, 0L, 0L, 0L) != 0 ||
        prctl(PR_SET_NO_NEW_PRIVS, 1L, 0L, 0L, 0L) != 0) return -1;
    if (restrict_files(library) != 0) return -2;
    if (restrict_syscalls() != 0) return -3;
    return 0;
}
