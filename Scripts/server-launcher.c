// Adapter for llama.cpp builds that ship the CLI and shared server implementation only.
// The library and its dependencies stay in the user's trusted llama.cpp build directory.
#include <dlfcn.h>
#include <stdio.h>
#include <string.h>
int main(int argc, char **argv) {
    if (argc < 3 || argv[1][0] != '/') return 2;
    void *library = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
    int (*run)(int, char **) = library ? dlsym(library, "_Z12llama_serveriPPc") : NULL;
    if (!run) {
        fputs("Compatible llama-server entry point not found\n", stderr);
        return 1;
    }
    argv[1] = "llama-server";
    return run(argc - 1, argv + 1);
}
