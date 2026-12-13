import { useState } from 'react';
import { uploadAudioFile } from '../api';

export default function UploadModal({ open, onClose, authToken, onUploaded }) {
  const [file, setFile] = useState(null);
  const [title, setTitle] = useState('');
  const [durationSeconds, setDurationSeconds] = useState(1);
  const [rightsConfirmed, setRightsConfirmed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [uploaded, setUploaded] = useState(null);

  if (!open) return null;

  function handleFileChange(e) {
    const selected = e.target.files?.[0] || null;
    setFile(selected);
    setUploaded(null);
    setError('');
    if (selected) {
      if (!title) {
        setTitle(selected.name.replace(/\.[^/.]+$/, ''));
      }
      const objectUrl = URL.createObjectURL(selected);
      const probe = new Audio(objectUrl);
      probe.addEventListener('loadedmetadata', () => {
        if (Number.isFinite(probe.duration) && probe.duration > 0) {
          setDurationSeconds(Math.round(probe.duration));
        }
        URL.revokeObjectURL(objectUrl);
      });
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (!file) {
      setError('Select an audio file first.');
      return;
    }
    if (!rightsConfirmed) {
      setError('You must confirm you have rights to store and play this audio file.');
      return;
    }
    if (!authToken) {
      setError('Sign in first to upload audio.');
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

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="upload-modal-title"
      className="fixed inset-0 z-40 flex items-center justify-center overflow-y-auto bg-black/75 p-4"
    >
      <div className="w-full max-w-md rounded-lg border border-border-subtle bg-charcoal p-5 shadow-2xl">
        <div className="flex items-center justify-between border-b border-border-subtle/60 pb-3">
          <h2 id="upload-modal-title" className="text-base font-semibold text-primary">
            Upload Owned Audio
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="btn-ghost px-2 py-1 text-xs"
          >
            Close
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3">
          <div>
            <label htmlFor="upload-file" className="block text-xs font-medium text-slate-300">
              Audio File (MP3, OGG, WAV, FLAC, M4A, AAC · max 25 MB)
            </label>
            <input
              id="upload-file"
              type="file"
              accept="audio/*"
              onChange={handleFileChange}
              className="mt-1 block w-full text-xs text-secondary file:mr-3 file:rounded-md file:border-0 file:bg-charcoal-raised file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-primary hover:file:bg-border-subtle/60 focus-ring"
            />
          </div>

          <div>
            <label htmlFor="upload-title" className="block text-xs font-medium text-slate-300">
              Track Title
            </label>
            <input
              id="upload-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Track title"
              className="input-base mt-1"
            />
          </div>

          <label className="flex items-start gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={rightsConfirmed}
              onChange={(e) => setRightsConfirmed(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              I confirm that I own or hold the necessary rights to store and play this audio file.
            </span>
          </label>

          {error && (
            <div role="alert" className="rounded-md border border-rose-800/60 bg-rose-950/40 p-2.5 text-xs text-rose-300">
              {error}
            </div>
          )}

          {uploaded && (
            <div role="status" className="rounded-md border border-emerald-700/60 bg-emerald-950/30 p-3 text-xs text-emerald-300">
              Uploaded <strong>{uploaded.title}</strong> ({uploaded.file_size_bytes} bytes).
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="btn-secondary"
            >
              Close
            </button>
            <button
              type="submit"
              disabled={loading || !file || !rightsConfirmed}
              className="btn-primary px-4 disabled:opacity-50"
            >
              {loading ? 'Uploading...' : 'Upload Audio'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
