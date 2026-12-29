extends SceneTree
## Headless, request-driven Beacon rules. The local supervisor owns the durable journal.

const VERSION = "bagle/room/v2"
const MAX_LINE = 512 * 1024
const TURN_MS = 3000
const LAST_TURN = 15
const CHOICES = ["push", "hold"]
const SEATS = ["L", "R"]
const ENDPOINTS = {"L": 0, "R": 8}

func _initialize() -> void:
	# The supervisor binds private stdio, which may be socket-backed on Unix.
	while true:
		var line := OS.read_string_from_stdin(MAX_LINE + 2)
		if line.is_empty():
			break
		if line.to_utf8_buffer().size() > MAX_LINE:
			quit(2)
			return
		var command: Variant = JSON.parse_string(line)
		var response := _handle(command)
		if response.is_empty():
			quit(2)
			return
		print(JSON.stringify(response, "", true, true))
	quit()

func _handle(command: Variant) -> Dictionary:
	if not command is Dictionary or not command.get("op") is String or typeof(command.get("nowMs")) not in [TYPE_INT, TYPE_FLOAT] or typeof(command.get("startMs")) not in [TYPE_INT, TYPE_FLOAT]:
		return {}
	var state: Variant = command.get("state")
	if state == null:
		state = {"time": command.startMs, "tick": -1, "turn": 1, "resolvedTurn": 0, "position": 4,
			"winner": null, "finalLabels": null, "holders": {"L": null, "R": null}, "fences": {"L": 0, "R": 0},
			"intents": {"L": null, "R": null}, "submissions": {}, "effects": [], "events": [], "cuts": {}}
	if not state is Dictionary:
		return {}
	var now: int = maxi(int(state.time), int(command.nowMs))
	var start_ms: int = int(command.startMs)
	var value: Variant
	match command.op:
		"exchange":
			var request: Variant = command.get("request")
			if not request is Dictionary or request.get("version") != VERSION or not request.get("data") is Dictionary:
				return {}
			var result: Variant = _exchange(state, request, start_ms, now, command)
			var reply := {"version": VERSION, "scope": request.scope, "messageId": request.messageId}
			if result == null:
				reply.error = "malformed"
			else:
				reply.result = result
			value = reply
		"commit", "report":
			var submission: Variant = state.submissions.get(command.get("submissionId"))
			if submission == null:
				return {}
			value = _commit(state, submission, start_ms, now, command.op == "report")
		"effects":
			var effects := []
			for submission_id in state.effects:
				effects.append([submission_id, state.submissions[submission_id].label])
			return {"state": null, "value": effects}
		_:
			return {}
	return {"state": state, "value": value}

func _exchange(state: Dictionary, request: Dictionary, start_ms: int, now: int, command: Dictionary) -> Variant:
	var data: Dictionary = request.data
	match request.op:
		"membership": return _membership(state, data, command.get("label"))
		"project": return _project(state, data, start_ms)
		"submit": return _submit(state, data, start_ms, now, command.reportedOnly)
		"advance": return _advance(state, data, start_ms)
		"lookup":
			var submission: Variant = state.submissions.get(data.submissionId)
			if submission == null:
				return {"status": "unknown"}
			if command.reportedOnly and not submission.reported:
				return {"status": "proposed"}
			if not submission.reported and submission.status != "proposed":
				_commit(state, submission, start_ms, now, true)
			return {"status": submission.status}
		"checkpoint":
			if data.tick != state.tick:
				return null
			var checkpoint_id := "beacon:%s" % int(data.tick)
			state.cuts[checkpoint_id] = data.tick
			return {"checkpointId": checkpoint_id, "tick": data.tick}
		"restore": return {"restored": state.cuts.get(data.checkpointId, -1) == data.tick}
	return null

func _binding(entry: Variant, member: String, generation: Variant) -> bool:
	return entry != null and entry.memberId == member and entry.generation == generation

func _draining(state: Dictionary, seat: String) -> bool:
	for entry in state.submissions.values():
		if entry.seatId == seat and not entry.reported:
			return true
	return false

func _authority_label(state: Dictionary, seat: String) -> String:
	var holder: Variant = state.holders[seat]
	if holder != null:
		return holder.label
	return "draining" if _draining(state, seat) else "vacant"

func _membership(state: Dictionary, data: Dictionary, label: Variant) -> Dictionary:
	var authority: Variant = data.authority
	if authority == null:
		return {"accepted": data.change != "claim"}
	var seat: String = authority.seatId
	if seat not in SEATS:
		return {"accepted": false}
	var generation: int = int(authority.generation)
	if data.change == "claim":
		if state.winner != null or generation <= state.fences[seat] or state.holders[seat] != null or _draining(state, seat):
			return {"accepted": false}
		state.holders[seat] = {"memberId": data.memberId, "generation": generation, "label": "%s:%d" % [label, generation]}
	elif data.change in ["leave", "revoke"]:
		state.fences[seat] = maxi(int(state.fences[seat]), generation)
		if _binding(state.holders[seat], data.memberId, generation):
			state.holders[seat] = null
	return {"accepted": true}

