#include "wire.h"

#include <cstdio>
#include <cstdlib>
#include <string>

namespace {
using namespace orbit::meter;
using View = std::string_view;
constexpr char step1[] = "11111111111111111111111111111111";
constexpr char step2[] = "22222222222222222222222222222222";
constexpr char challenge1[] = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
constexpr char challenge2[] = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
constexpr char challenge3[] = "cccccccccccccccccccccccccccccccc";
constexpr char first_json[] = R"({"action":"first","authorization":null,"stepId":"11111111111111111111111111111111","challenge":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","scope":{"servedModel":"a/b","providerId":"p","generation":"g","decisionId":"L:1","grantId":"x","allocationId":"y","approvalDigest":"sha256:z","seatGeneration":1,"seatId":"s","roomId":"r","buildId":"b","projectId":"o"}})";

void require(bool pass, const char * message) {
    if (!pass) { std::fputs(message, stderr); std::fputc('\n', stderr); std::exit(1); }
}

struct EngineCalls {
    int opens = 0, decodes = 0, samples = 0;
    bool connected = true;
    int stop_on_decode = 0, fail_decode = 0, ineligible_sample = 0;
    std::array<int, 5> positions{}, lengths{};

    bool open() { ++opens; return true; }
    bool prepare_decode(int position, int length) {
        if (decodes >= static_cast<int>(positions.size())) return false;
        positions[decodes] = position;
        lengths[decodes] = length;
        return true;
    }
    bool decode() {
        ++decodes;
        if (stop_on_decode == decodes) connected = false;
        return fail_decode != decodes;
    }
    bool sample() { return ++samples != ineligible_sample; }
};

struct Session {
    Trial trial;
    EngineCalls engine;
    Command first, resume, release;
    Report report;

    Session() {
        require(parse_command(first_json, first), "first command must parse regardless of key order");
        resume = {Action::resume, first.scope, step2, challenge2, step1, "20"};
        release = {Action::release, first.scope, step2, challenge3, step2, "35"};
    }

    Outcome run(const Command & command) {
        trial.advance(command, engine, [&] { return engine.connected; }, report);
        return report.outcome;
    }
};

void successful_trial() {
    Session session;
    require(session.run(session.first) == Outcome::ok, "first cut must succeed");
    const auto & report = session.report;
    require(report.size == 9 && report.trace[8].event == Event::paused && report.trace[8].total == 20 &&
        report.counts.prompt == 10 && report.counts.output == 2 && report.counts.decodes == 2 && report.counts.samples == 2,
        "first pause must leave output 2 pending and count only completed calls");
    require(report.trace[6].event == Event::sample_entry && report.trace[6].position == 10 && report.trace[6].sample == 2,
        "output 2 must use position 10 logits");

    require(session.run(session.resume) == Outcome::ok, "matching durable 20 must release one continuation");
    require(report.size == 14 && report.trace[0].event == Event::authorized && report.trace[0].sequence == 10 &&
        report.trace[0].total == 20 && report.trace[1].event == Event::decode_entry && report.trace[1].sample == 2 &&
        report.trace[12].event == Event::sample_result && report.trace[12].position == 13 && report.trace[12].sample == 5 &&
        report.trace[13].event == Event::paused && report.trace[13].total == 35 && report.counts.prompt == 0 &&
        report.counts.output == 3 && report.counts.decodes == 3 && report.counts.samples == 3,
        "second cut must decode pending output 2, never decode output 5, and retain trace continuity");
    require(session.engine.positions == std::array<int, 5>{0, 10, 11, 12, 13} &&
        session.engine.lengths == std::array<int, 5>{10, 1, 1, 1, 1}, "the engine must see explicit consecutive positions");
    Frame frame;
    const auto second_reply = encode_report(frame, session.resume, session.trial.context(), report);
    require(!second_reply.empty() && second_reply.back() == '\n' && second_reply.find("\"counts\"") != View::npos &&
        second_reply.find("\"choice\"") == View::npos, "report counts but no fixture choice at the 35 pause");

    require(session.run(session.release) == Outcome::ok && report.size == 2 && report.trace[0].total == 35 &&
        report.trace[0].event == Event::authorized && report.trace[1].event == Event::released && report.trace[1].sequence == 25,
        "final authorization must release without any engine work");
    require(session.trial.context() == challenge1 && session.engine.opens == 1 && session.engine.decodes == 5 && session.engine.samples == 5,
        "one context, no replay, no decoding or sampling at release");
    require(session.run(session.release) == Outcome::rejected && session.engine.decodes == 5, "release is single use");
}

