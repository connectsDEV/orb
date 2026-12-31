#pragma once

#include <array>
#include <cstddef>
#include <string_view>

namespace orbit::meter {

constexpr int prompt_ids = 10;
constexpr int logical_positions = 128;
constexpr int padded_positions = 256;
constexpr int batch_size = 32;
constexpr int threads = 2;
constexpr int sample_limit = 5;
constexpr int first_outputs = 2;
constexpr int first_total = prompt_ids + first_outputs * 5;
constexpr int final_total = prompt_ids + sample_limit * 5;

enum class Action { first, resume, release };
using Scope = std::array<std::string_view, 12>;

struct Command {
    Action action{};
    Scope scope;
    std::string_view step;
    std::string_view challenge;
    std::string_view authorized_step;
    std::string_view authorized_total;
};

enum class Event { decode_entry, decode_result, sample_entry, sample_result, paused, authorized, released };
enum class Outcome { ok, rejected, fenced, engine, ineligible };

struct TraceEvent {
    Event event;
    int sequence;
    int position;
    int length;
    int sample;
    int total;
    bool ok;
};

struct Counts { int prompt = 0, output = 0, decodes = 0, samples = 0; };

struct Report {
    Outcome outcome = Outcome::rejected;
    Counts counts;
    std::array<TraceEvent, 14> trace;
    std::size_t size = 0;
};

// The accepted first frame's storage outlives the trial. Later frame storage
// can be reused; only the second step/challenge need to survive a later read.
class Trial {
public:
    std::string_view context() const { return first_challenge_; }

    template <class Engine, class Live>
    void advance(const Command & command, Engine & engine, Live live, Report & report) {
        report.size = 0;
        report.counts = {};
        report.outcome = Outcome::rejected;
        const State prior = state_;
        state_ = State::closed;
        if (prior == State::fresh) {
            if (command.action != Action::first || !command.authorized_step.empty() || !command.authorized_total.empty()) return;
            scope_ = command.scope;
            first_step_ = command.step;
            first_challenge_ = command.challenge;
        } else {
            if (command.scope != scope_ || command.challenge == first_challenge_) return;
            if (prior == State::paused20) {
                if (command.action != Action::resume || command.step == first_step_ ||
                    command.authorized_step != first_step_ || command.authorized_total != "20") return;
                command.step.copy(second_step_.data(), second_step_.size());
                command.challenge.copy(second_challenge_.data(), second_challenge_.size());
            } else if (prior == State::paused35) {
                const std::string_view step(second_step_.data(), second_step_.size());
                if (command.action != Action::release || command.step != step || command.authorized_step != step ||
                    command.authorized_total != "35" ||
                    command.challenge == std::string_view(second_challenge_.data(), second_challenge_.size())) return;
            } else {
                return;
            }
        }

        auto event = [&](Event kind, int position = 0, int length = 0, int ordinal = 0, int total = 0, bool ok = true) {
            report.trace[report.size++] = {kind, ++sequence_, position, length, ordinal, total, ok};
        };
        auto running = [&] {
            if (live()) return true;
            report.outcome = Outcome::fenced;
            return false;
        };
        if (prior == State::paused35) {
            if (!running()) return;
            event(Event::authorized, 0, 0, 0, final_total);
            event(Event::released);
            report.outcome = Outcome::ok;
            return;
        }
        report.outcome = Outcome::engine;
        if (prior == State::fresh) {
            if (!running() || !engine.open()) return;
        } else {
            event(Event::authorized, 0, 0, 0, first_total);
        }

        const int target = prior == State::fresh ? first_outputs : sample_limit;
        while (sampled_ < target) {
            const int length = next_position_ == 0 ? prompt_ids : 1;
            const int pos = next_position_;
            // The batch and the new pending output must both fit the logical
            // limit, regardless of the context capacity reported by llama.
            if (pos + length >= logical_positions || !running() ||
                !engine.prepare_decode(pos, length) || !running()) return;
            event(Event::decode_entry, pos, length, sampled_);
            ++report.counts.decodes;
            const bool decoded = engine.decode();
            event(Event::decode_result, pos, length, sampled_, 0, decoded);
            if (!running() || !decoded) return;
            if (pos == 0) report.counts.prompt += length;
            next_position_ += length;

            const int logit_pos = next_position_ - 1;
            const int ordinal = sampled_ + 1;
            if (!running()) return;
            event(Event::sample_entry, logit_pos, 0, ordinal);
            ++report.counts.samples;
            const bool eligible = engine.sample();
            event(Event::sample_result, logit_pos, 0, ordinal, 0, eligible);
            if (!running()) return;
            if (!eligible) {
                report.outcome = Outcome::ineligible;
                return;
            }
            sampled_ = ordinal;
            ++report.counts.output;
        }
        event(Event::paused, 0, 0, 0, prior == State::fresh ? first_total : final_total);
        state_ = prior == State::fresh ? State::paused20 : State::paused35;
        report.outcome = Outcome::ok;
    }

private:
    enum class State { fresh, paused20, paused35, closed };
    State state_ = State::fresh;
    Scope scope_{};
    std::string_view first_step_, first_challenge_;
    std::array<char, 32> second_step_{}, second_challenge_{};
    int next_position_ = 0;
    int sampled_ = 0;
    int sequence_ = 0;
};

} // namespace orbit::meter
