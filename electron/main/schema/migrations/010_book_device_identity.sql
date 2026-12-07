-- What a book looked like on a device at the moment it was sent: the EXTH 113
-- inside the file whose bytes went over.
--
-- A device copy keeps the name and the embedded title it was sent with, and a
-- later retitle rewrites the library's files, not the device's. The in-memory
-- send receipt (`noteSentFile`) bridges that only while the device stays
-- connected; across an unplug the book read as absent and invited a second
-- send. The 113 is the one fact inside a device file that survives a retitle,
-- and `device_file_identity` already caches it for every file on a device — so
-- recording the sent file's 113 against the book is enough to find it again.
--
-- Machine-local provenance, the same class as `device_history` and
-- `device_file_identity`: never written to metadata.json or catalog.json. No
-- foreign key to `books` — ids are never reused, and the row must survive
-- `replaceAllBooks` (which runs with foreign keys off). `deleteBook` removes a
-- book's rows; orphans are otherwise inert, because the match counts claimants
-- over live books only.
--
-- `uuid` is stored normalized (NUL padding and whitespace trimmed, lowercased)
-- and is never empty. `source` is 'sent' today; the column carries no CHECK so a later slice can add a value without a migration.
CREATE TABLE book_device_identity (
  book_id     TEXT NOT NULL,
  uuid        TEXT NOT NULL,
  source      TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (book_id, uuid)
);

CREATE INDEX idx_book_device_identity_uuid ON book_device_identity(uuid);
