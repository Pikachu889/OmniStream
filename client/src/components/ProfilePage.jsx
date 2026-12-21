import { useEffect, useState } from 'react';
import {
  deleteMyAvatar,
  fetchMyAvatar,
  fetchMyProfile,
  updateMyProfile,
  uploadMyAvatar,
} from '../api';
import AccountDataPanel from './AccountDataModal';

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const AVATAR_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export default function ProfilePage({
  token,
  section = 'profile',
  onSectionChange,
  onProfileUpdated,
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

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    fetchMyProfile(token).then(({ profile: nextProfile }) => {
      if (!active) return;
      setProfile(nextProfile);
      setUsername(nextProfile.username || '');
    }).catch((err) => {
      if (active) setError(err.message || 'Your profile could not be loaded.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [token]);

  useEffect(() => {
    let active = true;
    let objectUrl = '';
    setAvatarUrl('');
    if (profile?.avatar_url) {
      fetchMyAvatar(token).then((blob) => {
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setAvatarUrl(objectUrl);
      }).catch(() => {
        if (active) {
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
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const result = await updateMyProfile(cleanName, token);
      const nextProfile = { ...profile, ...result.profile };
      setProfile(nextProfile);
      setUsername(nextProfile.username);
      onProfileUpdated?.(nextProfile);
      setNotice('Profile saved.');
    } catch (err) {
      setError(err.message || 'Your profile could not be saved.');
    } finally {
      setSaving(false);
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
    setUploading(true);
    setError('');
    setNotice('');
    try {
      const result = await uploadMyAvatar(file, token);
      const nextProfile = { ...profile, avatar_url: result.avatar_url };
      setProfile(nextProfile);
      setAvatarRevision((value) => value + 1);
      onProfileUpdated?.(nextProfile);
      setNotice('Profile photo updated.');
    } catch (err) {
      setError(err.message || 'The profile photo could not be uploaded.');
    } finally {
      setUploading(false);
    }
  }

  async function handleRemoveAvatar() {
    setUploading(true);
    setError('');
    setNotice('');
    try {
      const result = await deleteMyAvatar(token);
      const nextProfile = { ...profile, avatar_url: result.avatar_url };
      setProfile(nextProfile);
      setAvatarRevision((value) => value + 1);
      onProfileUpdated?.(nextProfile);
      setNotice('Profile photo removed.');
    } catch (err) {
      setError(err.message || 'The profile photo could not be removed.');
    } finally {
      setUploading(false);
    }
  }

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
            <p>Your display name and photo identify you in OmniStream. Your email address is not editable here.</p>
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
                  <p className="field-hint">JPEG, PNG, or WebP · up to 5 MB. Images are stored privately and only served to your signed-in account.</p>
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
          )}

          {notice && <div role="status" className="alert alert-success mt-3">{notice}</div>}
          {error && profile && <div role="alert" className="alert alert-error mt-3">{error}</div>}
        </div>
      )}
    </section>
  );
}
