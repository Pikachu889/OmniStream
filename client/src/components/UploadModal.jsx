import { useRef, useState } from 'react';
import { uploadAudioFile } from '../api';
import Dialog from './ui/Dialog';
import { CheckIcon, CloseIcon, UploadIcon } from './ui/Icons';
import { formatBytes } from '../lib/format';

const MAX_BYTES = 25 * 1024 * 1024;

export default function UploadModal({
  open,
  onClose,
  authToken,
  onUploaded,
  onRequestSignIn,
}) {
  const [file, setFile] = useState(null);
  const [title, setTitle] = useState('');
  const [durationSeconds, setDurationSeconds] = useState(1);
  const [rightsConfirmed, setRightsConfirmed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [uploaded, setUploaded] = useState(null);
  const fileInputRef = useRef(null);

  function handleFileChange(event) {
    const selected = event.target.files?.[0] || null;
    setUploaded(null);
    setError('');
    setFile(null);

    if (!selected) return;

    if (selected.size > MAX_BYTES) {
      setError('Audio files must be 25 MB or smaller.');
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    setFile(selected);
    if (!title) {
      setTitle(selected.name.replace(/\.[^/.]+$/, ''));
    }

    const objectUrl = URL.createObjectURL(selected);
    const probe = new Audio(objectUrl);
    const release = () => URL.revokeObjectURL(objectUrl);
    probe.addEventListener(
      'loadedmetadata',
      () => {
        if (Number.isFinite(probe.duration) && probe.duration > 0) {
          setDurationSeconds(Math.round(probe.duration));
        }
        release();
      },
      { once: true }
    );
    probe.addEventListener('error', release, { once: true });
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (!file) {
      setError('Choose an audio file first.');
      return;
    }
    if (!rightsConfirmed) {
      setError('Confirm that you have the rights to store and play this audio file.');
      return;
    }
    if (!authToken) {
      setError('Sign in before uploading audio.');
      return;
    }

    setLoading(true);
    setError('');
    setUploaded(null);
    try {
      const data = await uploadAudioFile(
        file,
        { title: title || file.name, durationSeconds },
        authToken
      );
      setUploaded(data);
      onUploaded?.(data);
    } catch (err) {
      setError(err.message || 'Upload failed');
    } finally {
      setLoading(false);
    }
  }

  function closeAndReset() {
    setFile(null);
    setTitle('');
    setDurationSeconds(1);
    setRightsConfirmed(false);
    setUploaded(null);
    setError('');
    if (fileInputRef.current) fileInputRef.current.value = '';
    onClose();
  }

  return (
    <Dialog open={open} onClose={closeAndReset} labelledBy="upload-modal-title">
      <div className="dialog-head">
        <div>
          <p className="dialog-kicker">Your uploads</p>
          <h2 id="upload-modal-title" className="dialog-title">
            Upload audio
          </h2>
        </div>
        <button type="button" onClick={closeAndReset} className="icon-btn" aria-label="Close upload dialog">
          <CloseIcon width={15} height={15} />
        </button>
      </div>

      <div className="dialog-grid">
        <aside className="dialog-aside">
          <span className="state-icon">
            <UploadIcon />
          </span>
          <h3 className="dialog-aside-title mt-3">Upload audio you can use</h3>
          <p className="dialog-aside-text">
            Add audio you own or have permission to use. Uploads live in your
            OmniStream library and stream securely for your signed-in account.
          </p>
          <ul className="dialog-list">
            <li>
              <CheckIcon />
              MP3, OGG, WAV, FLAC, M4A or AAC
            </li>
            <li>
              <CheckIcon />
              Up to 25 MB per file
            </li>
            <li>
              <CheckIcon />
              No provider tracks are copied or re-hosted
            </li>
          </ul>
        </aside>

        <div className="dialog-body">
          {!authToken && (
            <div className="alert alert-warn mb-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>Sign in to add audio to your library.</span>
                <button type="button" onClick={onRequestSignIn} className="btn btn-secondary btn-sm">
                  Sign in
                </button>
              </div>
            </div>
          )}

          <form onSubmit={handleSubmit} className="form-stack">
            <div className="form-row">
              <span className="field-label">Audio file</span>
              <label className="dropzone">
                <span className="dropzone-icon" aria-hidden="true">
                  <UploadIcon />
                </span>
                <span className="min-w-0">
                  <span className="dropzone-title block">
                    {file ? file.name : 'Choose an audio file'}
                  </span>
                  <span className="dropzone-hint block">
                    {file
                      ? `${formatBytes(file.size)} selected · ready to upload`
                      : 'MP3, OGG, WAV, FLAC, M4A, AAC · up to 25 MB'}
                  </span>
                </span>
                <input
                  ref={fileInputRef}
                  id="upload-file"
                  type="file"
                  accept="audio/*"
                  onChange={handleFileChange}
                  className="visually-hidden"
                />
              </label>
            </div>

            <div className="form-row">
              <label htmlFor="upload-title" className="field-label">
                Track title
              </label>
              <input
                id="upload-title"
                type="text"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="Track title"
                className="field"
              />
            </div>

            <label className="check-row">
              <input
                type="checkbox"
                checked={rightsConfirmed}
                onChange={(event) => setRightsConfirmed(event.target.checked)}
              />
              <span>
                I confirm that I own or hold the necessary rights to store and
                play this audio file on OmniStream.
              </span>
            </label>

            {error && (
              <div role="alert" className="alert alert-error">
                {error}
              </div>
            )}

            {uploaded && (
              <div role="status" className="alert alert-success">
                <strong>{uploaded.title}</strong> was added to your library
                {uploaded.file_size_bytes ? ` (${formatBytes(uploaded.file_size_bytes)})` : ''}.
              </div>
            )}

            <div className="form-actions">
              <button type="button" onClick={closeAndReset} className="btn btn-secondary">
                Close
              </button>
              <button
                type="submit"
                disabled={loading || !file || !rightsConfirmed || !authToken}
                className="btn btn-primary"
              >
                {loading && <span className="spinner" aria-hidden="true" />}
                {loading ? 'Uploading…' : 'Upload audio'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </Dialog>
  );
}
