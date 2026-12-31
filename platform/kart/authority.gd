extends SceneTree
## Copy to scripts/room_authority.gd. Run headless with an exclusive supervisor pipe.

const Race = preload("res://scripts/race.gd")
const RoomInput = preload("res://scripts/room_input.gd")
const StrictJson = preload("res://addons/bagle_room/strict_json.gd")
const MAX_LINE_BYTES: int = 8192 # Includes the LF.
const MAX_SAFE_INT: int = 9007199254740991
const DRIVERS = {"host": 0, "guest": 1}
const ASSISTS = {"tactics": "guest"}
const CLOCK_MARGIN_MS: float = 20.0
const CLOCK_DRIFT_MS: float = 32.0
const MAX_CLOCK_SAMPLE_MS: float = 8.0

var _reader: Thread = Thread.new()
var _mailbox_lock: Mutex = Mutex.new()
var _read_next: Semaphore = Semaphore.new()
var _line: String = ""
var _line_received_us := 0
var _line_ready: bool = false
var _mailbox_timing := {"count": 0, "totalUs": 0, "maxUs": 0}
var _reader_stopping: bool = false
var _handling_line: bool = false
var _stopping: bool = false
var _decoder := StrictJson.new()
var _seq: int = 0
var _race: Race
var _port: RoomInput
var _started: bool = false
var _halted: bool = false
var _clock_failed: bool = false
var _last_wall_ms: float = 0.0
var _origin_offset_ms: float = 0.0
var _origin_error_ms: float = 0.0
var _last_offset_ms: float = 0.0
var _last_error_ms: float = 0.0

func _initialize() -> void:
	if DisplayServer.get_name() != "headless":
		quit(1)
		return
	# Headless Godot sleeps between idle mailbox reads even with physics
	# running. Bound that idle delay here, never on a graphical client.
	OS.low_processor_usage_mode_sleep_usec = 2000
	if _clock_bounds().is_empty() or _reader.start(_read_stdin) != OK:
		quit(1)

func _read_stdin() -> void:
	while true:
		var line: String = OS.read_string_from_stdin(MAX_LINE_BYTES + 1)
		var received_us := Time.get_ticks_usec()
		_mailbox_lock.lock()
		_line = line
		_line_received_us = received_us
		_line_ready = true
		_mailbox_lock.unlock()
		# One slot. Do not start another blocking read until the main thread has
		# finished dispatching this command (including retirement of any frames).
		_read_next.wait()
		_mailbox_lock.lock()
		var stopping: bool = _reader_stopping
		_mailbox_lock.unlock()
		if stopping:
			return

func _process(_delta: float) -> bool:
	if _stopping or _handling_line:
		return false
	_mailbox_lock.lock()
	var ready: bool = _line_ready
	var line: String = _line
	var received_us := _line_received_us
	_line_ready = false
	_line = ""
	_mailbox_lock.unlock()
	if ready:
		RoomInput.record_timing(_mailbox_timing, Time.get_ticks_usec() - received_us)
		_handling_line = true
		_accept_line(line)
	return false

func _physics_process(delta: float) -> bool:
	if _stopping or _halted or not _started or _race.state == "done":
		return false
	_sample_wall_ms()
	if not _clock_failed:
		_race.step(delta, {})
	if _clock_failed:
		_stop(1)
	return false

func _stop(code: int) -> void:
	if _stopping:
		return
	_stopping = true
	if _port != null:
		_port.interrupt()
	_mailbox_lock.lock()
	var reader_parked: bool = _handling_line or _line_ready
	_reader_stopping = true
	_mailbox_lock.unlock()
	if reader_parked:
		_read_next.post()
		_reader.wait_to_finish()
	else:
		# A clock fault can arrive during a blocking read. There is no way to
		# cancel that read from GDScript; do not hang awaiting further input.
		OS.kill(OS.get_process_id())
	quit(code)

func _clock_bounds() -> PackedInt64Array:
	var wall: float = _sample_wall_ms()
	if wall == 0.0:
		return PackedInt64Array()
	var margin: float = CLOCK_MARGIN_MS + 2.0 * _last_error_ms
	return PackedInt64Array([floori(wall - margin), ceili(wall + margin)])

func _sample_wall_ms() -> float:
	if _clock_failed:
		return 0.0
	# Room must use this host's Unix clock without offsets. Monotonic time is
	# only a discontinuity guard, never a source of Room timestamps.
	var before: float = Time.get_ticks_usec() / 1000.0
	var wall: float = Time.get_unix_time_from_system() * 1000.0
	var after: float = Time.get_ticks_usec() / 1000.0
	var elapsed: float = after - before
	if not is_finite(wall) or wall <= 0.0 or wall < _last_wall_ms or elapsed < 0.0:
		_clock_failed = true
		return 0.0
	if elapsed > MAX_CLOCK_SAMPLE_MS:
		return 0.0
	var sample_error: float = elapsed * 0.5
	var offset: float = wall - (before + sample_error)
	if _last_wall_ms == 0.0:
		_origin_offset_ms = offset
		_origin_error_ms = sample_error
	elif (absf(offset - _origin_offset_ms) > CLOCK_DRIFT_MS + sample_error + _origin_error_ms
			or absf(offset - _last_offset_ms) > CLOCK_DRIFT_MS + sample_error + _last_error_ms):
		_clock_failed = true
		return 0.0
	_last_wall_ms = wall
	_last_offset_ms = offset
	_last_error_ms = sample_error
	return wall

