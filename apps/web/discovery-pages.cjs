const { existsSync } = require('node:fs');

// Resolve beside the Next config even when the build starts outside apps/web.
const discovery = `${__dirname}/src/app/procurement/discovery`;
exports.hasDiscoveryPages = ['page.tsx', '[id]/page.tsx'].every((file) =>
  existsSync(`${discovery}/${file}`),
);
