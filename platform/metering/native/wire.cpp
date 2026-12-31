#include "wire.h"

#include <charconv>

namespace orbit::meter {
namespace {
using View = std::string_view;
constexpr View scope_keys[] = {"projectId", "buildId", "roomId", "seatId", "seatGeneration", "approvalDigest",
    "allocationId", "grantId", "decisionId", "generation", "providerId", "servedModel"};
constexpr std::size_t seat_generation = 4;
constexpr View command_keys[] = {"action", "scope", "stepId", "authorization", "challenge"};
constexpr View proof_keys[] = {"stepId", "cumulativeStroops"};

bool digit(char c) { return c >= '0' && c <= '9'; }

bool pipe_id(View value) {
    if (value.size() != 32) return false;
    for (const char c : value) if (!digit(c) && (c < 'a' || c > 'f')) return false;
    return true;
}

bool scope_id(View value) {
    if (value.empty() || value.size() > 256) return false;
    for (const char c : value) {
        if (!digit(c) && !(c >= 'a' && c <= 'z') && !(c >= 'A' && c <= 'Z') &&
            View("-._~:/@+=").find(c) == View::npos) return false;
    }
    return true;
}

// Only this protocol's grammar: known objects and unescaped ASCII identifiers.
// There is no general JSON tree, recursive unknown-value parser, or echo of
// arbitrary strings. Key order is immaterial, but duplicates are invalid.
class Reader {
public:
    explicit Reader(View input) : input_(input) {}

    bool consume(View value) {
        space();
        if (input_.substr(0, value.size()) != value) return false;
        input_.remove_prefix(value.size());
        return true;
    }

    bool quoted(View & value) {
        if (!consume("\"")) return false;
        const auto end = input_.find('"');
        if (end == View::npos) return false;
        value = input_.substr(0, end);
        input_.remove_prefix(end + 1);
        return true;
    }

    bool generation(View & value) {
        space();
        std::size_t length = 0;
        while (length < input_.size() && digit(input_[length])) ++length;
        if (length == 0 || length > 16 || input_.front() == '0') return false;
        value = input_.substr(0, length);
        if (length == 16 && value > "9007199254740991") return false;
        input_.remove_prefix(length);
        return true;
    }

    template <std::size_t N, class Field>
    bool object(const View (& keys)[N], Field field) {
        if (!consume("{")) return false;
        unsigned seen = 0;
        for (std::size_t i = 0; i < N; ++i) {
            View key;
            if ((i != 0 && !consume(",")) || !quoted(key) || !consume(":")) return false;
            std::size_t index = 0;
            while (index < N && keys[index] != key) ++index;
            if (index == N || (seen & (1u << index)) || !field(index)) return false;
            seen |= 1u << index;
        }
        return consume("}");
    }

    bool done() { space(); return input_.empty(); }

private:
    void space() {
        while (!input_.empty() && (input_.front() == ' ' || input_.front() == '\t')) input_.remove_prefix(1);
    }
    View input_;
};

View action_name(Action action) {
    switch (action) {
        case Action::first: return "first";
        case Action::resume: return "continue";
        case Action::release: return "release";
    }
    return {};
}

View event_name(Event event) {
    switch (event) {
        case Event::decode_entry: return "decode-entry";
        case Event::decode_result: return "decode-result";
        case Event::sample_entry: return "sample-entry";
        case Event::sample_result: return "sample-result";
        case Event::paused: return "paused";
        case Event::authorized: return "authorized";
        case Event::released: return "released";
    }
    return {};
}

class Writer {
public:
    explicit Writer(Frame & frame) : begin_(frame.data()), end_(frame.data() + frame.size()), next_(begin_) {}

    void put(View s) {
        if (s.size() > static_cast<std::size_t>(end_ - next_)) { ok_ = false; return; }
        next_ += s.copy(next_, s.size());
    }

