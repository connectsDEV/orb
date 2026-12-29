extends Node
class_name BagleRoomClient
## Room v2 participant. The game never supplies a principal or authority.

signal phase_changed(phase: String)
signal projection_changed(projection: Dictionary)
signal offers_changed(offers: Array)
signal room_event(event_name: String, value: Variant)
signal replied(operation: String, envelope: Dictionary)
signal failed(operation: String, code: String)

const VERSION = "bagle/room/v2"
const TIMEOUT_MS = 5000
const MAX_BYTES = 512 * 1024
const StrictJson = preload("res://addons/bagle_room/strict_json.gd")

var _peer: WebSocketPeer
var _decoder := StrictJson.new()
var _token := ""
var _scope := {}
var _selection := {}
var _member := ""
var _cursor: Variant = null
var _view := {}
var _offers := []
var _pending := {}
var _confirmable := {}
var _server_time := -1
var _server_time_sample := 0
var _next_id := 0
var _tick := -1
var _frame := 0
var _frame_authority: Variant = null
var _needs_snapshot := false
var _until := 0
var _phase := "disconnected"
var _focused := true
var _hidden := false
var _document: JavaScriptObject
var _window: JavaScriptObject
var _visibility_callback: JavaScriptObject
var _focus_callback: JavaScriptObject
var _blur_callback: JavaScriptObject

func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	if OS.has_feature("web"):
		_document = JavaScriptBridge.get_interface("document")
		if _document != null:
			_visibility_callback = JavaScriptBridge.create_callback(_web_visibility)
			_document.addEventListener("visibilitychange", _visibility_callback)
			_web_visibility([])
			_window = JavaScriptBridge.get_interface("window")
			_focus_callback = JavaScriptBridge.create_callback(func(_args: Array) -> void: _set_focus(true))
			_blur_callback = JavaScriptBridge.create_callback(func(_args: Array) -> void: _set_focus(false))
			_window.addEventListener("blur", _blur_callback)
			_window.addEventListener("focus", _focus_callback)
			_set_focus(bool(_document.hasFocus()))

func _exit_tree() -> void:
	if _document != null and _visibility_callback != null:
		_document.removeEventListener("visibilitychange", _visibility_callback)
	if _window != null and _focus_callback != null:
		_window.removeEventListener("blur", _blur_callback)
		_window.removeEventListener("focus", _focus_callback)
	if _peer != null:
		_peer.close()

func _web_visibility(_args: Array) -> void:
	_hidden = bool(_document.hidden)
	if _hidden:
		disconnect_room(true, "suspended")

func _set_focus(value: bool) -> void:
	_focused = value
	if not _focused:
		disconnect_room(true, "suspended")

func _notification(what: int) -> void:
	if what == NOTIFICATION_APPLICATION_FOCUS_OUT:
		_set_focus(false)
	elif what == NOTIFICATION_APPLICATION_FOCUS_IN:
		_set_focus(true)

func open_room(url: String, token: String, scope: Dictionary, selection: Dictionary) -> Error:
	if not _focused or _hidden or _peer != null:
		return ERR_BUSY
	if not url.begins_with("wss://") or "@" in url or "?" in url or "#" in url or token.is_empty() or not _valid_scope(scope) or not _valid_selection(selection):
		return ERR_INVALID_PARAMETER
	if scope != _scope or selection != _selection:
		_member = ""
		_cursor = null
		_confirmable.clear()
	_scope = scope.duplicate()
	_selection = selection.duplicate()
	_token = token
	_peer = WebSocketPeer.new()
	_peer.inbound_buffer_size = MAX_BYTES
	_peer.outbound_buffer_size = MAX_BYTES
	_peer.max_queued_packets = 64
	var error := _peer.connect_to_url(url)
	if error != OK:
		_token = ""
		_peer = null
		return error
	_until = Time.get_ticks_msec() + TIMEOUT_MS
	_set_phase("connecting")
	return OK

func join(admission: String) -> bool:
	if _phase != "authenticated" or not _member.is_empty() or admission.is_empty():
		return false
	var data := _selection.duplicate()
	data.admission = admission
	return _send("join", data)

func resume() -> bool:
	if _phase != "authenticated" or _member.is_empty():
		return false
	var data := _selection.duplicate()
	data.memberId = _member
	data.after = _cursor
	return _send("resume", data)

func forget_membership() -> bool:
	if _phase == "joined" or not _pending.is_empty():
		return false
	_member = ""
	_cursor = null
	_confirmable.clear()
	return true

func disconnect_room(fresh_snapshot := false, reason := "disconnected") -> void:
	if fresh_snapshot:
		_cursor = null
	if _peer != null and _peer.get_ready_state() < WebSocketPeer.STATE_CLOSING:
		_peer.close()
	_until = Time.get_ticks_msec() + TIMEOUT_MS if _peer != null else 0
	_lose_view(reason)

