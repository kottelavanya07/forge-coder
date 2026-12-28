from flask.config import Config

c = Config(".")
c["A"] = "YES"
c["B"] = "0"
c["C"] = True
c["D"] = 0
c["E"] = "on"
assert c.get_bool("A") is True
assert c.get_bool("B") is False
assert c.get_bool("C") is True
assert c.get_bool("D") is False
assert c.get_bool("E") is True
assert c.get_bool("MISSING") is False
assert c.get_bool("MISSING", True) is True
print("OK")
