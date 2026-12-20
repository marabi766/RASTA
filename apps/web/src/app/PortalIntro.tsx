'use client';

import { useEffect } from 'react';

import { startPortalMotion } from './portal-motion';

import styles from './portal-intro.module.css';

export function PortalIntro(): React.JSX.Element {
  useEffect(startPortalMotion, []);

  return (
    <div className={styles.intro} aria-hidden="true" data-rasta-intro-overlay>
      <div className={styles.scene}>
        <span>رستا</span>
      </div>
    </div>
  );
}