func observe() -> bool:
	return _phase == "joined" and _send("observe", {})

func snapshot() -> bool:
	return _phase == "joined" and _send("snapshot", {})

func poll_room() -> bool:
	return _phase == "joined" and _send("poll", {})

func claim(offer_id: String) -> bool:
	return _phase == "joined" and not offer_id.is_empty() and _send("claim", {"offerId": offer_id})

func revoke() -> bool:
	if not _controlling() or not _send("revoke", _view.authority):
		return false
	_confirmable.clear()
	_clear_view()
	return true

func leave() -> bool:
	if _phase != "joined" or not _send("leave", {}):
		return false
	_clear_view()
	return true

func action(key: String, choice: Variant) -> bool:
	if not _controlling() or key.is_empty() or not _view.choices.has(choice):
		return false
	var data: Dictionary = _view.authority.duplicate()
	data.merge({"revision": _view.revision, "key": key, "choice": choice})
	return _send("action", data)

## Read a known submission under this lease. Unknown delivery is not retried.
func retry_action(key: String) -> bool:
	var data: Variant = _confirmable.get(key)
	if not _controlling() or data == null or data.seatId != _view.authority.seatId or data.generation != _view.authority.generation:
		return false
	return _send("action", data)

func input_frame(value: Variant) -> bool:
	if not _controlling() or _cursor == null or _tick < 0:
		return false
	var data: Dictionary = _view.authority.duplicate()
	data.merge({"epoch": _cursor.epoch, "frame": _frame, "sampleTick": _tick, "value": value})
	if not _send("input", data):
		return false
	_frame += 1
	return true

func member_id() -> String:
	return _member

func phase() -> String:
	return _phase

func _process(_delta: float) -> void:
	if _prune_offers():
		offers_changed.emit(_offers.duplicate(true))
	if _peer == null:
		return
	_peer.poll()
	var state := _peer.get_ready_state()
	if state == WebSocketPeer.STATE_CLOSED:
		var code := _peer.get_close_code()
		_peer = null
		_until = 0
		if code == 4000:
			_cursor = null
			_lose_view("interrupted")
		elif _phase not in ["suspended", "interrupted", "disconnected"]:
			_lose_view("disconnected")
		return
	if _until > 0 and Time.get_ticks_msec() >= _until:
		_peer.close(-1)
		_peer = null
		_lose_view("disconnected")
		return
	if state != WebSocketPeer.STATE_OPEN:
		return
	if _phase == "connecting":
		var text := JSON.stringify({"op": "authenticate", "token": _token})
		_token = ""
		_set_phase("authenticating")
		if _peer.send_text(text) != OK:
			disconnect_room(true)
			return
	while _peer.get_ready_state() == WebSocketPeer.STATE_OPEN and _peer.get_available_packet_count() > 0:
		var bytes := _peer.get_packet()
		if not _peer.was_string_packet() or bytes.size() > MAX_BYTES:
			disconnect_room(true)
			return
		var text := bytes.get_string_from_utf8()
		if text.to_utf8_buffer() != bytes or not _receive(_decoder.parse_object(text)):
			disconnect_room(true)
			return
	if _needs_snapshot and snapshot():
		_needs_snapshot = false

func _send(op: String, data: Dictionary) -> bool:
	if not _focused or _hidden or _peer == null or _peer.get_ready_state() != WebSocketPeer.STATE_OPEN or not _pending.is_empty():
		return false
	_next_id += 1
	var correlation := str(_next_id)
	var frame := {"id": correlation}
	if op == "poll":
		frame.poll = true
	else:
		frame.request = {"version": VERSION, "scope": _scope, "op": op, "data": data}
	if _peer.send_text(JSON.stringify(frame, "", true, true)) != OK:
		return false
	_pending = {"id": correlation, "op": op}
	if op == "action":
		_pending.action = data.duplicate(true)
	elif op == "claim":
		_pending.offer_id = data.offerId
	_until = Time.get_ticks_msec() + TIMEOUT_MS
	return true

