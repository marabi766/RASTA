type Province = typeof import('@/server/province');

// Each Jest suite can reuse the frozen snapshot for identical startup settings.
const deployments = new Map<string, Province>();

/**
 * Bind the suite's page and action imports to the real province module for
 * this deployment. Isolate its profile and service caches without reloading
 * React, session mocks or gateway spies.
 *
 * Change RASTA_PROVINCE_PROFILE directly to simulate drift after startup.
 */
export function startDeployment(profile: string): void {
  process.env.RASTA_PROVINCE_PROFILE = profile;
  const key = JSON.stringify([profile, process.env.RASTA_INSTALLED_OPERATIONS_FOR]);
  if (!deployments.has(key)) {
    jest.isolateModules(() => {
      const deployment = jest.requireActual<Province>('@/server/province');
      deployment.provinceProfile();
      deployments.set(key, deployment);
    });
  }
  Object.assign(jest.requireMock<Province>('@/server/province'), deployments.get(key));
}
