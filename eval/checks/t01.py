import os

from flask.helpers import get_debug_flag

for value in ("off", "OFF", "n", "N", "0", "false", "no"):
    os.environ["FLASK_DEBUG"] = value
    assert get_debug_flag() is False, f"{value!r} should be false"
for value in ("1", "yes please"):
    os.environ["FLASK_DEBUG"] = value
    assert get_debug_flag() is True, f"{value!r} should be true"
assert "off" in (get_debug_flag.__doc__ or "").lower(), "docstring does not list 'off'"
print("OK")
