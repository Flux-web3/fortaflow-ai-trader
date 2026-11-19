// The series palette for overlaid comparison charts, shared by the chart and the route
// that draws its legend. Kept out of `index.tsx` so that file exports only components
// (React Fast Refresh).
export const comparisonColors = [
  "var(--color-primary)",
  "var(--color-secondary)",
  "var(--color-warning)",
];
