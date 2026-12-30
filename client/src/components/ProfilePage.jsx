import { useEffect, useRef, useState } from 'react';
import {
  confirmEmailChange,
  deleteMyAvatar,
  fetchMyAvatar,
  fetchMyProfile,
  requestEmailChange,
  updateMyProfile,
  uploadMyAvatar,
} from '../api';
import AccountDataPanel from './AccountDataModal';
import { EyeIcon } from './ui/Icons';

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const AVATAR_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function formatEmailChangeError(err, fallback) {
  const retryAfter = Number(err?.payload?.retry_after_seconds);
  if (err?.status === 429) {
    const base = err.message || 'Too many email change attempts.';
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      return `${base} Try again in ${Math.ceil(retryAfter)} seconds.`;
    }
    return base;
  }
  return err?.message || fallback;
}

export default function ProfilePage({
  token,
  section = 'profile',
  onSectionChange,
  onProfileUpdated,
  onEmailChanged,
  onDeleted,
}) {
  const [profile, setProfile] = useState(null);
  const [avatarUrl, setAvatarUrl] = useState('');
  const [avatarRevision, setAvatarRevision] = useState(0);
  const [username, setUsername] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Inline email-change flow state
  const [emailStep, setEmailStep] = useState('idle'); // 'idle' | 'request' | 'confirm'
  const [newEmail, setNewEmail] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [pendingEmail, setPendingEmail] = useState('');
  const [emailChallengeId, setEmailChallengeId] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [emailExpiresIn, setEmailExpiresIn] = useState(null);
  const [emailBusy, setEmailBusy] = useState(false);
  const [emailError, setEmailError] = useState('');
  const [emailNotice, setEmailNotice] = useState('');

  const mountedRef = useRef(true);
  const tokenRef = useRef(token);
  const emailEpochRef = useRef(0);
  const lastRotatedTokenRef = useRef('');

  tokenRef.current = token;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      emailEpochRef.current += 1;
    };
  }, []);

  // Reset email-change state whenever the signed-in session token changes
  // (sign-out, account switch, or rotation).
  useEffect(() => {
    emailEpochRef.current += 1;
    setCurrentPassword('');
    setShowCurrentPassword(false);
    setEmailCode('');
    setEmailChallengeId('');
    setEmailExpiresIn(null);
    setEmailBusy(false);

    if (token && token === lastRotatedTokenRef.current) {
      // Token rotated in-place from our own email-change confirmation; keep notice visible.
      setEmailStep('idle');
      setNewEmail('');
      setPendingEmail('');
      setEmailError('');
      return;
    }

    setEmailStep('idle');
    setNewEmail('');
    setPendingEmail('');
    setEmailError('');
    setEmailNotice('');
  }, [token]);

  useEffect(() => {
    if (token && token === lastRotatedTokenRef.current) {
      lastRotatedTokenRef.current = '';
      setLoading(false);
      return undefined;
    }
    let active = true;
    setLoading(true);
    setError('');
    fetchMyProfile(token).then(({ profile: nextProfile }) => {
      if (!active || tokenRef.current !== token) return;
      setProfile(nextProfile);
      setUsername(nextProfile.username || '');
    }).catch((err) => {
      if (active && tokenRef.current === token) {
        setError(err.message || 'Your profile could not be loaded.');
      }
    }).finally(() => {
      if (active && tokenRef.current === token) setLoading(false);
    });
    return () => { active = false; };
  }, [token]);

  useEffect(() => {
    let active = true;
    let objectUrl = '';
    setAvatarUrl('');
    if (profile?.avatar_url) {
      fetchMyAvatar(token).then((blob) => {
        if (!active || tokenRef.current !== token) return;
        objectUrl = URL.createObjectURL(blob);
        setAvatarUrl(objectUrl);
      }).catch(() => {
        if (active && tokenRef.current === token) {
          setAvatarUrl('');
          setError('Your profile photo could not be loaded.');
        }
      });
    }
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [profile?.avatar_url, avatarRevision, token]);

  async function handleSaveProfile(event) {
    event.preventDefault();
    const cleanName = username.trim();
    if (!cleanName || cleanName.length > 50) {
      setError('Display name must be between 1 and 50 characters.');
      return;
    }
    const requestToken = token;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const result = await updateMyProfile(cleanName, requestToken);
      if (!mountedRef.current || tokenRef.current !== requestToken) return;
      const nextProfile = { ...profile, ...result.profile };
      setProfile(nextProfile);
      setUsername(nextProfile.username);
      onProfileUpdated?.(nextProfile);
      setNotice('Profile saved.');
    } catch (err) {
      if (!mountedRef.current || tokenRef.current !== requestToken) return;
      setError(err.message || 'Your profile could not be saved.');
    } finally {
      if (mountedRef.current && tokenRef.current === requestToken) setSaving(false);
    }
  }

  async function handleAvatarChange(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!AVATAR_TYPES.has(file.type) || file.size > MAX_AVATAR_BYTES) {
      setError('Choose a JPEG, PNG, or WebP image no larger than 5 MB.');
      return;
    }
    const requestToken = token;
    setUploading(true);
    setError('');
    setNotice('');
    try {
      const result = await uploadMyAvatar(file, requestToken);
      if (!mountedRef.current || tokenRef.current !== requestToken) return;
      const nextProfile = { ...profile, avatar_url: result.avatar_url };
      setProfile(nextProfile);
      setAvatarRevision((value) => value + 1);
      onProfileUpdated?.(nextProfile);
      setNotice('Profile photo updated.');
    } catch (err) {
      if (!mountedRef.current || tokenRef.current !== requestToken) return;
      setError(err.message || 'The profile photo could not be uploaded.');
    } finally {
      if (mountedRef.current && tokenRef.current === requestToken) setUploading(false);
    }
  }

  async function handleRemoveAvatar() {
    const requestToken = token;
    setUploading(true);
    setError('');
    setNotice('');
    try {
      const result = await deleteMyAvatar(requestToken);
      if (!mountedRef.current || tokenRef.current !== requestToken) return;
      const nextProfile = { ...profile, avatar_url: result.avatar_url };
      setProfile(nextProfile);
      setAvatarRevision((value) => value + 1);
      onProfileUpdated?.(nextProfile);
      setNotice('Profile photo removed.');
    } catch (err) {
      if (!mountedRef.current || tokenRef.current !== requestToken) return;
      setError(err.message || 'The profile photo could not be removed.');
    } finally {
      if (mountedRef.current && tokenRef.current === requestToken) setUploading(false);
    }
  }

  function openEmailChangeForm(prefill = '') {
    emailEpochRef.current += 1;
    setEmailStep('request');
    setNewEmail(prefill);
    setCurrentPassword('');
    setShowCurrentPassword(false);
    setEmailChallengeId('');
    setEmailCode('');
    setEmailExpiresIn(null);
    setEmailError('');
    setEmailNotice('');
    setEmailBusy(false);
  }

  function cancelEmailChange() {
    emailEpochRef.current += 1;
    setEmailStep('idle');
    setNewEmail('');
    setCurrentPassword('');
    setShowCurrentPassword(false);
    setPendingEmail('');
    setEmailChallengeId('');
    setEmailCode('');
    setEmailExpiresIn(null);
    setEmailError('');
    setEmailBusy(false);
  }

  async function handleRequestEmailChange(event) {
    event.preventDefault();
    const cleanEmail = newEmail.trim();
    const passwordToSubmit = currentPassword;
    // Clear password from React state immediately before/regardless of outcome.
    setCurrentPassword('');
    setShowCurrentPassword(false);

    if (!cleanEmail) {
      setEmailError('Enter a new email address.');
      return;
    }
    if (profile?.email && cleanEmail.toLowerCase() === String(profile.email).toLowerCase()) {
      setEmailError('Enter a different email address than your current one.');
      return;
    }
    if (!passwordToSubmit) {
      setEmailError('Enter your current password to continue.');
      return;
    }

    const requestToken = token;
    const epoch = ++emailEpochRef.current;
    setEmailBusy(true);
    setEmailError('');
    setEmailNotice('');
    try {
      const result = await requestEmailChange(cleanEmail, passwordToSubmit, requestToken);
      if (!mountedRef.current || tokenRef.current !== requestToken || emailEpochRef.current !== epoch) {
        return;
      }
      setPendingEmail(cleanEmail);
      setEmailChallengeId(result.challenge_id || '');
      setEmailExpiresIn(Number(result.expires_in_seconds) || null);
      setEmailCode('');
      setEmailStep('confirm');
      setEmailNotice(`Verification code sent to ${cleanEmail}.`);
    } catch (err) {
      if (!mountedRef.current || tokenRef.current !== requestToken || emailEpochRef.current !== epoch) {
        return;
      }
      setEmailError(formatEmailChangeError(err, 'Could not start email change.'));
    } finally {
      if (mountedRef.current && tokenRef.current === requestToken && emailEpochRef.current === epoch) {
        setCurrentPassword('');
        setEmailBusy(false);
      }
    }
  }

  async function handleConfirmEmailChange(event) {
    event.preventDefault();
    const cleanCode = emailCode.trim();
    if (!cleanCode) {
      setEmailError('Enter the verification code sent to your new email address.');
      return;
    }
    if (!emailChallengeId) {
      setEmailError('Your verification session expired. Request a new code.');
      setEmailStep('request');
      return;
    }

    const requestToken = token;
    const epoch = ++emailEpochRef.current;
    setEmailBusy(true);
    setEmailError('');
    setEmailNotice('');
    try {
      const result = await confirmEmailChange(emailChallengeId, cleanCode, requestToken);
      if (!mountedRef.current || tokenRef.current !== requestToken || emailEpochRef.current !== epoch) {
        return;
      }
      const nextProfile = { ...profile, ...(result.profile || {}) };
      const updatedEmail = nextProfile.email || result.user?.email || pendingEmail;
      setProfile(nextProfile);
      setUsername(nextProfile.username || username);
      if (result.token) {
        lastRotatedTokenRef.current = result.token;
      }
      setEmailStep('idle');
      setNewEmail('');
      setPendingEmail('');
      setEmailChallengeId('');
      setEmailCode('');
      setEmailExpiresIn(null);
      setCurrentPassword('');
      setShowCurrentPassword(false);
      setEmailNotice(`Email address updated to ${updatedEmail}.`);
      onEmailChanged?.(result);
    } catch (err) {
      if (!mountedRef.current || tokenRef.current !== requestToken || emailEpochRef.current !== epoch) {
        return;
      }
      setEmailError(formatEmailChangeError(err, 'The verification code could not be confirmed.'));
    } finally {
      if (mountedRef.current && tokenRef.current === requestToken && emailEpochRef.current === epoch) {
        setEmailBusy(false);
      }
    }
  }

  const expiryMinutes = emailExpiresIn ? Math.max(1, Math.round(emailExpiresIn / 60)) : null;

  return (
    <section className="profile-page" aria-labelledby="profile-page-title">
      <header className="profile-page-head">
        <div>
          <p className="profile-kicker">Your account</p>
          <h1 id="profile-page-title">Profile &amp; data</h1>
          <p className="profile-intro">Manage how you appear in OmniStream and control your account data.</p>
        </div>
      </header>

      <nav className="profile-tabs" aria-label="Profile sections">
        <button type="button" className="profile-tab" aria-current={section === 'profile' ? 'page' : undefined} onClick={() => onSectionChange('profile')}>Profile</button>
        <button type="button" className="profile-tab" aria-current={section === 'data' ? 'page' : undefined} onClick={() => onSectionChange('data')}>Privacy &amp; data</button>
      </nav>

      {section === 'data' ? (
        <div className="profile-section">
          <div className="profile-section-head">
            <h2>Privacy &amp; data</h2>
            <p>Profile details are separate from provider connections, imported library data, and account deletion controls.</p>
          </div>
          <AccountDataPanel token={token} onDeleted={onDeleted} />
        </div>
      ) : (
        <div className="profile-section">
          <div className="profile-section-head">
            <h2>Public profile</h2>
            <p>Your display name and photo identify you in OmniStream.</p>
          </div>

          {loading && <p className="field-hint" role="status">Loading your profile…</p>}
          {!loading && error && !profile && (
            <div className="alert alert-error" role="alert">
              <p>{error}</p>
              <button type="button" className="btn btn-secondary btn-sm mt-2" onClick={() => {
                setLoading(true);
                setError('');
                fetchMyProfile(token).then(({ profile: nextProfile }) => {
                  setProfile(nextProfile);
                  setUsername(nextProfile.username || '');
                }).catch((err) => setError(err.message || 'Your profile could not be loaded.')).finally(() => setLoading(false));
              }}>Try again</button>
            </div>
          )}

          {!loading && profile && (
            <>
              <div className="profile-form-wrap">
                <div className="profile-photo-row">
                  {avatarUrl ? (
                    <img className="profile-photo" src={avatarUrl} alt="Your profile" />
                  ) : (
                    <span className="profile-photo profile-photo-fallback" aria-hidden="true">{profile.username.slice(0, 2) || 'OS'}</span>
                  )}
                  <div className="form-stack">
                    <label htmlFor="profile-avatar" className="field-label">Profile photo</label>
                    <input id="profile-avatar" className="field" type="file" accept="image/jpeg,image/png,image/webp" disabled={uploading} onChange={handleAvatarChange} />
                    <p className="field-hint">JPEG, PNG, or WebP · up to 5 MB. Stored privately; visible to signed-in listeners in the Blend picker.</p>
                    {profile.avatar_url && <button type="button" className="btn btn-ghost btn-sm self-start" disabled={uploading} onClick={handleRemoveAvatar}>Remove photo</button>}
                  </div>
                </div>

                <form className="profile-form" onSubmit={handleSaveProfile}>
                  <div className="form-row">
                    <label htmlFor="profile-display-name" className="field-label">Display name</label>
                    <input id="profile-display-name" className="field" value={username} maxLength={50} autoComplete="nickname" onChange={(event) => setUsername(event.target.value)} required />
                    <p className="field-hint">Up to 50 characters. This name must be unique.</p>
                  </div>
                  <div className="form-row">
                    <label htmlFor="profile-email" className="field-label">Email</label>
                    <input id="profile-email" className="field" value={profile.email || ''} readOnly />
                    <p className="field-hint">Used for sign-in and account recovery.</p>
                  </div>
                  <button type="submit" className="btn btn-primary" disabled={saving || username.trim() === profile.username}>
                    {saving ? 'Saving…' : 'Save profile'}
                  </button>
                </form>
              </div>

              {notice && <div role="status" className="alert alert-success">{notice}</div>}
              {error && profile && <div role="alert" className="alert alert-error">{error}</div>}

              <div className="profile-section-head profile-email-head">
                <h2>Email address</h2>
                <p>Changing your email requires your current password and a verification code sent to the new address.</p>
              </div>

              <div className="profile-form-wrap profile-email-card">
                <div className="profile-email-summary">
                  <div className="min-w-0">
                    <span className="field-label">Current email</span>
                    <p className="profile-email-current break-anywhere">{profile.email || 'Not set'}</p>
                  </div>
                  {emailStep === 'idle' && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => openEmailChangeForm('')}
                    >
                      Change email
                    </button>
                  )}
                </div>

                {emailStep === 'request' && (
                  <form className="form-stack profile-email-form" onSubmit={handleRequestEmailChange} noValidate>
                    <div className="profile-email-fields">
                      <div className="form-row">
                        <label htmlFor="email-change-new" className="field-label">New email address</label>
                        <input
                          id="email-change-new"
                          className="field"
                          type="email"
                          autoComplete="email"
                          value={newEmail}
                          onChange={(event) => {
                            setNewEmail(event.target.value);
                            if (emailError) setEmailError('');
                          }}
                          placeholder="listener@example.com"
                          required
                          disabled={emailBusy}
                        />
                      </div>

                      <div className="form-row">
                        <label htmlFor="email-change-password" className="field-label">Current password</label>
                        <div className="password-field-wrap">
                          <input
                            id="email-change-password"
                            className="field"
                            type={showCurrentPassword ? 'text' : 'password'}
                            autoComplete="current-password"
                            value={currentPassword}
                            onChange={(event) => {
                              setCurrentPassword(event.target.value);
                              if (emailError) setEmailError('');
                            }}
                            required
                            disabled={emailBusy}
                          />
                          <button
                            type="button"
                            className="password-toggle-btn"
                            aria-label={showCurrentPassword ? 'Hide password' : 'Show password'}
                            aria-pressed={showCurrentPassword}
                            onClick={() => setShowCurrentPassword((v) => !v)}
                          >
                            <EyeIcon hidden={showCurrentPassword} />
                          </button>
                        </div>
                        <p className="field-hint">Cleared immediately after submitting this request.</p>
                      </div>
                    </div>

                    <div className="profile-email-actions">
                      <button type="submit" className="btn btn-primary btn-sm" disabled={emailBusy}>
                        {emailBusy && <span className="spinner" aria-hidden="true" />}
                        {emailBusy ? 'Sending code…' : 'Send verification code'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={emailBusy}
                        onClick={cancelEmailChange}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}

                {emailStep === 'confirm' && (
                  <form className="form-stack profile-email-form" onSubmit={handleConfirmEmailChange} noValidate>
                    <p className="profile-email-confirm-hint">
                      Enter the verification code sent to <strong>{pendingEmail}</strong>.
                      {expiryMinutes ? ` The code expires in about ${expiryMinutes} minute${expiryMinutes === 1 ? '' : 's'}.` : ''}
                    </p>
                    <div className="form-row profile-code-row">
                      <label htmlFor="email-change-code" className="field-label">Verification code</label>
                      <input
                        id="email-change-code"
                        className="field tabular"
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        value={emailCode}
                        onChange={(event) => {
                          setEmailCode(event.target.value);
                          if (emailError) setEmailError('');
                        }}
                        placeholder="6-digit code"
                        required
                        disabled={emailBusy}
                      />
                    </div>
                    <div className="profile-email-actions">
                      <button type="submit" className="btn btn-primary btn-sm" disabled={emailBusy || !emailCode.trim()}>
                        {emailBusy && <span className="spinner" aria-hidden="true" />}
                        {emailBusy ? 'Confirming…' : 'Confirm email change'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={emailBusy}
                        onClick={() => openEmailChangeForm(pendingEmail)}
                      >
                        Change address / new code
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={emailBusy}
                        onClick={cancelEmailChange}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}

                {emailNotice && <div role="status" className="alert alert-success">{emailNotice}</div>}
                {emailError && <div role="alert" className="alert alert-error">{emailError}</div>}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
