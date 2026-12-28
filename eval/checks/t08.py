from flask.helpers import clamp

assert clamp(5, 0, 3) == 3
assert clamp(-1, 0, 3) == 0
assert clamp(2, 0, 3) == 2
assert clamp(1.5, 1, 2) == 1.5
try:
    clamp(1, 3, 0)
except ValueError:
    pass
else:
    raise AssertionError("expected ValueError when low > high")
print("OK")
