USE omnistream;

-- Persist encrypted OAuth PKCE verifiers so callbacks survive restarts and multiple backend instances.
CREATE TABLE IF NOT EXISTS OAuth_PKCE_States (
  nonce VARCHAR(64) PRIMARY KEY,
  user_id INT NOT NULL,
  platform_name ENUM('Spotify', 'YouTube', 'SoundCloud') NOT NULL,
  action ENUM('import', 'export') NOT NULL,
  code_verifier_encrypted TEXT NOT NULL,
  expires_at DATETIME NOT NULL,
  consumed_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_oauth_pkce_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  INDEX idx_oauth_pkce_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
