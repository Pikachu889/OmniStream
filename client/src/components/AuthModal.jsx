import { useEffect, useState } from 'react';
import {
  loginUser,
  registerUser,
  resendLoginCode,
  resendRegistrationCode,
  verifyLoginCode,
  verifyRegistrationCode,
} from '../api';
import Dialog from './ui/Dialog';
import TurnstileWidget from './TurnstileWidget';
import { CheckIcon, CloseIcon, EyeIcon } from './ui/Icons';

export default function AuthModal({ open, onClose, onAuthenticated }) {
  const [mode, setMode] = useState('login');
  const [verificationStage, setVerificationStage] = useState('form');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [oneTimeCode, setOneTimeCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileVersion, setTurnstileVersion] = useState(0);
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [resendWait, setResendWait] = useState(0);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setError('');
      setShowPassword(false);
    }
  }, [open]);

  useEffect(() => {
    if (resendWait <= 0) return undefined;
    const timer = window.setInterval(() => setResendWait((value) => Math.max(value - 1, 0)), 1000);
    return () => window.clearInterval(timer);
  }, [resendWait > 0]);

  async function handleSubmit(event) {
    event.preventDefault();
    setLoading(true);
    setError('');
    try {
      if (verificationStage === 'otp') {
        const result = mode === 'login'
          ? await verifyLoginCode(challengeId, oneTimeCode)
          : await verifyRegistrationCode(challengeId, oneTimeCode);
        onAuthenticated(result, mode === 'register');
        onClose();
        return;
      }
      if (!turnstileToken) {
        setError('Complete the security check before continuing.');
        return;
      }
      if (mode === 'login') {
        const result = await loginUser({ email, password, turnstile_token: turnstileToken });
        if (result.verification_required) {
          setChallengeId(result.challenge_id || '');
          setVerificationStage('otp');
          setOneTimeCode('');
          setTurnstileToken('');
          setError('');
          setResendWait(60);
          return;
        }
        onAuthenticated(result, false);
        onClose();
        return;
      }
      const result = await registerUser({ username, email, password, turnstile_token: turnstileToken });
      setChallengeId(result.challenge_id || '');
      setVerificationStage('otp');
      setOneTimeCode('');
      setTurnstileToken('');
      setError('');
      setResendWait(60);
    } catch (err) {
      setError(err.message || 'Authentication failed');
      if (verificationStage === 'form') {
        setTurnstileToken('');
        setTurnstileVersion((version) => version + 1);
      }
      if (err.retry_after_seconds) setResendWait(Number(err.retry_after_seconds));
    } finally {
      setLoading(false);
    }
  }

  async function handleResend() {
    setLoading(true);
    setError('');
    try {
      if (mode === 'login') await resendLoginCode(challengeId);
      else await resendRegistrationCode(challengeId);
      setResendWait(60);
      setOneTimeCode('');
    } catch (err) {
      setError(err.message || 'A new code could not be sent.');
      if (err.retry_after_seconds) setResendWait(Number(err.retry_after_seconds));
    } finally {
      setLoading(false);
    }
  }

  function changeMode(nextMode) {
    setMode(nextMode);
    setVerificationStage('form');
    setChallengeId('');
    setOneTimeCode('');
    setTurnstileToken('');
    setTurnstileVersion((version) => version + 1);
    setError('');
    setShowPassword(false);
  }

  return (
    <Dialog open={open} onClose={onClose} labelledBy="auth-modal-title">
      <div className="dialog-head">
        <div>
          <p className="dialog-kicker">Account</p>
          <h2 id="auth-modal-title" className="dialog-title">
            {verificationStage === 'otp'
              ? mode === 'login' ? 'Verify your sign-in' : 'Verify your email'
              : mode === 'login' ? 'Sign in to OmniStream' : 'Create your account'}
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
            <li><CheckIcon />Keep your library in one place</li>
            <li><CheckIcon />Make blends with other listeners</li>
            <li><CheckIcon />Import and export playlists</li>
          </ul>
        </aside>

        <div className="dialog-body">
          {verificationStage !== 'otp' && (
            <div className="segmented" role="group" aria-label="Account action">
              <button type="button" onClick={() => changeMode('login')} className="segment" aria-pressed={mode === 'login'}>Sign in</button>
              <button type="button" onClick={() => changeMode('register')} className="segment" aria-pressed={mode === 'register'}>Register</button>
            </div>
          )}

          {verificationStage === 'otp' && (
            <div className="alert alert-info mt-3" role="status">
              Enter the six-digit {mode === 'login' ? 'sign-in' : 'verification'} code sent to <strong>{email}</strong>. The code expires in ten minutes.
            </div>
          )}

          <form onSubmit={handleSubmit} className="form-stack mt-4">
            {mode === 'register' && verificationStage === 'form' && (
              <div className="form-row">
                <label htmlFor="auth-username" className="field-label">Username</label>
                <input id="auth-username" type="text" required maxLength={50} autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} className="field" />
              </div>
            )}

            {verificationStage === 'form' && (
              <>
                <div className="form-row">
                  <label htmlFor="auth-email" className="field-label">Email</label>
                  <input id="auth-email" type="email" required autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} className="field" />
                </div>
                <div className="form-row">
                  <label htmlFor="auth-password" className="field-label">Password</label>
                  <div className="password-field-wrap">
                    <input id="auth-password" type={showPassword ? 'text' : 'password'} required minLength={6} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} value={password} onChange={(event) => setPassword(event.target.value)} className="field" />
                    <button type="button" onClick={() => setShowPassword((value) => !value)} className="password-toggle-btn" aria-pressed={showPassword} aria-label={showPassword ? 'Hide password' : 'Show password'} title={showPassword ? 'Hide password' : 'Show password'}><EyeIcon hidden={showPassword} /></button>
                  </div>
                  {mode === 'register' && <p className="field-hint">Use at least six characters.</p>}
                </div>
                <TurnstileWidget
                  key={`${mode}-${turnstileVersion}`}
                  action={mode}
                  resetVersion={turnstileVersion}
                  onToken={setTurnstileToken}
                  onError={setError}
                />
              </>
            )}

            {verificationStage === 'otp' && (
              <div className="form-row">
                <label htmlFor="auth-otp" className="field-label">{mode === 'login' ? 'Sign-in code' : 'Email verification code'}</label>
                <input id="auth-otp" className="field" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" minLength={6} maxLength={6} required value={oneTimeCode} onChange={(event) => setOneTimeCode(event.target.value.replace(/\D/g, '').slice(0, 6))} />
                <div className="flex items-center gap-2 mt-2">
                  <button type="button" className="btn btn-secondary btn-sm" disabled={loading || resendWait > 0} onClick={handleResend}>
                    {resendWait > 0 ? `Resend in ${resendWait}s` : 'Resend code'}
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" disabled={loading} onClick={() => { setVerificationStage('form'); setChallengeId(''); setOneTimeCode(''); setResendWait(0); setTurnstileVersion((version) => version + 1); }}>
                    Start over
                  </button>
                </div>
              </div>
            )}

            {error && <div role="alert" className="alert alert-error">{error}</div>}

            <div className="form-actions">
              <button type="submit" disabled={loading || (verificationStage === 'form' && !turnstileToken)} className="btn btn-primary btn-lg">
                {loading && <span className="spinner" aria-hidden="true" />}
                {loading ? 'Please wait…' : verificationStage === 'otp' ? mode === 'login' ? 'Verify and sign in' : 'Verify and create account' : mode === 'login' ? 'Sign in' : 'Send verification code'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </Dialog>
  );
}