    void number(int value) {
        const auto result = std::to_chars(next_, end_, value);
        if (result.ec != std::errc{}) { ok_ = false; return; }
        next_ = result.ptr;
    }

    void text(View value) { put("\""); put(value); put("\""); }
    View finish() const { return ok_ ? View(begin_, static_cast<std::size_t>(next_ - begin_)) : View{}; }

private:
    char * begin_;
    char * end_;
    char * next_;
    bool ok_ = true;
};
} // namespace

bool parse_command(View json, Command & command) {
    if (json.empty() || json.size() >= frame_bytes) return false;
    Reader reader(json);
    command = {};
    return reader.object(command_keys, [&](std::size_t key) {
        switch (key) {
            case 0: {
                View action;
                if (!reader.quoted(action)) return false;
                if (action == "first") command.action = Action::first;
                else if (action == "continue") command.action = Action::resume;
                else if (action == "release") command.action = Action::release;
                else return false;
                return true;
            }
            case 1:
                return reader.object(scope_keys, [&](std::size_t i) {
                    auto & value = command.scope[i];
                    return i == seat_generation ? reader.generation(value) : reader.quoted(value) && scope_id(value);
                });
            case 2: return reader.quoted(command.step) && pipe_id(command.step);
            case 3:
                return reader.consume("null") || reader.object(proof_keys, [&](std::size_t i) {
                    if (i == 0) return reader.quoted(command.authorized_step) && pipe_id(command.authorized_step);
                    return reader.quoted(command.authorized_total) &&
                        (command.authorized_total == "20" || command.authorized_total == "35");
                });
            case 4: return reader.quoted(command.challenge) && pipe_id(command.challenge);
        }
        return false;
    }) && reader.done();
}

std::string_view encode_report(Frame & frame, const Command & command, View context, const Report & report) {
    Writer out(frame);
    out.put("{\"action\":"); out.text(action_name(command.action));
    out.put(",\"stepId\":"); out.text(command.step);
    out.put(",\"challenge\":"); out.text(command.challenge);
    if (report.outcome == Outcome::ok) {
        if (command.action == Action::release) {
            out.put(",\"choice\":\"push\""); // Existing synthetic fixture sentinel, not a model prediction.
        } else {
            const auto & counts = report.counts;
            out.put(",\"counts\":{\"promptIds\":"); out.number(counts.prompt);
            out.put(",\"outputIds\":"); out.number(counts.output);
            out.put(",\"decodeEntries\":"); out.number(counts.decodes);
            out.put(",\"sampleEntries\":"); out.number(counts.samples);
            out.put("}");
        }
    } else if (report.outcome == Outcome::engine) {
        out.put(",\"error\":\"engine-failure\"");
    } else if (report.outcome == Outcome::ineligible) {
        out.put(",\"error\":\"ineligible-output\"");
    } else {
        return {};
    }

    out.put(",\"trace\":[");
    for (std::size_t i = 0; i < report.size; ++i) {
        const auto & event = report.trace[i];
        if (i != 0) out.put(",");
        out.put("{\"event\":"); out.text(event_name(event.event));
        out.put(",\"context\":"); out.text(context);
        out.put(",\"sequence\":"); out.number(event.sequence);
        switch (event.event) {
            case Event::decode_entry:
            case Event::decode_result:
                out.put(",\"length\":"); out.number(event.length);
                [[fallthrough]];
            case Event::sample_entry:
            case Event::sample_result:
                out.put(",\"position\":"); out.number(event.position);
                out.put(",\"sample\":");
                if (event.sample != 0) out.number(event.sample); else out.put("null");
                if (!event.ok) out.put(",\"ok\":false");
                break;
            case Event::paused:
            case Event::authorized:
                out.put(",\"cumulativeStroops\":"); out.number(event.total);
                break;
            case Event::released:
                break;
        }
        out.put("}");
    }
    out.put("]}\n");
    return out.finish();
}
} // namespace orbit::meter
