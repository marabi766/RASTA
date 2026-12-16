import Image from 'next/image';

import styles from './portal-premium.module.css';

export function PortalBrand(): React.JSX.Element {
  return (
    <span className={styles.brand}>
      <span className={styles.brandMark}>
        <Image src="/brand/rasta.svg" alt="" width={48} height={48} />
      </span>
      <span>رستا</span>
    </span>
  );
}
