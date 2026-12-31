extends RefCounted
## Copy to scripts/room_input.gd beside the pinned game with kart-controls.patch.
## Trusted game authority only; this object never receives participant messages.

var _race
var _clock_bounds: Callable
var _slots: Dictionary = {}
var _seats_by_kart: Dictionary = {}
var _bindings: Dictionary = {}
var _motion: Dictionary = {}
var _motion_in_flight := false
var _pickups: Dictionary = {}
var _queued_items: Dictionary = {}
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
	_bindings[seat] = {"member": member_id if active else null, "generation": generation, "epoch": 0}
	_motion.erase(seat)
	_reject_queued(seat)
	return true

func read(seat: Variant) -> Dictionary:
	if not _attached():
		return {"phase": "idle", "chargeId": null, "decisionId": null}
	var kart = _slots.get(seat)
	return {"phase": _race.state, "chargeId": _charge(kart), "decisionId": _decision(kart)}

## Do not acknowledge a frame which can still be consumed by a later native tick.
func advance(tick: int, frames: Dictionary) -> bool:
	if not _attached() or _interrupted or _motion_in_flight or tick <= _tick:
		return false
	_tick = tick
	if frames.is_empty():
		return true
	_motion_in_flight = true
	for seat in frames:
		var holder: Dictionary = _bindings.get(seat, {})
		var frame: Dictionary = frames[seat]
		if holder.get("member") != null and frame["generation"] == holder["generation"] and frame["epoch"] >= holder["epoch"]:
			holder["epoch"] = frame["epoch"]
			_motion[seat] = frame
	# At most the next existing race step takes the batch. If no step ran (paused, or no
	# physics tick this frame), drop it before completing this call.
	await _race.get_tree().process_frame
	_motion.clear()
	_motion_in_flight = false
	return _attached() and not _interrupted

func interrupt() -> void:
	_interrupted = true
	_motion.clear()
	for order in _queued_items.values():
		_outcomes[order["submissionId"]] = "rejected"
	_queued_items.clear()

## Called only by the existing native race step. No second clock or physics loop.
func take_motion() -> Variant:
	if _motion.is_empty():
		return null
	var frames := _motion
	_motion = {}
	return frames

func holds(kart) -> bool:
	var holder = _bindings.get(_seats_by_kart.get(kart))
	return holder != null and holder.get("member") != null

func drive_input(kart, frames: Variant) -> Dictionary:
	# A held seat without a fresh sample is neutral, not AI.
	if _interrupted or frames == null or not _clock_bounds.is_valid():
		return {}
	var seat = _seats_by_kart.get(kart)
	var motion = frames.get(seat)
	var holder = _bindings.get(seat)
	if motion == null or holder == null or holder.get("member") == null or motion["generation"] != holder["generation"] or motion["epoch"] != holder["epoch"]:
		return {}
	var bounds: PackedInt64Array = _clock_bounds.call()
	if bounds.size() != 2 or motion["issuedAtMs"] > bounds[0] or bounds[0] > bounds[1] or bounds[1] >= motion["expiresAtMs"]:
		return {}
	return motion["value"]

func pickup(kart) -> void:
	if _seats_by_kart.has(kart):
		_pickups[kart] = int(_pickups.get(kart, 0)) + 1

func _decision(kart) -> Variant:
	return str(_pickups[kart]) if _pickups.has(kart) else null

func _charge(kart) -> Variant:
	if _interrupted or kart == null or _race.state != "racing" or kart.finished or kart.item_count != 1 or not _race._can_use_item(kart):
		return null
	return _decision(kart)

func _owns_item(order: Dictionary) -> bool:
	var holder: Dictionary = _bindings.get(order["seatId"], {})
	return _attached() and not _interrupted and holder.get("member") == order["memberId"] and holder.get("generation") == order["generation"]

func _reject_queued(seat: String) -> void:
	if _queued_items.has(seat):
		_outcomes[_queued_items[seat]["submissionId"]] = "rejected"
		_queued_items.erase(seat)

func enqueue_item(order: Dictionary) -> void:
	var submission: String = order["submissionId"]
	if _outcomes.has(submission):
		return
	var seat: String = order["seatId"]
	if not _owns_item(order) or _queued_items.has(seat):
		_outcomes[submission] = "rejected"
		return
	_outcomes[submission] = "proposed"
	_queued_items[seat] = order

## Called only from Race.step, which the original game does not invoke while paused.
func apply_items() -> void:
	if _queued_items.is_empty():
		return
	var orders = _queued_items
	_queued_items = {}
	for order in orders.values():
		_commit_item(order)

func _commit_item(order: Dictionary) -> void:
	var submission: String = order["submissionId"]
	var kart = _slots.get(order["seatId"])
	if not _owns_item(order) or _charge(kart) != order["chargeId"]:
		_outcomes[submission] = "rejected"
		return
	var before: int = kart.item_count
	_outcomes[submission] = "unknown"
	_race._use_item(kart)
	_outcomes[submission] = "applied" if kart.item_count == before - 1 else "rejected"

func lookup(submission_id: String) -> String:
	return _outcomes.get(submission_id, "unknown")
