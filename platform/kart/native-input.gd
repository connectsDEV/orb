extends RefCounted
## Copy to scripts/room_input.gd beside the pinned game with kart-controls.patch.
## Trusted game authority only; this object never receives participant messages.

const INPUT_WINDOW_MS := 100
const PAIRED_LIMIT := 90

var _race
var _clock_bounds: Callable
var _slots: Dictionary = {}
var _seats_by_kart: Dictionary = {}
var _tactical_seats: Dictionary = {}
var _item_seats_by_kart: Dictionary = {}
var _bindings: Dictionary = {}
var _motion: Dictionary = {}
var _motion_in_flight := false
var _motion_dispatched_us := 0
var _pickups: Dictionary = {}
var _queued_items: Dictionary = {}
var _outcomes: Dictionary = {}
var _tick := -1
var _interrupted := false
var _input_ages: Array[int] = []
var _drivers: Dictionary = {}
var _physics_timing := {"count": 0, "totalUs": 0, "maxUs": 0}
var _paired: Dictionary = {}
# References to the paired rows still counting their first lease.
var _original_holds: Dictionary = {}

func _init() -> void:
	_input_ages.resize(INPUT_WINDOW_MS)
	_input_ages.fill(0)

static func record_timing(bucket: Dictionary, elapsed_us: int) -> void:
	bucket.count += 1
	bucket.totalUs += elapsed_us
	bucket.maxUs = maxi(bucket.maxUs, elapsed_us)

static func _new_paired_row() -> Dictionary:
	return {
		"eligible": 0, "delivered": 0, "applied": 0, "early": 0, "expired": 0,
		"noClock": 0, "fenced": 0, "missing": 0,
		"gate": {"count": 0, "totalUs": 0, "maxUs": 0},
	}

func metrics(mailbox: Dictionary) -> Dictionary:
	var paired: Dictionary = {}
	for seat in _slots:
		paired[seat] = _paired[seat].duplicate(true) if _paired.has(seat) else _new_paired_row()
	return {
		"ages": _input_ages.duplicate(), "drivers": _drivers.duplicate(true),
		"timing": {"mailbox": mailbox.duplicate(), "physics": _physics_timing.duplicate(), "paired": paired},
	}

## Bind one configured Quick Race before its physics steps. Indices are original grid slots.
## clock_bounds returns [earliest, latest] as PackedInt64Array in Room server ms, or empty if unknown.
## assists maps additional tactical seats to driver seats, not to grid slots.
func attach(race, slots: Dictionary, clock_bounds: Callable, assists: Dictionary = {}) -> bool:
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
	var tactical: Dictionary = {}
	var item_seats := by_kart.duplicate()
	for seat in assists:
		var driver = assists[seat]
		if not seat is String or seat.is_empty() or by_seat.has(seat) or not driver is String or not by_seat.has(driver):
			return false
		var kart = by_seat[driver]
		if item_seats[kart] != driver:
			return false
		tactical[seat] = kart
		item_seats[kart] = seat
	_race = race
	_slots = by_seat
	for seat in _slots:
		_drivers[seat] = {
			"received": 0, "taken": 0, "fenced": 0, "missing": 0,
			"noClock": 0, "early": 0, "expired": 0, "applied": 0,
			"minAgeMs": null, "maxAgeMs": null,
		}
	_seats_by_kart = by_kart
	_tactical_seats = tactical
	_item_seats_by_kart = item_seats
	_clock_bounds = clock_bounds
	race.room_input = self
	return true

func _attached() -> bool:
	return is_instance_valid(_race) and _race.room_input == self

func binding(member_id: String, seat: String, generation: int, active: bool) -> bool:
	if not _slots.has(seat) and not _tactical_seats.has(seat):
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
	if active and _slots.has(seat) and not _paired.has(seat):
		var row := _new_paired_row()
		_paired[seat] = row
		_original_holds[seat] = row
	elif not active:
		_original_holds.erase(seat)
	return true

func read(seat: Variant) -> Dictionary:
	var result := {"phase": "idle", "standings": [], "chargeId": null, "decisionId": null, "tactical": false, "deadlineMs": null}
	if not _attached():
		return result
	result["phase"] = _race.state
	result["standings"] = _standings()
	result["tactical"] = _tactical_seats.has(seat)
	var kart = _item_kart(seat)
	var pickup_state = _pickups.get(kart)
	if pickup_state != null and (not result["tactical"] or pickup_state["deadlineMs"] != null):
		result["decisionId"] = pickup_state["id"]
		# Room binds the cutoff to the decision, including after use, hold or expiry.
		result["deadlineMs"] = pickup_state["deadlineMs"]
		result["chargeId"] = _charge(kart, pickup_state)
	return result

