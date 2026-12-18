# Makes world.db: the TechEmpower World table, 10,000 rows of (id, randomNumber 1..10000), seeded so every run
# and every language reads the same data.  python3 make-db.py [path]
import random
import sqlite3
import sys
path = sys.argv[1] if len(sys.argv) > 1 else 'world.db'
rng = random.Random(42)
db = sqlite3.connect(path)
db.execute('DROP TABLE IF EXISTS World')
db.execute('CREATE TABLE World (id INTEGER PRIMARY KEY, randomNumber INTEGER NOT NULL)')
db.executemany('INSERT INTO World VALUES (?, ?)', [(i, rng.randint(1, 10000)) for i in range(1, 10001)])
db.commit()
db.close()
