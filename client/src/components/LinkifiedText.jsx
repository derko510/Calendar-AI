import { useMemo } from 'react';
import { toLinkSegments } from '../utils/linkify';

/**
 * Renders text (or a Google HTML description) with every http(s) URL as a safe external link.
 * The HTML is never injected: only its text and anchor hrefs are read.
 */
// The assistant sometimes writes **bold**: show it as bold instead of literal asterisks (React elements, never HTML)
const withEmphasis = (value) =>
  String(value).split(/\*\*([^*\n]+)\*\*/g).map((part, i) =>
    i % 2 ? <strong key={i} className="font-semibold">{part}</strong> : part
  );

const LinkifiedText = ({ text, className = '', emphasis = false, linkClassName = 'underline underline-offset-2 decoration-[#CFC7B8] hover:decoration-current [overflow-wrap:anywhere]' }) => {
  const segments = useMemo(() => toLinkSegments(text), [text]);
  return (
    <span className={className}>
      {segments.map((seg, i) =>
        seg.type === 'link' ? (
          <a
            key={i}
            href={seg.href}
            target="_blank"
            rel="noopener noreferrer"
            className={linkClassName}
            onClick={(e) => e.stopPropagation()}
          >
            {seg.value}
          </a>
        ) : (
          <span key={i}>{emphasis ? withEmphasis(seg.value) : seg.value}</span>
        )
      )}
    </span>
  );
};

export default LinkifiedText;
