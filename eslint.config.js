import js from '@eslint/js';
import {flatConfigs as importXConfigs} from 'eslint-plugin-import-x';
import prettier from 'eslint-plugin-prettier/recommended';
import vue from 'eslint-plugin-vue';
import globals from 'globals';
import {config, configs as tseslintConfigs} from 'typescript-eslint';

export default config(
  {ignores: ['lib/**', 'node_modules/**', 'coverage/**', 'examples/**', 'vendor/**']},
  js.configs.recommended,
  tseslintConfigs.recommended,
  importXConfigs.recommended,
  importXConfigs.typescript,
  ...vue.configs['flat/strongly-recommended'].map(config => ({...config, files: ['assets/**/*.{js,vue}']})),
  prettier,
  {
    languageOptions: {
      globals: globals.node
    },
    rules: {
      'prettier/prettier': 'error',
      'no-duplicate-imports': 'error',
      'no-unneeded-ternary': 'error',
      'prefer-object-spread': 'error',
      'import-x/order': [
        'error',
        {
          groups: ['type', 'builtin', ['sibling', 'parent'], 'index', 'object'],
          'newlines-between': 'never',
          alphabetize: {
            order: 'asc',
            caseInsensitive: true
          }
        }
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        {
          prefer: 'type-imports'
        }
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          ignoreRestSiblings: true,
          args: 'none'
        }
      ],
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-use-before-define': 'off'
    }
  },
  {
    // Only resolvable once the package has been built and installed
    files: ['test/support/package/**'],
    rules: {
      'import-x/no-unresolved': 'off'
    }
  },
  {
    // Admin ui runs in the browser
    files: ['assets/**/*.{js,vue}'],
    languageOptions: {globals: globals.browser},
    rules: {'@typescript-eslint/consistent-type-imports': 'off', 'import-x/no-named-as-default-member': 'off'}
  },
  {
    // Playwright callbacks run in the browser
    files: ['test/ui/**/*.js'],
    languageOptions: {globals: {...globals.browser, ...globals.node}}
  }
);
