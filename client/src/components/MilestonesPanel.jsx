import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchMilestones } from '../api';
import { formatCount } from '../lib/format';
import AnimatedCounter from './ui/AnimatedCounter';
import { CheckIcon, RefreshIcon, SparkIcon } from './ui/Icons';

const HISTORY_PAGE_SIZE = 20;

function formatUtcTimestamp(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

function mergeHistory(existing = [], incoming = []) {
  const seen = new Set(existing.map((item) => `${item.key || ''}:${item.sequence || ''}`));
  const next = [...existing];
  for (const item of incoming) {
    const id = `${item.key || ''}:${item.sequence || ''}`;
    if (!seen.has(id)) {
      seen.add(id);
      next.push(item);
    }
  }
  return next;
}

export default function MilestonesPanel({ token }) {
  const [level, setLevel] = useState(null);
  const [summary, setSummary] = useState(null);
  const [definitions, setDefinitions] = useState([]);
  const [history, setHistory] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [loadMoreError, setLoadMoreError] = useState('');

  const tokenRef = useRef(token);
  tokenRef.current = token;
  const epochRef = useRef(0);
  const abortRef = useRef(null);

  const loadPage = useCallback(async ({ cursor = '', append = false } = {}) => {
    const currentToken = tokenRef.current;
    if (!currentToken) {
      setLevel(null);
      setSummary(null);
      setDefinitions([]);
      setHistory([]);
      setNextCursor(null);
      setLoading(false);
      setLoadingMore(false);
      setError('');
      setLoadMoreError('');
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const capturedEpoch = epochRef.current;

    if (append) {
      setLoadingMore(true);
      setLoadMoreError('');
    } else {
      setLoading(true);
      setError('');
      setLoadMoreError('');
    }

    try {
      const data = await fetchMilestones(
        currentToken,
        { limit: HISTORY_PAGE_SIZE, cursor: cursor || undefined },
        controller.signal
      );
      if (
        controller.signal.aborted ||
        capturedEpoch !== epochRef.current ||
        tokenRef.current !== currentToken
      ) {
        return;
      }
      setLevel(data.level || null);
      setSummary(data.summary || null);
      if (!append) {
        setDefinitions(Array.isArray(data.definitions) ? data.definitions : []);
        setHistory(Array.isArray(data.history) ? data.history : []);
      } else {
        setHistory((prev) => mergeHistory(prev, Array.isArray(data.history) ? data.history : []));
      }
      setNextCursor(data.next_cursor || null);
    } catch (err) {
      if (
        err?.name === 'AbortError' ||
        controller.signal.aborted ||
        capturedEpoch !== epochRef.current ||
        tokenRef.current !== currentToken
      ) {
        return;
      }
      const message = err?.message || 'Milestones could not be loaded.';
      if (append) {
        setLoadMoreError(message);
      } else {
        setError(message);
      }
    } finally {
      if (capturedEpoch === epochRef.current && tokenRef.current === currentToken) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, []);

  useEffect(() => {
    epochRef.current += 1;
    abortRef.current?.abort();
    setLevel(null);
    setSummary(null);
    setDefinitions([]);
    setHistory([]);
    setNextCursor(null);
    setError('');
    setLoadMoreError('');
    if (token) {
      loadPage({ append: false });
    }
    return () => {
      epochRef.current += 1;
      abortRef.current?.abort();
    };
  }, [token, loadPage]);

  const levelNumber = Number(level?.number) || 1;
  const studioTitle = level?.studio_title || level?.title || summary?.studio_title || '';
  const nextStudioTitle = level?.next_studio_title || '';
  const nextStudioTitleLevel = Number(level?.next_studio_title_level) || 0;
  const levelXp = Math.max(0, Number(level?.xp) || 0);
  const levelSpan = Math.max(1, Number(level?.level_xp_span) || 100);
  const totalXp = Math.max(0, Number(level?.total_xp ?? summary?.total_xp) || 0);
  const nextLevelXp = Math.max(0, Number(level?.next_level_xp) ?? Math.max(0, levelSpan - levelXp));
  const levelPercent = Number.isFinite(Number(level?.progress_percent))
    ? Math.min(100, Math.max(0, Math.round(Number(level.progress_percent))))
    : Math.min(100, Math.round((levelXp / levelSpan) * 100));
  const unlockedCount = summary?.earned_count != null
    ? Number(summary.earned_count)
    : definitions.filter((def) => Boolean(def.unlocked)).length;
  const totalCount = summary?.total_count != null
    ? Number(summary.total_count)
    : definitions.length;

  return (
    <div className="profile-section milestones-panel">
      <div className="profile-section-head">
        <h2>Milestones &amp; progression</h2>
        <p>
          Private progress based on your own library activity. Earn XP by saving tracks,
          building playlists, uploading audio, creating blends, and resolving catalog matches.
        </p>
      </div>

      {loading && (
        <p className="field-hint" role="status" aria-live="polite">
          Loading milestones…
        </p>
      )}

      {!loading && error && (
        <div className="alert alert-error" role="alert">
          <p>{error}</p>
          <button
            type="button"
            className="btn btn-secondary btn-sm mt-2"
            onClick={() => loadPage({ append: false })}
          >
            <RefreshIcon width={13} height={13} />
            Retry
          </button>
        </div>
      )}

      {!loading && !error && (
        <>
          <section className="milestone-level-card" aria-label="Account level summary">
            <div className="milestone-level-top">
              <div className="milestone-level-badge-group">
                <span className="milestone-level-kicker">Studio rank</span>
                <div className="milestone-level-heading">
                  <span className="milestone-level-number tabular">Level {formatCount(levelNumber)}</span>
                  {studioTitle && (
                    <span className="milestone-studio-title">{studioTitle}</span>
                  )}
                  <span className="badge badge-signal tabular">
                    <SparkIcon width={12} height={12} />
                    <AnimatedCounter value={totalXp} /> total XP
                  </span>
                </div>
                {nextStudioTitle && (
                  <p className="milestone-next-title tabular">
                    Next title: {nextStudioTitle}
                    {nextStudioTitleLevel > 0 ? ` at Level ${formatCount(nextStudioTitleLevel)}` : ''}
                  </p>
                )}
              </div>
              <div className="milestone-level-meta tabular">
                <span>
                  {formatCount(unlockedCount)} / {formatCount(totalCount)} unlocked
                </span>
                <span className="milestone-level-next">
                  <AnimatedCounter value={nextLevelXp} /> XP to level {formatCount(levelNumber + 1)}
                </span>
              </div>
            </div>

            <div className="milestone-progress-wrap">
              <div
                className="milestone-progress-track"
                role="progressbar"
                aria-label={`Level ${levelNumber} XP progress`}
                aria-valuemin={0}
                aria-valuemax={levelSpan}
                aria-valuenow={Math.min(levelXp, levelSpan)}
                aria-valuetext={`${levelXp} of ${levelSpan} XP in level ${levelNumber} (${levelPercent}%)`}
              >
                <span className="milestone-progress-fill" style={{ width: `${levelPercent}%` }} />
              </div>
              <div className="milestone-progress-labels tabular">
                <span><AnimatedCounter value={levelXp} /> / {formatCount(levelSpan)} XP</span>
                <span>{levelPercent}%</span>
              </div>
            </div>
          </section>

          <section aria-labelledby="milestones-catalog-heading">
            <div className="milestones-subhead">
              <h3 id="milestones-catalog-heading">All milestones</h3>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => loadPage({ append: false })}
              >
                <RefreshIcon width={13} height={13} />
                Refresh
              </button>
            </div>

            {definitions.length === 0 ? (
              <p className="field-hint">No milestone definitions are available right now.</p>
            ) : (
              <ul className="milestones-grid">
                {definitions.map((item) => {
                  const goal = Math.max(1, Number(item.goal) || 1);
                  const progress = Math.max(0, Number(item.progress) || 0);
                  const clamped = Math.min(progress, goal);
                  const pct = Math.min(100, Math.round((clamped / goal) * 100));
                  const unlocked = Boolean(item.unlocked);
                  const unlockedAtLabel = formatUtcTimestamp(item.unlocked_at);

                  return (
                    <li
                      key={item.key}
                      className={`milestone-card${unlocked ? ' is-unlocked' : ''}`}
                    >
                      <div className="milestone-card-head">
                        <div className="milestone-card-title-group">
                          <h4 className="milestone-card-title">{item.display_name || item.key}</h4>
                          {item.family && (
                            <span className="milestone-family">{String(item.family).replace(/_/g, ' ')}</span>
                          )}
                        </div>
                        <span className={`badge ${unlocked ? 'badge-ok' : 'badge-muted'}`}>
                          {unlocked && <CheckIcon width={12} height={12} />}
                          {unlocked ? 'Unlocked' : 'In progress'}
                        </span>
                      </div>

                      {item.description && (
                        <p className="milestone-card-desc">{item.description}</p>
                      )}

                      {!unlocked && item.hint && (
                        <p className="milestone-hint">{item.hint}</p>
                      )}

                      <div className="milestone-progress-wrap">
                        <div
                          className={`milestone-progress-track${unlocked ? ' is-unlocked' : ''}`}
                          role="progressbar"
                          aria-label={`${item.display_name || item.key} progress`}
                          aria-valuemin={0}
                          aria-valuemax={goal}
                          aria-valuenow={clamped}
                          aria-valuetext={`${clamped} of ${goal}`}
                        >
                          <span className="milestone-progress-fill" style={{ width: `${pct}%` }} />
                        </div>
                        <div className="milestone-progress-labels tabular">
                          <span>{formatCount(clamped)} / {formatCount(goal)}</span>
                          <span>{pct}%</span>
                        </div>
                      </div>

                      <div className="milestone-card-foot">
                        <span className="milestone-reward">{item.reward || 'Cosmetic badge'}</span>
                        <span className="milestone-xp tabular">+{formatCount(item.xp)} XP</span>
                      </div>

                      {unlocked && unlockedAtLabel && (
                        <p className="milestone-timestamp tabular">Unlocked {unlockedAtLabel}</p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section aria-labelledby="milestones-history-heading">
            <div className="milestones-subhead">
              <h3 id="milestones-history-heading">Unlock history</h3>
              <span className="field-hint">Immutable snapshots recorded at unlock time</span>
            </div>

            {history.length === 0 ? (
              <p className="field-hint">
                No milestones unlocked yet. Save a track, build a playlist, or upload audio to record your first unlock.
              </p>
            ) : (
              <ol className="milestone-history-list">
                {history.map((entry) => {
                  const goalSnap = Number(entry.goal_snapshot) || 0;
                  const progSnap = Number(entry.progress_snapshot) || 0;
                  const ts = formatUtcTimestamp(entry.unlocked_at);
                  return (
                    <li
                      key={`${entry.key}-${entry.sequence}`}
                      className="milestone-history-row"
                    >
                      <div className="milestone-history-main">
                        <div className="milestone-history-title-row">
                          <strong>{entry.display_name || entry.key}</strong>
                          <span className="badge badge-ok tabular">+{formatCount(entry.xp_snapshot)} XP</span>
                        </div>
                        <p className="milestone-history-meta tabular">
                          {entry.reward_snapshot || 'Reward recorded'}
                          {goalSnap > 0 ? ` · ${formatCount(progSnap)} / ${formatCount(goalSnap)}` : ''}
                          {ts ? ` · ${ts}` : ''}
                        </p>
                      </div>
                      <span className="milestone-history-seq tabular" aria-label={`Unlock sequence ${entry.sequence}`}>
                        #{entry.sequence}
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}

            {loadMoreError && (
              <div className="alert alert-error mt-2" role="alert">
                {loadMoreError}
              </div>
            )}

            {nextCursor && (
              <div className="mt-3">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={loadingMore}
                  onClick={() => loadPage({ cursor: nextCursor, append: true })}
                >
                  {loadingMore && <span className="spinner" aria-hidden="true" />}
                  {loadingMore ? 'Loading…' : 'Load more'}
                </button>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
