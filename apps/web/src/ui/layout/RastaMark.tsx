import { rastaMarkSource } from './rasta-mark-source';

// Callers can select a size, never a URL or loader.
export function RastaMark({ size }: { size: 34 | 48 }): React.JSX.Element {
  // The embedded SVG needs no optimizer. Avoid the inline style that next/image
  // injects even for an unoptimized image under the portal's strict CSP.
  return (
    <picture className="shrink-0">
      <img src={rastaMarkSource} alt="" width={size} height={size} />
    </picture>
  );
}
