/**
 * SHIM: the one type screen.ts takes from the app's price-chart component (reference/src/components/zterm/predict/
 * predict-chart.tsx, a React component not compiled in this repo).
 */

/** One stored price read: the Yes price (0..1) at a moment. */
export interface PricePoint {
  at: string;
  yes: number;
}
