export function AnnotateIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 12V3.5H11 M8 9H13 M8 20.5l1-4 9-9a2.12 2.12 0 0 1 3 3l-9 9Z" />
    </svg>
  );
}
