# Reference code (not compiled, not tested here)

These files are copied from the PNL app as they run there: the public Predict API routes under
`src/app/api/v2/predict/` and the Predict screens under `src/components/zterm/predict/`. They import app modules that
are not in this repository (the main README lists them), so `tsconfig.json` and `vitest.config.ts` leave this folder
out. The library they call is `src/lib/predict/` at the root of this repository, which is compiled and tested.

Two screen files are also compiled at the root, because the library imports them: `predict-format.ts` and
`predict-sample.ts` (with `predict-sample-coins.json`) sit in `src/components/zterm/predict/` too, the same files.

The operator's guarded routes (draft, open, settle, void, reclaim, report) are not included. The actions they call
are in `src/lib/predict/operator.ts` and `report.ts`.

The tests in this folder (`*.test.ts`, `*.render.test.tsx`) run in the app's own suite, not here.
