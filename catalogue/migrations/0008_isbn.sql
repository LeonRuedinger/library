ALTER TABLE books ADD COLUMN isbn TEXT CHECK (isbn IS NULL OR (length(isbn)=13 AND isbn NOT GLOB '*[^0-9]*'));
