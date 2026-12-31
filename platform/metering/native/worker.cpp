#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <fcntl.h>
#include <io.h>
#include <cstdint>
#include <cstdio>
#include <memory>

#include <ggml-backend.h>
#include <llama.h>

#include "wire.h"

namespace orbit::meter {
namespace {
constexpr wchar_t model_name[] = L"qwen2.5-0.5b-instruct-q5_k_m.gguf";
constexpr wchar_t prompt_name[] = L"prompt.utf8";
constexpr LONGLONG model_bytes = 522186592;
constexpr ULONGLONG step_ms = 60'000;
constexpr ULONGLONG run_ms = 600'000;

class Handle {
public:
    explicit Handle(HANDLE value = INVALID_HANDLE_VALUE) : value_(value) {}
    ~Handle() { if (*this) CloseHandle(value_); }
    Handle(const Handle &) = delete;
    Handle & operator=(const Handle &) = delete;
    explicit operator bool() const { return value_ != INVALID_HANDLE_VALUE && value_ != nullptr; }
    HANDLE get() const { return value_; }
    HANDLE release() { const auto value = value_; value_ = INVALID_HANDLE_VALUE; return value; }

private:
    HANDLE value_;
};

bool pipe(HANDLE handle) {
    return handle != nullptr && handle != INVALID_HANDLE_VALUE && GetFileType(handle) == FILE_TYPE_PIPE;
}

HANDLE protocol_output() {
    const auto output = GetStdHandle(STD_OUTPUT_HANDLE);
    HANDLE copy;
    const auto self = GetCurrentProcess();
    if (!pipe(output) || !DuplicateHandle(self, output, self, &copy, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
        return INVALID_HANDLE_VALUE;
    }
    return copy;
}

bool discard_diagnostics() {
    // Only the saved, private protocol handle may write to the channel.
    if (!std::freopen("NUL", "wb", stdout) || !std::freopen("NUL", "wb", stderr)) return false;
    return SetStdHandle(STD_OUTPUT_HANDLE, reinterpret_cast<HANDLE>(_get_osfhandle(_fileno(stdout)))) &&
        SetStdHandle(STD_ERROR_HANDLE, reinterpret_cast<HANDLE>(_get_osfhandle(_fileno(stderr))));
}

struct Fence {
    HANDLE input;
    ULONGLONG started = GetTickCount64();
    ULONGLONG step_started = started;

    void begin_step() { step_started = GetTickCount64(); }
    bool in_time() const {
        const auto now = GetTickCount64();
        return now - started < run_ms && now - step_started < step_ms;
    }

    bool live() const {
        DWORD waiting = 0;
        // EOF, Stop (the peer closes stdin), unexpected input/pipelining or a
        // pipe failure fences any next engine entry. The host owns hard kill.
        return in_time() && PeekNamedPipe(input, nullptr, 0, nullptr, &waiting, nullptr) && waiting == 0;
    }
};

enum class Read { data, eof, error };

Read read_pipe(HANDLE input, char * dest, DWORD capacity, DWORD & bytes) {
    if (ReadFile(input, dest, capacity, &bytes, nullptr)) return bytes ? Read::data : Read::eof;
    const auto error = GetLastError();
    return (error == ERROR_BROKEN_PIPE || error == ERROR_HANDLE_EOF) ? Read::eof : Read::error;
}

std::string_view read_frame(HANDLE input, Frame & frame) {
    std::size_t used = 0;
    while (used < frame.size()) {
        DWORD received = 0;
        if (read_pipe(input, frame.data() + used, static_cast<DWORD>(frame.size() - used), received) != Read::data) return {};
        const std::string_view chunk(frame.data() + used, received);
        const auto lf = chunk.find('\n');
        if (lf != std::string_view::npos) {
            // There is exactly one outstanding command. Do not retain bytes
            // following LF for a later step.
            return lf + 1 == received ? std::string_view(frame.data(), used + lf) : std::string_view{};
        }
        used += received;
    }
    return {};
}

bool send(HANDLE output, std::string_view data) {
    if (data.empty()) return false;
    DWORD sent = 0;
    return WriteFile(output, data.data(), static_cast<DWORD>(data.size()), &sent, nullptr) && sent == data.size();
}

HANDLE open_leaf(const wchar_t * name) {
    return CreateFileW(name, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
}

LONGLONG file_size(const Handle & handle) {
    BY_HANDLE_FILE_INFORMATION info;
    LARGE_INTEGER bytes;
    if (!handle || GetFileType(handle.get()) != FILE_TYPE_DISK || !GetFileInformationByHandle(handle.get(), &info) ||
        (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) ||
        !GetFileSizeEx(handle.get(), &bytes)) return -1;
    return bytes.QuadPart;
}

std::string_view read_prompt(Frame & buffer) {
    const Handle file(open_leaf(prompt_name));
    const auto size = file_size(file);
    if (size <= 0 || size > static_cast<LONGLONG>(buffer.size())) return {};
    DWORD read = 0;
    if (!ReadFile(file.get(), buffer.data(), static_cast<DWORD>(size), &read, nullptr) || read != size) return {};
    const std::string_view text(buffer.data(), read);
    if (text.find('\0') != std::string_view::npos || text.substr(0, 3) == "\xef\xbb\xbf" ||
        MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0) == 0) return {};
    return text;
}

void silent(ggml_log_level, const char *, void *) {}

struct Backend {
    bool initialized = false;
    ~Backend() { if (initialized) llama_backend_free(); }
    bool open() {
        llama_log_set(silent, nullptr);
        ggml_log_set(silent, nullptr);
        // The pinned llama_backend_init falls back to DLL discovery if the
        // registry is empty. Refuse that route before calling it.
        if (ggml_backend_reg_count() != 1 || ggml_backend_dev_count() != 1 ||
            std::string_view(ggml_backend_reg_name(ggml_backend_reg_get(0))) != "CPU" ||
            ggml_backend_dev_type(ggml_backend_dev_get(0)) != GGML_BACKEND_DEVICE_TYPE_CPU) return false;
        llama_backend_init();
        initialized = true;
        return true;
    }
};

class Engine {
public:
    explicit Engine(Fence & fence) : fence_(fence) {}

    bool open() {
        if (!fence_.live()) return false;
        Frame bytes;
        const auto prompt = read_prompt(bytes);
        if (prompt.empty()) return false;
        Handle model_handle(open_leaf(model_name));
        if (file_size(model_handle) != model_bytes || !fence_.live() || !backend_.open()) return false;
        const int fd = _open_osfhandle(reinterpret_cast<std::intptr_t>(model_handle.get()), _O_BINARY | _O_RDONLY);
        if (fd < 0) return false;
        model_handle.release();
        file_.reset(_fdopen(fd, "rb"));
        if (!file_) { _close(fd); return false; }

        auto model_params = llama_model_default_params();
        model_params.n_gpu_layers = 0;
        model_params.load_mode = LLAMA_LOAD_MODE_NONE;
        model_params.lazy_mode = LLAMA_LAZY_MODE_OFF;
        model_params.use_extra_bufts = false;
        model_params.progress_callback = [](float, void * state) { return static_cast<Fence *>(state)->live(); };
        model_params.progress_callback_user_data = &fence_;
        if (!fence_.live()) return false;
        model_.reset(llama_model_load_from_file_ptr(file_.get(), model_params));
        if (!model_ || llama_model_has_encoder(model_.get()) || !llama_model_has_decoder(model_.get())) return false;
        vocab_ = llama_model_get_vocab(model_.get());
        if (!vocab_ || !fence_.live() || llama_tokenize(vocab_, prompt.data(), static_cast<int32_t>(prompt.size()),
                prompt_.data(), prompt_ids, false, true) != prompt_ids) return false;
        vocab_size_ = llama_vocab_n_tokens(vocab_);

        auto params = llama_context_default_params();
        params.n_ctx = logical_positions;
        params.n_batch = batch_size;
        params.n_ubatch = batch_size;
        params.n_seq_max = 1;
        params.n_threads = threads;
        params.n_threads_batch = threads;
        params.offload_kqv = false;
        params.op_offload = false;
        params.abort_callback = [](void * state) { return !static_cast<Fence *>(state)->live(); };
        params.abort_callback_data = &fence_;
        if (!fence_.live()) return false;
        context_.reset(llama_init_from_model(model_.get(), params));
        if (!context_ || llama_n_ctx(context_.get()) != padded_positions || llama_n_ctx_seq(context_.get()) != padded_positions ||
            llama_n_batch(context_.get()) != batch_size || llama_n_ubatch(context_.get()) != batch_size ||
            llama_n_seq_max(context_.get()) != 1 || llama_n_threads(context_.get()) != threads ||
            llama_n_threads_batch(context_.get()) != threads) return false;
        batch_.reset(llama_batch_ext_init(context_.get()));
        sampler_.reset(llama_sampler_init_greedy());
        return batch_ && sampler_;
    }

    bool prepare_decode(int pos, int length) {
        llama_batch_ext_clear(batch_.get());
        const auto * ids = pos == 0 ? prompt_.data() : &pending_;
        for (int i = 0; i < length; ++i) {
            const llama_pos position = pos + i;
            const int index = llama_batch_ext_add_token(batch_.get(), 0, ids[i]);
            if (index < 0 || !llama_batch_ext_set_pos(batch_.get(), index, &position) ||
                !llama_batch_ext_set_output_logits(batch_.get(), index, i == length - 1)) return false;
        }
        return true;
    }

    bool decode() { return llama_process(context_.get(), LLAMA_PROCESS_TYPE_DECODE, batch_.get()) == 0; }

    bool sample() {
        pending_ = llama_sampler_sample(sampler_.get(), context_.get(), -1);
        return pending_ >= 0 && pending_ < vocab_size_ && !llama_vocab_is_eog(vocab_, pending_) &&
            !llama_vocab_is_control(vocab_, pending_);
    }

private:
    Fence & fence_;
    Backend backend_;
    std::unique_ptr<FILE, decltype(&std::fclose)> file_{nullptr, std::fclose};
    std::unique_ptr<llama_model, decltype(&llama_model_free)> model_{nullptr, llama_model_free};
    std::unique_ptr<llama_context, decltype(&llama_free)> context_{nullptr, llama_free};
    std::unique_ptr<llama_batch_ext, decltype(&llama_batch_ext_free)> batch_{nullptr, llama_batch_ext_free};
    std::unique_ptr<llama_sampler, decltype(&llama_sampler_free)> sampler_{nullptr, llama_sampler_free};
    const llama_vocab * vocab_ = nullptr;
    int vocab_size_ = 0;
    std::array<llama_token, prompt_ids> prompt_;
    llama_token pending_ = LLAMA_TOKEN_NULL;
};

bool work(HANDLE input, HANDLE output) {
    Fence fence{input};
    Frame first_frame, next_frame, reply;
    Command command;
    Report report;
    Trial trial;
    Engine engine(fence);
    for (int i = 0; i < 3; ++i) {
        const auto json = read_frame(input, i == 0 ? first_frame : next_frame);
        if (!parse_command(json, command)) return false;
        fence.begin_step();
        trial.advance(command, engine, [&] {
            if (command.action != Action::release) return fence.live();
            // A valid release alone expects EOF, supplied by the adapter
            // closing its write end with the final frame.
            char extra;
            DWORD received;
            return fence.in_time() && read_pipe(input, &extra, 1, received) == Read::eof && fence.in_time();
        }, report);
        if (!(command.action == Action::release ? fence.in_time() : fence.live())) return false;
        if (!send(output, encode_report(reply, command, trial.context(), report)) || report.outcome != Outcome::ok) return false;
        if (command.action == Action::release) return true;
    }
    return false;
}
} // namespace
} // namespace orbit::meter

int main(int argc, char **) {
    using namespace orbit::meter;
    if (argc != 1) return 1;
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    const auto input = GetStdHandle(STD_INPUT_HANDLE);
    const Handle output(protocol_output());
    if (!pipe(input) || !output || !discard_diagnostics()) return 1;
    try {
        return work(input, output.get()) ? 0 : 1;
    } catch (...) {
        // Never expose exceptions, paths, prompt bytes, tokens or model output.
        return 1;
    }
}
