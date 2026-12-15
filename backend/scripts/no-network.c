// Linux-only launcher for document parsers and LibreOffice. Preserve local
// IPC, but deny network sockets (including DNS and managed identity access).
// The filter survives exec and applies to all descendants.
#include <errno.h>
#include <seccomp.h>
#include <stdio.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc < 2 || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0) return 125;
    scmp_filter_ctx filter = seccomp_init(SCMP_ACT_ALLOW);
    if (!filter) return 125;
    const unsigned int deny = SCMP_ACT_ERRNO(EPERM);
    if (seccomp_rule_add(filter, deny, SCMP_SYS(socket), 1,
                         SCMP_A0(SCMP_CMP_NE, AF_UNIX)) < 0 ||
        seccomp_rule_add(filter, deny, SCMP_SYS(io_uring_setup), 0) < 0 ||
        seccomp_rule_add(filter, deny, SCMP_SYS(ptrace), 0) < 0 ||
        seccomp_rule_add(filter, deny, SCMP_SYS(process_vm_readv), 0) < 0 ||
        seccomp_rule_add(filter, deny, SCMP_SYS(process_vm_writev), 0) < 0 ||
        seccomp_load(filter) < 0) {
        fputs("Document process isolation unavailable\n", stderr);
        return 125;
    }
    seccomp_release(filter);
    execvp(argv[1], argv + 1);
    perror("Document process launch failed");
    return 126;
}
