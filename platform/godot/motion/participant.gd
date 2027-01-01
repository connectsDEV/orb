extends Control

const RoomClient = preload("res://addons/bagle_room/room_client.gd")
const SELECTION = {"gameId": "relay-run", "definitionVersion": "1.0"}
const REQUEST_INTERVAL_MS := 100
const RESUME_OPEN_TIMEOUT_MS := 5000
const TERMINAL_HOLD_SECONDS := 2.0

# Only the native participant disconnects and resumes, after its single input.
enum Stage { PLAYING, WAITING_TO_RESUME, RESUMING, RESUMED, FINISHED }

@onready var _status: Label = %Status

var _room: RoomClient
var _web := OS.has_feature("web")
var _window: JavaScriptObject
var _stage := Stage.PLAYING
var _url := ""
var _scope := {}
var _admission := ""
var _resume_token := ""
var _resume_reader: Thread
var _resume_open_until := 0
var _next_request := 0
var _snapshot_next := true
var _offer := ""
var _claim_sent := false
var _input_sent := false
var _last_view := {}

func _ready() -> void:
	var raw: Variant
	if _web:
		_window = JavaScriptBridge.get_interface("window")
		if _window != null:
			raw = _window.bagleInvite
			_window.bagleInvite = ""
	else:
		raw = OS.get_environment("BAGLE_INVITE")
		OS.unset_environment("BAGLE_INVITE")
	var parser := JSON.new()
	if not raw is String or parser.parse(raw) != OK or not _valid_invite(parser.data):
		_fail("invalid_invite")
		return
	var invite: Dictionary = parser.data
	_url = invite.url
	_scope = invite.scope
	_admission = invite.admission
	if not _web:
		_resume_token = invite.resumeToken
	_room = RoomClient.new()
	_room.phase_changed.connect(_phase_changed)
	_room.offers_changed.connect(_offers_changed)
	_room.replied.connect(_replied)
	_room.failed.connect(_failed)
	add_child(_room)
	if _room.open_room(_url, invite.token, _scope, SELECTION) != OK:
		_fail("open_failed")

func _valid_invite(invite: Variant) -> bool:
	if not invite is Dictionary:
		return false
	for key in ["url", "token", "admission"]:
		if not _nonempty_string(invite.get(key)):
			return false
	var scope: Variant = invite.get("scope")
	if not scope is Dictionary or scope.get("projectId") != "motion-project" or scope.get("buildId") != "motion-build" or not _nonempty_string(scope.get("roomId")):
		return false
	var resume_token: Variant = invite.get("resumeToken")
	return _web or (_nonempty_string(resume_token) and resume_token != invite.token)

func _nonempty_string(value: Variant) -> bool:
	return value is String and not value.is_empty()

func _process(_delta: float) -> void:
	if _stage == Stage.FINISHED:
		return
	if _stage == Stage.WAITING_TO_RESUME:
		if _resume_reader.is_alive():
			return
		var command: Variant = _resume_reader.wait_to_finish()
		_resume_reader = null
		if command != "resume":
			_fail("invalid_resume_signal")
			return
		_stage = Stage.RESUMING
		_resume_open_until = Time.get_ticks_msec() + RESUME_OPEN_TIMEOUT_MS
		_next_request = 0
	var now := Time.get_ticks_msec()
	if now < _next_request:
		return
	_next_request = now + REQUEST_INTERVAL_MS
	if _resume_open_until > 0:
		var error := _room.open_room(_url, _resume_token, _scope, SELECTION)
		if error == OK:
			_resume_token = ""
			_resume_open_until = 0
		elif error != ERR_BUSY or now >= _resume_open_until:
			_fail("resume_open_failed")
		return
	if _room.phase() != "joined":
		return
	if _stage == Stage.PLAYING and not _claim_sent and not _offer.is_empty() and _last_view.get("x") == _drive_from():
		_claim_sent = _room.claim(_offer)
	elif _snapshot_next:
		if _room.snapshot():
			_snapshot_next = false
	elif _room.poll_room():
		_snapshot_next = true

func _phase_changed(phase: String) -> void:
	match phase:
		"authenticated":
			if _stage == Stage.RESUMING:
				if not _room.resume():
					_fail("resume_not_sent")
			elif _room.join(_admission):
				_admission = ""
			else:
				_fail("join_not_sent")
		"disconnected", "suspended", "interrupted":
			if _stage not in [Stage.WAITING_TO_RESUME, Stage.FINISHED]:
				_fail(phase)

func _offers_changed(offers: Array) -> void:
	_offer = ""
	for offer: Dictionary in offers:
		if offer.seatId == "driver":
			_offer = offer.offerId

func _replied(operation: String, envelope: Dictionary) -> void:
	match operation:
		"resume":
			_stage = Stage.RESUMED
			_request_snapshot_next()
		"join", "claim":
			_request_snapshot_next()
		"input":
			_report({"phase": "sent"})
			_request_snapshot_next()
		"snapshot":
			_show_snapshot(envelope.result)

func _request_snapshot_next() -> void:
	_snapshot_next = true
	_next_request = 0

func _drive_from() -> int:
	return 2 if _web else 1

func _show_snapshot(view: Dictionary) -> void:
	# Only explicit snapshots supply position. Polled events are used for offers.
	var public_view: Variant = view.public
	if not public_view is Dictionary:
		_fail("invalid_projection")
		return
	var position: Variant = public_view.get("x")
	var done: Variant = public_view.get("done")
	if not (position is int or position is float) or position != floor(position) or not done is bool:
		_fail("invalid_projection")
		return
	var x := int(position)
	var driving: bool = view.authority != null and view.authority.seatId == "driver"
	var resumed := _stage == Stage.RESUMED
	var row := {"phase": "view", "x": x, "done": done, "driving": driving, "resumed": resumed}
	if row != _last_view:
		_last_view = row
		_status.text = "x = %d   |   %s\n%s%s" % [x, "Finished" if done else "In progress", "Driver" if driving else "Spectator", " (resumed)" if resumed else ""]
		_report(row)
	if done:
		_stage = Stage.FINISHED
		if not _web:
			get_tree().create_timer(TERMINAL_HOLD_SECONDS).timeout.connect(get_tree().quit)
	elif _stage == Stage.PLAYING and driving:
		if not _input_sent and x == _drive_from():
			if not _room.input_frame({"step": 1}):
				_fail("input_not_sent")
				return
			_input_sent = true
		elif not _web and _input_sent and x == 2:
			_disconnect_for_resume()

func _disconnect_for_resume() -> void:
	_stage = Stage.WAITING_TO_RESUME
	_room.disconnect_room(true)
	_status.text += "\nDisconnected — waiting to resume"
	_resume_reader = Thread.new()
	# The inherited pipe blocks until the operator revokes the seat and writes resume.
	if _resume_reader.start(OS.read_string_from_stdin.bind(6)) != OK:
		_fail("resume_reader_failed")
		return
	_report({"phase": "disconnected"})

func _failed(_operation: String, code: String) -> void:
	_fail(code)

func _fail(code: String) -> void:
	if _stage == Stage.FINISHED:
		return
	_stage = Stage.FINISHED
	_status.text = "Room rehearsal failed: " + code
	_report({"phase": "error", "code": code})
	if not _web:
		get_tree().quit(1)

func _report(row: Dictionary) -> void:
	var json := JSON.stringify(row)
	if _web:
		if _window != null:
			_window.bagleReport(json)
	else:
		print("MOTION " + json)
