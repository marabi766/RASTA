import { RastaMark } from '@/ui/layout/RastaMark';

import styles from './portal-premium.module.css';

export function PortalBrand(): React.JSX.Element {
  return (
    <span className={styles.brand}>
      <span className={styles.brandMark}>
        <RastaMark size={48} />
      </span>
      <span>رستا</span>
    </span>
  );
}