func _project(state: Dictionary, data: Dictionary, start_ms: int) -> Dictionary:
	var labels: Variant = state.finalLabels
	if labels == null:
		labels = {"L": _authority_label(state, "L"), "R": _authority_label(state, "R")}
	var board := {"turn": state.turn, "resolvedTurn": state.resolvedTurn, "position": state.position,
		"L": labels.L, "R": labels.R, "winner": state.winner}
	var result := {"public": board, "private": null, "choices": [], "deadlineMs": null, "decisionId": null}
	var authority: Variant = data.authority
	if authority == null or authority.seatId not in SEATS or not _binding(state.holders[authority.seatId], data.memberId, authority.generation):
		return result
	var seat: String = authority.seatId
	var submission: Variant = state.submissions.get(state.intents[seat])
	var intent: Variant = null
	if _binding(submission, data.memberId, authority.generation):
		intent = {"submissionId": submission.submissionId, "choice": submission.choice, "status": "applied"}
	result.private = {"distanceToHome": absi(int(state.position) - int(ENDPOINTS[seat])), "intent": intent}
	if state.winner == null:
		result.deadlineMs = _deadline(state, start_ms)
		result.decisionId = str(int(state.turn))
		if submission == null:
			result.choices = CHOICES
	return result

func _deadline(state: Dictionary, start_ms: int) -> int:
	return start_ms + int(state.turn) * TURN_MS

func _eligible(state: Dictionary, entry: Dictionary, start_ms: int, now: int) -> bool:
	var seat: String = entry.seatId
	return seat in SEATS and _binding(state.holders[seat], entry.memberId, entry.generation) and state.winner == null and \
		entry.decisionId == str(int(state.turn)) and entry.deadlineMs == _deadline(state, start_ms) and now < entry.deadlineMs and \
		state.intents[seat] == null and entry.choice in CHOICES

func _submit(state: Dictionary, data: Dictionary, start_ms: int, now: int, reported_only: bool) -> Dictionary:
	var old: Variant = state.submissions.get(data.submissionId)
	if old != null:
		return {"status": old.status}
	var accepted := _eligible(state, data, start_ms, now)
	var entry := data.duplicate()
	entry.merge({"turn": state.turn, "label": state.holders[data.seatId].label if accepted else null,
		"status": "proposed" if accepted else "rejected", "reported": not accepted})
	state.submissions[entry.submissionId] = entry
	if accepted and not reported_only:
		# Receipt remains proposed until the SDK looks up the durable terminal status.
		_commit(state, entry, start_ms, now, false)
	return {"status": "proposed" if accepted else "rejected"}

func _commit(state: Dictionary, entry: Dictionary, start_ms: int, now: int, report: bool) -> String:
	if entry.status == "proposed":
		entry.status = "applied" if _eligible(state, entry, start_ms, now) else "rejected"
		if entry.status == "applied":
			state.intents[entry.seatId] = entry.submissionId
			state.effects.append(entry.submissionId)
	if report and not entry.reported:
		entry.reported = true
		if entry.status == "applied":
			state.events.append({"memberId": entry.memberId, "authority": {"seatId": entry.seatId, "generation": entry.generation},
				"name": "intentRecorded", "value": {"submissionId": entry.submissionId, "seatId": entry.seatId, "turn": entry.turn}})
	return entry.status

func _push(state: Dictionary, seat: String) -> int:
	var entry: Variant = state.submissions.get(state.intents[seat])
	return 1 if entry != null and entry.choice == "push" else 0

func _advance(state: Dictionary, data: Dictionary, start_ms: int) -> Dictionary:
	if data.tick <= state.tick:
		return {"events": []}
	state.tick = data.tick
	state.time = maxi(int(state.time), int(data.serverTimeMs))
	# Beacon has no continuous control samples; none can change this turn-based game.
	while state.winner == null and state.time >= _deadline(state, start_ms):
		# The private JSON checkpoint restores numbers as floats. Keep cells
		# integral before testing endpoint membership, which compares types.
		state.position = int(state.position) + _push(state, "R") - _push(state, "L")
		state.intents = {"L": null, "R": null}
		state.resolvedTurn = state.turn
		if state.position in [0, 8]:
			state.winner = "L" if state.position == 0 else "R"
		elif state.turn == LAST_TURN:
			state.winner = "tie" if state.position == 4 else ("L" if state.position < 4 else "R")
		else:
			state.turn += 1
		if state.winner != null:
			state.finalLabels = {"L": _authority_label(state, "L"), "R": _authority_label(state, "R")}
	var events: Array = state.events
	state.events = []
	return {"events": events}
