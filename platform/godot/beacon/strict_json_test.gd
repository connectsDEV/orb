extends SceneTree

const StrictJson = preload("res://addons/bagle_room/strict_json.gd")
const BeaconPlayer = preload("res://beacon/player.tscn")

func _initialize() -> void:
	if not BeaconPlayer.can_instantiate():
		push_error("Beacon's player scene did not load")
		quit(1)
		return
	var decoder := StrictJson.new()
	var normal: Variant = decoder.parse_object(r'{"messages":[{"result":{"position":5}},{"result":{"position":6}}]}')
	# Godot JSON decodes numbers as floats. Nested Dictionary equality is type-sensitive.
	if normal != {"messages": [{"result": {"position": 5.0}}, {"result": {"position": 6.0}}]}:
		push_error("A normal room delivery did not decode")
		quit(1)
		return
	for frame in [
		r'{"id":"new","id":"old","messages":[]}',
		r'{"messages":[{"result":{"position":5,"positio\u006e":8}}]}',
		r'{"\u0069d":"first","i\u0064":"second","messages":[]}',
		r'{"messages":[{},]}',
		r'{"messages":[],"tick":9007199254740992}',
		r'{"messages":[],"tick":1e309}',
	]:
		if decoder.parse_object(frame) != null:
			push_error("An invalid room delivery decoded")
			quit(1)
			return
	quit()
