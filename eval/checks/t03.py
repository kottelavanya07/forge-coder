from flask.helpers import slugify

assert slugify("Hello, World!") == "hello-world"
assert slugify("  A   B  ") == "a-b"
assert slugify("---x---") == "x"
assert slugify("Flask 3.1.3") == "flask-3-1-3"
assert slugify("") == ""
print("OK")
