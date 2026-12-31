#pragma once

#include "gate.h"

namespace orbit::meter {

// Includes the trailing LF; the parser receives only the JSON bytes.
constexpr std::size_t frame_bytes = 4096;
using Frame = std::array<char, frame_bytes>;

bool parse_command(std::string_view json, Command & command);
std::string_view encode_report(Frame & frame, const Command & command, std::string_view context, const Report & report);

} // namespace orbit::meter
