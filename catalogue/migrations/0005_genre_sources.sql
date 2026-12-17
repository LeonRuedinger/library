ALTER TABLE books ADD COLUMN genre_source TEXT;
ALTER TABLE books ADD COLUMN bookbeat_genre_ids TEXT;
UPDATE books SET genre_source='manual' WHERE NULLIF(trim(genre),'') IS NOT NULL;
