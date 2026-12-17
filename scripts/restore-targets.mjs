/**
 * Offline target list for an already validated bundle. Unlike a full cluster
 * inventory, this explicit list must never include infrastructure databases.
 * Only names derived from the plan may appear in the result or diagnostics.
 * @param {readonly string[]} services
 * @param {unknown} targets
 * @returns {{service: string, database: string}[]}
 */
export function matchRestoreTargets(services, targets) {
  const mismatch = 'Restore target coverage mismatch.';
  if (!services.length || !Array.isArray(targets) || targets.length !== services.length)
    throw new Error(mismatch);

  const remaining = new Set(targets);
  return services.map((service) => {
    const database = `rasta_${service.replaceAll('-', '_')}`;
    // Each owner consumes exactly one distinct target, independent of input order.
    if (!remaining.delete(database)) throw new Error(mismatch);
    return { service, database };
  });
}
