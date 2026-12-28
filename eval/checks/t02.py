from flask.helpers import is_truthy

for value in ("1", "true", "TRUE", "yes", "On", "on"):
    assert is_truthy(value) is True, value
for value in (None, "", "0", "false", "no", "off", "maybe"):
    assert is_truthy(value) is False, value
print("OK")
