import { useEffect, useState } from 'react';
import { loginUser, registerUser } from '../api';
import Dialog from './ui/Dialog';
import { CheckIcon, CloseIcon, EyeIcon } from './ui/Icons';

export default function AuthModal({ open, onClose, onAuthenticated }) {
  const [mode, setMode] = useState('login');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setError('');
      setShowPassword(false);
    }
  }, [open]);

  async function handleSubmit(event) {
    event.preventDefault();
    setLoading(true);
    setError('');
    try {
      const res =
        mode === 'login'
          ? await loginUser({ email, password })
          : await registerUser({ username, email, password });
      onAuthenticated(res, mode === 'register');
      onClose();
    } catch (err) {
      setError(err.message || 'Authentication failed');
    } finally {
      setLoading(false);
    }
  }

  function changeMode(nextMode) {
    setMode(nextMode);
    setError('');
    setShowPassword(false);
  }

  return (
    <Dialog open={open} onClose={onClose} labelledBy="auth-modal-title">
      <div className="dialog-head">
        <div>
          <p className="dialog-kicker">Account</p>
          <h2 id="auth-modal-title" className="dialog-title">
            {mode === 'login' ? 'Sign in to OmniStream' : 'Create your account'}
          </h2>
        </div>
        <button type="button" onClick={onClose} className="icon-btn" aria-label="Close account dialog">
          <CloseIcon width={15} height={15} />
        </button>
      </div>

      <div className="dialog-grid">
        <aside className="dialog-aside">
          <h3 className="dialog-aside-title">Your music library</h3>
          <p className="dialog-aside-text">
            Sign in to upload audio, save playlists, and sync with providers.
            Provider playback stays on the service that owns the track.
          </p>
          <ul className="dialog-list">
            <li>
              <CheckIcon />
              Keep your library in one place
            </li>
            <li>
              <CheckIcon />
              Make blends with other listeners
            </li>
            <li>
              <CheckIcon />
              Import and export playlists
            </li>
          </ul>
        </aside>

        <div className="dialog-body">
          <div className="segmented" role="group" aria-label="Account action">
            <button
              type="button"
              onClick={() => changeMode('login')}
              className="segment"
              aria-pressed={mode === 'login'}
            >
              Sign in
            </button>
            <button
              type="button"
              onClick={() => changeMode('register')}
              className="segment"
              aria-pressed={mode === 'register'}
            >
              Register
            </button>
          </div>

          <form onSubmit={handleSubmit} className="form-stack mt-4">
            {mode === 'register' && (
              <div className="form-row">
                <label htmlFor="auth-username" className="field-label">
                  Username
                </label>
                <input
                  id="auth-username"
                  type="text"
                  required
                  autoComplete="username"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  className="field"
                />
              </div>
            )}

            <div className="form-row">
              <label htmlFor="auth-email" className="field-label">
                Email
              </label>
              <input
                id="auth-email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                className="field"
              />
            </div>

            <div className="form-row">
              <label htmlFor="auth-password" className="field-label">
                Password
              </label>
              <div className="password-field-wrap">
                <input
                  id="auth-password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={6}
                  autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  className="field"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((value) => !value)}
                  className="password-toggle-btn"
                  aria-pressed={showPassword}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  title={showPassword ? 'Hide password' : 'Show password'}
                >
                  <EyeIcon hidden={showPassword} />
                </button>
              </div>
              {mode === 'register' && (
                <p className="field-hint">Use at least six characters.</p>
              )}
            </div>

            {error && (
              <div role="alert" className="alert alert-error">
                {error}
              </div>
            )}

            <div className="form-actions">
              <button type="submit" disabled={loading} className="btn btn-primary btn-lg">
                {loading && <span className="spinner" aria-hidden="true" />}
                {loading
                  ? 'Please wait…'
                  : mode === 'login'
                    ? 'Sign in'
                    : 'Create account'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </Dialog>
  );
}
