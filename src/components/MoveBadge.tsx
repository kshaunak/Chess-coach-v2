import { BookOpen, Check, Star } from 'lucide-react';
import {
  MOVE_CLASS_META,
  type ChessComMoveClass,
} from '../utils/moveNotation.ts';

interface MoveBadgeProps {
  classification: ChessComMoveClass;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  showLabel?: boolean;
  labelClassName?: string;
  className?: string;
}

export function MoveBadge({
  classification,
  size = 'sm',
  showLabel = false,
  labelClassName = 'text-xs font-semibold text-[#14171A]',
  className = '',
}: MoveBadgeProps) {
  const meta = MOVE_CLASS_META[classification];
  const dims =
    size === 'xs'
      ? 'w-4 h-4 text-[9px]'
      : size === 'lg'
        ? 'w-7 h-7 text-[12px]'
        : size === 'md'
          ? 'w-6 h-6 text-[11px]'
          : 'w-5 h-5 text-[10px]';

  const iconSize = size === 'xs' ? 9 : size === 'lg' ? 15 : size === 'md' ? 13 : 11;

  let glyph = <>{meta.symbol}</>;
  if (classification === 'book') {
    glyph = <BookOpen size={iconSize} strokeWidth={2.5} aria-hidden="true" />;
  } else if (classification === 'best') {
    glyph = <Star size={iconSize} fill="currentColor" strokeWidth={1.8} aria-hidden="true" />;
  } else if (classification === 'excellent') {
    glyph = <Check size={iconSize} strokeWidth={3} aria-hidden="true" />;
  } else if (classification === 'good') {
    glyph = <Check size={iconSize - 1} strokeWidth={2.5} aria-hidden="true" />;
  }

  return (
    <span className={`inline-flex items-center gap-1.5 shrink-0 ${className}`}>
      <span
        title={meta.label}
        aria-label={meta.label}
        className={`${dims} rounded-full inline-flex items-center justify-center font-extrabold leading-none select-none shrink-0`}
        style={{ backgroundColor: meta.bgHex, color: meta.textHex }}
      >
        {glyph}
      </span>
      {showLabel && <span className={labelClassName}>{meta.label}</span>}
    </span>
  );
}