func _standings() -> Array:
	var rows: Array = []
	rows.resize(_race.karts.size())
	for slot in rows.size():
		var kart = _race.karts[slot]
		var dnf: bool = _race.state == "done" and not kart.finished
		rows[slot] = {
			"slot": slot, "lap": maxi(0, kart.lap),
			"x": roundi(kart.pos.x * 1000.0), "y": roundi(kart.pos.y * 1000.0), "z": roundi(kart.pos.z * 1000.0),
			"place": null if dnf else kart.place,
			"finishMs": roundi(kart.finish_time * 1000.0) if kart.finished else null, "dnf": dnf,
		}
	return rows

## Do not acknowledge a frame which can still be consumed by a later native tick.
func advance(tick: int, frames: Dictionary) -> bool:
	if not _attached() or _interrupted or _motion_in_flight or tick <= _tick:
		return false
	_tick = tick
	if _race.state == "done":
		return true
	if not frames.is_empty() and not _original_holds.is_empty():
		_motion_dispatched_us = Time.get_ticks_usec()
	for seat in frames:
		if not _slots.has(seat):
			continue
		var holder = _bindings.get(seat)
		var frame: Dictionary = frames[seat]
		_drivers[seat].received += 1
		if holder != null and holder.get("member") != null and frame["generation"] == holder["generation"] and frame["epoch"] >= holder["epoch"]:
			holder["epoch"] = frame["epoch"]
			_motion[seat] = frame
		else:
			_drivers[seat].fenced += 1
	# AI can drive while a tactical action still needs a physical decision.
	if _motion.is_empty() and _queued_items.is_empty():
		return true
	_motion_in_flight = true
	# SceneTree emits physics_frame after the driver's _physics_process, so the
	# next physics step has taken or dropped this batch before it is retired.
	var wait_started_us := Time.get_ticks_usec()
	await _race.get_tree().physics_frame
	record_timing(_physics_timing, Time.get_ticks_usec() - wait_started_us)
	_motion.clear()
	_motion_in_flight = false
	return _attached() and not _interrupted

func interrupt() -> void:
	_interrupted = true
	_motion.clear()
	close_items()

func is_interrupted() -> bool:
	return _interrupted

func close_items() -> void:
	for seat in _queued_items.keys():
		_reject_queued(seat)

## Called only by the existing native race step. No second clock or physics loop.
func take_motion() -> Variant:
	if _motion.is_empty():
		return null
	var frames := _motion
	_motion = {}
	for seat in frames:
		_drivers[seat].taken += 1
	return frames

func holds(kart) -> bool:
	var holder = _bindings.get(_seats_by_kart.get(kart))
	return holder != null and holder.get("member") != null

func drive_input(kart, frames: Variant) -> Dictionary:
	# A held seat without a fresh sample is neutral, not AI.
	var seat = _seats_by_kart[kart]
	var sample: Dictionary = _drivers[seat]
	var missing: bool = _interrupted or frames == null or not frames.has(seat)
	var row = _original_holds.get(seat)
	if row != null:
		if _race.state == "racing":
			if not missing:
				record_timing(row.gate, Time.get_ticks_usec() - _motion_dispatched_us)
				row.delivered += 1
			row.eligible += 1
			if row.eligible == PAIRED_LIMIT:
				_original_holds.erase(seat)
		else:
			row = null
	if missing:
		sample.missing += 1
		if row != null:
			row.missing += 1
		return {}
	var motion: Dictionary = frames[seat]
	var holder = _bindings.get(seat)
	if holder == null or holder.get("member") == null or motion["generation"] != holder["generation"] or motion["epoch"] != holder["epoch"]:
		sample.fenced += 1
		if row != null:
			row.fenced += 1
		return {}
	var bounds := _trusted_bounds()
	if bounds.is_empty():
		sample.noClock += 1
		if row != null:
			row.noClock += 1
		return {}
	var age: int = bounds[1] - motion["issuedAtMs"]
	if sample.minAgeMs == null or age < sample.minAgeMs:
		sample.minAgeMs = age
	if sample.maxAgeMs == null or age > sample.maxAgeMs:
		sample.maxAgeMs = age
	if motion["issuedAtMs"] > bounds[0]:
		sample.early += 1
		if row != null:
			row.early += 1
		return {}
	if bounds[1] >= motion["expiresAtMs"] or age >= INPUT_WINDOW_MS:
		sample.expired += 1
		if row != null:
			row.expired += 1
		return {}
	sample.applied += 1
	if row != null:
		row.applied += 1
	_input_ages[age] += 1
	return motion["value"]