func _accept_line(line: String) -> void:
	if line.is_empty():
		_stop(0)
		return
	var message: Variant = _decode_line(line)
	if not _has_keys(message, ["seq", "op", "args"]) or not message["op"] is String or not message["args"] is Array:
		_stop(1)
		return
	var seq: int = _integer(message["seq"], 1)
	if seq <= _seq or (_seq == 0 and seq != 1):
		_stop(1)
		return
	_seq = seq
	var result: Variant = await _dispatch(message["op"], message["args"])
	if _stopping:
		return
	if result == null or _clock_failed:
		_stop(1)
		return
	var reply: String = JSON.stringify({"seq": seq, "result": result})
	if reply.to_utf8_buffer().size() >= MAX_LINE_BYTES:
		_stop(1)
		return
	print(reply)
	_handling_line = false
	_read_next.post()

func _decode_line(line: String) -> Variant:
	var payload: String = line.trim_suffix("\n")
	if payload.length() >= MAX_LINE_BYTES or payload.to_utf8_buffer().size() >= MAX_LINE_BYTES:
		return null
	return _decoder.parse_object(payload)

func _dispatch(op: String, args: Array) -> Variant:
	if op == "setup":
		if _race != null or args.size() != 2 or args[1] != RoomInput.INPUT_WINDOW_MS:
			return null
		var room_seed: int = _integer(args[0], 1, 2147483647)
		if room_seed < 0 or _clock_bounds().is_empty():
			return null
		_race = Race.new()
		root.add_child(_race)
		_race.setup(0, "quick", [0, 1, 2, 3], -1, PackedFloat32Array(), room_seed)
		_port = RoomInput.new()
		return true if _port.attach(_race, DRIVERS, _clock_bounds, ASSISTS) else null
	if _port == null:
		return null
	match op:
		"start":
			if not args.is_empty() or _started or _clock_bounds().is_empty():
				return null
			_started = true
			return true
		"binding":
			if args.size() != 4 or not _text(args[0]) or not _text(args[1]) or not args[3] is bool:
				return null
			var generation: int = _integer(args[2], 1)
			if generation < 0:
				return null
			if _halted and args[3]:
				return false
			return _port.binding(args[0], args[1], generation, args[3])
		"read":
			if args.size() != 1 or (args[0] != null and not _text(args[0])):
				return null
			return _port.read(args[0])
		"advance":
			if args.size() != 2 or not args[1] is Dictionary or (not _started and not args[1].is_empty()):
				return null
			var tick: int = _integer(args[0], 0)
			if tick < 0 or not _normalize_frames(args[1]):
				return null
			return await _port.advance(tick, args[1])
		"enqueue":
			if not _started or args.size() != 1 or not _normalize_order(args[0]):
				return null
			_port.enqueue_item(args[0])
			return true # Admission only. Commit occurs during native physics.
		"lookup":
			if args.size() != 1 or not _text(args[0]):
				return null
			return _port.lookup(args[0])
		"halt":
			if not args.is_empty() or not _started or _halted:
				return null
			_halted = true
			_port.close_items()
			return true
		"metrics":
			if not args.is_empty():
				return null
			return _port.metrics(_mailbox_timing)
	return null

func _normalize_frames(frames: Dictionary) -> bool:
	for seat: Variant in frames:
		var frame: Variant = frames[seat]
		if not DRIVERS.has(seat) or not _has_keys(frame, ["generation", "epoch", "issuedAtMs", "expiresAtMs", "value"]):
			return false
		var motion: Variant = frame["value"]
		if not _has_keys(motion, ["steer", "throttle", "brake", "drift"]) or not motion["drift"] is bool:
			return false
		if not _number(motion["steer"], -1.0, 1.0) or not _number(motion["throttle"], 0.0, 1.0) or not _number(motion["brake"], 0.0, 1.0):
			return false
		if not _normalize_integer(frame, "generation", 1) or not _normalize_integer(frame, "epoch", 1) or not _normalize_integer(frame, "issuedAtMs", 0) or not _normalize_integer(frame, "expiresAtMs", 1):
			return false
		if frame["expiresAtMs"] - frame["issuedAtMs"] != RoomInput.INPUT_WINDOW_MS:
			return false
	return true

func _normalize_order(order: Variant) -> bool:
	if not _has_keys(order, ["submissionId", "memberId", "seatId", "generation", "chargeId", "deadlineMs", "decision"]):
		return false
	if not _text(order["submissionId"]) or not _text(order["memberId"]) or not _seat(order["seatId"]) or not _text(order["chargeId"], 64):
		return false
	if order["decision"] != "use-now" and order["decision"] != "hold":
		return false
	return _normalize_integer(order, "generation", 1) and (order["deadlineMs"] == null or _normalize_integer(order, "deadlineMs", 0))

func _has_keys(value: Variant, keys: Array) -> bool:
	if not value is Dictionary or value.size() != keys.size():
		return false
	for key: String in keys:
		if not value.has(key):
			return false
	return true

func _seat(value: Variant) -> bool:
	return DRIVERS.has(value) or ASSISTS.has(value)

func _text(value: Variant, maximum: int = 512) -> bool:
	return value is String and not value.is_empty() and value.length() <= maximum

func _number(value: Variant, minimum: float, maximum: float) -> bool:
	return (value is int or value is float) and is_finite(float(value)) and value >= minimum and value <= maximum

func _integer(value: Variant, minimum: int, maximum: int = MAX_SAFE_INT) -> int:
	if not _number(value, float(minimum), float(maximum)) or floorf(float(value)) != float(value):
		return -1
	return int(value)

func _normalize_integer(object: Dictionary, key: String, minimum: int) -> bool:
	var number: int = _integer(object[key], minimum)
	if number < 0:
		return false
	object[key] = number
	return true
