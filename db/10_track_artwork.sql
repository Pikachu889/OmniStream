USE omnistream;

-- Store real provider artwork metadata for imported/saved tracks that do not have album cover art.
ALTER TABLE Master_Tracks
  ADD COLUMN artwork_url VARCHAR(1024) NULL AFTER isrc_code;

ALTER TABLE Match_Review_Queue
  ADD COLUMN artwork_url VARCHAR(1024) NULL AFTER provider_url;
