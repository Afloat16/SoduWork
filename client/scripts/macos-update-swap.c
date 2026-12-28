// A normal, unprivileged child of the updater. No copy/delete fallback: both
// application directories must stay reachable, even if the machine loses power.
#include <fcntl.h>
#include <inttypes.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int matches(const struct stat *st, const char *expected) {
    char id[64];
    snprintf(id, sizeof(id), "%ju:%ju", (uintmax_t)st->st_dev, (uintmax_t)st->st_ino);
    return S_ISDIR(st->st_mode) && strcmp(id, expected) == 0;
}

static int plain_name(const char *name) {
    return *name && !strchr(name, '/') && strcmp(name, ".") && strcmp(name, "..");
}

// argv: installation parent, staging directory name, app name, staging directory
// identity, installed identity, staged identity. Rollback reverses the last two.
int main(int argc, char **argv) {
    if (argc != 7 || !plain_name(argv[2]) || !plain_name(argv[3]) ||
        strncmp(argv[2], ".soduwork-update-", strlen(".soduwork-update-")) ||
        strlen(argv[3]) <= 4 || strcmp(argv[3] + strlen(argv[3]) - 4, ".app")) return 2;
    const int flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
    int parent = open(argv[1], flags);
    if (parent < 0) return 3;
    int stage = openat(parent, argv[2], flags);
    struct stat root, current, next;
    if (stage < 0 || fstat(stage, &root) || !matches(&root, argv[4]) ||
        root.st_uid != geteuid() || (root.st_mode & 0077) ||
        fstatat(parent, argv[3], &current, AT_SYMLINK_NOFOLLOW) || !matches(&current, argv[5]) ||
        fstatat(stage, argv[3], &next, AT_SYMLINK_NOFOLLOW) || !matches(&next, argv[6])) return 4;
    if (renameatx_np(parent, argv[3], stage, argv[3], RENAME_SWAP)) {
        perror("swap");
        return 5;
    }
    return 0;
}
