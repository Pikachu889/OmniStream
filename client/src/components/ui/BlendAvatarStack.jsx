import { useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { normalizeBlendMembers } from '../../lib/blendMembers';

export default function BlendAvatarStack({
  playlist,
  interactive = false,
  rail = false,
  maxVisible = rail ? 2 : 3,
  className = '',
}) {
  const reduceMotion = useReducedMotion();
  const [fanned, setFanned] = useState(false);
  const { members, visible, overflowCount, accessibleLabel } = normalizeBlendMembers(playlist, {
    maxVisible,
  });

  if (members.length === 0) return null;

  const stackClass = [
    'blend-avatar-stack',
    interactive ? 'is-interactive' : 'is-row-driven',
    rail ? 'is-rail' : '',
    fanned ? 'is-fanned' : '',
    reduceMotion ? 'is-reduced-motion' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  const tokens = (
    <span className="blend-avatar-tokens" aria-hidden="true">
      {visible.map((member, index) => (
        <span
          key={member.user_id}
          className={`blend-avatar-token ${member.tone}`}
          style={{ '--blend-idx': index }}
          title={member.username}
        >
          {member.initials}
        </span>
      ))}
      {overflowCount > 0 && (
        <span
          className="blend-avatar-token blend-tone-overflow tabular"
          style={{ '--blend-idx': visible.length }}
          title={`${overflowCount} more member${overflowCount === 1 ? '' : 's'}`}
        >
          +{overflowCount}
        </span>
      )}
    </span>
  );

  if (interactive) {
    return (
      <div className="blend-avatar-header-wrap">
        <button
          type="button"
          className={`blend-avatar-fanout ${stackClass}`.trim()}
          aria-expanded={fanned}
          aria-label={accessibleLabel}
          onClick={() => setFanned((prev) => !prev)}
        >
          {tokens}
          <span className="blend-avatar-names">
            {members.map((m) => m.username).join(' · ')}
          </span>
        </button>
      </div>
    );
  }

  return (
    <span className={stackClass} aria-hidden="true">
      {tokens}
    </span>
  );
}
