const projectBuildDirectories = require('./scripts/project-build-directories.cjs');
const workerProjects = require('./scripts/worker-projects.cjs');

module.exports = {
  modulePathIgnorePatterns: [
    ...projectBuildDirectories.map(directory => `<rootDir>/${directory}/`),
    '<rootDir>/.codex-',
    '<rootDir>/.codex/',
    '<rootDir>/.worktrees/',
    '<rootDir>/artifacts/',
  ],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/$1',
  },
  preset: '@react-native/jest-preset',
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
  // jsdom's dependencies and the SVG selector parser now ship ES modules.
  transform: {
    '^.+\\.mjs$': 'babel-jest',
  },
  // Match the innermost node_modules to transform nested ES modules while
  // leaving jsdom's CommonJS internals untouched.
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|react-native-css-interop|react-native-keyboard-controller|nativewind|@react-native(-community)?|@rn-primitives/(portal|slot)|@shopify/flash-list|expo/virtual|@exodus/bytes|parse5|entities|@asamuzakjp|@csstools|css-what|domutils|domhandler|domelementtype|dom-serializer)/)(?!.*node_modules/)',
  ],
  testPathIgnorePatterns: [
    ...workerProjects.testIgnorePatterns,
    '<rootDir>/.codex-',
    '<rootDir>/__tests__/mockWhipSsh.js',
  ],
};
