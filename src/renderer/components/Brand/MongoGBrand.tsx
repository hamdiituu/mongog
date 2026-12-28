import mongoGIconUrl from '../../assets/mongog-icon.png';

type MongoGBrandProps = {
  size?: 'compact' | 'hero';
  testId?: string;
};

const metrics = {
  compact: { icon: 27, font: 18, gap: 7, letterSpacing: -0.6 },
  hero: { icon: 44, font: 30, gap: 11, letterSpacing: -1.1 },
} as const;

export function MongoGBrand({ size = 'compact', testId }: MongoGBrandProps) {
  const value = metrics[size];

  return (
    <div
      aria-label="MongoG"
      data-testid={testId}
      role="img"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: value.gap,
        minWidth: 0,
        color: 'var(--color-text)',
        lineHeight: 1,
        whiteSpace: 'nowrap',
      }}
    >
      <img
        alt=""
        draggable={false}
        src={mongoGIconUrl}
        style={{
          display: 'block',
          width: value.icon,
          height: value.icon,
          flexShrink: 0,
          objectFit: 'contain',
        }}
      />
      <span
        aria-hidden="true"
        style={{
          display: 'inline-flex',
          alignItems: 'baseline',
          minWidth: 0,
          fontSize: value.font,
          fontWeight: 720,
          letterSpacing: value.letterSpacing,
        }}
      >
        <span>Mongo</span>
        <span
          style={{ color: 'var(--color-brand)' }}
        >
          G
        </span>
      </span>
    </div>
  );
}
