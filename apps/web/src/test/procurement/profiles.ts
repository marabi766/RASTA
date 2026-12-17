// Pass these same JSON strings to the web process and the isolated gateway children.
export const procurementProfile = JSON.stringify({ provinceId: 'test', modules: ['procurement'] });
export const rfqProfile = JSON.stringify({ provinceId: 'test', modules: ['procurement', 'rfq'] });