func _trusted_bounds() -> PackedInt64Array:
	if not _clock_bounds.is_valid():
		return PackedInt64Array()
	var bounds: PackedInt64Array = _clock_bounds.call()
	return bounds if bounds.size() == 2 and bounds[0] <= bounds[1] else PackedInt64Array()

func _item_kart(seat: Variant) -> Variant:
	if _tactical_seats.has(seat):
		return _tactical_seats[seat]
	var kart = _slots.get(seat)
	return kart if _item_seats_by_kart.get(kart) == seat else null

func has_assist(kart) -> bool:
	return _tactical_seats.has(_item_seats_by_kart.get(kart))

func pickup(kart) -> void:
	if not _item_seats_by_kart.has(kart):
		return
	var previous = _pickups.get(kart)
	var serial: int = 1 if previous == null else previous["serial"] + 1
	var deadline: Variant = null
	if has_assist(kart):
		var bounds := _trusted_bounds()
		if not bounds.is_empty():
			# Use the lower bound to avoid extending the window past its original pickup.
			deadline = bounds[0] + floori(kart.ai_item_t * 1000.0)
	_pickups[kart] = {
		"id": "%d:%d" % [_race.karts.find(kart), serial], "serial": serial, "held": false, "deadlineMs": deadline,
	}

func _charge(kart, pickup_state: Dictionary) -> Variant:
	if _interrupted or _race.state != "racing" or kart.finished or pickup_state["held"] or kart.item_count != 1 or not _race._can_use_item(kart):
		return null
	if has_assist(kart):
		var deadline = pickup_state["deadlineMs"]
		var bounds := _trusted_bounds()
		if deadline == null or bounds.is_empty() or bounds[1] >= deadline:
			return null
	return pickup_state["id"]

## Only a fresh native item-box contact can supersede unspent held or expired stock.
func replace_item(kart) -> bool:
	if not has_assist(kart) or _queued_items.has(_item_seats_by_kart[kart]):
		return false
	var pickup_state = _pickups[kart]
	var deadline = pickup_state["deadlineMs"]
	if not pickup_state["held"] and deadline != null:
		var bounds := _trusted_bounds()
		if bounds.is_empty() or bounds[0] < deadline:
			return false
	kart.item = -1
	kart.item_count = 0
	return true

func _owns_item(order: Dictionary) -> bool:
	var holder = _bindings.get(order["seatId"])
	return holder != null and holder.get("member") == order["memberId"] and holder.get("generation") == order["generation"]

func _valid_order(kart, pickup_state: Variant, order: Dictionary) -> bool:
	return pickup_state != null and _owns_item(order) and order["chargeId"] == pickup_state["id"] and order["deadlineMs"] == pickup_state["deadlineMs"] and \
		(order["decision"] == "use-now" or (order["decision"] == "hold" and has_assist(kart))) and \
		order["chargeId"] == _charge(kart, pickup_state)

func _reject_queued(seat: String) -> void:
	if _queued_items.has(seat):
		_outcomes[_queued_items[seat]["submissionId"]] = "rejected"
		_queued_items.erase(seat)

func enqueue_item(order: Dictionary) -> void:
	var submission: String = order["submissionId"]
	if _outcomes.has(submission):
		return
	var seat: String = order["seatId"]
	var kart = _item_kart(seat)
	if not _attached() or _queued_items.has(seat) or not _valid_order(kart, _pickups.get(kart), order):
		_outcomes[submission] = "rejected"
		return
	_outcomes[submission] = "proposed"
	_queued_items[seat] = order

## Called only at the native item's opportunity in Race.step.
func apply_item(kart) -> void:
	var seat = _item_seats_by_kart.get(kart)
	var order = _queued_items.get(seat)
	if order == null:
		return
	_queued_items.erase(seat)
	var submission: String = order["submissionId"]
	var pickup_state = _pickups.get(kart)
	if not _valid_order(kart, pickup_state, order):
		_outcomes[submission] = "rejected"
		return
	if order["decision"] == "hold":
		pickup_state["held"] = true
		_outcomes[submission] = "applied"
		return
	var before: int = kart.item_count
	_outcomes[submission] = "unknown"
	_race._use_item(kart)
	_outcomes[submission] = "applied" if kart.item_count == before - 1 else "rejected"

func lookup(submission_id: String) -> String:
	return _outcomes.get(submission_id, "unknown")
