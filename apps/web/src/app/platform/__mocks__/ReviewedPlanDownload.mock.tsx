// Keep the real control. Draft tests inspect its input without creating a download.
const actual =
  jest.requireActual<typeof import('../ReviewedPlanDownload')>('../ReviewedPlanDownload');

export const ReviewedPlanDownload = jest.fn(actual.ReviewedPlanDownload);
