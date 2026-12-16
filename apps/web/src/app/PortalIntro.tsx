import Image from 'next/image';

import styles from './portal-intro.module.css';

export function PortalIntro() {
  return (
    <div className={styles.intro} aria-hidden="true" data-rasta-intro-overlay>
      <div className={styles.scene}>
        <Image src="/brand/rasta.svg" alt="" width={106} height={106} priority />
        <span>رستا</span>
      </div>
    </div>
  );
}
