import { useEffect, useState } from 'react';
import {
  loginUser,
  requestPasswordReset,
  confirmPasswordReset,
  registerUser,
  resendLoginCode,
  resendRegistrationCode,
  verifyLoginCode,
  verifyRegistrationCode,
} from '../api';
import Dialog from './ui/Dialog';
import TurnstileWidget from './TurnstileWidget';
import { CheckIcon, CloseIcon, EyeIcon } from './ui/Icons';

export default function AuthModal({
  open,
  onClose,
  onAuthenticated,
  initialResetToken = '',
  onConsumeResetToken,
  onPasswordResetComplete,
}) {
  const [flow, setFlow] = useState('auth');
  const [mode, setMode] = useState('login');
  const [verificationStage, setVerificationStage] = useState('form');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [oneTimeCode, setOneTimeCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileVersion, setTurnstileVersion] = useState(0);
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [resendWait, setResendWait] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (open) {
      setError('');
      setShowPassword(false);
      if (initialResetToken) {
        setNotice('');
        setFlow('reset');
        setMode('login');
        setVerificationStage('form');
        setPassword('');
        setConfirmPassword('');
      }
    }
  }, [open, initialResetToken]);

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
      if (flow === 'forgot') {
        await requestPasswordReset(email);
        setNotice('If an eligible account matches that address, check your inbox shortly. If nothing arrives, wait a few minutes or try again later.');
        setFlow('forgot-sent');
        return;
      }
      if (flow === 'reset') {
        if (password !== confirmPassword) {
          setError('The passwords do not match.');
          return;
        }
        await confirmPasswordReset(initialResetToken, password);
        setFlow('auth');
        setMode('login');
        setPassword('');
        setConfirmPassword('');
        setVerificationStage('form');
        setTurnstileToken('');
        setTurnstileVersion((version) => version + 1);
        setNotice('Password updated. Sign in with your new password.');
        onConsumeResetToken?.();
        onPasswordResetComplete?.();
        return;
      }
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
    setFlow('auth');
    setMode(nextMode);
    setVerificationStage('form');
    setChallengeId('');
    setOneTimeCode('');
    setTurnstileToken('');
    setTurnstileVersion((version) => version + 1);
    setError('');
    setNotice('');
    setShowPassword(false);
  }

  function showForgotPassword() {
    setFlow('forgot');
    setVerificationStage('form');
    setError('');
    setNotice('');
    setPassword('');
    setTurnstileToken('');
  }

  function returnToSignIn() {
    setFlow('auth');
    setMode('login');
    setVerificationStage('form');
    setError('');
    setNotice('');
    setPassword('');
    setConfirmPassword('');
  }

  return (
    <Dialog open={open} onClose={onClose} labelledBy="auth-modal-title">
      <div className="dialog-head">
        <div>
          <p className="dialog-kicker">Account</p>
          <h2 id="auth-modal-title" className="dialog-title">
            {flow === 'reset' ? 'Choose a new password'
              : flow === 'forgot' ? 'Reset your password'
                : flow === 'forgot-sent' ? 'Check your email'
                  : verificationStage === 'otp'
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
          {flow === 'auth' && verificationStage !== 'otp' && (
            <div className="segmented" role="group" aria-label="Account action">
              <button type="button" onClick={() => changeMode('login')} className="segment" aria-pressed={mode === 'login'}>Sign in</button>
              <button type="button" onClick={() => changeMode('register')} className="segment" aria-pressed={mode === 'register'}>Register</button>
            </div>
          )}

          {flow === 'auth' && verificationStage === 'otp' && (
            <div className="alert alert-info mt-3" role="status">
              Enter the six-digit {mode === 'login' ? 'sign-in' : 'verification'} code sent to <strong>{email}</strong>. The code expires in ten minutes.
            </div>
          )}

          {notice && <div className="alert alert-info mt-3" role="status">{notice}</div>}

          {flow === 'forgot-sent' ? (
            <div className="form-stack mt-4">
              <button type="button" className="btn btn-secondary" onClick={returnToSignIn}>Back to sign in</button>
            </div>
          ) : (
          <form onSubmit={handleSubmit} className="form-stack mt-4">
            {flow === 'auth' && mode === 'register' && verificationStage === 'form' && (
              <div className="form-row">
                <label htmlFor="auth-username" className="field-label">Username</label>
                <input id="auth-username" type="text" required maxLength={50} autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} className="field" />
              </div>
            )}

            {flow === 'forgot' && (
              <div className="form-row">
                <label htmlFor="reset-email" className="field-label">Email</label>
                <input id="reset-email" type="email" required autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} className="field" />
                <p className="field-hint">We’ll show the same confirmation whether or not an eligible account exists.</p>
              </div>
            )}

            {flow === 'auth' && verificationStage === 'form' && (
              <>
                <div className="form-row">
                  <label htmlFor="auth-email" className="field-label">Email</label>
                  <input id="auth-email" type="email" required autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} className="field" />
                </div>
                <div className="form-row">
                  <label htmlFor="auth-password" className="field-label">Password</label>
                  <div className="password-field-wrap">
                    <input id="auth-password" type={showPassword ? 'text' : 'password'} required minLength={6} maxLength={mode === 'register' ? 1024 : undefined} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} value={password} onChange={(event) => setPassword(event.target.value)} className="field" />
                    <button type="button" onClick={() => setShowPassword((value) => !value)} className="password-toggle-btn" aria-pressed={showPassword} aria-label={showPassword ? 'Hide password' : 'Show password'} title={showPassword ? 'Hide password' : 'Show password'}><EyeIcon hidden={showPassword} /></button>
                  </div>
                  {mode === 'register' &&                   <p className="field-hint">Use at least six characters, up to 1024 UTF-8 bytes.</p>}
                </div>
                {mode === 'login' && <button type="button" className="btn btn-ghost btn-sm self-start" onClick={showForgotPassword}>Forgot password?</button>}
                <TurnstileWidget
                  key={`${mode}-${turnstileVersion}`}
                  action={mode}
                  resetVersion={turnstileVersion}
                  onToken={setTurnstileToken}
                  onError={setError}
                />
              </>
            )}

            {flow === 'reset' && (
              <>
                <div className="form-row">
                  <label htmlFor="reset-new-password" className="field-label">New password</label>
                  <input id="reset-new-password" className="field" type="password" autoComplete="new-password" minLength={6} maxLength={1024} required value={password} onChange={(event) => setPassword(event.target.value)} />
                  <p className="field-hint">Use at least six characters, up to 1024 UTF-8 bytes.</p>
                </div>
                <div className="form-row">
                  <label htmlFor="reset-confirm-password" className="field-label">Confirm new password</label>
                  <input id="reset-confirm-password" className="field" type="password" autoComplete="new-password" minLength={6} maxLength={1024} required value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} />
                </div>
              </>
            )}

            {flow === 'auth' && verificationStage === 'otp' && (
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
              <button type="submit" disabled={loading || (flow === 'auth' && verificationStage === 'form' && !turnstileToken)} className="btn btn-primary btn-lg">
                {loading && <span className="spinner" aria-hidden="true" />}
                {loading ? 'Please wait…' : flow === 'forgot' ? 'Send reset instructions' : flow === 'reset' ? 'Update password' : verificationStage === 'otp' ? mode === 'login' ? 'Verify and sign in' : 'Verify and create account' : mode === 'login' ? 'Sign in' : 'Send verification code'}
              </button>
            </div>
          </form>
          )}
        </div>
      </div>
    </Dialog>
  );
}
