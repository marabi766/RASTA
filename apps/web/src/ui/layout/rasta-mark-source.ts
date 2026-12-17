// Original SVG artwork. Keep it in image context, outside the document DOM.
const mark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80" fill="none">
  <title>Rasta</title>
  <defs>
    <linearGradient id="case" x1="10" y1="0" x2="77" y2="80" gradientUnits="userSpaceOnUse"><stop stop-color="#1B3F46"/><stop offset="1" stop-color="#0A232E"/></linearGradient>
    <linearGradient id="beam"><stop stop-color="#52E8A8" stop-opacity="0"/><stop offset=".53" stop-color="#6CF8B9"/><stop offset="1" stop-color="#52E8A8" stop-opacity="0"/></linearGradient>
    <clipPath id="monogram"><path clip-rule="evenodd" d="M20 59V21h21c10.5 0 17 5.7 17 14.2 0 6.3-3.3 10.8-8.4 13.1L61 59H48L36 47h-5v12H20Zm11-29v8h9.6c4.2 0 6-1.6 6-4s-1.8-4-6-4H31Z"/></clipPath>
  </defs>
  <rect width="80" height="80" rx="22" fill="url(#case)"/>
  <rect x=".5" y=".5" width="79" height="79" rx="21.5" stroke="#B1EDE1" stroke-opacity=".25"/>
  <path fill-rule="evenodd" d="M20 59V21h21c10.5 0 17 5.7 17 14.2 0 6.3-3.3 10.8-8.4 13.1L61 59H48L36 47h-5v12H20Zm11-29v8h9.6c4.2 0 6-1.6 6-4s-1.8-4-6-4H31Z" fill="#F4FBFA"/>
  <g clip-path="url(#monogram)">
    <rect x="-29" y="16" width="27" height="54" fill="url(#beam)" opacity=".83" transform="skewX(-15)">
      <animate attributeName="x" values="-29;-29;102;102" keyTimes="0;.08;.45;1" dur="5s" repeatCount="indefinite"/>
    </rect>
  </g>
  <circle cx="60" cy="20" r="2.8" fill="#A5EAD8"/>
  <circle cx="60" cy="20" r="2.8" stroke="#70F4BA" opacity="0">
    <animate attributeName="r" values="2.8;2.8;9;9" keyTimes="0;.39;.64;1" dur="5s" repeatCount="indefinite"/>
    <animate attributeName="opacity" values="0;0;.55;0;0" keyTimes="0;.39;.44;.64;1" dur="5s" repeatCount="indefinite"/>
  </circle>
</svg>`;
export const rastaMarkSource = 'data:image/svg+xml,' + encodeURIComponent(mark);
