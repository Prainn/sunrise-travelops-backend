import eslint from '@eslint/js';
import prettierRecommended from 'eslint-plugin-prettier/recommended';
import path from 'node:path';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// Migrations and their frozen support files may depend on each other, not on application code.
const migrationRoot = path.join(import.meta.dirname, 'src/migrations');
const frozenImports = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      mutable:
        'Keep migration helpers inside src/migrations or use a fixed library import.',
    },
  },
  create(context) {
    function check(source) {
      const specifier = source?.value;
      if (typeof specifier === 'string') {
        if (
          !specifier.startsWith('.') &&
          !path.isAbsolute(specifier) &&
          !specifier.startsWith('src/')
        )
          return;
        const target = specifier.startsWith('src/')
          ? path.resolve(import.meta.dirname, specifier)
          : path.resolve(path.dirname(context.filename), specifier);
        if (target.startsWith(migrationRoot + path.sep)) return;
      }
      context.report({ node: source, messageId: 'mutable' });
    }

    return {
      ImportDeclaration(node) {
        if (node.importKind === 'type') return;
        if (
          node.specifiers.length &&
          node.specifiers.every((s) => s.importKind === 'type')
        )
          return;
        check(node.source);
      },
      ExportNamedDeclaration(node) {
        if (!node.source || node.exportKind === 'type') return;
        if (
          node.specifiers.length &&
          node.specifiers.every((s) => s.exportKind === 'type')
        )
          return;
        check(node.source);
      },
      ExportAllDeclaration(node) {
        if (node.exportKind !== 'type') check(node.source);
      },
      ImportExpression(node) {
        check(node.source);
      },
      "CallExpression[callee.name='require'][arguments.length=1]"(node) {
        check(node.arguments[0]);
      },
      'TSImportEqualsDeclaration[importKind!="type"] > TSExternalModuleReference'(
        node,
      ) {
        check(node.expression);
      },
    };
  },
};

export default tseslint.config(
  { ignores: ['dist/**', 'coverage/**'] },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  prettierRecommended,
  {
    languageOptions: {
      globals: { ...globals.node, ...globals.jest },
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    files: ['src/migrations/**/*.ts'],
    plugins: { migrations: { rules: { 'frozen-imports': frozenImports } } },
    rules: { 'migrations/frozen-imports': 'error' },
  },
);
