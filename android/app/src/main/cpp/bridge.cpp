// Starts Node inside the app, and passes what it prints to the phone's log and to LOG_FILE.
#include <jni.h>
#include <android/log.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <thread>
#include <unistd.h>
#include <vector>
#include "node.h"

static void logOutput() {
    static int fds[2];
    if (pipe(fds) != 0) return;
    setvbuf(stdout, nullptr, _IOLBF, 0);
    setvbuf(stderr, nullptr, _IONBF, 0);
    dup2(fds[1], STDOUT_FILENO);
    dup2(fds[1], STDERR_FILENO);
    const char *path = getenv("LOG_FILE");
    FILE *file = path ? fopen(path, "w") : nullptr; // starts empty each time
    std::thread([file] {
        char buf[2048];
        ssize_t n;
        while ((n = read(fds[0], buf, sizeof buf - 1)) > 0) {
            buf[n] = 0;
            __android_log_write(ANDROID_LOG_INFO, "BulkSenderNode", buf);
            if (file && ftell(file) < 200000) { fwrite(buf, 1, n, file); fflush(file); }
        }
    }).detach();
}

extern "C" JNIEXPORT jint JNICALL
Java_com_bulksender_app_SenderService_startNode(JNIEnv *env, jclass, jobjectArray vars, jobjectArray args) {
    auto text = [env](jobjectArray a, jsize i) {
        auto s = (jstring) env->GetObjectArrayElement(a, i);
        const char *c = env->GetStringUTFChars(s, nullptr);
        std::string out(c);
        env->ReleaseStringUTFChars(s, c);
        env->DeleteLocalRef(s);
        return out;
    };
    for (jsize i = 0; i + 1 < env->GetArrayLength(vars); i += 2) setenv(text(vars, i).c_str(), text(vars, i + 1).c_str(), 1);
    // Node needs its arguments side by side in one block of memory
    std::string block;
    std::vector<size_t> starts;
    for (jsize i = 0; i < env->GetArrayLength(args); i++) {
        starts.push_back(block.size());
        block += text(args, i);
        block += '\0';
    }
    char *memory = (char *) malloc(block.size());
    memcpy(memory, block.data(), block.size());
    std::vector<char *> argv;
    for (size_t s : starts) argv.push_back(memory + s);
    logOutput();
    return node::Start((int) argv.size(), argv.data());
}