func _receive(message: Variant) -> bool:
	if _phase == "authenticating":
		if message != {"op": "authenticated"}:
			failed.emit("authenticate", "forbidden")
			return false
		_until = 0
		_set_phase("authenticated")
		return true
	if _exact(message, ["messages"]) and message.messages is Array and _phase == "joined":
		return _valid_deliveries(message.messages) and _events(message.messages)
	if not _exact(message, ["id", "messages"]) or not message.messages is Array or _pending.is_empty() or message.id != _pending.id:
		return false
	var op: String = _pending.op
	var action_data: Dictionary = _pending.get("action", {})
	var offer_id: String = _pending.get("offer_id", "")
	if op == "poll":
		if not _valid_deliveries(message.messages):
			return false
		_finish_request()
		return _events(message.messages)
	if message.messages.is_empty():
		return false
	var envelope: Variant = message.messages.back()
	if not _valid_envelope(envelope):
		return false
	if envelope.has("epoch") and _cursor != null:
		if op in ["join", "resume"]:
			if envelope.epoch <= _cursor.epoch:
				return false
		elif envelope.epoch != _cursor.epoch or envelope.sequence <= _cursor.sequence:
			return false
	if envelope.has("error"):
		if message.messages.size() != 1:
			return false
		_finish_request()
		_consume(envelope, false)
		if op == "claim" and envelope.error == "expired" and _prune_offers(offer_id):
			offers_changed.emit(_offers.duplicate(true))
		if envelope.error in ["revoked", "closed"]:
			_confirmable.clear()
		if envelope.error in ["revoked", "stale", "forbidden", "closed", "unavailable"]:
			_clear_view()
		failed.emit(op, envelope.error)
		return true
	if not envelope.has("epoch"):
		return false
	var result: Variant = envelope.result
	if op in ["join", "resume"]:
		if not _exact(result, ["gameId", "definitionVersion", "memberId", "projection", "offers"]) or result.gameId != _selection.gameId or result.definitionVersion != _selection.definitionVersion or not _id(result.memberId) or not _valid_projection(result.projection) or not _valid_offers(result.offers):
			return false
		if op == "resume" and result.memberId != _member:
			return false
		var catch_up: Array = message.messages.slice(0, -1)
		if not catch_up.is_empty() and (op != "resume" or not _valid_deliveries(catch_up, envelope)):
			return false
		_finish_request()
		if not _events(catch_up, envelope):
			return false
		_member = result.memberId
		_consume(envelope, true)
		_set_projection(result.projection)
		_offers = result.offers
		_prune_offers()
		_set_phase("joined")
		offers_changed.emit(_offers.duplicate(true))
	elif message.messages.size() != 1:
		return false
	elif op in ["observe", "snapshot"]:
		if not _valid_projection(result):
			return false
		_finish_request()
		_consume(envelope, true)
		_set_projection(result)
	else:
		if not _valid_command_result(op, result):
			return false
		_finish_request()
		_consume(envelope, false)
		match op:
			"claim": _clear_view()
			"action": _confirmable[action_data.key] = action_data
			"leave":
				_member = ""
				_cursor = null
				_confirmable.clear()
				disconnect_room()
	replied.emit(op, envelope)
	return true

func _finish_request() -> void:
	_pending.clear()
	_until = 0

func _valid_command_result(op: String, value: Variant) -> bool:
	match op:
		"claim": return _valid_authority(value)
		"action": return _valid_receipt(value)
		"revoke": return _exact(value, ["status"]) and value.status in ["draining", "vacant"]
		"leave", "input": return value == {}
	return false

func _valid_deliveries(messages: Array, resume_reply: Variant = null) -> bool:
	for i in range(messages.size()):
		var envelope: Variant = messages[i]
		if not _valid_envelope(envelope) or not envelope.has("epoch") or not envelope.has("result") or not _exact(envelope.result, ["name", "value"]) or not _id(envelope.result.name):
			return false
		if resume_reply != null and (envelope.epoch != resume_reply.epoch or envelope.sequence != resume_reply.sequence - messages.size() + i):
			return false
		var event: Dictionary = envelope.result
		match event.name:
			"projection":
				if not _valid_projection(event.value):
					return false
			"offer":
				if not _valid_offer(event.value):
					return false
			"outcome":
				if not _valid_receipt(event.value) or event.value.status == "proposed":
					return false
	return true

func _events(messages: Array, resume_reply: Variant = null) -> bool:
	var i := 0
	for envelope in messages:
		var contiguous: bool = _cursor != null and envelope.epoch == _cursor.epoch and envelope.sequence == _cursor.sequence + 1
		var first_resume: bool = i == 0 and resume_reply != null and (_cursor == null or envelope.epoch > _cursor.epoch)
		i += 1
		if not contiguous and not first_resume:
			if _cursor == null or envelope.epoch > _cursor.epoch or (envelope.epoch == _cursor.epoch and envelope.sequence > _cursor.sequence):
				_needs_snapshot = true
				_clear_view()
			continue
		var event: Dictionary = envelope.result
		_consume(envelope, first_resume)
		if event.name == "projection":
			_set_projection(event.value)
		elif event.name == "offer":
			if event.value.expiresAtMs <= _estimated_server_time():
				continue
			_offers.append(event.value)
			offers_changed.emit(_offers.duplicate(true))
		room_event.emit(event.name, event.value.duplicate(true) if event.value is Dictionary or event.value is Array else event.value)
		if _phase not in ["joined", "authenticated"]:
			return false
	return true

