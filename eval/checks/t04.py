from flask.text_utils import word_count

assert word_count("a b  c") == 3
assert word_count("") == 0
assert word_count("  one\ttwo\nthree  ") == 3
print("OK")
