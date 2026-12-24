export function BrandLogo({ inverted = false }) {
  return (
    <div className={`brand-logo ${inverted ? 'inverted' : ''}`}>
      <span className="brand-mark" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
          <rect
            x="4"
            y="3"
            width="16"
            height="18"
            rx="3"
            stroke="currentColor"
            strokeWidth="2"
          />
          <path
            d="M8.5 8.5H15.5M8.5 12.5H15.5M8.5 16.5H12.5"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      </span>
      <span className="brand-text">
        <span className="brand-name">Smart Khata</span>
      </span>
    </div>
  );
}
