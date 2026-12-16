import Image from 'next/image';

import { rastaMarkSource } from './rasta-mark-source';

// Callers can select a size, never a URL or loader.
export function RastaMark({ size }: { size: 34 | 48 }): React.JSX.Element {
  return (
    <Image
      src={rastaMarkSource}
      alt=""
      width={size}
      height={size}
      className="shrink-0"
      unoptimized
    />
  );
}
