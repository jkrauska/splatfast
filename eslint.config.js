import js from '@eslint/js';
import globals from 'globals';

export default [
  {ignores: ['web/vendor/**']},  // built from node_modules by tools/vendor.mjs
  js.configs.recommended,
  {
    rules: {
      eqeqeq: ['error', 'always', {null: 'ignore'}],
      'no-var': 'error',
      'prefer-const': ['error', {destructuring: 'all'}],
      'no-unused-vars': ['error', {caughtErrors: 'none', ignoreRestSiblings: true}],
      'no-empty': ['error', {allowEmptyCatch: true}],  // storage or Cache Storage unavailable: carry on without
    },
  },
  {files: ['web/**/*.js'], languageOptions: {globals: globals.browser}},
  {files: ['web/imagery-worker.js', 'web/dem-worker.js'], languageOptions: {globals: globals.worker}},
  // classic scripts: importScripts'd by workers, run in node:vm by the tests
  {files: ['web/fit.js'], languageOptions: {sourceType: 'script', globals: {}}},
  {files: ['web/lidar-worker.js'], languageOptions: {sourceType: 'script', globals: {...globals.worker, SplatFit: 'readonly', createLazPerf: 'readonly'}}},
  // node, plus the browser for code they run in the page
  {files: ['*.mjs', '*.js', 'tools/**', 'tests/**'], ignores: ['web/**'], languageOptions: {globals: {...globals.node, ...globals.browser}}},
];