func _consume(envelope: Dictionary, resnapshot: bool) -> void:
	if not envelope.has("epoch"):
		return
	if _cursor == null or envelope.epoch > _cursor.epoch or (envelope.epoch == _cursor.epoch and (envelope.sequence == _cursor.sequence + 1 or (resnapshot and envelope.sequence > _cursor.sequence))):
		if _cursor == null or envelope.epoch != _cursor.epoch:
			_frame = 0
		_cursor = {"epoch": envelope.epoch, "sequence": envelope.sequence}
		_tick = int(envelope.tick)
		var server_time := int(envelope.serverTimeMs)
		if server_time >= _server_time:
			_server_time = server_time
			_server_time_sample = Time.get_ticks_msec()

func _estimated_server_time() -> int:
	return _server_time + Time.get_ticks_msec() - _server_time_sample if _server_time >= 0 else 0

func _prune_offers(removed := "") -> bool:
	var previous := _offers.size()
	var now := _estimated_server_time()
	for i in range(previous - 1, -1, -1):
		var offer: Dictionary = _offers[i]
		if offer.offerId == removed or int(offer.expiresAtMs) <= now:
			_offers.remove_at(i)
	return previous != _offers.size()

func _set_projection(view: Dictionary) -> void:
	if _frame_authority != view.authority:
		_frame = 0
		_confirmable.clear()
		_frame_authority = view.authority.duplicate() if view.authority != null else null
	_needs_snapshot = false
	_view = view.duplicate(true)
	projection_changed.emit(_view.duplicate(true))

func _clear_view() -> void:
	_view.clear()
	_offers.clear()
	projection_changed.emit({})
	offers_changed.emit([])

func _lose_view(reason: String) -> void:
	var op: String = _pending.get("op", "")
	_pending.clear()
	_token = ""
	_tick = -1
	_frame = 0
	_server_time = -1
	_needs_snapshot = false
	_set_phase(reason)
	_clear_view()
	if not op.is_empty():
		failed.emit(op, "unavailable") # Delivery may be unknown. No auto replay.

func _set_phase(value: String) -> void:
	if _phase != value:
		_phase = value
		phase_changed.emit(_phase)

func _controlling() -> bool:
	return _phase == "joined" and _focused and not _hidden and _view.get("authority") != null

func _valid_envelope(value: Variant) -> bool:
	if not value is Dictionary or value.get("version") != VERSION or not _id(value.get("messageId")) or not _uint(value.get("tick")) or not _uint(value.get("serverTimeMs")) or value.has("result") == value.has("error"):
		return false
	var keys := ["version", "messageId", "tick", "serverTimeMs", "result" if value.has("result") else "error"]
	if value.has("error") and not _id(value.error):
		return false
	if value.has("scope"):
		if value.scope != _scope:
			return false
		keys.append("scope")
	if value.has("epoch") or value.has("sequence"):
		if not value.has("scope") or not _uint(value.get("epoch"), 1) or not _uint(value.get("sequence"), 1):
			return false
		keys.append_array(["epoch", "sequence"])
	return _exact(value, keys)

func _valid_projection(view: Variant) -> bool:
	return _exact(view, ["public", "private", "choices", "revision", "deadlineMs", "authority"]) and view.choices is Array and _uint(view.revision) and (view.deadlineMs == null or _uint(view.deadlineMs)) and (view.authority == null or _valid_authority(view.authority))

func _valid_authority(authority: Variant) -> bool:
	return _exact(authority, ["seatId", "generation"]) and _id(authority.seatId) and _uint(authority.generation, 1)

func _valid_receipt(receipt: Variant) -> bool:
	return _exact(receipt, ["submissionId", "status"]) and _id(receipt.submissionId) and receipt.status in ["proposed", "applied", "rejected"]

func _valid_offer(offer: Variant) -> bool:
	return _exact(offer, ["offerId", "seatId", "expiresAtMs"]) and _id(offer.offerId) and _id(offer.seatId) and _uint(offer.expiresAtMs)

func _valid_offers(offers: Variant) -> bool:
	return offers is Array and offers.all(_valid_offer)

func _valid_scope(scope: Dictionary) -> bool:
	return _exact(scope, ["projectId", "buildId", "roomId"]) and scope.values().all(_id)

func _valid_selection(selection: Dictionary) -> bool:
	return _exact(selection, ["gameId", "definitionVersion"]) and selection.values().all(_id)

func _exact(value: Variant, keys: Array) -> bool:
	if not value is Dictionary or value.size() != keys.size():
		return false
	return value.has_all(keys)

func _uint(value: Variant, minimum := 0) -> bool:
	return (value is int or value is float) and value >= minimum and value <= 9007199254740991 and value == floor(value)

func _id(value: Variant) -> bool:
	return value is String and not value.is_empty()
