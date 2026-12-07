-- Which (device file, library book) pairs the backfill pass has already looked
-- at, and what it concluded.
--
-- The backfill (services/device-backfill.ts) gives a book sent before receipts
-- existed a `book_device_identity` row, by reading the EXTH 113 of the book's
-- library file off the share and comparing it with an unowned device file. That
-- read is the expensive part, and most pairs it examines are misses. Without a
-- record of the miss, every connect would pay for it again; without a record of
-- a hit, a receipt the user undid by hand would be recreated at the next launch.
--
-- A pair is "examined" when a row has the same device file version (`size`,
-- `mtime_ms`) and the same book version (`book_stamp`:
-- '<file_size_bytes>|<sorted formats>') as the pair has now. The comparison is
-- entirely local, so a second connect reads nothing from the share for it. A
-- retitle is deliberately not part of the stamp: it changes neither file's 113.
--
-- Derived, machine-local data, the same class as `device_file_identity`: never
-- read as a source of truth, never written to metadata.json or catalog.json,
-- and deleting every row costs one capped pass and nothing else. No foreign key
-- to `books` (ids are never reused, and the rows must survive `replaceAllBooks`,
-- which runs with foreign keys off). `deleteBook` removes a book's rows; the
-- header pass's cache prune removes the rows of files the device no longer holds.
--
-- `outcome` is one of matched | mismatch | ambiguous | declined | noid | nofile.
CREATE TABLE device_backfill_examined (
  path        TEXT NOT NULL,
  book_id     TEXT NOT NULL,
  size        INTEGER NOT NULL,
  mtime_ms    INTEGER NOT NULL,
  book_stamp  TEXT NOT NULL,
  outcome     TEXT NOT NULL,
  checked_at  TEXT NOT NULL,
  PRIMARY KEY (path, book_id)
);
