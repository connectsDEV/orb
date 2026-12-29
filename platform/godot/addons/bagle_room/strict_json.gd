extends RefCounted
## Godot's JSON decoder collapses duplicate names. Check the source tokens first.

const MAX_DEPTH = 64
const TOKEN = r'[ \t\r\n]*([{}\[\],:]|"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null)'

var _token := RegEx.create_from_string(TOKEN)
var _text := ""
var _at := 0
var _part := ""

func parse_object(text: String) -> Variant:
	_text = text
	_at = 0
	_next()
	var valid := _part == "{" and _value(0) and _part.is_empty() and _only_whitespace()
	_text = ""
	return JSON.parse_string(text) if valid else null

func _next() -> void:
	var item := _token.search(_text, _at)
	if item == null or item.get_start() != _at:
		_part = ""
		return
	_at = item.get_end()
	_part = item.get_string(1)

func _only_whitespace() -> bool:
	for i in range(_at, _text.length()):
		if _text.unicode_at(i) not in [9, 10, 13, 32]:
			return false
	return true

func _take(mark: String) -> bool:
	if _part != mark:
		return false
	_next()
	return true

func _value(depth: int) -> bool:
	if depth > MAX_DEPTH or _part.is_empty():
		return false
	if _take("{"):
		var keys := {}
		if _take("}"):
			return true
		while true:
			if not _part.begins_with('"'):
				return false
			var key: Variant = JSON.parse_string(_part)
			if not key is String or keys.has(key):
				return false
			keys[key] = true
			_next()
			if not _take(":") or not _value(depth + 1):
				return false
			if _take("}"):
				return true
			if not _take(","):
				return false
	if _take("["):
		if _take("]"):
			return true
		while true:
			if not _value(depth + 1):
				return false
			if _take("]"):
				return true
			if not _take(","):
				return false
	if _part in ["}", "]", ",", ":"]:
		return false
	if not _part.begins_with('"') and _part not in ["true", "false", "null"]:
		var number := _part.to_float()
		if not is_finite(number) or (number == floor(number) and absf(number) > 9007199254740991):
			return false
	_next()
	return true