void rejected_gates() {
    for (int failure = 0; failure < 6; ++failure) {
        Session session;
        require(session.run(session.first) == Outcome::ok, "first cut must succeed before testing authorization");
        auto invalid = session.resume;
        switch (failure) {
            case 0: invalid.authorized_total = "35"; break;
            case 1: invalid.authorized_step = step2; break;
            case 2: invalid.scope[9] = "other-generation"; break;
            case 3: invalid.challenge = challenge1; break;
            case 4: invalid = session.release; break;
            case 5: invalid = session.first; break;
        }
        require(session.run(invalid) == Outcome::rejected && session.report.size == 0 &&
            session.run(session.resume) == Outcome::rejected && session.engine.decodes == 2 && session.engine.samples == 2,
            "wrong, stale or duplicated authorization must terminally fence the pending output");
    }
    Session session;
    require(session.run(session.first) == Outcome::ok && session.run(session.resume) == Outcome::ok,
        "reach final gate before testing terminal authorization");
    auto invalid = session.release;
    invalid.authorized_total = "20";
    require(session.run(invalid) == Outcome::rejected && session.report.size == 0 && session.engine.decodes == 5,
        "an old cumulative authorization cannot release a choice");

    Session expired;
    require(expired.run(expired.first) == Outcome::ok && expired.run(expired.resume) == Outcome::ok,
        "reach final gate before testing expiry");
    expired.engine.connected = false;
    require(expired.run(expired.release) == Outcome::fenced && expired.report.size == 0 &&
        expired.engine.decodes == 5 && expired.engine.samples == 5, "a final fence must suppress even an authorized release");
}

void failed_engine() {
    Session stopped;
    stopped.engine.stop_on_decode = 1;
    require(stopped.run(stopped.first) == Outcome::fenced && stopped.engine.decodes == 1 && stopped.engine.samples == 0,
        "an in-flight fence must prevent the next sample");
    Session failed;
    failed.engine.fail_decode = 2;
    require(failed.run(failed.first) == Outcome::engine && failed.engine.samples == 1 && !failed.report.trace[5].ok &&
        failed.run(failed.resume) == Outcome::rejected, "decode failure must not emit a pause or allow a retry");
    Session early_end;
    early_end.engine.ineligible_sample = 2;
    require(early_end.run(early_end.first) == Outcome::ineligible && early_end.report.counts.output == 1 &&
        early_end.report.size == 8 && !early_end.report.trace[7].ok && early_end.run(early_end.resume) == Outcome::rejected,
        "ineligible samples are observed but never billed or forced to quota");
    Session paused;
    require(paused.run(paused.first) == Outcome::ok, "first cut must reach the gate");
    paused.engine.connected = false;
    require(paused.run(paused.resume) == Outcome::fenced && paused.engine.decodes == 2 && paused.engine.samples == 2,
        "a stop before dispatch must not decode a pending token even with the correct authorization");
}

void strict_wire() {
    const auto suffix = View(first_json).substr(1);
    Command command;
    const std::string duplicate = std::string("{\"action\":\"release\",") + std::string(suffix);
    require(!parse_command(duplicate, command), "reject an ambiguous duplicate action");
    const std::string extra = std::string(first_json) + "{}";
    require(!parse_command(extra, command), "reject a second object in one frame");
    std::string oversized(first_json);
    oversized.resize(frame_bytes, ' ');
    require(!parse_command(oversized, command), "reject a command whose newline would exceed the frame limit");
    std::string unsafe(first_json);
    unsafe.replace(unsafe.find("seatGeneration\":1") + View("seatGeneration\":").size(), 1, "9007199254740992");
    require(!parse_command(unsafe, command), "reject a seat generation unsafe for the host");
}
} // namespace

int main() {
    successful_trial();
    rejected_gates();
    failed_engine();
    strict_wire();
}
