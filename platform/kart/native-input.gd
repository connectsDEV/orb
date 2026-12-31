extends RefCounted
## Copy to scripts/room_input.gd beside the pinned game with kart-controls.patch.
## Trusted game authority only; this object never receives participant messages.

var _race
var _clock_bounds: Callable
var _slots: Dictionary = {}
var _seats_by_kart: Dictionary = {}
var _bindings: Dictionary = {}
var _frames: Dictionary = {}
var _pickups: Dictionary = {}
var _outcomes: Dictionary = {}
var _tick := -1
var _interrupted := false

## Bind one configured Quick Race before its physics steps. Indices are original grid slots.
## clock_bounds returns [earliest, latest] as PackedInt64Array in Room server ms, or empty if unknown.
func attach(race, slots: Dictionary, clock_bounds: Callable) -> bool:
	if _race != null or race.room_input != null or race.mode != "quick" or race.state != "countdown" or slots.is_empty():
		return false
	var by_seat: Dictionary = {}
	var by_kart: Dictionary = {}
	for seat in slots:
		var index = slots[seat]
		if not seat is String or seat.is_empty() or not index is int or index < 0 or index >= race.karts.size():
			return false
		var kart = race.karts[index]
		if kart == race.player or by_kart.has(kart):
			return false
		by_seat[seat] = kart
		by_kart[kart] = seat
	_race = race
	_slots = by_seat
	_seats_by_kart = by_kart
	_clock_bounds = clock_bounds
	race.room_input = self
	return true

func _attached() -> bool:
	return is_instance_valid(_race) and _race.room_input == self

func binding(member_id: String, seat: String, generation: int, active: bool) -> bool:
	if not _slots.has(seat):
		return not active
	var previous: Dictionary = _bindings.get(seat, {})
	var previous_generation: int = previous.get("generation", 0)
	if active:
		if not _attached() or _interrupted or _race.state == "done" or generation <= previous_generation or previous.get("member") != null:
			return false
	elif generation < previous_generation:
		return true # A repeat fence for an older lease cannot displace its successor.
	elif generation == previous_generation and previous.get("member") != null and previous["member"] != member_id:
		return false
	_bindings[seat] = {"member": member_id if active else null, "generation": generation}
	_frames.erase(seat)
	return true

func read(seat: Variant) -> Dictionary:
	if not _attached():
		return {"phase": "idle", "chargeId": null, "decisionId": null}
	var kart = _slots.get(seat)
	return {"phase": _race.state, "chargeId": _charge(kart), "decisionId": _decision(kart)}

func stage(tick: int, frames: Dictionary) -> bool:
	if not _attached() or _interrupted or tick <= _tick:
		return false
	_tick = tick
	_frames = frames
	return true

func interrupt() -> void:
	# A cached frame is never usable after the trusted native channel is fenced.
	_interrupted = true
	_frames.clear()

## Called only by the existing native race step. No second clock or physics loop.
func drive_inputs() -> Dictionary:
	var inputs: Dictionary = {}
	if _bindings.is_empty():
		return inputs
	var bounds := PackedInt64Array()
	if not _interrupted and not _frames.is_empty() and _clock_bounds.is_valid():
		bounds = _clock_bounds.call()
	for seat in _bindings:
		var binding_: Dictionary = _bindings[seat]
		if binding_["member"] == null:
			continue
		var motion: Dictionary = _frames.get(seat, {})
		# A held seat without a fresh sample is neutral, not AI. Revocation removes it from this map.
		inputs[_slots[seat]] = motion["value"] if (not motion.is_empty() and motion["generation"] == binding_["generation"]
			and bounds.size() == 2 and motion["issuedAtMs"] <= bounds[0] and bounds[0] <= bounds[1]
			and bounds[1] < motion["expiresAtMs"]) else {}
	return inputs

func pickup(kart) -> void:
	if _seats_by_kart.has(kart):
		_pickups[kart] = int(_pickups.get(kart, 0)) + 1

func _decision(kart) -> Variant:
	return str(_pickups[kart]) if _pickups.has(kart) else null

func _charge(kart) -> Variant:
	if _interrupted or kart == null or _race.state != "racing" or kart.finished or kart.item < 0 or kart.item_count != 1 or kart.roulette_t > 0.0 or kart.spin_t > 0.0:
		return null
	return _decision(kart)

func use_item(order: Dictionary) -> void:
	var submission: String = order["submissionId"]
	if _outcomes.has(submission):
		return
	var seat: String = order["seatId"]
	var holder: Dictionary = _bindings.get(seat, {})
	var kart = _slots.get(seat)
	if not _attached() or holder.get("member") != order["memberId"] or holder.get("generation") != order["generation"] or _charge(kart) != order["chargeId"]:
		_outcomes[submission] = "rejected"
		return
	var before: int = kart.item_count
	_outcomes[submission] = "unknown"
	_race._use_item(kart)
	_outcomes[submission] = "applied" if kart.item_count == before - 1 else "rejected"

func lookup(submission_id: String) -> String:
	return _outcomes.get(submission_id, "unknown")
