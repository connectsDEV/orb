extends MarginContainer

const RoomClient = preload("res://addons/bagle_room/room_client.gd")
const SELECTION = {"gameId": "beacon", "definitionVersion": "2.1"}

var room := RoomClient.new()
var endpoint: LineEdit
var credential: LineEdit
var project: LineEdit
var build: LineEdit
var match_id: LineEdit
var admission: LineEdit
var status: Label
var board: Label
var own: Label
var receipt: Label
var claim_button: Button
var push_button: Button
var hold_button: Button
var revoke_button: Button
var offer := ""
var displayed_authority: Variant = null
var previous_authority: Variant = null
var resumed_outcome := ""
var poll_after := 0

func _ready() -> void:
	var layout := VBoxContainer.new()
	add_child(layout)
	endpoint = _field(layout, "WSS room endpoint")
	credential = _field(layout, "Participant credential", true)
	project = _field(layout, "Project ID")
	build = _field(layout, "Build ID")
	match_id = _field(layout, "Room ID")
	admission = _field(layout, "Admission (first join only)", true)
	_button(layout, "Connect / reconnect", _connect)
	_button(layout, "Disconnect", func() -> void: room.disconnect_room())
	status = Label.new()
	board = Label.new()
	own = Label.new()
	receipt = Label.new()
	for label in [status, board, own, receipt]:
		layout.add_child(label)
	claim_button = _button(layout, "Claim offered seat", func() -> void: _sent("Claim", room.claim(offer)))
	push_button = _button(layout, "Push", func() -> void: _act("push"))
	hold_button = _button(layout, "Hold", func() -> void: _act("hold"))
	revoke_button = _button(layout, "Withdraw seat authority", func() -> void: _sent("Withdraw", room.revoke()))
	add_child(room)
	room.phase_changed.connect(_phase)
	room.projection_changed.connect(_render)
	room.offers_changed.connect(_offers)
	room.replied.connect(_reply)
	room.room_event.connect(_event)
	room.failed.connect(_failed)
	_phase(room.phase())
	_render({})
	_offers([])

func _field(layout: VBoxContainer, hint: String, secret := false) -> LineEdit:
	var field := LineEdit.new()
	field.placeholder_text = hint
	field.secret = secret
	layout.add_child(field)
	return field

func _button(layout: VBoxContainer, text: String, pressed: Callable) -> Button:
	var button := Button.new()
	button.text = text
	button.pressed.connect(pressed)
	layout.add_child(button)
	return button

func _connect() -> void:
	var error: Error = room.open_room(endpoint.text, credential.text, {"projectId": project.text, "buildId": build.text, "roomId": match_id.text}, SELECTION)
	if error == OK:
		credential.clear()
	else:
		status.text = "Connect refused: check endpoint, room binding and window focus."

func _phase(phase: String) -> void:
	status.text = "Room: " + phase
	if phase in ["disconnected", "suspended", "interrupted"]:
		if displayed_authority != null:
			previous_authority = displayed_authority
		resumed_outcome = ""
	if phase == "suspended":
		status.text = "Suspended: focus the game and reconnect. No choice will be resent."
	elif phase == "interrupted":
		status.text = "Authority interrupted. Play is unavailable; no choice will be resent."
	elif phase == "authenticated":
		if not room.member_id().is_empty():
			room.resume()
		elif room.join(admission.text):
			admission.clear()
		else:
			status.text = "Admission is required to join. Disconnect and enter a fresh admission."

func _render(view: Dictionary) -> void:
	var authority: Variant = view.get("authority")
	if authority != displayed_authority:
		receipt.text = ""
		displayed_authority = authority
	push_button.disabled = view.is_empty() or not view.choices.has("push")
	hold_button.disabled = view.is_empty() or not view.choices.has("hold")
	revoke_button.disabled = view.get("authority") == null
	if view.is_empty():
		board.text = "Board unavailable"
		own.text = ""
		receipt.text = ""
		return
	var public_board: Dictionary = view.public
	var lane := PackedStringArray()
	for cell in range(9):
		lane.append("[*]" if cell == int(public_board.position) else "[·]")
	board.text = "%s   cell %d / turn %d\nL: %s    R: %s    Winner: %s" % [" ".join(lane), int(public_board.position),
		int(public_board.turn), public_board.L, public_board.R, "—" if public_board.winner == null else str(public_board.winner)]
	own.text = "Spectating" if view.authority == null else "Your seat: %s #%d" % [view.authority.seatId, int(view.authority.generation)]
	if view.private != null and view.private.intent != null:
		own.text += "   Your intent: %s (%s)" % [view.private.intent.choice, view.private.intent.status]

func _offers(offers: Array) -> void:
	offer = "" if offers.is_empty() else offers.back().offerId
	claim_button.disabled = offer.is_empty()

func _act(choice: String) -> void:
	var opaque_key := Crypto.new().generate_random_bytes(16).hex_encode()
	if _sent(choice.capitalize(), room.action(opaque_key, choice)):
		push_button.disabled = true
		hold_button.disabled = true

func _sent(command: String, sent: bool) -> bool:
	if not sent:
		status.text = "%s not sent. Wait for the current update or check seat authority." % command
	else:
		status.text = "%s sent." % command
	return sent

func _reply(operation: String, envelope: Dictionary) -> void:
	match operation:
		"join", "resume":
			# Catch-up can deliver a private outcome before the new projection.
			# Show it only after verifying that resume retained the same binding.
			if operation == "resume" and displayed_authority != null and displayed_authority == previous_authority and not resumed_outcome.is_empty():
				receipt.text = "Your action: " + resumed_outcome
			previous_authority = null
			resumed_outcome = ""
			room.observe()
		"claim": room.snapshot()
		"action": receipt.text = "Your action: " + envelope.result.status

func _event(event_name: String, value: Variant) -> void:
	if event_name != "outcome":
		return
	if room.phase() == "authenticated":
		resumed_outcome = value.status
	elif displayed_authority != null:
		receipt.text = "Your action: " + value.status

func _failed(operation: String, code: String) -> void:
	if operation in ["join", "resume"] and code in ["forbidden", "expired", "closed"]:
		previous_authority = null
		resumed_outcome = ""
		room.forget_membership()
		room.disconnect_room(true)
	if operation == "action":
		if room.phase() == "joined":
			room.snapshot()
		if code == "unavailable":
			receipt.text = "Choice delivery may be unknown. No choice will be resent."
	if room.phase() not in ["interrupted", "suspended"]:
		status.text = "%s: %s" % [operation, code]

func _process(_delta: float) -> void:
	var now := Time.get_ticks_msec()
	if now >= poll_after:
		poll_after = now + 125
		room.poll_room()
