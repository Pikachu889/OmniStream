import { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchAdminAudit,
  fetchAdminImports,
  fetchAdminOverview,
  fetchAdminReviews,
  fetchAdminSources,
  fetchAdminUploads,
  fetchAdminUsers,
  deleteAdminUpload,
  resolveAdminReview,
  updateAdminUserStatus,
  verifyAdminSource,
} from '../api';
import { RefreshIcon, ReviewIcon } from './ui/Icons';

const SECTIONS = [
  ['overview', 'Overview'],
  ['users', 'Users'],
  ['sources', 'Sources'],
  ['reviews', 'Match reviews'],
  ['imports', 'Imports'],
  ['uploads', 'Uploads'],
  ['audit', 'Audit'],
];

const ACCOUNT_STATUSES = ['Active', 'Restricted', 'Suspended'];

function formatCount(value) {
  return Number(value || 0).toLocaleString();
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function formatBytes(value) {
  const bytes = Number(value || 0);
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / (1024 ** unit)).toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

function statusTone(value) {
  const status = String(value || '').toLowerCase();
  if (['active', 'verified', 'completed', 'success', 'connected', 'available', 'configured'].includes(status)) return 'is-good';
  if (['pending', 'unverified', 'restricted', 'running', 'partial', 'not configured'].includes(status)) return 'is-warn';
  if (['suspended', 'failed', 'unavailable', 'error', 'rejected'].includes(status)) return 'is-bad';
  return '';
}

function StatusBadge({ value }) {
  return <span className={`admin-status ${statusTone(value)}`.trim()}>{value || 'Unknown'}</span>;
}

function EmptyState({ children }) {
  return <p className="admin-empty">{children}</p>;
}

function DataTable({ label, children }) {
  return (
    <div className="admin-table-scroll" role="region" aria-label={label} tabIndex={0}>
      <table className="admin-table">{children}</table>
    </div>
  );
}

function Metric({ label, value, note }) {
  return (
    <article className="admin-metric">
      <span className="admin-eyebrow">{label}</span>
      <strong className="admin-metric-value tabular">{formatCount(value)}</strong>
      {note && <span className="admin-metric-note">{note}</span>}
    </article>
  );
}

export default function AdminDashboard({ token, currentUserId }) {
  const [section, setSection] = useState('overview');
  const [panelData, setPanelData] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [workingKey, setWorkingKey] = useState('');
  const [refreshedAt, setRefreshedAt] = useState(null);
  const [userQuery, setUserQuery] = useState('');
  const [appliedUserQuery, setAppliedUserQuery] = useState('');
  const [userStatusDrafts, setUserStatusDrafts] = useState({});
  const [sourceStatus, setSourceStatus] = useState('unverified');
  const [reviewStatus, setReviewStatus] = useState('Pending');
  const [loadedPanelKey, setLoadedPanelKey] = useState('');
  const requestSequence = useRef(0);
  const panelKey = `${section}|${appliedUserQuery}|${sourceStatus}|${reviewStatus}`;

  const loadData = useCallback(async () => {
    const requestId = ++requestSequence.current;
    setLoading(true);
    setError('');
    try {
      let data;
      if (section === 'overview') data = await fetchAdminOverview(token);
      else if (section === 'users') data = await fetchAdminUsers(token, appliedUserQuery);
      else if (section === 'sources') data = await fetchAdminSources(token, sourceStatus);
      else if (section === 'reviews') data = await fetchAdminReviews(token, reviewStatus);
      else if (section === 'imports') data = await fetchAdminImports(token);
      else if (section === 'uploads') data = await fetchAdminUploads(token);
      else data = await fetchAdminAudit(token);

      if (requestId === requestSequence.current) {
        setPanelData(data || {});
        setLoadedPanelKey(panelKey);
        setRefreshedAt(new Date());
      }
    } catch (requestError) {
      if (requestId === requestSequence.current) {
        setError(requestError.message || 'The admin data could not be loaded.');
      }
    } finally {
      if (requestId === requestSequence.current) setLoading(false);
    }
  }, [appliedUserQuery, panelKey, reviewStatus, section, sourceStatus, token]);

  useEffect(() => {
    loadData();
    return () => {
      requestSequence.current += 1;
    };
  }, [loadData]);

  async function runAction(key, action, successMessage) {
    setWorkingKey(key);
    setError('');
    setNotice('');
    try {
      const result = await action();
      setNotice(typeof successMessage === 'function' ? successMessage(result) : successMessage);
      await loadData();
    } catch (actionError) {
      setError(actionError.message || 'The admin action could not be completed.');
    } finally {
      setWorkingKey('');
    }
  }

  function changeSection(nextSection) {
    if (nextSection === section) return;
    setSection(nextSection);
    setError('');
    setNotice('');
  }

  function renderOverview() {
    const counts = panelData.counts || {};
    const databaseStatus = panelData.database?.status || 'unknown';
    const storage = panelData.storage || {};
    const providerEntries = Object.entries(panelData.providers || {});
    const recentImports = panelData.recent_imports || [];
    const failures = panelData.recent_failures || [];
    const abuseEvents = panelData.otp_abuse || [];

    return (
      <>
        <div className="admin-metrics">
          <Metric label="Accounts" value={counts.users} />
          <Metric label="Catalog tracks" value={counts.catalog_tracks} />
          <Metric label="Verified sources" value={counts.verified_sources} />
          <Metric label="Pending matches" value={counts.pending_reviews} note="Awaiting review" />
        </div>

        <div className="admin-overview-grid">
          <section className="admin-panel">
            <div className="admin-panel-heading">
              <div>
                <span className="admin-eyebrow">System health</span>
                <h2>Connected services</h2>
              </div>
            </div>
            <ul className="admin-service-list">
              <li><span>Database</span><StatusBadge value={databaseStatus} /></li>
              <li><span>Media storage</span><StatusBadge value={storage.status || (storage.configured ? 'Connected' : 'Unknown')} /></li>
              {providerEntries.map(([name, provider]) => (
                <li key={name}>
                  <span>{name}</span>
                  <StatusBadge value={provider?.configured ? 'Configured' : 'Not configured'} />
                </li>
              ))}
            </ul>
            <p className="admin-footnote">Configuration status only; provider credentials are never displayed here.</p>
          </section>

          <section className="admin-panel">
            <div className="admin-panel-heading">
              <div>
                <span className="admin-eyebrow">Recent activity</span>
                <h2>Import jobs</h2>
              </div>
              <button type="button" className="admin-inline-link" onClick={() => changeSection('imports')}>View all</button>
            </div>
            {recentImports.length ? (
              <ul className="admin-activity-list">
                {recentImports.slice(0, 5).map((job) => (
                  <li key={job.job_id}>
                    <span className="admin-activity-main">
                      <strong>{job.platform || 'Provider'} import</strong>
                      <small>{job.username || 'Unknown account'} · {formatDate(job.updated_at)}</small>
                    </span>
                    <StatusBadge value={job.status} />
                  </li>
                ))}
              </ul>
            ) : <EmptyState>No recent import jobs.</EmptyState>}
          </section>

          <section className="admin-panel">
            <div className="admin-panel-heading">
              <div>
                <span className="admin-eyebrow">Provider operations</span>
                <h2>Recent failures</h2>
              </div>
            </div>
            {failures.length ? (
              <ul className="admin-activity-list">
                {failures.slice(0, 5).map((failure, index) => (
                  <li key={`${failure.platform}-${failure.executed_at}-${index}`}>
                    <span className="admin-activity-main">
                      <strong>{failure.platform} · {failure.status}</strong>
                      <small>{failure.summary} {formatDate(failure.executed_at)}</small>
                    </span>
                  </li>
                ))}
              </ul>
            ) : <EmptyState>No recent provider failures.</EmptyState>}
          </section>

          <section className="admin-panel">
            <div className="admin-panel-heading">
              <div>
                <span className="admin-eyebrow">Last 24 hours</span>
                <h2>Verification activity</h2>
              </div>
            </div>
            {abuseEvents.length ? (
              <ul className="admin-activity-list">
                {abuseEvents.map((event) => (
                  <li key={event.event_type}>
                    <span className="admin-activity-main">
                      <strong>{String(event.event_type || 'Verification').replace(/_/g, ' ')}</strong>
                      <small>{formatCount(event.event_count)} events · {formatCount(event.account_count)} accounts · {formatCount(event.ip_count)} networks</small>
                    </span>
                    <small>{formatDate(event.last_seen)}</small>
                  </li>
                ))}
              </ul>
            ) : <EmptyState>No verification abuse events reported.</EmptyState>}
          </section>
        </div>
      </>
    );
  }

  function renderUsers() {
    const users = panelData.users || [];
    return (
      <section className="admin-panel">
        <form
          className="admin-toolbar"
          onSubmit={(event) => {
            event.preventDefault();
            setAppliedUserQuery(userQuery.trim());
          }}
        >
          <label className="admin-search">
            <span className="visually-hidden">Search users by name, email, or ID</span>
            <input value={userQuery} onChange={(event) => setUserQuery(event.target.value)} placeholder="Search name, email, or ID" />
          </label>
          <button type="submit" className="btn btn-secondary btn-sm">Search users</button>
        </form>
        {users.length ? (
          <DataTable label="Admin user accounts">
            <thead>
              <tr><th>Account</th><th>Role</th><th>Status</th><th>Email verified</th><th>Created</th><th>Change status</th></tr>
            </thead>
            <tbody>
              {users.map((user) => {
                const userId = Number(user.user_id);
                const nextStatus = userStatusDrafts[user.user_id] || user.account_status;
                const isSelf = userId === Number(currentUserId);
                return (
                  <tr key={user.user_id}>
                    <td><strong>{user.username}</strong><small>{user.email}</small></td>
                    <td>{user.role}</td>
                    <td><StatusBadge value={user.account_status} /></td>
                    <td><StatusBadge value={user.email_verified ? 'Verified' : 'Unverified'} /></td>
                    <td>{formatDate(user.created_at)}</td>
                    <td>
                      <div className="admin-row-action">
                        <select
                          aria-label={`New account status for ${user.username}`}
                          value={nextStatus}
                          onChange={(event) => setUserStatusDrafts((drafts) => ({ ...drafts, [user.user_id]: event.target.value }))}
                        >
                          {ACCOUNT_STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}
                        </select>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={nextStatus === user.account_status || (isSelf && nextStatus !== 'Active') || workingKey === `user-${user.user_id}`}
                          onClick={() => {
                            if (!window.confirm(`Set ${user.username}'s account status to ${nextStatus}?`)) return;
                            runAction(
                              `user-${user.user_id}`,
                              () => updateAdminUserStatus(user.user_id, nextStatus, token),
                              `${user.username}'s account status is now ${nextStatus}.`
                            );
                          }}
                        >
                          Update
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </DataTable>
        ) : <EmptyState>No accounts match this search.</EmptyState>}
        <p className="admin-footnote">This page can change account status; role promotion is intentionally not exposed here.</p>
      </section>
    );
  }

  function renderSources() {
    const sources = panelData.sources || [];
    return (
      <section className="admin-panel">
        <div className="admin-toolbar">
          <label className="admin-filter">
            <span>Source status</span>
            <select value={sourceStatus} onChange={(event) => setSourceStatus(event.target.value)}>
              <option value="unverified">Unverified</option>
              <option value="unavailable">Unavailable</option>
              <option value="verified">Verified</option>
              <option value="all">All sources</option>
            </select>
          </label>
          <span className="admin-toolbar-note">{formatCount(sources.length)} shown · maximum 50</span>
        </div>
        {sources.length ? (
          <DataTable label="Catalog platform sources">
            <thead><tr><th>Track</th><th>Provider</th><th>External ID</th><th>Availability</th><th>Last checked</th><th>Action</th></tr></thead>
            <tbody>
              {sources.map((source) => (
                <tr key={source.source_id}>
                  <td><strong>{source.title}</strong><small>{source.artists || 'Unknown artist'}</small></td>
                  <td>{source.platform}</td>
                  <td className="admin-mono">{source.external_track_id}</td>
                  <td><StatusBadge value={source.verification_status || (source.is_available ? 'Available' : 'Unavailable')} /></td>
                  <td>{formatDate(source.last_verified_at)}</td>
                  <td>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={workingKey === `source-${source.source_id}`}
                      onClick={() => runAction(
                        `source-${source.source_id}`,
                        () => verifyAdminSource(source.source_id, token),
                        `Source ${source.source_id} checked.`
                      )}
                    >
                      {workingKey === `source-${source.source_id}` ? 'Checking…' : 'Check source'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        ) : <EmptyState>No sources found for this status.</EmptyState>}
      </section>
    );
  }

  function renderReviews() {
    const reviews = panelData.items || [];
    return (
      <section className="admin-panel">
        <div className="admin-toolbar">
          <label className="admin-filter">
            <span>Review status</span>
            <select value={reviewStatus} onChange={(event) => setReviewStatus(event.target.value)}>
              <option value="Pending">Pending</option>
              <option value="all">All statuses</option>
              <option value="Merged">Merged</option>
              <option value="Kept_Separate">Kept separate</option>
              <option value="Rejected">Dismissed</option>
            </select>
          </label>
          <span className="admin-toolbar-note">{formatCount(reviews.length)} shown · maximum 100</span>
        </div>
        {reviews.length ? (
          <DataTable label="Catalog match review queue">
            <thead><tr><th>Candidate track</th><th>Submitted match</th><th>Provider</th><th>Score</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              {reviews.map((review) => {
                const isPending = review.status === 'Pending';
                return (
                  <tr key={review.review_id}>
                    <td><strong>{review.candidate_title}</strong><small>Candidate #{review.candidate_master_track_id}</small></td>
                    <td><strong>{review.title}</strong><small>{review.artists || 'Unknown artist'} · {review.submitted_by || 'Unknown user'}</small></td>
                    <td>{review.provider}<small className="admin-mono">{review.external_id}</small></td>
                    <td className="tabular">
                      {review.match_score == null
                        ? '—'
                        : `${Math.round(Number(review.match_score) * (Number(review.match_score) <= 1 ? 100 : 1))}%`}
                    </td>
                    <td><StatusBadge value={review.status} /></td>
                    <td>
                      {isPending ? (
                        <div className="admin-review-actions">
                          {[
                            ['merge', 'Merge'],
                            ['separate', 'Keep separate'],
                            ['dismiss', 'Dismiss'],
                          ].map(([action, label]) => (
                            <button
                              key={action}
                              type="button"
                              className={action === 'merge' ? 'btn btn-signal btn-sm' : 'btn btn-secondary btn-sm'}
                              disabled={workingKey === `review-${review.review_id}`}
                              onClick={() => {
                                const description = action === 'merge'
                                  ? `Link this provider track to “${review.candidate_title}”?`
                                  : action === 'separate'
                                    ? `Create a separate catalog track for “${review.title}”?`
                                    : `Dismiss this match suggestion for “${review.title}”?`;
                                if (!window.confirm(description)) return;
                                runAction(
                                  `review-${review.review_id}`,
                                  () => resolveAdminReview(review.review_id, action, token),
                                  `Review ${review.review_id} resolved: ${label.toLowerCase()}.`
                                );
                              }}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      ) : <span className="admin-muted">No action available</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </DataTable>
        ) : <EmptyState>No match reviews found.</EmptyState>}
      </section>
    );
  }

  function renderImports() {
    const jobs = panelData.jobs || [];
    return jobs.length ? (
      <section className="admin-panel">
        <DataTable label="Playlist import jobs">
          <thead><tr><th>Job</th><th>Account</th><th>Provider</th><th>Status</th><th>Tracks processed</th><th>Imported / matched</th><th>Updated</th></tr></thead>
          <tbody>
            {jobs.map((job) => (
              <tr key={job.job_id}>
                <td>#{job.job_id}<small>{job.external_playlist_id || 'Playlist ID unavailable'}</small></td>
                <td>{job.username || 'Unknown account'}</td>
                <td>{job.platform}</td>
                <td><StatusBadge value={job.status} />{job.error_summary && <small>{job.error_summary}</small>}</td>
                <td className="tabular">{formatCount(job.tracks_processed)}</td>
                <td className="tabular">{formatCount(job.imported_count)} / {formatCount(job.matched_count)}</td>
                <td>{formatDate(job.updated_at)}</td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </section>
    ) : <section className="admin-panel"><EmptyState>No import jobs found.</EmptyState></section>;
  }

  function renderUploads() {
    const uploads = panelData.uploads || [];
    return uploads.length ? (
      <section className="admin-panel">
        <div className="admin-panel-heading">
          <div>
            <span className="admin-eyebrow">Storage</span>
            <h2>Local audio uploads</h2>
            <p className="admin-footnote">Removing an upload also removes its track from playlists, saved lists, and listening history.</p>
          </div>
          <span className="admin-toolbar-note">Per-user quota: {formatBytes(panelData.quota_bytes_per_user)}</span>
        </div>
        <DataTable label="User audio uploads">
          <thead><tr><th>File</th><th>Owner</th><th>Catalog track</th><th>Size</th><th>Rights confirmed</th><th>Uploaded</th><th>Actions</th></tr></thead>
          <tbody>
            {uploads.map((upload) => (
              <tr key={upload.upload_id}>
                <td><strong>{upload.original_filename}</strong><small>{upload.mime_type}</small></td>
                <td>{upload.username || `User ${upload.owner_id}`}</td>
                <td>{upload.title}</td>
                <td className="tabular">{formatBytes(upload.file_size_bytes)}</td>
                <td><StatusBadge value={upload.rights_confirmed ? 'Confirmed' : 'Not confirmed'} /></td>
                <td>{formatDate(upload.created_at)}</td>
                <td>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={workingKey === `upload-${upload.upload_id}`}
                    aria-label={`Remove ${upload.original_filename || 'uploaded audio'}`}
                    onClick={() => {
                      const filename = upload.original_filename || `upload ${upload.upload_id}`;
                      if (!window.confirm(`Permanently remove "${filename}"? This also removes the track from playlists, saved lists, and listening history.`)) return;
                      runAction(
                        `upload-${upload.upload_id}`,
                        () => deleteAdminUpload(upload.upload_id, token),
                        (result) => result.storage_cleanup_pending
                          ? `Upload ${upload.upload_id} was removed from the database, but storage cleanup failed and needs follow-up.`
                          : `Removed "${filename}" and its stored audio.`
                      );
                    }}
                  >
                    {workingKey === `upload-${upload.upload_id}` ? 'Removing…' : 'Remove'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </section>
    ) : <section className="admin-panel"><EmptyState>No uploads found.</EmptyState></section>;
  }

  function renderAudit() {
    const events = panelData.events || [];
    const abuse = panelData.otp_abuse || [];
    return (
      <div className="admin-overview-grid admin-audit-grid">
        <section className="admin-panel">
          <div className="admin-panel-heading">
            <div>
              <span className="admin-eyebrow">Recent actions</span>
              <h2>Audit log</h2>
            </div>
          </div>
          {events.length ? (
            <DataTable label="Administrative audit events">
              <thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Resource</th><th>Outcome</th><th>Detail</th></tr></thead>
              <tbody>
                {events.map((event) => (
                  <tr key={event.audit_id}>
                    <td>{formatDate(event.created_at)}</td>
                    <td>{event.username || `User ${event.user_id}`}</td>
                    <td className="admin-mono">{event.action}</td>
                    <td>{event.resource_type} #{event.resource_id}</td>
                    <td><StatusBadge value={event.outcome} /></td>
                    <td>{event.detail || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          ) : <EmptyState>No audit events found.</EmptyState>}
        </section>
        <section className="admin-panel">
          <div className="admin-panel-heading">
            <div>
              <span className="admin-eyebrow">Last 7 days</span>
              <h2>Verification events</h2>
            </div>
          </div>
          {abuse.length ? (
            <DataTable label="Recent verification abuse events">
              <thead><tr><th>Event</th><th>Account fingerprint</th><th>Network fingerprint</th><th>When</th></tr></thead>
              <tbody>
                {abuse.map((event, index) => (
                  <tr key={`${event.event_type}-${event.created_at}-${index}`}>
                    <td>{String(event.event_type || '').replace(/_/g, ' ')}</td>
                    <td className="admin-mono">{event.account_fingerprint || '—'}</td>
                    <td className="admin-mono">{event.ip_fingerprint || '—'}</td>
                    <td>{formatDate(event.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          ) : <EmptyState>No verification abuse events found.</EmptyState>}
          <p className="admin-footnote">Fingerprints are truncated and do not expose raw email addresses or IP addresses.</p>
        </section>
      </div>
    );
  }

  const sectionTitle = SECTIONS.find(([id]) => id === section)?.[1] || 'Overview';
  const hasCurrentData = loadedPanelKey === panelKey;
  let sectionContent;
  if (!hasCurrentData && !error) {
    sectionContent = <div className="admin-loading" role="status">Loading {sectionTitle.toLowerCase()}…</div>;
  } else if (!hasCurrentData) {
    sectionContent = <div className="admin-loading">No data is available for this section.</div>;
  } else if (section === 'overview') sectionContent = renderOverview();
  else if (section === 'users') sectionContent = renderUsers();
  else if (section === 'sources') sectionContent = renderSources();
  else if (section === 'reviews') sectionContent = renderReviews();
  else if (section === 'imports') sectionContent = renderImports();
  else if (section === 'uploads') sectionContent = renderUploads();
  else sectionContent = renderAudit();

  return (
    <div className="admin-dashboard">
      <header className="admin-page-heading">
        <div>
          <p className="admin-kicker"><ReviewIcon width={15} height={15} /> OmniStream / Control Room</p>
          <h1>Administration</h1>
          <p className="admin-intro">Operational visibility and catalog tools for authorized administrators.</p>
        </div>
        <div className="admin-refresh">
          {refreshedAt && <span>Updated {refreshedAt.toLocaleTimeString()}</span>}
          <button type="button" className="btn btn-secondary btn-sm" onClick={loadData} disabled={loading}>
            <RefreshIcon /> Refresh
          </button>
        </div>
      </header>

      <nav className="admin-tabs" aria-label="Admin sections" role="tablist">
        {SECTIONS.map(([id, label], index) => (
          <button
            type="button"
            key={id}
            id={`admin-tab-${id}`}
            role="tab"
            tabIndex={section === id ? 0 : -1}
            aria-selected={section === id}
            aria-controls="admin-panel-content"
            onClick={() => changeSection(id)}
            onKeyDown={(event) => {
              let nextIndex = index;
              if (event.key === 'ArrowRight') nextIndex = (index + 1) % SECTIONS.length;
              else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + SECTIONS.length) % SECTIONS.length;
              else if (event.key === 'Home') nextIndex = 0;
              else if (event.key === 'End') nextIndex = SECTIONS.length - 1;
              else return;
              event.preventDefault();
              const nextSection = SECTIONS[nextIndex][0];
              changeSection(nextSection);
              document.getElementById(`admin-tab-${nextSection}`)?.focus();
            }}
          >
            {label}
          </button>
        ))}
      </nav>

      <section id="admin-panel-content" className="admin-content" role="tabpanel" aria-labelledby={`admin-tab-${section}`} tabIndex={0}>
        {error && <div className="alert alert-error admin-alert" role="alert">{error}</div>}
        {notice && <div className="alert alert-success admin-alert" role="status">{notice}</div>}
        {sectionContent}
      </section>
    </div>
  );
}
