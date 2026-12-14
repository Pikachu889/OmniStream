USE omnistream;

-- Detailed, resumable import job progress.
ALTER TABLE Import_Jobs
  ADD COLUMN imported_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER tracks_processed,
  ADD COLUMN matched_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER imported_count,
  ADD COLUMN duplicate_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER matched_count,
  ADD COLUMN skipped_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER duplicate_count,
  ADD COLUMN review_queued_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER skipped_count;

-- Save the audit trail for user-approved match-review resolutions.
ALTER TABLE User_Import_Entries
  MODIFY COLUMN source_type ENUM('playlist', 'saved_tracks', 'recently_played', 'live_search', 'match_review') NOT NULL;

ALTER TABLE Match_Review_Queue
  ADD COLUMN provider_url VARCHAR(1024) NULL AFTER external_id,
  MODIFY COLUMN status ENUM('Pending', 'Merged', 'Rejected', 'Kept_Separate') NOT NULL DEFAULT 'Pending';
